'use strict'

// Run with Electron after building. LUMA_SMOKE_APP_DIR may point to a packaged
// resources/app. Set LUMA_TEST_VIDEO to a playable local clip to test playback.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { app } = require('electron')

const root = path.resolve(__dirname, '..')
const appDir = path.resolve(process.env.LUMA_SMOKE_APP_DIR || root)
const local = path.join(root, '.local')
fs.mkdirSync(local, { recursive: true })
const home = fs.mkdtempSync(path.join(local, 'smoke-'))
const videos = path.join(home, 'Videos')
fs.mkdirSync(videos)
app.setPath('userData', home)
app.setPath('sessionData', home)
app.setPath('videos', videos)
// The test runner uses developer Electron even when it loads release/resources/app.
// Keep the installed executable's relative engine discovery out of this fixture.
if (process.env.LUMA_SMOKE_APP_DIR && !process.env.LUMA_ENGINE_DIR) {
  const engine = path.resolve(root, '../LTX-Repair/kukkiri')
  if (fs.existsSync(path.join(engine, 'ffmpeg', 'ffprobe.exe'))) process.env.LUMA_ENGINE_DIR = engine
}
// Let the test outcome determine the process exit code after the window closes.
app.on('window-all-closed', () => {})
// The scheme must be registered by the real main module before app readiness.
const { openStudio } = require(path.join(appDir, 'desktop', 'main.cjs'))

// Resource snapshots are in GiB. Start with enough headroom for the existing UI tests.
const pressure = {
  ram: { free: 4.6, total: 31.87 },
  commit: { free: 2.1, total: 81.9 },
  gpu: { free: 1.4, total: 23.9, name: 'Test GPU' },
  limits: { ram: 6, commit: 6, autoVideo: 8, other: 5.4, upscale: 3 },
}
const available = {
  ...pressure,
  ram: { ...pressure.ram, free: 14 },
  commit: { ...pressure.commit, free: 14 },
  gpu: { ...pressure.gpu, free: 14 },
}
let fixture = available

async function check({ win, store, queue, importFiles }) {
  const page = win.webContents
  page.setBackgroundThrottling(false)
  let attempts = 0
  queue.run = async () => {
    attempts++
    throw Error('Smoke tests may not invoke inference')
  }
  assert.equal(win.isVisible(), false)
  assert.equal(store.all().length, 0)
  assert.equal(app.getPath('userData'), home)
  assert.equal(app.getPath('videos'), videos)
  assert.equal(path.relative(videos, store.settings().outputDir), path.join('LumaRestore', 'Output'))

  const execute = (fn, ...args) =>
    page.executeJavaScript('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')', true)
  async function until(label, match, ...args) {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      if (await execute(match, ...args)) return
      await delay(70)
    }
    const diagnostic = await execute(() => ({
      url: location.href,
      notice: document.querySelector('.err, .toast, .lost, .loading')?.textContent,
      selected: document.querySelector('.row.selected .file')?.textContent,
      status: document.querySelector('.row.selected .status')?.textContent,
      selections: document.querySelectorAll('.frame .rect').length,
      posterWidth: document.querySelector('.frame > img.first-frame')?.naturalWidth,
      video: document.querySelector('video')?.error?.message,
      readyState: document.querySelector('video')?.readyState,
    }))
    throw Error('Timeout waiting for ' + label + ': ' + JSON.stringify(diagnostic))
  }
  async function click(scope, text) {
    const clicked = await execute(
      (scope, text) => {
        const buttons = [...document.querySelectorAll(scope + ' button')]
        const item = buttons.find(
          (b) =>
            !b.disabled &&
            b.getClientRects().length &&
            (b.title === text || b.textContent.trim().startsWith(text)),
        )
        item?.click()
        return Boolean(item)
      },
      scope,
      text,
    )
    assert.ok(clicked, 'Missing or disabled button ' + scope + ' / ' + text)
  }
  async function change(selector, value) {
    await execute(
      (selector, value) => {
        const el = document.querySelector(selector)
        const input = el instanceof HTMLInputElement
        const proto = input ? HTMLInputElement.prototype : HTMLSelectElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(value))
        el.dispatchEvent(new Event(input ? 'input' : 'change', { bubbles: true }))
      },
      selector,
      value,
    )
    await until(
      'new value for ' + selector,
      (s, v) => document.querySelector(s)?.value === String(v),
      selector,
      value,
    )
  }
  async function snapshot(name) {
    await execute(async () => {
      await document.fonts.ready
      await Promise.race([
        new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
        new Promise((done) => setTimeout(done, 350)),
      ])
    })
    // A hidden window may still be displaying the last surface before a layout change.
    await page.capturePage(undefined, { stayHidden: true, stayAwake: true })
    page.invalidate()
    await delay(420)
    const shot = await page.capturePage(undefined, { stayHidden: true, stayAwake: true })
    assert.ok(!shot.isEmpty(), 'Empty ' + name + ' screenshot')
    const file = path.join(local, name + '.png')
    fs.writeFileSync(file, shot.toPNG())
    fs.writeFileSync(path.join(local, name + '.jpg'), shot.resize({ width: 1380 }).toJPEG(94))
    console.log('Captured', file)
  }
  async function importAndSelect(file, kind) {
    const result = await importFiles([file])
    assert.deepEqual(result.rejected, [])
    assert.equal(result.ids.length, 1)
    const job = store.get(result.ids[0])
    assert.equal(job.kind, kind)
    assert.equal(job.strength, 1)
    assert.equal(job.sensitivity, 'high')
    const thumb = '.row img[src*="/media/' + job.id + '/thumb"]'
    await until('new row', (selector) => !!document.querySelector(selector), thumb)
    await execute((selector) => document.querySelector(selector).closest('.row').click(), thumb)
    await until(
      'selected row and source',
      (selector, id) =>
        document.querySelector(selector)?.closest('.row')?.classList.contains('selected') &&
        !!document.querySelector('.frame > [src*="/media/' + id + '/source"]'),
      thumb,
      job.id,
    )
    return job
  }

  await until('built-in comparison', () => {
    const img = document.querySelector('.frame > img')
    const demo = document.querySelector('canvas.mosaic-demo')
    return !!(
      document.querySelector('.sampletag') &&
      document.querySelector('.split') &&
      img?.complete &&
      img.naturalWidth &&
      demo?.getContext('2d')?.getImageData(30, 30, 1, 1).data[3]
    )
  })
  // Do not publish hardware information in the documentation screenshot.
  const privacy = await page.insertCSS('.gpu {display:none!important}')
  await snapshot('home')
  await page.removeInsertedCSS(privacy)
  if (process.env.LUMA_ARTWORK === '1') {
    const icon = await execute(async () => {
      const svg = document.querySelector('.brandmark').cloneNode(true)
      svg.setAttribute('width', '256')
      svg.setAttribute('height', '256')
      const image = new Image()
      image.src =
        'data:image/svg+xml;charset=utf-8,' +
        encodeURIComponent(new XMLSerializer().serializeToString(svg))
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 256
      canvas.getContext('2d').drawImage(image, 0, 0)
      return canvas.toDataURL().split(',')[1]
    })
    const png = Buffer.from(icon, 'base64')
    const header = Buffer.from([0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0])
    header.writeUInt32LE(png.length, 14)
    fs.writeFileSync(path.join(local, 'icon.png'), png)
    fs.writeFileSync(path.join(local, 'icon.ico'), Buffer.concat([header, png]))
  }
  await click('.sidebottom', '偏好设置')
  await until('preferences', () => !!document.querySelector('[role="dialog"] .defaults'))
  const concurrency = '.modal select[aria-label="任务并发数"]'
  assert.equal(store.settings().concurrency, 1)
  assert.equal(await execute((s) => document.querySelector(s)?.value, concurrency), '1')
  assert.equal(store.settings().defaultMode, 'repair')
  await change('.modal select[aria-label="新任务处理模式"]', 'upscale')
  await change(concurrency, 2)
  await change('.modal select[aria-label="保留时间"]', 7)
  await change('.modal input[aria-label="修复强度"]', 1)
  await click('.modal .sens', '高')
  await change('.modal .memory select', 12)
  await until(
    'updated settings',
    () => document.querySelector('.modal .sens .on')?.textContent === '高',
  )
  await snapshot('settings')
  await click('.modal footer', '保存设置')
  await until('persisted defaults', async () => {
    const { settings } = await window.studio.state()
    return (
      !document.querySelector('.modal') &&
      settings.defaultMode === 'upscale' &&
      settings.concurrency === 2 &&
      settings.strength === 1 &&
      settings.sensitivity === 'high' &&
      settings.retentionDays === 7 &&
      settings.gpuMemory === 12
    )
  })
  await execute(() => document.querySelector('.toast')?.click())
  await until(
    'empty workspace uses the saved default',
    () => !!document.querySelector('.mode-picker [data-mode="upscale"][aria-pressed="true"]'),
  )
  await click('.mode-picker', '局部修复')
  await until(
    'changing the default from the empty workspace',
    async () =>
      (await window.studio.state()).settings.defaultMode === 'repair' &&
      !!document.querySelector('.mode-picker [data-mode="repair"][aria-pressed="true"]'),
  )
  const sample = path.join(root, 'public', 'alpine.png')
  const photo = await importAndSelect(
    fs.existsSync(sample) ? sample : path.join(appDir, 'dist', 'alpine.png'),
    'image',
  )
  await until('imported photo', () => {
    const img = document.querySelector('.frame > img')
    return img?.complete && img.naturalWidth > 0 && img.clientWidth > 100
  })
  await click('.mode', '手动画框')
  await until('draw mode', () => document.querySelector('.frame')?.style.cursor === 'crosshair')

  // Synthetic DOM PointerEvents cannot acquire pointer capture. Send real Chromium
  // input to this hidden test window only. No external debugging port is opened.
  async function drawRegion({ x, y, w, h }) {
    const frame = await execute(() => {
      const { x, y, width, height } = document.querySelector('.frame').getBoundingClientRect()
      return { x, y, width, height }
    })
    const drag = (type, fraction) =>
      page.debugger.sendCommand('Input.dispatchMouseEvent', {
        type,
        x: Math.round(frame.x + frame.width * (x + w * fraction)),
        y: Math.round(frame.y + frame.height * (y + h * fraction)),
        button: 'left',
        buttons: type === 'mouseReleased' ? 0 : 1,
        clickCount: 1,
      })
    page.debugger.attach('1.3')
    try {
      await drag('mousePressed', 0)
      for (let step = 1; step <= 8; step++) {
        await drag('mouseMoved', step / 8)
        await delay(25)
      }
      await until('live selection', () => document.querySelector('.frame .rect')?.clientWidth > 50)
      await drag('mouseReleased', 1)
    } finally {
      if (page.debugger.isAttached()) page.debugger.detach()
    }
  }
  async function savedRegions(count) {
    await until(
      count + ' saved regions in the viewer and the database',
      async (id, count) => {
        const { jobs } = await window.studio.state()
        const job = jobs.find((j) => j.id === id)
        return (
          job?.rects?.length === count && document.querySelectorAll('.frame .rect').length === count
        )
      },
      photo.id,
      count,
    )
    const { rect, rects } = store.get(photo.id)
    assert.ok(Array.isArray(rects))
    assert.deepEqual(rect, rects[0] ?? null)
    return rects
  }
  const regions = [
    { x: 0.32, y: 0.28, w: 0.36, h: 0.38 },
    { x: 0.08, y: 0.58, w: 0.17, h: 0.21 },
  ]
  await drawRegion(regions[0])
  const one = await savedRegions(1)
  await drawRegion(regions[1])
  const both = await savedRegions(2)
  for (const [index, expected] of regions.entries()) {
    for (const [key, value] of Object.entries(expected)) {
      assert.ok(Math.abs(both[index][key] - value) < 0.025, 'Unexpected region ' + JSON.stringify(both))
    }
  }
  await click('.region-tools', '撤销')
  assert.deepEqual(await savedRegions(1), one)
  await click('.region-tools', '重做')
  assert.deepEqual(await savedRegions(2), both)
  await click('.region-tools', '清空选区')
  assert.deepEqual(await savedRegions(0), [])
  await click('.region-tools', '撤销')
  assert.deepEqual(await savedRegions(2), both)
  // Verify a drag inside a box moves only that box, and keyboard undo and
  // delete act on the focused preview without touching other tasks.
  await drawRegion({ x: 0.16, y: 0.68, w: 0.05, h: -0.04 })
  const moved = await savedRegions(2)
  assert.deepEqual(moved[0], both[0])
  assert.ok(Math.abs(moved[1].x - both[1].x - 0.05) < 0.01)
  const key = async (key, ctrlKey = false, shiftKey = false) =>
    execute(
      (key, ctrlKey, shiftKey) => {
        const el = document.querySelector('.region-layer')
        el.focus()
        el.dispatchEvent(
          new KeyboardEvent('keydown', { key, ctrlKey, shiftKey, bubbles: true, cancelable: true }),
        )
      },
      key,
      ctrlKey,
      shiftKey,
    )
  await key('z', true)
  assert.deepEqual(await savedRegions(2), both)
  await key('z', true, true)
  assert.deepEqual(await savedRegions(2), moved)
  await key('Delete')
  assert.deepEqual(await savedRegions(1), one)
  await key('z', true)
  assert.deepEqual(await savedRegions(2), moved)
  await key('z', true)
  assert.deepEqual(await savedRegions(2), both)
  await until('manual submit enabled', () => !!document.querySelector('.run:enabled'))
  await snapshot('selection')

  if (await execute(async () => (await window.studio.state()).upscaleReady)) {
    await click('.mode-picker', '超分放大')
    await until(
      'upscale hides repair selections and shows the doubled output dimensions',
      async (id) => {
        const { jobs } = await window.studio.state()
        const job = jobs.find((j) => j.id === id)
        const size = document.querySelector('.upscale-panel .upscale-size')
        const dimensions = size?.innerText.replaceAll(',', '').match(/\d+/g)?.map(Number)
        return (
          job?.mode === 'upscale' &&
          !!document.querySelector('.mode-picker [data-mode="upscale"][aria-pressed="true"]') &&
          document.querySelector('.run:enabled')?.textContent.trim() === '开始超分' &&
          !document.querySelector('.frame .rect') &&
          size?.getClientRects().length > 0 &&
          dimensions?.includes(job.width * 2) &&
          dimensions.includes(job.height * 2)
        )
      },
      photo.id,
    )
    await snapshot('upscale')
    await click('.mode-picker', '局部修复')
    await until(
      'switch back to local repair',
      async (id) => {
        const { jobs } = await window.studio.state()
        return jobs.find((j) => j.id === id)?.mode === 'repair'
      },
      photo.id,
    )
    assert.deepEqual(await savedRegions(2), both)
    assert.equal(attempts, 0)
  }

  async function refreshResources(next) {
    await until(
      'resource refresh button',
      () => !!document.querySelector('.gpu button[title="刷新资源"]:enabled'),
    )
    fixture = next
    await click('.gpu', '刷新资源')
  }
  const lowValuesVisible = () =>
    ['.gpu', '.resource-warning'].every((selector) => {
      const node = document.querySelector(selector)
      return (
        node?.getClientRects().length && ['4.6', '2.1', '1.4'].every((v) => node.innerText.includes(v))
      )
    })
  await refreshResources(pressure)
  await until('matching free RAM, commit and GPU memory in both panels', lowValuesVisible)
  await click('.insfoot', '加入队列')
  await until(
    'resource-constrained task stays queued without launching a worker',
    async (id) => {
      const { jobs } = await window.studio.state()
      const job = jobs.find((j) => j.id === id)
      return (
        job?.status === 'queued' &&
        job.waitReason === 'resources' &&
        document.querySelector('.row.selected .status')?.textContent.includes('等待资源')
      )
    },
    photo.id,
  )
  assert.equal(attempts, 0)
  assert.equal(queue.running.size, 0)
  assert.ok(!store.all().some((job) => job.status === 'running'))
  await click('.insfoot', '取消任务')
  await until(
    'cancel waiting task',
    async (id) => {
      const { jobs } = await window.studio.state()
      const job = jobs.find((j) => j.id === id)
      return ['cancelled', 'ready'].includes(job?.status) && !job.waitReason
    },
    photo.id,
  )
  assert.equal(attempts, 0)
  if (store.get(photo.id).status === 'cancelled') {
    store.update(photo.id, { status: 'ready', stage: '待处理', finishedAt: null })
    queue.notify()
  }
  await until('cancelled task again reports live resource readings', lowValuesVisible)
  store.update(photo.id, {
    status: 'error',
    stage: '系统空闲内存或可提交内存只剩 2.9 GB，请在其他任务释放内存后重试。',
    finishedAt: Date.now(),
  })
  queue.notify()
  await until(
    'historical error in the selected row',
    () => !!document.querySelector('.row.selected .error'),
  )
  assert.ok(await execute(lowValuesVisible), 'A stale error replaced the current resource readings')
  assert.doesNotMatch(await execute(() => document.querySelector('.insfoot').innerText), /2\.9/)
  assert.doesNotMatch(await execute(() => document.querySelector('.gpu').innerText), /就绪/)
  await snapshot('resources')
  await refreshResources(available)
  await until('released memory clears the live warning', () => {
    const text = document.querySelector('.gpu')?.innerText || ''
    return (
      !document.querySelector('.resource-warning') && (text.match(/\b14(?:\.0)?\b/g) || []).length >= 3
    )
  })
  store.update(photo.id, { status: 'ready', stage: '待处理', finishedAt: null })
  queue.notify()
  await until('restored selected task', () => !!document.querySelector('.row.selected .ready'))

  async function expectPoster(container, visible) {
    await until(
      container + ' first frame ' + (visible ? 'visible' : 'hidden'),
      (container, visible) => {
        const img = document.querySelector(container + ' > img.first-frame')
        const shown =
          img?.getClientRects().length > 0 &&
          getComputedStyle(img).visibility !== 'hidden' &&
          getComputedStyle(img).opacity !== '0'
        if (!visible) return !shown
        if (!shown || !img.complete || !img.naturalWidth) return false
        const url = new URL(img.src)
        return (
          url.pathname.endsWith('/poster') &&
          (container !== '.overlay' || url.searchParams.get('view') === 'output')
        )
      },
      container,
      visible,
    )
  }
  if (process.env.LUMA_TEST_VIDEO) {
    const movie = await importAndSelect(path.resolve(process.env.LUMA_TEST_VIDEO), 'video')
    assert.notEqual(movie.preview, 'still', 'Use a playable test video to verify play and seek')
    await expectPoster('.frame', true)
    await click('.playbar', '播放')
    await until('video time advancing', () => {
      const el = document.querySelector('.frame > video')
      return (
        el?.readyState >= 2 &&
        el.videoWidth > 0 &&
        el.duration > 0 &&
        !el.paused &&
        el.currentTime > 0.03 &&
        !!document.querySelector('.playbar [title="暂停"]')
      )
    })
    await expectPoster('.frame', false)
    await click('.playbar', '暂停')
    await until('paused video', () => document.querySelector('.frame > video')?.paused)
    const target = Math.round(movie.duration * 55) / 100
    await change('.playbar input[aria-label="视频进度"]', target)
    await until(
      'seek completed',
      (t) => {
        const el = document.querySelector('.frame > video')
        return el.paused && !el.seeking && el.readyState >= 2 && Math.abs(el.currentTime - t) < 0.08
      },
      target,
    )
    await until('video fits the viewer', () => {
      const el = document.querySelector('.frame > video')
      return el.clientWidth > 100 && el.clientHeight > 100 && !document.querySelector('.lost')
    })
    await expectPoster('.frame', false)
    await snapshot('video')
    await change('.playbar input[aria-label="视频进度"]', 0)
    await expectPoster('.frame', true)
  } else {
    console.log('Skipped video playback and video.png. Set LUMA_TEST_VIDEO for this check.')
  }
  assert.equal(attempts, 0)
  assert.ok(store.all().every((job) => job.status === 'ready' && !job.output))
  // Isolated passthrough fixture for rendering progress and the two-player comparison.
  // No GPU worker or original-file writes are permitted in the interactive test.
  const gate = Promise.withResolvers()
  queue.run = async (_engine, _worker, config, report) => {
    const job = JSON.parse(fs.readFileSync(config, 'utf8'))
    assert.equal(path.dirname(job.output), path.join(videos, 'LumaRestore', 'Output'))
    report({ progress: 37, stage: '验收测试', fps: 4.5, eta: 12 })
    await gate.promise
    fs.copyFileSync(job.source, job.output, fs.constants.COPYFILE_EXCL)
  }
  await click('.insfoot', '开始修复')
  await until(
    'progress in the inspector and list',
    () =>
      document.querySelector('.live')?.textContent.includes('37%') &&
      document.querySelector('.row.selected .progressText')?.textContent.includes('37%'),
  )
  gate.resolve()
  await until('completed comparison', () => {
    const after = document.querySelector('.overlay > img')
    return (
      !!document.querySelector('.row.selected .done') &&
      !!document.querySelector('.split') &&
      after?.complete &&
      after.naturalWidth > 0
    )
  })
  if (process.env.LUMA_TEST_VIDEO) await expectPoster('.overlay', true)
  await click('.viewerbar', '结果')
  await until('after-only view', () => !document.querySelector('.split'))
  await click('.viewerbar', '对比')
  await until('split view', () => !!document.querySelector('.split'))
  assert.equal(store.all().filter((job) => job.status === 'done').length, 1)
  assert.equal(win.isVisible(), false)
}

async function main() {
  await app.whenReady()
  const studio = await openStudio({ hidden: true, home, readResources: async () => fixture })
  try {
    await check(studio)
  } finally {
    if (!studio.win.isDestroyed()) studio.win.destroy()
  }
}

const watchdog = setTimeout(() => {
  console.error('Electron smoke timed out')
  app.exit(1)
}, 120000)
main()
  .then(() => {
    clearTimeout(watchdog)
    console.log('LumaRestore smoke passed')
    app.exit(0)
  })
  .catch((error) => {
    clearTimeout(watchdog)
    console.error(error)
    app.exit(1)
  })
