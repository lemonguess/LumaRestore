'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { Store } = require('../desktop/store.cjs')

const DAY = 86_400_000
const EMPTY = { deleted: 0, bytes: 0 }

function setup(t) {
  const root = fs.mkdtempSync(path.join(__dirname, '.store-test-'))
  const db = path.join(root, 'data', 'records.sqlite')
  const defaults = {
    outputDir: path.join(root, '输出'),
    workspaceDir: path.join(root, '临时', '任务'),
    engineDir: path.join(root, 'engine'),
    retentionDays: 0,
    strength: 0.9,
    sensitivity: 'normal',
    gpuMemory: 16,
  }
  let store
  t.after(() => {
    store?.close()
    const actual = fs.realpathSync.native(root)
    assert.equal(path.relative(__dirname, path.dirname(actual)), '')
    assert.match(path.basename(actual), /^\.store-test-[A-Za-z0-9]+$/)
    fs.rmSync(actual, { recursive: true, force: true })
  })
  function reopen() {
    store?.close()
    store = new Store(db, defaults)
    return store
  }
  function add(extra = {}) {
    return store.insert({
      id: randomUUID(),
      name: "It's 片段.mp4",
      source: path.join(root, '原片.mp4'),
      status: 'ready',
      progress: 0,
      stage: '',
      kind: 'video',
      ...extra,
    })
  }
  return { root, db, defaults, store: reopen(), reopen, add }
}

test('round-trips nested task data, recovers interrupted tasks and preserves creation order', (t) => {
  const { store, reopen, add } = setup(t)
  const done = add({ status: 'done', createdAt: 30, progress: 100 })
  const first = add({
    status: 'running',
    createdAt: 10,
    progress: 72,
    stage: '处理中',
    rect: { x: 1, y: 5, w: 7, h: 2 },
    previews: ['a', 'b'],
    strength: 0.83,
  })
  const second = add({
    status: 'queued',
    waitReason: 'resources',
    retryAt: Date.now() + 7_000,
    createdAt: 10,
    kind: 'image',
  })
  assert.equal(store.get(second.id).waitReason, 'resources')
  const failed = add({ status: 'error', createdAt: 40, error: 'No input' })
  const cancelled = add({ status: 'cancelled', createdAt: 50 })
  assert.throws(() => add({ id: done.id }))
  assert.equal(store.get("' OR 1=1 --"), undefined)
  const updated = store.update(first.id, { id: done.id, createdAt: 99, updatedAt: 100, strength: 1 })
  assert.deepEqual(updated, { ...first, updatedAt: 100, strength: 1 })
  const next = reopen()
  assert.deepEqual(next.all(), [
    {
      ...updated,
      status: 'ready',
      waitReason: null,
      stage: '上次任务已中断，可重新开始',
      progress: 0,
      eta: null,
      fps: null,
    },
    {
      ...second,
      status: 'ready',
      waitReason: null,
      retryAt: null,
      stage: '上次任务已中断，可重新开始',
      progress: 0,
      eta: null,
      fps: null,
    },
    done,
    failed,
    cancelled,
  ])
  assert.equal(next.remove(done.id), true)
  assert.equal(next.remove(done.id), false)
  assert.equal(next.get(done.id), undefined)
  assert.equal(next.update(done.id, { status: 'done' }), undefined)
  next.close()
  next.close()
})

test('settings persist atomically and only supported retention intervals enable cleanup', (t) => {
  const { defaults, store, reopen } = setup(t)
  assert.deepEqual(store.settings(), { ...defaults, concurrency: 1 })
  for (const retentionDays of [0, 1, 3, 7, 14, 30, 60, 90]) {
    assert.equal(store.configure({ retentionDays }).retentionDays, retentionDays)
  }
  for (const retentionDays of [-1, 2, 8, 91, 1.2, '1', NaN, null, true]) {
    assert.throws(() => store.configure({ retentionDays, strength: 0.1 }))
  }
  assert.throws(() => store.configure({ workspaceDir: '../escape' }))
  assert.throws(() => store.configure({ unexpected: true }))
  assert.deepEqual(reopen().settings(), { ...defaults, concurrency: 1, retentionDays: 90 })
})

test('legacy preferences default to one task and only integer concurrency limits 1–4 persist', (t) => {
  const { db, defaults, store, reopen } = setup(t)
  store.close()
  const legacy = { ...defaults, manual: true, retentionDays: 14 }
  const database = new DatabaseSync(db)
  try {
    database.prepare('UPDATE preferences SET data=? WHERE id=1').run(JSON.stringify(legacy))
  } finally {
    database.close()
  }
  let current = reopen()
  assert.deepEqual(current.settings(), { ...legacy, concurrency: 1 })
  for (const concurrency of [1, 2, 3, 4]) {
    assert.equal(current.configure({ concurrency }).concurrency, concurrency)
    current = reopen()
    assert.deepEqual(current.settings(), { ...legacy, concurrency })
  }
  for (const concurrency of [-1, 0, 1.5, 5, NaN, Infinity, '2', null, undefined, true]) {
    assert.throws(() => current.configure({ concurrency, manual: false }), /任务并发数/)
  }
  assert.deepEqual(reopen().settings(), { ...legacy, concurrency: 4 })
})

test('each run is isolated, survives history removal and respects historical workspace roots', (t) => {
  const { defaults, root, store, add, reopen } = setup(t)
  fs.mkdirSync(defaults.outputDir)
  const job = add({ output: path.join(defaults.outputDir, '成品.mp4') })
  fs.writeFileSync(job.source, 'source')
  fs.writeFileSync(job.output, 'result')
  const one = store.createWorkspace(job.id)
  const two = store.createWorkspace(job.id)
  assert.notEqual(one, two)
  assert.equal(path.dirname(one), defaults.workspaceDir)
  fs.mkdirSync(path.join(one, 'nested'))
  fs.writeFileSync(path.join(one, 'nested', 'test.tmp'), '1234')
  fs.writeFileSync(path.join(two, 'test.tmp'), '567')
  const stranger = path.join(defaults.workspaceDir, 'luma-' + randomUUID())
  fs.mkdirSync(path.join(stranger, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(stranger, 'nested', 'test.tmp'), '1234')
  const marker = '.lumarestore-owner'
  fs.copyFileSync(path.join(one, marker), path.join(stranger, marker))
  assert.deepEqual(store.cleanup(Date.now() + 365 * DAY), EMPTY)
  store.configure({ workspaceDir: path.join(root, 'new'), retentionDays: 3 })
  const three = store.createWorkspace(job.id)
  fs.writeFileSync(path.join(three, 'test.tmp'), '89')
  store.remove(job.id)
  const next = reopen()
  assert.deepEqual(next.cleanup(Date.now() + 2 * DAY), EMPTY)
  assert.deepEqual(next.cleanup(Date.now() + 4 * DAY), { deleted: 3, bytes: 9 })
  assert.deepEqual(next.cleanup(Date.now() + 4 * DAY), EMPTY)
  for (const dir of [one, two, three]) assert.equal(fs.existsSync(dir), false)
  assert.equal(fs.readFileSync(job.source, 'utf8'), 'source')
  assert.equal(fs.readFileSync(job.output, 'utf8'), 'result')
  assert.equal(fs.readFileSync(path.join(stranger, 'nested', 'test.tmp'), 'utf8'), '1234')
})

test('active attempts are not expired, including interrupted or removed jobs', (t) => {
  const { store, add, reopen } = setup(t)
  store.configure({ retentionDays: 1 })
  const run = add({ status: 'running' })
  const wait = add({ status: 'queued' })
  const abandoned = add({ status: 'running' })
  for (const job of [run, wait, abandoned]) store.createWorkspace(job.id)
  store.remove(abandoned.id)
  assert.deepEqual(store.cleanup(Date.now() + 20 * DAY), EMPTY)
  store.update(run.id, { status: 'done' })
  assert.deepEqual(store.cleanup(Date.now() + 2 * DAY), { deleted: 1, bytes: 0 })
  const next = reopen()
  assert.equal(next.get(wait.id).status, 'ready')
  assert.deepEqual(next.cleanup(), EMPTY)
  assert.deepEqual(next.cleanup(Date.now() + 2 * DAY), { deleted: 2, bytes: 0 })
})

test('previously registered sources and results pin their folders even after jobs disappear', (t) => {
  const { store, reopen, add } = setup(t)
  store.configure({ retentionDays: 1 })
  const owner = add()
  const source = path.join(store.createWorkspace(owner.id), 'import.mp4')
  const output = path.join(store.createWorkspace(owner.id), 'image.png')
  fs.writeFileSync(source, 'original')
  const guest = add({ source })
  store.update(owner.id, { output })
  fs.writeFileSync(output, 'result')
  store.update(owner.id, { output: null })
  store.remove(guest.id)
  store.remove(owner.id)
  assert.deepEqual(reopen().cleanup(Date.now() + 2 * DAY), EMPTY)
  assert.equal(fs.readFileSync(source, 'utf8'), 'original')
  assert.equal(fs.readFileSync(output, 'utf8'), 'result')
})

test('marker tampering and directory replacement both veto cleanup', (t) => {
  const { store, add } = setup(t)
  const job = add()
  store.configure({ retentionDays: 1 })
  const missing = store.createWorkspace(job.id)
  const changed = store.createWorkspace(job.id)
  const copied = store.createWorkspace(job.id)
  const marker = fs.readdirSync(missing)[0]
  fs.unlinkSync(path.join(missing, marker))
  fs.writeFileSync(path.join(changed, marker), 'a'.repeat(64))
  fs.renameSync(copied, copied + '.old')
  fs.mkdirSync(copied)
  fs.copyFileSync(path.join(copied + '.old', marker), path.join(copied, marker))
  assert.deepEqual(store.cleanup(Date.now() + 10 * DAY), EMPTY)
  for (const dir of [missing, changed, copied, copied + '.old']) assert.ok(fs.existsSync(dir))
})

test('switching the output folder preserves exports that have no associated job yet', (t) => {
  const { store, defaults, add } = setup(t)
  const dir = store.createWorkspace(add().id)
  const outputDir = path.join(dir, 'picked-by-user')
  store.configure({ retentionDays: 1, outputDir })
  fs.mkdirSync(outputDir)
  const file = path.join(outputDir, 'unregistered.mp4')
  fs.writeFileSync(file, 'result')
  store.configure({ outputDir: defaults.outputDir })
  assert.deepEqual(store.cleanup(Date.now() + 2 * DAY), EMPTY)
  assert.equal(fs.readFileSync(file, 'utf8'), 'result')
})

test('never use nested workspaces or unregistered job paths', (t) => {
  const { store, add } = setup(t)
  assert.throws(() => store.createWorkspace('../outside'))
  const job = add()
  const dir = store.createWorkspace(job.id)
  store.configure({ workspaceDir: path.join(dir, 'subfolder') })
  assert.throws(() => store.createWorkspace(job.id))
  assert.equal(fs.existsSync(path.join(dir, 'subfolder')), false)
})

test('junctions in the root or in a workspace prevent traversal', (t) => {
  const { store, add, root } = setup(t)
  store.configure({ retentionDays: 1 })
  const job = add()
  const dir = store.createWorkspace(job.id)
  const other = path.join(root, 'other')
  fs.mkdirSync(other)
  fs.writeFileSync(path.join(other, 'kept'), 'test')
  fs.writeFileSync(path.join(dir, 'before.tmp'), 'stay')
  const linked = path.join(dir, 'link')
  try {
    fs.symlinkSync(other, linked, 'junction')
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('This host prohibits junction creation')
    throw error
  }
  assert.deepEqual(store.cleanup(Date.now() + 2 * DAY), EMPTY)
  assert.equal(fs.readFileSync(path.join(other, 'kept'), 'utf8'), 'test')
  assert.equal(fs.readFileSync(path.join(dir, 'before.tmp'), 'utf8'), 'stay')
  const alias = path.join(root, 'alias')
  fs.symlinkSync(other, alias, 'junction')
  store.configure({ workspaceDir: path.join(alias, 'subfolder') })
  assert.throws(() => store.createWorkspace(job.id))
  assert.equal(fs.existsSync(path.join(other, 'subfolder')), false)
})
