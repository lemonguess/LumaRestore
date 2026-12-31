'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { spawn, execFile } = require('node:child_process')
const { createInterface } = require('node:readline')
const { EventEmitter } = require('node:events')

function number(value, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) throw Error('参数超出范围')
  return value
}
function parameters(job, patch) {
  const result = {}
  if ('manual' in patch) {
    if (typeof patch.manual !== 'boolean') throw Error('修复范围无效')
    result.manual = patch.manual
    if (!patch.manual) result.rect = null
  }
  if ('rect' in patch) {
    if (patch.rect === null) result.rect = null
    else {
      const { x, y, w, h } = patch.rect
      result.rect = {
        x: number(x, 0, 1),
        y: number(y, 0, 1),
        w: number(w, 12 / job.width, 1.000001 - x),
        h: number(h, 12 / job.height, 1.000001 - y),
      }
    }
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
function checkEngine(dir) {
  const required = [
    'python.exe',
    'ffmpeg/ffmpeg.exe',
    'ffmpeg/ffprobe.exe',
    'models/ltx-v1.2/restorer.safetensors',
    'models/ltx-v1.2/detector.safetensors',
    'models/ltx-v1.2/detector.json',
    'models/ltx-v1.2/ltx-v1.2-lora.safetensors',
    'models/shared/ltx-2.5-22b-distilled/ltx-transformer.safetensors',
    'models/shared/ltx-2.5-22b-distilled/ltx-vae.safetensors',
    'models/shared/ltx-2.5-22b-distilled/ltx-prompt.safetensors',
  ]
  return (
    typeof dir === 'string' &&
    path.isAbsolute(dir) &&
    required.every((file) => fs.existsSync(path.join(dir, file)))
  )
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
      if (typeof event.error === 'string') error = event.error.slice(0, 500)
      if (Number.isFinite(event.progress) || event.stage) report(event)
    })
    child.on('close', (code) =>
      code === 0 && !error
        ? resolve()
        : reject(Error(error || tail.trim() || '引擎已退出，请检查设置和可用显存')),
    )
  })
}
class Queue extends EventEmitter {
  constructor(store, worker, run = callWorker) {
    super()
    this.store = store
    this.worker = worker
    this.run = run
    this.active = null
    this.paused = false
    this.stopping = false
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
    const { strength, sensitivity, manual = false } = this.store.settings()
    const now = Date.now()
    const job = this.store.insert({
      ...info,
      sourceFps: info.fps,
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
    if (!checkEngine(this.store.settings().engineDir))
      throw Error('请在设置中指定包含 Kiyo-LTX 模型的 Kukkiri 目录')
    const jobs = [...new Set(ids)].map((id) => this.require(id))
    if (jobs.some((j) => j.manual && !j.rect)) throw Error('请先在预览画面上拖动框选修复范围')
    for (const job of jobs) {
      if (!['ready', 'cancelled', 'error'].includes(job.status)) continue
      this.store.update(job.id, {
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
    if (this.active?.id === id) {
      this.active.cancelled = true
      this.active.stop?.()
    } else if (job.status === 'queued') this.store.update(id, { status: 'cancelled', stage: '已取消' })
    this.notify()
  }
  shutdown() {
    this.stopping = true
    if (this.active) this.cancel(this.active.id)
  }
  async pump() {
    if (this.active || this.paused || this.stopping) return
    const job = this.store.all().find((j) => j.status === 'queued')
    if (!job) return
    const { id } = job
    const current = { id, cancelled: false, stop: null }
    this.active = current
    const save = (patch) => {
      this.store.update(id, patch)
      this.notify()
    }
    try {
      save({ status: 'running', startedAt: Date.now(), stage: '准备工作区', progress: 0 })
      const { outputDir, engineDir, gpuMemory } = this.store.settings()
      if (!fs.statSync(job.source).isFile()) throw Error('原文件不存在')
      fs.mkdirSync(outputDir, { recursive: true })
      const workspace = this.store.createWorkspace(id)
      const stem = path.parse(job.name).name.slice(0, 110)
      const output = path.join(
        outputDir,
        stem + '.Luma-' + randomUUID().slice(0, 8) + (job.kind === 'video' ? '.mp4' : '.png'),
      )
      if (fs.existsSync(output)) throw Error('输出文件已存在，请重试')
      const config = path.join(workspace, 'job.json')
      const settings = {
        ...job,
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
          if (current.cancelled || this.stopping) return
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
      save({
        status: current.cancelled ? 'cancelled' : 'error',
        stage: current.cancelled ? '已取消' : String(err.message).slice(0, 520),
        finishedAt: Date.now(),
        eta: null,
      })
    } finally {
      this.active = null
      this.notify()
      if (!this.stopping) setImmediate(() => this.pump())
    }
  }
}
module.exports = { Queue, parameters, checkEngine, callWorker }
