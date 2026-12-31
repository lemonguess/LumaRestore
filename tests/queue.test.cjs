'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { setImmediate: nextTurn } = require('node:timers/promises')
const { Queue, parameters, checkEngine } = require('../desktop/queue.cjs')
const { Store } = require('../desktop/store.cjs')

const engineFiles = [
  'models/ltx-v1.2/restorer.safetensors',
  'models/ltx-v1.2/detector.safetensors',
  'models/ltx-v1.2/detector.json',
  'python.exe',
  'ffmpeg/ffmpeg.exe',
  'ffmpeg/ffprobe.exe',
  'models/ltx-v1.2/ltx-v1.2-lora.safetensors',
  'models/shared/ltx-2.5-22b-distilled/ltx-transformer.safetensors',
  'models/shared/ltx-2.5-22b-distilled/ltx-vae.safetensors',
  'models/shared/ltx-2.5-22b-distilled/ltx-prompt.safetensors',
]
const video = { kind: 'video', width: 640, height: 360, duration: 10, fps: 24 }
const photo = { kind: 'image', width: 400, height: 300, duration: 0, fps: 0 }

function installUpscale(settings) {
  const model = path.join(settings.engineDir, 'models/super-resolution/RealESRGAN_x2plus.pth')
  fs.mkdirSync(path.dirname(model), { recursive: true })
  fs.writeFileSync(model, 'fixture', { flag: 'wx' })
  return model
}

const enough = {
  gpu: { free: 24, total: 24 },
  ram: { free: 28, total: 32 },
  commit: { free: 60, total: 64 },
  limits: { ram: 6, commit: 6, autoVideo: 8, other: 5.4, upscale: 3 },
}
function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(__dirname, '.queue-test-'))
  const settings = {
    engineDir: path.join(root, '引擎'),
    outputDir: path.join(root, '导出'),
    workspaceDir: path.join(root, '工作区'),
    retentionDays: 0,
    defaultMode: 'repair',
    manual: false,
    gpuMemory: 16,
    strength: 0.9,
    sensitivity: 'normal',
  }
  const store = new Store(path.join(root, 'test.sqlite'), settings)
  const calls = []
  // Keep each invocation pending until the test explicitly settles it. Nothing is spawned.
  function run(engineDir, worker, config, report, register) {
    const { promise, resolve, reject } = Promise.withResolvers()
    const job = JSON.parse(fs.readFileSync(config, 'utf8'))
    const call = {
      engineDir,
      worker,
      config,
      job,
      report,
      resolve,
      reject,
      stops: 0,
      finish(data = 'processed') {
        fs.writeFileSync(job.output, data, { flag: 'wx' })
        resolve()
      },
    }
    calls.push(call)
    register(() => {
      call.stops++
      reject(Error('fake worker stopped'))
    })
    queue.emit('invoked')
    return promise
  }
  const queue = new Queue(store, 'mock-worker.py', run, {
    readResources: async () => enough,
    ...options,
  })
  t.after(async () => {
    queue.shutdown()
    await nextTurn()
    store.close()
    const dir = fs.realpathSync.native(root)
    assert.equal(path.relative(__dirname, path.dirname(dir)), '')
    assert.match(path.basename(dir), /^\.queue-test-[a-z\d]{6}$/i)
    fs.rmSync(dir, { recursive: true, force: true })
  })
  for (const relative of engineFiles) {
    const file = path.join(settings.engineDir, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'fixture')
  }
  function add(name = '样片.mp4', info = video) {
    const source = path.join(root, name)
    fs.writeFileSync(source, 'original', { flag: 'wx' })
    return queue.add(source, info)
  }
  async function invoked(index) {
    if (!calls[index]) await once(queue, 'invoked', { signal: AbortSignal.timeout(2000) })
    assert.ok(calls[index], 'Expected mock worker call ' + index)
    return calls[index]
  }
  return { settings, store, queue, add, calls, invoked }
}

async function until(condition) {
  const end = Date.now() + 3000
  while (!condition()) {
    if (Date.now() >= end) assert.fail('Timed out waiting for queue transition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('the default mode affects new imports only and invalid modes leave tasks unchanged', (t) => {
  const { store, queue, add } = setup(t)
  const original = add()
  assert.equal(original.mode, 'repair')
  store.configure({ defaultMode: 'upscale' })
  const image = add('放大.png', photo)
  assert.equal(image.mode, 'upscale')
  assert.equal(store.get(original.id).mode, 'repair')
  assert.equal(queue.duplicate(original.id).mode, 'repair')
  assert.throws(() => store.configure({ defaultMode: 'invalid' }), /模式/)
  assert.throws(() => queue.edit(image.id, { mode: 'invalid', strength: 1 }), /模式/)
  assert.deepEqual(store.get(image.id), image)
  assert.equal(queue.edit(image.id, { mode: 'repair' }).mode, 'repair')
  assert.equal(store.settings().defaultMode, 'upscale')
})

test('mixed batches validate both models before queueing and each mode can run independently', async (t) => {
  const { settings, store, queue, add, calls, invoked } = setup(t)
  const repair = add()
  const upscale = queue.edit(add('照片.png', photo).id, { mode: 'upscale' })
  assert.equal(checkEngine(settings.engineDir, 'upscale'), false)
  assert.throws(() => queue.enqueue([repair.id, upscale.id]), /Real-ESRGAN/)
  assert.deepEqual(
    store.all().map((job) => job.status),
    ['ready', 'ready'],
  )
  assert.equal(queue.tickets.size, 0)
  const model = installUpscale(settings)
  assert.equal(checkEngine(settings.engineDir, 'upscale'), true)
  queue.pause(true)
  queue.enqueue([upscale.id, repair.id])
  fs.unlinkSync(model)
  fs.mkdirSync(model)
  assert.equal(checkEngine(settings.engineDir, 'upscale'), false)
  queue.pause(false)
  const first = await invoked(0)
  assert.equal(store.get(upscale.id).status, 'error')
  assert.equal(first.job.id, repair.id)
  first.finish()
  await nextTurn()
  fs.rmdirSync(model)
  installUpscale(settings)
  fs.unlinkSync(path.join(settings.engineDir, engineFiles[0]))
  assert.equal(checkEngine(settings.engineDir, 'repair'), false)
  assert.equal(checkEngine(settings.engineDir, 'upscale'), true)
  queue.enqueue([upscale.id])
  const second = await invoked(1)
  assert.equal(second.job.id, upscale.id)
  assert.equal(second.job.gpuMemory, 4.4)
  second.finish()
  await nextTurn()
  assert.equal(store.get(upscale.id).status, 'done')
  assert.equal(calls.length, 2)
})

test('2x upscaling accepts 4096px inputs and rejects either oversized edge before enqueue', (t) => {
  const { settings, store, queue, add, calls } = setup(t)
  installUpscale(settings)
  store.configure({ defaultMode: 'upscale', manual: true })
  const edge = add('边界.png', { ...photo, width: 4096, height: 4096 })
  const wide = add('超宽.png', { ...photo, width: 4097 })
  const tall = add('超高.mp4', { ...video, height: 4097 })
  queue.pause(true)
  for (const oversized of [wide, tall]) {
    assert.throws(() => queue.enqueue([edge.id, oversized.id]), /8192/)
    assert.equal(store.get(edge.id).status, 'ready')
    assert.equal(store.get(oversized.id).status, 'ready')
    assert.equal(queue.tickets.size, 0)
  }
  queue.enqueue([edge.id])
  assert.equal(store.get(edge.id).status, 'queued')
  assert.equal(calls.length, 0)
})

test('GPU thresholds follow the selected mode for mixed jobs and wait without starting a worker', async (t) => {
  let free = 2.99
  const { settings, store, queue, add, calls, invoked } = setup(t, {
    readResources: async () => ({ ...enough, gpu: { free, total: 24 } }),
  })
  installUpscale(settings)
  const upscale = queue.edit(add('放大.png', photo).id, { mode: 'upscale', manual: true })
  const repair = add()
  queue.enqueue([upscale.id, repair.id])
  await until(() => store.get(upscale.id).waitReason === 'resources')
  assert.match(store.get(upscale.id).stage, /显存/)
  assert.equal(calls.length, 0)
  assert.equal(fs.existsSync(settings.workspaceDir), false)
  free = 3
  await queue.pump()
  const image = await invoked(0)
  assert.equal(image.job.mode, 'upscale')
  assert.equal(image.job.gpuMemory, 2.4)
  assert.match(image.job.output, /\.Luma-2x-[\da-f]+\.png$/)
  free = 7.99
  image.finish()
  await until(() => store.get(repair.id).waitReason === 'resources')
  assert.equal(calls.length, 1)
  free = 8
  await queue.pump()
  const movie = await invoked(1)
  assert.equal(movie.job.mode, 'repair')
  assert.equal(store.get(repair.id).waitReason, null)
  movie.finish()
  await nextTurn()
})

test('parallel upscale and automatic video repair fit an 11 GiB GPU pool including both contexts', async (t) => {
  const free = 11
  const { settings, store, queue, add, invoked } = setup(t, {
    readResources: async () => ({ ...enough, gpu: { free, total: 24 } }),
  })
  installUpscale(settings)
  store.configure({ concurrency: 2 })
  const upscale = queue.edit(add('超分.png', photo).id, { mode: 'upscale' })
  const automatic = add()
  queue.enqueue([upscale.id, automatic.id])
  const first = await invoked(0)
  const second = await invoked(1)
  assert.equal(queue.running.size, 2)
  assert.equal(first.job.mode, 'upscale')
  assert.equal(second.job.mode, 'repair')
  assert.equal(second.job.rect, null)
  assert.equal(first.job.gpuMemory, 2.4)
  assert.ok(second.job.gpuMemory >= enough.limits.autoVideo - 0.6)
  assert.ok(first.job.gpuMemory + second.job.gpuMemory + 2 * 0.6 <= free + 1e-8)
  first.finish()
  second.finish()
  await nextTurn()
})

test('upscaling a clip ignores repair boxes in the worker but retains them for future repairs', async (t) => {
  const { settings, store, queue, add, invoked } = setup(t)
  installUpscale(settings)
  store.configure({ concurrency: 2 })
  const rects = [
    { x: 0.1, y: 0.2, w: 0.2, h: 0.3 },
    { x: 0.5, y: 0.4, w: 0.3, h: 0.2 },
  ]
  const task = queue.edit(add().id, { manual: true, rects, start: 2, clipDuration: 4 })
  queue.edit(task.id, { mode: 'upscale' })
  const repair = add('原图.png', photo)
  queue.enqueue([task.id, repair.id])
  const first = await invoked(0)
  const second = await invoked(1)
  assert.equal(queue.running.size, 2)
  assert.equal(first.job.mode, 'upscale')
  assert.equal(second.job.mode, 'repair')
  assert.notEqual(first.job.workspace, second.job.workspace)
  assert.deepEqual([first.job.start, first.job.duration], [2, 4])
  assert.equal(first.job.manual, false)
  assert.equal(first.job.rect, null)
  assert.deepEqual(first.job.rects, [])
  assert.match(first.job.output, /\.Luma-2x-[\da-f]+\.mp4$/)
  assert.deepEqual(store.get(task.id).rects, rects)
  first.finish()
  second.finish()
  await nextTurn()
  const copy = queue.duplicate(task.id)
  assert.equal(copy.mode, 'upscale')
  queue.edit(copy.id, { mode: 'repair' })
  queue.enqueue([copy.id])
  const restored = await invoked(2)
  assert.equal(restored.job.mode, 'repair')
  assert.equal(restored.job.manual, true)
  assert.deepEqual(restored.job.rect, rects[0])
  assert.deepEqual(restored.job.rects, rects)
  restored.finish()
  await nextTurn()
})

test('FIFO order uses submission time, waits without a workspace, and probes again for every task', async (t) => {
  let sample = { ...enough, commit: { free: 1, total: 64 } }
  let checks = 0
  const { store, settings, queue, add, invoked, calls } = setup(t, {
    readResources: async () => {
      checks++
      return sample
    },
    recheckMs: 45,
  })
  const later = add(),
    first = add('先执行.png', photo)
  queue.enqueue([first.id, later.id])
  await until(() => store.get(first.id).waitReason === 'resources')
  assert.match(store.get(first.id).stage, /提交余量/)
  assert.equal(calls.length, 0)
  assert.ok(!fs.existsSync(settings.workspaceDir))
  sample = enough
  const a = await invoked(0)
  assert.equal(a.job.id, first.id)
  assert.ok(checks >= 2)
  sample = { ...enough, gpu: { free: 7, total: 24 } }
  a.finish()
  await until(() => store.get(later.id).waitReason === 'resources')
  assert.match(store.get(later.id).stage, /显存/)
  assert.equal(calls.length, 1)
  queue.pause(true)
  sample = enough
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(calls.length, 1)
  queue.pause(false)
  const b = await invoked(1)
  assert.equal(b.job.id, later.id)
  assert.equal(store.get(later.id).waitReason, null)
  b.finish()
  await nextTurn()
})

test('manual and automatic thresholds differ and an unavailable monitor never starts a worker', async (t) => {
  let sample = null
  const { store, queue, add, invoked, calls } = setup(t, { readResources: async () => sample })
  const manual = add(),
    auto = add('自动.mp4')
  queue.edit(manual.id, { manual: true, rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }] })
  queue.enqueue([manual.id, auto.id])
  await until(() => store.get(manual.id).waitReason === 'resources')
  assert.match(store.get(manual.id).stage, /无法读取/)
  sample = { ...enough, gpu: { free: 5.4, total: 24 } }
  await queue.pump()
  const call = await invoked(0)
  call.finish()
  await until(() => store.get(auto.id).waitReason === 'resources')
  queue.cancel(auto.id)
  assert.equal(store.get(auto.id).waitReason, null)
  assert.equal(store.get(auto.id).status, 'cancelled')
  assert.equal(calls.length, 1)
})

test('worker resource failure retains order and backs off before retry; cancellation wins', async (t) => {
  const { store, queue, add, calls, invoked } = setup(t, { recheckMs: 180 })
  const first = add(),
    second = add('随后.mp4')
  queue.enqueue([first.id, second.id])
  const one = await invoked(0)
  one.reject(Object.assign(Error('资源不足'), { code: 'resource_shortage' }))
  await nextTurn()
  assert.equal(store.get(first.id).status, 'queued')
  assert.equal(store.get(first.id).waitReason, 'resources')
  assert.ok(store.get(first.id).retryAt)
  await queue.pump()
  assert.equal(calls.length, 1)
  const retry = await invoked(1)
  assert.equal(retry.job.id, first.id)
  assert.notEqual(retry.job.workspace, one.job.workspace)
  one.report({ progress: 98 })
  assert.equal(store.get(first.id).progress, 0)
  retry.reject(Object.assign(Error('资源不足'), { code: 'resource_shortage' }))
  await nextTurn()
  queue.cancel(first.id)
  const after = await invoked(2)
  assert.equal(after.job.id, second.id)
  after.finish()
  await nextTurn()
  assert.equal(store.get(first.id).status, 'cancelled')
})

test('concurrent jobs reserve resources, obey live limit changes and cancel independently', async (t) => {
  const { store, queue, add, calls, invoked } = setup(t)
  store.configure({ concurrency: 2 })
  const tasks = ['a', 'b', 'c', 'd'].map((s) => add(s + '.mp4'))
  queue.enqueue(tasks.map((j) => j.id))
  const first = await invoked(0)
  const second = await invoked(1)
  assert.equal(queue.running.size, 2)
  assert.notEqual(first.job.workspace, second.job.workspace)
  assert.ok(first.job.gpuMemory + second.job.gpuMemory <= 24)
  assert.equal(calls.length, 2)
  store.configure({ concurrency: 1 })
  queue.cancel(tasks[0].id)
  await nextTurn()
  await queue.pump()
  assert.equal(first.stops, 1)
  assert.equal(second.stops, 0)
  assert.equal(calls.length, 2)
  store.configure({ concurrency: 2 })
  await queue.pump()
  const third = await invoked(2)
  assert.equal(third.job.id, tasks[2].id)
  queue.shutdown()
  await nextTurn()
  assert.equal(calls.length, 3)
  assert.equal(second.stops, 1)
  assert.equal(third.stops, 1)
  assert.equal(queue.running.size, 0)
  assert.equal(store.get(tasks[3].id).status, 'queued')
})

test('a shared startup reservation prevents double spending the same free VRAM', async (t) => {
  const { store, queue, add, calls, invoked } = setup(t, {
    readResources: async () => ({ ...enough, gpu: { free: 14, total: 24 } }),
  })
  store.configure({ concurrency: 3 })
  const tasks = [add(), add('二.mp4')]
  queue.enqueue(tasks.map((j) => j.id))
  const a = await invoked(0)
  await until(() => store.get(tasks[1].id).waitReason === 'resources')
  assert.equal(calls.length, 1)
  a.finish()
  const b = await invoked(1)
  assert.equal(b.job.id, tasks[1].id)
  b.finish()
  await nextTurn()
})

test('cancel/requeue, pause and close during a pending probe cannot launch stale jobs', async (t) => {
  const first = Promise.withResolvers()
  let probes = 0
  const { store, queue, add, calls, invoked } = setup(t, {
    readResources: async () => (++probes === 1 ? first.promise : enough),
  })
  const job = add()
  queue.enqueue([job.id])
  queue.cancel(job.id)
  queue.enqueue([job.id])
  queue.pause(true)
  first.resolve(enough)
  await nextTurn()
  assert.equal(calls.length, 0)
  queue.pause(false)
  const call = await invoked(0)
  assert.equal(probes, 2)
  call.finish()
  await nextTurn()
  const last = Promise.withResolvers()
  queue.readResources = () => last.promise
  queue.enqueue([add('final.mp4').id])
  queue.shutdown()
  store.close()
  last.resolve(enough)
  await nextTurn()
  assert.equal(calls.length, 1)
})

test('up to eight user rectangles persist, are copied and validated atomically', async (t) => {
  const { store, queue, add, invoked } = setup(t)
  const task = add()
  const rects = Array.from({ length: 8 }, (_, n) => ({ x: n / 10, y: 0.1, w: 0.08, h: 0.3 }))
  const edited = queue.edit(task.id, { manual: true, rects })
  assert.deepEqual(edited.rects, rects)
  assert.deepEqual(edited.rect, rects[0])
  assert.throws(() => queue.edit(task.id, { rects: [...rects, rects[0]] }))
  assert.throws(() => queue.edit(task.id, { rects: [rects[0], { ...rects[1], w: 1 }] }))
  assert.deepEqual(store.get(task.id), edited)
  const copy = queue.duplicate(task.id)
  assert.deepEqual(copy.rects, rects)
  queue.edit(copy.id, { manual: false })
  assert.deepEqual(store.get(copy.id).rects, [])
  assert.equal(store.get(copy.id).rect, null)
  queue.enqueue([task.id])
  const call = await invoked(0)
  assert.deepEqual(call.job.rects, rects)
  call.finish()
  await nextTurn()
})

test('manual defaults cannot run as automatic detection before drawing', (t) => {
  const { store, queue, add } = setup(t)
  const automatic = add('first.mp4')
  store.configure({ manual: true })
  const manual = add('second.png', photo)
  assert.equal(automatic.manual, false)
  assert.equal(manual.manual, true)
  assert.throws(() => queue.enqueue([automatic.id, manual.id]), /框选/)
  assert.equal(store.get(automatic.id).status, 'ready')
  queue.pause(true)
  queue.edit(manual.id, { rect: { x: 0, y: 0, w: 0.5, h: 0.5 } })
  queue.enqueue([manual.id])
  assert.equal(store.get(manual.id).status, 'queued')
})

test('invalid IDs and an incomplete engine cannot partially enqueue a batch', (t) => {
  const { settings, store, queue, add, calls } = setup(t)
  const task = add()
  assert.equal(checkEngine(settings.engineDir), true)
  assert.equal(checkEngine('relative'), false)
  assert.throws(() => queue.enqueue([task.id, 'unknown']))
  assert.equal(store.get(task.id).status, 'ready')
  fs.unlinkSync(path.join(settings.engineDir, engineFiles[0]))
  assert.equal(checkEngine(settings.engineDir), false)
  assert.throws(() => queue.enqueue([task.id]))
  assert.equal(store.get(task.id).status, 'ready')
  assert.equal(calls.length, 0)
})

test('pause holds queued work, resumes once, and allows an active task to finish', async (t) => {
  const { settings, store, queue, add, calls, invoked } = setup(t)
  const first = add()
  const second = add('照片.png', photo)
  const rect = { x: 0.1, y: 0.2, w: 0.4, h: 0.3 }
  queue.edit(first.id, { rect, start: 1.5, clipDuration: 3, strength: 1, sensitivity: 'high' })
  queue.pause(true)
  queue.enqueue([first.id, first.id, second.id])
  assert.deepEqual(
    store.all().map((x) => x.status),
    ['queued', 'queued'],
  )
  assert.equal(calls.length, 0)
  assert.throws(() => queue.edit(second.id, { strength: 0.8 }))
  assert.throws(() => queue.remove(second.id))
  queue.pause(false)
  const active = await invoked(0)
  assert.equal(active.worker, 'mock-worker.py')
  assert.equal(active.engineDir, settings.engineDir)
  assert.equal(path.dirname(active.config), active.job.workspace)
  assert.equal(path.dirname(active.job.workspace), settings.workspaceDir)
  assert.equal(path.dirname(active.job.output), settings.outputDir)
  assert.equal(path.extname(active.job.output), '.mp4')
  assert.deepEqual(active.job.rect, rect)
  assert.deepEqual(
    [
      active.job.id,
      active.job.start,
      active.job.duration,
      active.job.gpuMemory,
      active.job.strength,
      active.job.sensitivity,
    ],
    [first.id, 1.5, 3, 16, 1, 'high'],
  )
  queue.enqueue([first.id, second.id])
  assert.equal(calls.length, 1)
  assert.throws(() => queue.edit(first.id, { rect: null }))
  assert.throws(() => queue.remove(first.id))
  active.report({ progress: 63, fps: 8, eta: 9, stage: '修复中' })
  active.report({ progress: 30, stage: '合成中' })
  const progress = store.get(first.id)
  assert.equal(progress.sourceFps, video.fps)
  assert.deepEqual(
    [progress.status, progress.progress, progress.fps, progress.eta, progress.stage],
    ['running', 63, 8, 9, '合成中'],
  )
  active.report({ progress: 125 })
  assert.equal(store.get(first.id).progress, 99)
  queue.pause(true)
  active.finish()
  await nextTurn()
  assert.equal(queue.active, null)
  assert.equal(store.get(first.id).status, 'done')
  assert.equal(store.get(first.id).progress, 100)
  assert.equal(store.get(second.id).status, 'queued')
  assert.equal(calls.length, 1)
  queue.pause(false)
  const next = await invoked(1)
  assert.equal(next.job.id, second.id)
  assert.equal(path.extname(next.job.output), '.png')
  assert.notEqual(next.job.workspace, active.job.workspace)
  next.finish()
  await nextTurn()
  assert.equal(store.get(second.id).status, 'done')
  assert.equal(active.stops, 0)
})

test('queued and active cancellation skip work, ignore late progress, and permit retry', async (t) => {
  const { store, queue, add, calls, invoked } = setup(t)
  const first = add()
  const second = add('排队.mp4')
  queue.enqueue([first.id, second.id])
  const running = await invoked(0)
  running.report({ progress: 10 })
  queue.cancel(second.id)
  assert.equal(store.get(second.id).status, 'cancelled')
  assert.equal(running.stops, 0)
  queue.cancel(first.id)
  running.report({ progress: 90, stage: 'late event' })
  await nextTurn()
  assert.equal(calls.length, 1)
  assert.equal(running.stops, 1)
  assert.equal(store.get(first.id).status, 'cancelled')
  assert.notEqual(store.get(first.id).progress, 90)
  assert.ok(store.get(first.id).finishedAt)
  queue.pause(true)
  queue.enqueue([first.id])
  assert.equal(store.get(first.id).startedAt, null)
  assert.equal(store.get(first.id).finishedAt, null)
  queue.pause(false)
  const retry = await invoked(1)
  assert.notEqual(retry.job.workspace, running.job.workspace)
  assert.notEqual(retry.job.output, running.job.output)
  retry.finish()
  await nextTurn()
  assert.equal(store.get(first.id).status, 'done')
  queue.remove(second.id)
  assert.equal(store.get(second.id), undefined)
  assert.equal(fs.readFileSync(second.source, 'utf8'), 'original')
})

test('a vanished source skips the worker, shutdown stops active work without launching the next item', async (t) => {
  const { store, queue, add, calls, invoked } = setup(t)
  const gone = add('消失.mp4')
  const active = add('现在.mp4')
  const pending = add('后续.mp4')
  fs.unlinkSync(gone.source)
  queue.enqueue([gone.id, active.id, pending.id])
  const running = await invoked(0)
  assert.equal(store.get(gone.id).status, 'error')
  assert.equal(running.job.id, active.id)
  queue.shutdown()
  await nextTurn()
  assert.equal(running.stops, 1)
  assert.equal(store.get(active.id).status, 'cancelled')
  assert.notEqual(store.get(pending.id).status, 'running')
  assert.equal(calls.length, 1)
  assert.equal(queue.active, null)
})

test('worker failure advances the queue, missing and empty outputs fail, retry keeps prior files', async (t) => {
  const { store, queue, add, invoked } = setup(t)
  const first = add()
  const second = add('继续.mp4')
  queue.enqueue([first.id, second.id])
  const failed = await invoked(0)
  fs.writeFileSync(failed.job.output, 'partial', { flag: 'wx' })
  failed.reject(Error('模拟异常'))
  const next = await invoked(1)
  assert.equal(store.get(first.id).status, 'error')
  assert.match(store.get(first.id).stage, /模拟异常/)
  assert.ok(!store.get(first.id).output)
  assert.equal(next.job.id, second.id)
  next.resolve()
  await nextTurn()
  assert.equal(store.get(second.id).status, 'error')
  queue.enqueue([second.id])
  const empty = await invoked(2)
  empty.finish('')
  await nextTurn()
  assert.equal(store.get(second.id).status, 'error')
  queue.enqueue([first.id])
  const retry = await invoked(3)
  assert.notEqual(retry.job.output, failed.job.output)
  assert.notEqual(retry.job.workspace, failed.job.workspace)
  retry.finish()
  await nextTurn()
  assert.equal(store.get(first.id).status, 'done')
  assert.equal(fs.readFileSync(failed.job.output, 'utf8'), 'partial')
  assert.equal(fs.readFileSync(first.source, 'utf8'), 'original')
})

test('duplicating a finished task keeps edits but never reuses or deletes an output', async (t) => {
  const { store, queue, add, calls, invoked } = setup(t)
  const first = add()
  const edited = queue.edit(first.id, { strength: 0.7, start: 2, rect: { x: 0, y: 0, w: 0.5, h: 0.5 } })
  queue.enqueue([first.id])
  const original = await invoked(0)
  original.finish('first result')
  await nextTurn()
  assert.throws(() => queue.edit(first.id, { strength: 1.2 }))
  queue.enqueue([first.id])
  assert.equal(calls.length, 1)
  const copy = queue.duplicate(first.id)
  assert.notEqual(copy.id, first.id)
  assert.equal(copy.sourceFps, video.fps)
  assert.equal(copy.source, first.source)
  assert.deepEqual(copy.rect, edited.rect)
  assert.equal(copy.strength, 0.7)
  assert.equal(copy.start, 2)
  assert.equal(copy.status, 'ready')
  assert.equal(copy.progress, 0)
  assert.ok(!copy.output)
  queue.edit(copy.id, { rect: null, strength: 1.2 })
  queue.enqueue([copy.id])
  const duplicate = await invoked(1)
  assert.equal(duplicate.job.rect, null)
  assert.notEqual(duplicate.job.output, original.job.output)
  duplicate.finish('second result')
  await nextTurn()
  assert.equal(store.get(copy.id).status, 'done')
  queue.remove(first.id)
  assert.equal(fs.readFileSync(original.job.output, 'utf8'), 'first result')
  assert.equal(fs.readFileSync(duplicate.job.output, 'utf8'), 'second result')
  assert.equal(fs.readFileSync(first.source, 'utf8'), 'original')
})

test('closing right after completion stops any pending pump before SQLite closes', async (t) => {
  const { store, queue, add, invoked } = setup(t)
  const job = add()
  queue.enqueue([job.id])
  const call = await invoked(0)
  const finished = new Promise((resolve) => {
    queue.on('change', () => {
      if (!queue.active) resolve()
    })
  })
  call.finish()
  await finished
  assert.equal(store.get(job.id).status, 'done')
  queue.shutdown()
  store.close()
  await nextTurn()
})

test('invalid clips, rectangles and controls fail atomically, media paths are immutable', (t) => {
  const { store, queue, add } = setup(t)
  const first = add()
  const rect = { x: 0, y: 0, w: 12 / video.width, h: 12 / video.height }
  const edited = queue.edit(first.id, {
    start: 4.5,
    clipDuration: 5.5,
    rect,
    strength: 1.2,
    source: 'not allowed',
    output: 'not allowed',
    status: 'done',
  })
  assert.equal(edited.source, first.source)
  assert.ok(!edited.output)
  assert.equal(edited.status, 'ready')
  assert.deepEqual(edited.rect, rect)
  for (const patch of [
    { start: -1 },
    { start: 5 },
    { start: 10 },
    { clipDuration: 5.8 },
    { clipDuration: -1 },
    { rect: { ...rect, x: -0.1 } },
    { rect: { ...rect, y: 0.99 } },
    { rect: { ...rect, w: 11 / video.width } },
    { rect: { ...rect, h: NaN } },
    { strength: 0.69 },
    { strength: 1.21 },
    { strength: Infinity },
    { strength: '0.9' },
    { sensitivity: 'invalid' },
  ]) {
    assert.throws(() => queue.edit(first.id, patch))
    assert.deepEqual(store.get(first.id), edited)
  }
  assert.deepEqual(parameters(photo, { start: 4, clipDuration: 2, rect: null }), { rect: null })
  assert.equal(queue.edit(first.id, { start: 8, clipDuration: 0 }).start, 8)
})
