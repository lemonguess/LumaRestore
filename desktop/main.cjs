'use strict'
const { app, BrowserWindow, dialog, ipcMain, protocol, session, shell, Menu } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { Store } = require('./store.cjs')
const { Media } = require('./media.cjs')
const { Queue, checkEngine } = require('./queue.cjs')

const root = path.resolve(__dirname, '..')
const origin = 'luma://studio/'
const extensions = [
  'png',
  'jpg',
  'jpeg',
  'webp',
  'bmp',
  'tif',
  'tiff',
  'mp4',
  'm4v',
  'mov',
  'mkv',
  'avi',
  'webm',
  'ts',
  'm2ts',
  'flv',
  'wmv',
  'mpg',
  'mpeg',
]
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
}
protocol.registerSchemesAsPrivileged([
  { scheme: 'luma', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
])
app.setName('LumaRestore')
app.setAppUserModelId('studio.lumarestore.desktop')

function engineLocation() {
  const base = app.isPackaged ? path.dirname(process.execPath) : root
  const options = [
    process.env.LUMA_ENGINE_DIR,
    path.join(base, 'kukkiri'),
    path.join(base, '../kukkiri'),
    path.join(base, '../LTX-Repair/kukkiri'),
    path.join(base, '../../LTX-Repair/kukkiri'),
    path.join(base, '../../../LTX-Repair/kukkiri'),
    path.join(app.getPath('home'), 'AppData/Local/Programs/kukkiri'),
  ]
  return options.find(checkEngine) || options[1]
}
// Only the trusted local runtime can supply the same counters used by the worker.
function probeResources(engineDir) {
  if (!checkEngine(engineDir)) return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile(
      path.join(engineDir, 'python.exe'),
      ['-I', '-S', '-B', path.join(root, 'engine', 'luma_resources.py')],
      {
        cwd: engineDir,
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 16384,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error) return resolve(null)
        try {
          const data = JSON.parse(stdout)
          for (const key of ['gpu', 'ram', 'commit']) {
            const counter = data[key]
            if (
              !counter ||
              !Number.isFinite(counter.free) ||
              !Number.isFinite(counter.total) ||
              counter.total <= 0 ||
              counter.free < 0
            )
              data[key] = null
          }
          if (
            !['ram', 'commit', 'autoVideo', 'other'].every(
              (k) => Number.isFinite(data.limits?.[k]) && data.limits[k] > 0,
            )
          )
            return resolve(null)
          resolve(data)
        } catch {
          resolve(null)
        }
      },
    )
  })
}
function serve(store, media) {
  protocol.handle('luma', async (request) => {
    const u = new URL(request.url)
    if (u.host !== 'studio' || !['GET', 'HEAD'].includes(request.method))
      return new Response(null, { status: 403 })
    const match = /^\/media\/([0-9a-f-]{36})\/(thumb|source|output)$/.exec(u.pathname)
    if (match) {
      const job = store.get(match[1])
      if (!job) return new Response(null, { status: 404 })
      return media.response(request, job, match[2], store.settings().engineDir)
    }
    const file = u.pathname === '/' ? 'index.html' : u.pathname.slice(1)
    if (!/^(?:index\.html|alpine\.png|assets\/[\w.-]+\.(js|css|svg|png))$/.test(file))
      return new Response(null, { status: 404 })
    try {
      const buffer = await fs.promises.readFile(path.join(root, 'dist', file))
      return new Response(buffer, {
        headers: { 'Content-Type': types[path.extname(file)], 'X-Content-Type-Options': 'nosniff' },
      })
    } catch {
      return new Response(null, { status: 404 })
    }
  })
}
async function openStudio({
  hidden = false,
  home = app.getPath('userData'),
  readResources = probeResources,
} = {}) {
  fs.mkdirSync(home, { recursive: true })
  const base = path.join(app.getPath('videos'), 'LumaRestore')
  const store = new Store(path.join(home, 'studio.sqlite'), {
    engineDir: engineLocation(),
    outputDir: path.join(base, 'Output'),
    workspaceDir: path.join(base, 'Workspace'),
    retentionDays: 0,
    manual: false,
    strength: 0.9,
    sensitivity: 'normal',
    gpuMemory: 16,
  })
  const media = new Media(path.join(home, 'previews'))
  // Clear only owned proxies of the previous session before opening any previews.
  await media.clearCache().catch((error) => console.warn('Preview cleanup skipped:', error.message))
  const queue = new Queue(store, path.join(root, 'engine', 'worker.py'))
  session.defaultSession.setPermissionRequestHandler((_, __, reply) => reply(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  serve(store, media)
  Menu.setApplicationMenu(null)
  const win = new BrowserWindow({
    width: 1380,
    height: 916,
    minWidth: 1050,
    minHeight: 708,
    show: false,
    backgroundColor: '#f2f4fa',
    icon: path.join(root, 'dist', 'icon.png'),
    frame: false,
    title: 'LumaRestore',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())
  const snapshot = () => {
    const settings = store.settings()
    return {
      jobs: store.all(),
      settings,
      paused: queue.paused,
      engineReady: checkEngine(settings.engineDir),
    }
  }
  let publishTimer
  function publish() {
    if (!publishTimer)
      publishTimer = setTimeout(() => {
        publishTimer = null
        if (!win.isDestroyed()) win.webContents.send('studio:changed', snapshot())
      }, 85)
  }
  queue.on('change', publish)
  const channel = (name, callback) =>
    ipcMain.handle('studio:' + name, (e, ...args) => {
      if (
        win.isDestroyed() ||
        e.sender !== win.webContents ||
        e.senderFrame !== win.webContents.mainFrame ||
        e.senderFrame.url !== origin
      )
        throw Error('无法验证窗口')
      return callback(...args)
    })
  async function importFiles(paths) {
    const { engineDir } = store.settings()
    if (!fs.existsSync(path.join(engineDir, 'ffmpeg', 'ffprobe.exe')))
      throw Error('请先在设置中选择 Kukkiri 引擎目录')
    if (!Array.isArray(paths) || paths.length > 500) throw Error('一次最多导入 500 个文件')
    const rejected = [],
      ids = []
    for (const file of new Set(paths)) {
      if (
        typeof file !== 'string' ||
        !path.isAbsolute(file) ||
        !extensions.includes(path.extname(file).toLowerCase().slice(1))
      ) {
        rejected.push('不支持的文件类型')
        continue
      }
      try {
        const info = await media.inspect(file, engineDir)
        if (queue.stopping) break
        ids.push(queue.add(file, info).id)
      } catch (error) {
        rejected.push(path.basename(file) + ' · ' + error.message)
      }
    }
    return { rejected, ids }
  }
  channel('state', snapshot)
  let pendingProbe = null
  channel('resources', () => {
    const { engineDir } = store.settings()
    if (pendingProbe?.engineDir === engineDir) return pendingProbe.result
    const result = readResources(engineDir).finally(() => {
      if (pendingProbe?.result === result) pendingProbe = null
    })
    pendingProbe = { engineDir, result }
    return result
  })
  channel('import', importFiles)
  channel('pick', async () => {
    const { filePaths } = await dialog.showOpenDialog(win, {
      title: '导入照片和影片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '照片和影片', extensions }],
    })
    return filePaths.length ? importFiles(filePaths) : { ids: [], rejected: [] }
  })
  const dirKeys = ['engineDir', 'outputDir', 'workspaceDir']
  const allowed = new Map(dirKeys.map((key) => [key, new Set([store.settings()[key]])]))
  channel('folder', async (key) => {
    if (!dirKeys.includes(key)) throw Error('未知目录')
    const { filePaths } = await dialog.showOpenDialog(win, {
      title: key === 'engineDir' ? '选择可信的 Kukkiri 安装目录（会执行其中的 Python）' : '选择文件夹',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: store.settings()[key],
    })
    const dir = filePaths[0]
    if (!dir) return null
    if (key === 'engineDir' && !checkEngine(dir))
      throw Error('该文件夹没有完整的 Kukkiri 运行环境和 Kiyo-LTX v1.2 权重')
    allowed.get(key).add(dir)
    return dir
  })
  channel('settings', (settings) => {
    if (queue.active || store.all().some((j) => j.status === 'queued'))
      throw Error('请先等待队列结束或取消任务，再更改设置')
    if (
      ![8, 12, 16, 20, 24].includes(settings.gpuMemory) ||
      !(settings.strength >= 0.7 && settings.strength <= 1.2)
    )
      throw Error('参数无效')
    for (const key of dirKeys)
      if (!allowed.get(key).has(settings[key])) throw Error('请通过文件夹选择器设置目录')
    if (path.relative(settings.outputDir, settings.workspaceDir) === '')
      throw Error('请选择不同的输出文件夹和工作区')
    for (const key of ['outputDir', 'workspaceDir']) {
      fs.mkdirSync(settings[key], { recursive: true })
      fs.accessSync(settings[key], fs.constants.W_OK)
    }
    const next = store.configure(settings)
    publish()
    return next
  })
  channel('edit', (id, patch) => queue.edit(id, patch))
  channel('queue', (ids) => queue.enqueue(ids))
  channel('pause', (value) => queue.pause(value))
  channel('cancel', (id) => queue.cancel(id))
  channel('remove', (id) => queue.remove(id))
  channel('duplicate', (id) => queue.duplicate(id))
  channel('cleanup', () => store.cleanup())
  channel('reveal', async (id) => {
    if (id) {
      const j = queue.require(id)
      const p = j.output || j.source
      if (!fs.existsSync(p)) throw Error('找不到文件，可能已被移动')
      shell.showItemInFolder(p)
    } else {
      const p = store.settings().outputDir
      fs.mkdirSync(p, { recursive: true })
      const error = await shell.openPath(p)
      if (error) throw Error(error)
    }
  })
  channel('window', (act) => {
    if (act === 'minimize') win.minimize()
    if (act === 'toggle') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    }
    if (act === 'close') win.close()
  })
  function sweep() {
    try {
      store.cleanup()
    } catch (e) {
      console.warn('Workspace cleanup skipped:', e.message)
    }
  }
  sweep()
  const timer = setInterval(sweep, 3600000)
  win.on('close', (event) => {
    if (queue.active && !queue.stopping) {
      event.preventDefault()
      const action = dialog.showMessageBoxSync(win, {
        type: 'question',
        message: '停止本次修复并退出？',
        detail: '队列中的素材会保留，重新打开后可再次开始。',
        buttons: ['继续处理', '停止并退出'],
        cancelId: 0,
        defaultId: 0,
      })
      if (action === 1) {
        queue.shutdown()
        const wait = setInterval(() => {
          if (!queue.active) {
            clearInterval(wait)
            win.close()
          }
        }, 100)
      }
    } else if (queue.active) event.preventDefault()
  })
  win.on('closed', () => {
    clearInterval(timer)
    clearTimeout(publishTimer)
    // An idle queue can still have a scheduled pump from the last completion.
    queue.shutdown()
    if (queue.active) {
      const finish = () => {
        if (queue.active) return
        queue.off('change', finish)
        store.close()
      }
      queue.on('change', finish)
    } else store.close()
  })
  await win.loadURL(origin)
  if (!hidden) win.show()
  return { win, store, queue, importFiles, media }
}
module.exports = { openStudio }
if (require.main === module) {
  app.setPath('userData', path.join(app.getPath('appData'), 'LumaRestore'))
  if (!app.requestSingleInstanceLock()) app.quit()
  else {
    app.on('second-instance', () => {
      const win = BrowserWindow.getAllWindows()[0]
      if (win?.isMinimized()) win.restore()
      win?.focus()
    })
    app.on('window-all-closed', () => app.quit())
    app
      .whenReady()
      .then(() => openStudio())
      .catch((error) => {
        dialog.showErrorBox('LumaRestore 启动失败', error.message)
        app.quit()
      })
  }
}
