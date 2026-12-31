import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('请在 Windows x64 上构建便携版')
}

const require = createRequire(import.meta.url)
const { name, productName, version } = require('../package.json')
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const electron = require('electron')
const runtime = path.dirname(electron)
const release = path.join(root, 'release')
const portable = path.join(release, 'LumaRestore')
const resources = path.join(portable, 'resources')
const app = path.join(resources, 'app')
const executable = path.join(portable, 'LumaRestore.exe')
const main = 'desktop/main.cjs'

function inspect(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) {
    throw new Error('打包路径中存在链接或特殊文件 ' + file)
  }
  return stat
}

function ensureDirectory(dir) {
  if (!inspect(dir)) fs.mkdirSync(dir)
  if (!inspect(dir).isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) {
    throw new Error('打包目录无效 ' + dir)
  }
}

function copy(source, target) {
  fs.cpSync(source, target, {
    recursive: true,
    filter(from, to) {
      if (source === runtime && (from === electron || to === app)) return false
      inspect(from)
      inspect(to)
      return true
    },
  })
}

if (!inspect(electron)?.isFile()) {
  throw new Error('未找到本地 Electron Windows 发行包')
}
for (const file of [
  'dist/index.html',
  main,
  'engine/worker.py',
  'engine/luma_resources.py',
  'engine/super_resolution.py',
]) {
  if (!inspect(path.join(root, file))?.isFile()) throw new Error('缺少打包文件 ' + file)
}
for (const dir of [root, release, portable, resources]) ensureDirectory(dir)
const previous = inspect(app)
if (previous) {
  ensureDirectory(app)
  const manifest = path.join(app, 'package.json')
  if (!inspect(manifest)?.isFile() || JSON.parse(fs.readFileSync(manifest, 'utf8')).name !== name) {
    throw new Error('目标目录包含未知应用，已停止打包 ' + app)
  }
}

// Assemble a fresh allowlist so old hashed assets and development files cannot enter the app.
const stage = fs.mkdtempSync(path.join(release, '.luma-app-'))
ensureDirectory(stage)
ensureDirectory(path.join(stage, 'desktop'))
ensureDirectory(path.join(stage, 'engine'))
copy(path.join(root, 'dist'), path.join(stage, 'dist'))
for (const file of fs.readdirSync(path.join(root, 'desktop'), { withFileTypes: true })) {
  if (file.isFile() && file.name.endsWith('.cjs')) {
    copy(path.join(root, 'desktop', file.name), path.join(stage, 'desktop', file.name))
  }
}
for (const script of ['worker.py', 'luma_resources.py', 'super_resolution.py']) {
  copy(path.join(root, 'engine', script), path.join(stage, 'engine', script))
}
const notices = ['react', 'react-dom', 'scheduler', 'lucide-react'].map((dependency) => {
  const license = path.join(root, 'node_modules', dependency, 'LICENSE')
  return dependency + '\n\n' + fs.readFileSync(license, 'utf8')
})
fs.writeFileSync(path.join(stage, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n'), { flag: 'wx' })
fs.writeFileSync(
  path.join(stage, 'package.json'),
  JSON.stringify({ name, productName, version, main }, null, 2) + '\n',
  { flag: 'wx' },
)

// Keep Electron's libraries, locales and both license files. Only the executable is renamed.
// An app-only refresh keeps an already installed, identical runtime in place.
if (process.argv.includes('--app-only')) {
  const versionFile = path.join(portable, 'version')
  if (
    !previous ||
    !inspect(executable)?.isFile() ||
    !inspect(versionFile)?.isFile() ||
    fs.readFileSync(versionFile, 'utf8') !== fs.readFileSync(path.join(runtime, 'version'), 'utf8')
  ) {
    throw new Error('已有便携版与本次 Electron 版本不一致，请完整打包')
  }
} else {
  copy(electron, executable)
  copy(runtime, portable)
}
const backup = stage + '.previous'
if (previous) fs.renameSync(app, backup)
try {
  fs.renameSync(stage, app)
} catch (error) {
  if (previous) fs.renameSync(backup, app)
  throw error
}
if (previous) console.log('已保留旧版应用文件 ' + backup)
console.log('便携版已生成 ' + executable)
