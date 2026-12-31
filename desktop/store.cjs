'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID, randomBytes } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')

const DAY = 86_400_000
const RETENTION = [0, 1, 3, 7, 14, 30, 60, 90]
const MARKER = '.lumarestore-owner'
const ACTIVE = new Set(['running', 'queued'])
const VALID_UID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/

function validate(settings) {
  if ('defaultMode' in settings && !['repair', 'upscale'].includes(settings.defaultMode))
    throw new Error('无效的默认处理模式')
  if ('manual' in settings && typeof settings.manual !== 'boolean') throw new Error('修复范围无效')
  if (!Number.isInteger(settings.concurrency) || settings.concurrency < 1 || settings.concurrency > 4) {
    throw new RangeError('任务并发数必须是 1 到 4 之间的整数')
  }
  if (!RETENTION.includes(settings.retentionDays)) throw new RangeError('无效的临时文件保留天数')
  for (const key of ['workspaceDir', 'outputDir', 'engineDir']) {
    const dir = settings[key]
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0')) {
      throw new Error('请使用绝对路径设置 ' + key)
    }
  }
  if (!Number.isFinite(settings.strength) || settings.strength < 0 || settings.strength > 2) {
    throw new RangeError('无效的修复强度')
  }
  if (!Number.isFinite(settings.gpuMemory) || settings.gpuMemory < 0)
    throw new RangeError('无效的显存大小')
  if (!['low', 'normal', 'high'].includes(settings.sensitivity)) throw new Error('无效的检测灵敏度')
  return settings
}

function identity(stat) {
  return String(stat.dev) + '/' + String(stat.ino)
}

function entry(file) {
  const stat = fs.lstatSync(file, { bigint: true })
  if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n))) {
    throw new Error('跳过包含链接或特殊文件的工作区')
  }
  return stat
}

// Check every component before creating a child. Never descend through a junction.
function checkRoot(root, create) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root) throw new Error('临时目录路径无效')
  let current = path.parse(root).root
  for (const part of root.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    if (create && !fs.existsSync(current)) fs.mkdirSync(current, { mode: 0o700 })
    if (!entry(current).isDirectory()) throw new Error('临时目录无效')
  }
  if (path.relative(root, fs.realpathSync.native(root)) !== '') throw new Error('临时目录不能使用链接')
}

function folder(row) {
  if (!VALID_UID.test(row.uid)) throw new Error('工作区标识无效')
  return path.join(row.root, 'luma-' + row.uid)
}

function contains(dir, file) {
  const relative = path.relative(dir, file)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

// Resolve existing parents too, in case an output reached via an alias has not been written yet.
function protectedPaths(paths) {
  const result = new Set()
  for (const value of paths) {
    if (!value) continue
    const file = path.resolve(value)
    result.add(file)
    let base = file
    while (!fs.existsSync(base) && path.dirname(base) !== base) base = path.dirname(base)
    if (fs.existsSync(base))
      result.add(path.join(fs.realpathSync.native(base), path.relative(base, file)))
  }
  return [...result]
}

function removeWorkspace(row) {
  checkRoot(row.root, false)
  const dir = folder(row)
  const marker = path.join(dir, MARKER)
  const verify = () => {
    const stat = entry(dir)
    if (
      !stat.isDirectory() ||
      identity(stat) !== row.identity ||
      path.relative(dir, fs.realpathSync.native(dir)) !== ''
    )
      throw new Error('工作区目录已更换')
    const mark = entry(marker)
    if (!mark.isFile() || mark.size !== 64n || fs.readFileSync(marker, 'utf8') !== row.token) {
      throw new Error('工作区标记无效')
    }
  }
  verify()
  // Inspect the entire tree first. A single link or special file vetoes the whole cleanup.
  const files = []
  const dirs = [dir]
  let bytes = 0
  for (const parent of dirs) {
    for (const name of fs.readdirSync(parent)) {
      const child = path.join(parent, name)
      if (child === marker) continue
      const stat = entry(child)
      if (stat.isDirectory()) dirs.push(child)
      else {
        files.push([child, identity(stat)])
        bytes += Number(stat.size)
      }
    }
  }
  verify()
  // Never recursively delete a path. Re-check each leaf and remove only empty directories.
  for (const [file, key] of files) {
    if (identity(entry(file)) !== key || !contains(dir, fs.realpathSync.native(file))) {
      throw new Error('工作区文件已更换')
    }
    fs.unlinkSync(file)
  }
  for (const child of dirs.slice(1).reverse()) {
    if (!entry(child).isDirectory() || !contains(dir, fs.realpathSync.native(child))) {
      throw new Error('工作区子目录已更换')
    }
    fs.rmdirSync(child)
  }
  verify()
  fs.unlinkSync(marker)
  fs.rmdirSync(dir)
  return bytes
}

class Store {
  #db
  #dbPath

  constructor(dbPath, defaults) {
    this.#dbPath = dbPath === ':memory:' ? null : path.resolve(dbPath)
    if (this.#dbPath) fs.mkdirSync(path.dirname(this.#dbPath), { recursive: true })
    this.#db = new DatabaseSync(dbPath)
    try {
      this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
      this.#db.exec(
        [
          'CREATE TABLE IF NOT EXISTS preferences (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL) STRICT',
          'CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, created INTEGER NOT NULL, data TEXT NOT NULL) STRICT',
          // No cascading deletes. Each attempt has its own independently expiring directory.
          'CREATE TABLE IF NOT EXISTS workspaces (uid TEXT PRIMARY KEY, job TEXT NOT NULL, root TEXT NOT NULL,' +
            'identity TEXT NOT NULL, token TEXT NOT NULL, released INTEGER, pinned INTEGER NOT NULL DEFAULT 0) STRICT',
          'CREATE INDEX IF NOT EXISTS attempts ON workspaces(job)',
        ].join(';'),
      )
      this.#transaction(() => {
        const saved = this.#db.prepare('SELECT data FROM preferences WHERE id=1').get()
        this.#saveSettings({
          retentionDays: 0,
          concurrency: 1,
          ...defaults,
          ...JSON.parse(saved?.data || '{}'),
        })
        this.#db.prepare('UPDATE workspaces SET released=? WHERE released IS NULL').run(Date.now())
        for (const job of this.all()) {
          if (ACTIVE.has(job.status))
            this.#write({
              ...job,
              status: 'ready',
              waitReason: null,
              ...('retryAt' in job ? { retryAt: null } : {}),
              stage: '上次任务已中断，可重新开始',
              progress: 0,
              eta: null,
              fps: null,
            })
        }
      })
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  #saveSettings(settings) {
    this.#db
      .prepare('INSERT OR REPLACE INTO preferences VALUES (1, ?)')
      .run(JSON.stringify(validate(settings)))
    return this.settings()
  }

  settings() {
    return JSON.parse(this.#db.prepare('SELECT data FROM preferences WHERE id=1').get().data)
  }

  configure(patch) {
    return this.#transaction(() => {
      const settings = this.settings()
      for (const key of Object.keys(patch)) {
        if (!Object.hasOwn(settings, key)) throw new Error('未知设置项 ' + key)
      }
      const next = this.#saveSettings({ ...settings, ...patch })
      // Custom output folders can contain unfinished exports not yet attached to a job.
      this.#protect(settings.outputDir, settings.engineDir, next.outputDir, next.engineDir)
      return next
    })
  }

  all() {
    return this.#db
      .prepare('SELECT data FROM jobs ORDER BY created, rowid')
      .all()
      .map((row) => JSON.parse(row.data))
  }

  get(id) {
    const row = this.#db.prepare('SELECT data FROM jobs WHERE id=?').get(id)
    return row && JSON.parse(row.data)
  }

  #write(job) {
    this.#db.prepare('UPDATE jobs SET data=? WHERE id=?').run(JSON.stringify(job), job.id)
  }

  // Pin the owning directory permanently, without retaining deleted jobs' file names.
  #protect(...files) {
    const rows = this.#db.prepare('SELECT uid, root FROM workspaces WHERE pinned=0').all()
    if (!rows.length) return
    const paths = protectedPaths(files)
    for (const row of rows) {
      if (paths.some((file) => contains(folder(row), file))) {
        this.#db.prepare('UPDATE workspaces SET pinned=1 WHERE uid=?').run(row.uid)
      }
    }
  }

  insert(job) {
    if (typeof job.id !== 'string' || !job.id) throw new Error('缺少任务编号')
    const now = Date.now()
    const data = { createdAt: now, updatedAt: now, ...job }
    return this.#transaction(() => {
      this.#db
        .prepare('INSERT INTO jobs VALUES (?, ?, ?)')
        .run(data.id, data.createdAt, JSON.stringify(data))
      this.#protect(data.source, data.output)
      return this.get(job.id)
    })
  }

  update(id, patch) {
    return this.#transaction(() => {
      const previous = this.get(id)
      if (!previous) return undefined
      const job = { ...previous, updatedAt: Date.now(), ...patch, id, createdAt: previous.createdAt }
      if (job.source !== previous.source || job.output !== previous.output) {
        this.#protect(previous.source, previous.output, job.source, job.output)
      }
      if (ACTIVE.has(previous.status) && !ACTIVE.has(job.status)) {
        this.#db
          .prepare(
            'UPDATE workspaces SET released=? WHERE rowid=' +
              '(SELECT max(rowid) FROM workspaces WHERE job=?)',
          )
          .run(Date.now(), id)
      }
      this.#write(job)
      return this.get(id)
    })
  }

  remove(id) {
    return this.#transaction(() => {
      const job = this.get(id)
      if (job) this.#protect(job.source, job.output)
      if (job && ACTIVE.has(job.status)) {
        this.#db
          .prepare(
            'UPDATE workspaces SET released=NULL WHERE rowid=' +
              '(SELECT max(rowid) FROM workspaces WHERE job=?)',
          )
          .run(id)
      }
      return this.#db.prepare('DELETE FROM jobs WHERE id=?').run(id).changes > 0
    })
  }

  createWorkspace(id) {
    return this.#transaction(() => {
      const job = this.get(id)
      if (!job) throw new Error('未找到任务')
      const root = path.resolve(this.settings().workspaceDir)
      const existing = this.#db.prepare('SELECT uid, root FROM workspaces').all()
      if (existing.some((row) => contains(folder(row), root)))
        throw new Error('临时目录不能嵌套在任务工作区内')
      checkRoot(root, true)
      const uid = randomUUID()
      const dir = folder({ root, uid })
      const token = randomBytes(32).toString('hex')
      fs.mkdirSync(dir, { mode: 0o700 })
      fs.writeFileSync(path.join(dir, MARKER), token, { flag: 'wx', mode: 0o600 })
      const now = Date.now()
      this.#db.prepare('UPDATE workspaces SET released=? WHERE job=? AND released IS NULL').run(now, id)
      this.#db
        .prepare(
          'INSERT INTO workspaces(uid, job, root, identity, token, released) VALUES (?,?,?,?,?,?)',
        )
        .run(uid, id, root, identity(entry(dir)), token, ACTIVE.has(job.status) ? null : now)
      return dir
    })
  }

  cleanup(now = Date.now()) {
    return this.#transaction(() => {
      const result = { deleted: 0, bytes: 0 }
      const { retentionDays, outputDir, workspaceDir, engineDir } = this.settings()
      if (!retentionDays || !Number.isSafeInteger(now)) return result
      const rows = this.#db
        .prepare('SELECT * FROM workspaces WHERE pinned=0 AND released<=?')
        .all(now - retentionDays * DAY)
      if (!rows.length) return result
      const jobs = this.all()
      const active = new Set(jobs.filter((job) => ACTIVE.has(job.status)).map((job) => job.id))
      const keep = protectedPaths([
        this.#dbPath,
        outputDir,
        workspaceDir,
        engineDir,
        ...jobs.flatMap((job) => [job.source, job.output]),
      ])
      for (const row of rows) {
        if (active.has(row.job)) continue
        try {
          const dir = folder(row)
          if (keep.some((file) => contains(dir, file))) continue
          result.bytes += removeWorkspace(row)
        } catch {
          // Missing, in use, changed or unsafe. Leave it registered for the next sweep.
          continue
        }
        this.#db.prepare('DELETE FROM workspaces WHERE uid=?').run(row.uid)
        result.deleted++
      }
      return result
    })
  }

  close() {
    if (this.#db.isOpen) this.#db.close()
  }
}

module.exports = { Store }
