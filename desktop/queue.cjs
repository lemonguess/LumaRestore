'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { spawn, execFile } = require('node:child_process')
const { createInterface } = require('node:readline')
const { EventEmitter } = require('node:events')
const { probeResources, planStart } = require('./resources.cjs')

function number(value, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) throw Error('参数超出范围')
  return value
}
function parameters(job, patch) {
  const result = {}
  if ('mode' in patch) {
    if (!['repair', 'upscale'].includes(patch.mode)) throw Error('无效的处理模式')
    result.mode = patch.mode
  }
  if ('manual' in patch) {
    if (typeof patch.manual !== 'boolean') throw Error('修复范围无效')
    result.manual = patch.manual
  }
  if ('rects' in patch || 'rect' in patch || patch.manual === false) {
    const input = 'rects' in patch ? patch.rects : patch.rect == null ? [] : [patch.rect]
    if (!Array.isArray(input) || input.length > 8) throw Error('每个任务最多支持 8 个选区')
    const rects = input.map(({ x, y, w, h }) => ({
      x: number(x, 0, 1),
      y: number(y, 0, 1),
      w: number(w, 12 / job.width, 1.000001 - x),
      h: number(h, 12 / job.height, 1.000001 - y),
    }))
    if (patch.manual === false && rects.length) throw Error('自动模式不能同时指定选区')
    result.rect = rects[0] ?? null
    if ('rects' in patch || job.rects !== undefined) result.rects = rects
  }
  if ('strength' in patch) result.strength = number(patch.strength, 0.7, 1.2)
  if ('sensitivity' in patch) {
    if (!['normal', 'high', 'low'].includes(patch.sensitivity)) throw Error('请选择有效的灵敏度')
    result.sensitivity = patch.sensitivity
  }
  if (job.kind === 'video') {
    if ('start' in patch) result.start = number(patch.start, 0, Math.max(0, job.duration - 0.05))
    if ('clipDuration' in patch)
      result.clipDuration = number(patch.clipDuration, 0, job.duration + 0.01)
    const end = (result.start ?? job.start) + (result.clipDuration ?? job.clipDuration)
    if (end > job.duration + 0.01) throw Error('所选时段超过视频长度')
  }
  return result
}
function endTree(child) {
  if (child.exitCode !== null || !child.pid) return
  if (process.platform === 'win32') {
    execFile(
      path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/pid', String(child.pid), '/t', '/f'],
      { windowsHide: true },
      (err) => {
        if (err && child.exitCode === null) child.kill()
      },
    )
  } else child.kill('SIGTERM')
}
function checkEngine(dir, mode = 'repair') {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return false
  const weights =
    mode === 'upscale'
      ? ['models/super-resolution/RealESRGAN_x2plus.pth']
      : [
          'models/ltx-v1.2/restorer.safetensors',
          'models/ltx-v1.2/detector.safetensors',
          'models/ltx-v1.2/detector.json',
          'models/ltx-v1.2/ltx-v1.2-lora.safetensors',
          'models/shared/ltx-2.5-22b-distilled/ltx-transformer.safetensors',
          'models/shared/ltx-2.5-22b-distilled/ltx-vae.safetensors',
          'models/shared/ltx-2.5-22b-distilled/ltx-prompt.safetensors',
        ]
  const required = ['python.exe', 'ffmpeg/ffmpeg.exe', 'ffmpeg/ffprobe.exe', ...weights]
  try {
    return required.every((file) =>
      fs.statSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile(),
    )
  } catch {
    return false
  }
}
function callWorker(engineDir, worker, config, report, register) {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(engineDir, 'python.exe'), ['-u', worker, config], {
      cwd: engineDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      env: {
        ...process.env,
        PATH: path.join(engineDir, 'ffmpeg') + path.delimiter + process.env.PATH,
        HF_HUB_OFFLINE: '1',
        PYTHONUTF8: '1',
        PYTHONDONTWRITEBYTECODE: '1',
        KUKKIRI_WEIGHTS_ROOT: path.join(engineDir, 'models'),
        KUKKIRI_TEMP: path.dirname(config),
        KUKKIRI_LOW_RAM: '1',
        KUKKIRI_LOG_DIR: path.dirname(config),
      },
    })
    register(() => endTree(child))
    let codeName = null
    let error = '',
      tail = ''
    child.on('error', reject)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      tail = (tail + chunk).slice(-700)
    })
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      if (!event || typeof event !== 'object') return
      if (typeof event.error === 'string') {
        error = event.error.slice(0, 500)
        codeName = event.code
      }
      if (Number.isFinite(event.progress) || event.stage) report(event)
    })
    child.on('close', (code) =>
      code === 0 && !error
        ? resolve()
        : reject(
            Object.assign(Error(error || tail.trim() || '引擎已退出，请检查设置和可用显存'), {
              code: codeName,
            }),
          ),
    )
  })
}
class Queue extends EventEmitter {
  constructor(
    store,
    worker,
    run = callWorker,
    { readResources = probeResources, recheckMs = 7000 } = {},
  ) {
    super()
    this.store = store
    this.worker = worker
    this.run = run
    this.readResources = readResources
    this.recheckMs = recheckMs
    this.running = new Map()
    this.tickets = new Map()
    this.checking = false
    this.timer = null
    this.again = false
    this.paused = false
    this.stopping = false
  }
  get active() {
    return this.running.values().next().value ?? null
  }
  notify() {
    this.emit('change')
  }
  require(id) {
    const job = this.store.get(id)
    if (!job) throw Error('找不到这项任务')
    return job
  }
  add(source, info) {
    const { strength, sensitivity, manual = false, defaultMode = 'repair' } = this.store.settings()
    const now = Date.now()
    const job = this.store.insert({
      ...info,
      sourceFps: info.fps,
      mode: defaultMode,
      id: randomUUID(),
      source,
      name: path.basename(source),
      status: 'ready',
      progress: 0,
      stage: '待处理',
      createdAt: now,
      updatedAt: now,
      strength,
      sensitivity,
      manual,
      rect: null,
      rects: [],
      start: 0,
      clipDuration: 0,
    })
    this.notify()
    return job
  }
  edit(id, patch) {
    const job = this.require(id)
    if (['running', 'queued', 'done'].includes(job.status)) throw Error('请先取消排队或创建副本')
    const updated = this.store.update(id, {
      ...parameters(job, patch),
      status: 'ready',
      stage: '待处理',
      progress: 0,
    })
    this.notify()
    return updated
  }
  duplicate(id) {
    const job = this.require(id)
    const now = Date.now()
    const copy = this.store.insert({
      ...job,
      waitReason: null,
      retryAt: null,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
      status: 'ready',
      progress: 0,
      output: null,
      stage: '待处理',
      eta: null,
      fps: null,
      startedAt: null,
      finishedAt: null,
    })
    this.notify()
    return copy
  }
  enqueue(ids) {
    const jobs = [...new Set(ids)].map((id) => this.require(id))
    const dir = this.store.settings().engineDir
    for (const mode of new Set(jobs.map((j) => j.mode ?? 'repair'))) {
      if (!checkEngine(dir, mode))
        throw Error(
          mode === 'upscale'
            ? '请先配置 Real-ESRGAN x2plus 超分模型'
            : '请在设置中指定包含 Kiyo-LTX 模型的 Kukkiri 目录',
        )
    }
    if (jobs.some((j) => j.mode === 'upscale' && Math.max(j.width, j.height) > 4096))
      throw Error('超分后每边不能超过 8192 像素')
    if (jobs.some((j) => j.mode !== 'upscale' && j.manual && !j.rect))
      throw Error('请先在预览画面上拖动框选修复范围')
    for (const job of jobs) {
      if (!['ready', 'cancelled', 'error'].includes(job.status)) continue
      this.tickets.set(job.id, { id: job.id, retries: 0, retryAt: 0 })
      this.store.update(job.id, {
        waitReason: null,
        retryAt: null,
        status: 'queued',
        progress: 0,
        stage: '等待处理',
        eta: null,
        fps: null,
        startedAt: null,
        finishedAt: null,
      })
    }
    this.notify()
    this.pump()
  }
  pause(value) {
    this.paused = !!value
    if (this.paused) clearTimeout(this.timer)
    this.notify()
    if (!this.paused) this.pump()
  }
  remove(id) {
    const job = this.require(id)
    if (['running', 'queued'].includes(job.status)) throw Error('请先取消任务')
    this.store.remove(id)
    this.notify()
  }
  cancel(id) {
    const job = this.require(id)
    const current = this.running.get(id)
    if (current) {
      if (!current.cancelled) {
        current.cancelled = true
        current.stop?.()
      }
    } else if (job.status === 'queued') {
      this.tickets.delete(id)
      this.store.update(id, {
        status: 'cancelled',
        stage: '已取消',
        waitReason: null,
        retryAt: null,
        finishedAt: Date.now(),
      })
    }
    this.notify()
    if (!this.stopping) this.pump()
  }
  shutdown() {
    this.stopping = true
    clearTimeout(this.timer)
    for (const id of this.running.keys()) this.cancel(id)
  }
  wakeIn(ms) {
    clearTimeout(this.timer)
    if (this.paused || this.stopping) return
    this.timer = setTimeout(() => this.pump(), ms)
    this.timer.unref()
  }
  waitForResources(job, reason) {
    const stage = reason + '，将自动复查'
    if (job.stage !== stage || job.waitReason !== 'resources') {
      this.store.update(job.id, { stage, waitReason: 'resources', retryAt: null })
      this.notify()
    }
    this.wakeIn(this.recheckMs)
  }

  // A single dispatcher serializes asynchronous resource checks. Workers run
  // independently. Ticket identity protects against cancel/requeue during a probe.
  async pump() {
    clearTimeout(this.timer)
    if (this.paused || this.stopping) return
    if (this.checking) {
      this.again = true
      return
    }
    this.checking = true
    try {
      while (!this.stopping && !this.paused) {
        const settings = this.store.settings()
        if (this.running.size >= (settings.concurrency ?? 1)) break
        const ticket = Array.from(this.tickets.values()).find((t) => !this.running.has(t.id))
        if (!ticket) break
        const job = this.store.get(ticket.id)
        if (!job || job.status !== 'queued') {
          this.tickets.delete(ticket.id)
          continue
        }
        if (ticket.retryAt > Date.now()) {
          this.wakeIn(ticket.retryAt - Date.now())
          break
        }
        const installed = checkEngine(settings.engineDir, job.mode)
        let validInput = false
        try {
          validInput = fs.statSync(job.source).isFile()
        } catch {
          /* Unreadable files must not block the queue. */
        }
        if (!installed || !validInput) {
          this.tickets.delete(ticket.id)
          this.store.update(job.id, {
            status: 'error',
            stage: installed ? '原文件不存在或无法读取' : '本地引擎文件不完整',
            finishedAt: Date.now(),
            waitReason: null,
          })
          this.notify()
          continue
        }
        let sample = null
        try {
          sample = await this.readResources(settings.engineDir)
        } catch {
          /* a failed probe must not launch an unchecked worker */
        }
        if (this.stopping || this.paused) break
        if (this.tickets.get(job.id) !== ticket) continue
        const latest = this.store.settings()
        if (this.running.size >= (latest.concurrency ?? 1)) break
        const plan = planStart(sample, job, latest, [...this.running.values()])
        if (plan.reason) {
          this.waitForResources(job, plan.reason)
          break
        }
        const current = { ...plan, id: job.id, cancelled: false, stop: null }
        this.running.set(job.id, current)
        void this.execute(job, current, ticket)
      }
    } catch (error) {
      if (!this.stopping) {
        console.warn('队列调度异常', error.message)
        this.wakeIn(this.recheckMs)
      }
    } finally {
      this.checking = false
      if (this.again && !this.stopping) {
        this.again = false
        setImmediate(() => this.pump())
      }
    }
  }
  async execute(job, current, ticket) {
    const { id } = job
    const save = (patch) => {
      this.store.update(id, patch)
      this.notify()
    }
    try {
      save({
        status: 'running',
        waitReason: null,
        retryAt: null,
        startedAt: Date.now(),
        stage: '准备工作区',
        progress: 0,
      })
      const { outputDir, engineDir } = this.store.settings()
      const { gpuMemory } = current
      if (!fs.statSync(job.source).isFile()) throw Error('原文件不存在')
      fs.mkdirSync(outputDir, { recursive: true })
      const workspace = this.store.createWorkspace(id)
      const stem = path.parse(job.name).name.slice(0, 110)
      const output = path.join(
        outputDir,
        stem +
          (job.mode === 'upscale' ? '.Luma-2x-' : '.Luma-') +
          randomUUID().slice(0, 8) +
          (job.kind === 'video' ? '.mp4' : '.png'),
      )
      if (fs.existsSync(output)) throw Error('输出文件已存在，请重试')
      const config = path.join(workspace, 'job.json')
      const settings = {
        ...job,
        ...(job.mode === 'upscale' ? { rect: null, rects: [], manual: false } : {}),
        duration: job.clipDuration || 0,
        output,
        engineDir,
        workspace,
        gpuMemory,
      }
      fs.writeFileSync(config, JSON.stringify(settings), { flag: 'wx' })
      let last = 0,
        progress = 0
      await this.run(
        engineDir,
        this.worker,
        config,
        (event) => {
          if (current.cancelled || this.stopping || this.running.get(id) !== current) return
          const now = Date.now()
          const p = Number.isFinite(event.progress)
            ? Math.min(99, Math.max(progress, event.progress))
            : progress
          if (now - last < 180 && p === progress && event.stage === this.store.get(id)?.stage) return
          progress = p
          last = now
          const patch = { progress }
          if (typeof event.stage === 'string') patch.stage = event.stage.slice(0, 160)
          for (const key of ['fps', 'eta']) if (Number.isFinite(event[key])) patch[key] = event[key]
          save(patch)
        },
        (stop) => {
          current.stop = stop
        },
      )
      if (current.cancelled) throw Error('已取消')
      if (!fs.existsSync(output) || !fs.statSync(output).size) throw Error('未收到有效的输出文件')
      save({ output, progress: 100, status: 'done', stage: '已完成', finishedAt: Date.now(), eta: 0 })
    } catch (err) {
      if (!current.cancelled && !this.stopping && err.code === 'resource_shortage') {
        // The driver can reject an allocation after a successful probe. Keep
        // FIFO position but avoid repeatedly loading the model in a tight loop.
        ticket.retries++
        const delay = Math.min(this.recheckMs * 2 ** Math.min(ticket.retries - 1, 6), 300000)
        ticket.retryAt = Date.now() + delay
        const reason = /引擎初始化|缓存/.test(err.message) ? '等待引擎初始化' : '运行时资源不足'
        save({
          status: 'queued',
          waitReason: 'resources',
          retryAt: ticket.retryAt,
          stage: reason + '，将自动重试',
          progress: 0,
          startedAt: null,
          finishedAt: null,
          fps: null,
          eta: null,
        })
      } else {
        save({
          status: current.cancelled ? 'cancelled' : 'error',
          stage: current.cancelled ? '已取消' : String(err.message).slice(0, 520),
          finishedAt: Date.now(),
          eta: null,
          waitReason: null,
          retryAt: null,
        })
      }
    } finally {
      this.running.delete(id)
      if (this.store.get(id)?.status !== 'queued') this.tickets.delete(id)
      this.notify()
      if (!this.stopping) setImmediate(() => this.pump())
    }
  }
}
module.exports = { Queue, parameters, checkEngine, callWorker }
