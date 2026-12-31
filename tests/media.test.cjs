'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { existsSync } = require('node:fs')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { promisify } = require('node:util')
const { Media } = require('../desktop/media.cjs')

const run = promisify(execFile)
const kit = path.resolve(__dirname, '../../LTX-Repair')
const engine = process.env.LUMA_ENGINE_DIR || path.join(kit, 'kukkiri')
const ffmpeg = path.join(engine, 'ffmpeg', 'ffmpeg.exe')
const integration = {
  skip:
    existsSync(ffmpeg) && existsSync(path.join(engine, 'ffmpeg', 'ffprobe.exe'))
      ? false
      : 'Set LUMA_ENGINE_DIR to run the offline FFmpeg integration tests.',
}

function request(range, method = 'GET') {
  // A URL is not a filesystem path, even if it contains a fake one.
  return new Request('luma://assets/job?file=ignored.mp4', {
    method,
    headers: range ? { Range: range } : {},
  })
}

async function workspace(t) {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'Luma 媒体测试-'))
  t.after(async () => {
    const actual = await fs.realpath(dir)
    assert.equal(path.relative(parent, path.dirname(actual)), '')
    assert.match(path.basename(actual), /^Luma 媒体测试-[a-z\d]{6}$/i)
    await fs.rm(actual, { recursive: true, force: true, maxRetries: 3 })
  })
  const media = new Media(dir)
  const encode = (...args) =>
    run(ffmpeg, ['-v', 'error', '-nostdin', '-filter_threads', '1', ...args], { windowsHide: true })
  return { dir, media, encode }
}

test('unavailable files and untrusted variants never serve URL-selected content', async (t) => {
  const { dir, media } = await workspace(t)
  const job = { source: path.join(dir, 'missing.mp4') }
  for (const variant of ['output', 'source', 'poster', '../file', '__proto__']) {
    const res = await media.response(request(), job, variant, engine)
    assert.equal(res.status, 404)
  }
  assert.equal((await media.response(request(null, 'POST'), job, 'source', engine)).status, 405)
  for (const name of [
    'https://example.invalid/a.mp4',
    'file:///forbidden.png',
    '\\\\host\\share\\clip.mov',
    dir,
  ]) {
    await assert.rejects(media.inspect(name, engine))
  }
  await media.clearCache()
})

test(
  'Chinese MP4 path, seek ranges, cancellation and output streamed from its own file',
  integration,
  async (t) => {
    const { dir, media, encode } = await workspace(t)
    const source = path.join(dir, '草莓 #1 (原片).mp4')
    const sample = path.join(kit, 'test', 'strawberry-in.mp4')
    if (existsSync(sample)) {
      await fs.copyFile(sample, source)
    } else {
      await encode(
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=512x512:r=24:d=2',
        '-c:v',
        'libx264',
        '-threads',
        '2',
        '-pix_fmt',
        'yuv420p',
        source,
      )
    }
    const info = await media.inspect(source, engine)
    assert.deepEqual(
      [info.kind, info.width, info.height, info.duration, info.fps, info.preview],
      ['video', 512, 512, 2, 24, 'direct'],
    )
    const content = await fs.readFile(source)
    assert.equal(info.bytes, content.length)
    const job = { id: 'clip', source, ...info }
    const load = (range, method) => media.response(request(range, method), job, 'source', engine)
    const head = await load(undefined, 'HEAD')
    assert.equal(head.status, 200)
    assert.equal(head.body, null)
    assert.equal(head.headers.get('content-length'), String(content.length))
    assert.equal(head.headers.get('accept-ranges'), 'bytes')
    assert.equal(head.headers.get('content-type'), 'video/mp4')
    for (const [range, start, end] of [
      ['bytes=0-0', 0, 0],
      ['bytes=3-120', 3, 120],
      ['bytes=773-', 773, content.length - 1],
      ['bytes=-17', content.length - 17, content.length - 1],
      ['bytes=12-999999999', 12, content.length - 1],
    ]) {
      const res = await load(range)
      assert.equal(res.status, 206)
      assert.equal(
        res.headers.get('content-range'),
        'bytes ' + start + '-' + end + '/' + content.length,
      )
      assert.equal(res.headers.get('content-length'), String(end - start + 1))
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), content.subarray(start, end + 1))
    }
    for (const range of [
      'bytes=' + content.length + '-',
      'bytes=1-0',
      'bytes=-0',
      'bytes=-',
      'bytes=3-4,6-9',
    ]) {
      const res = await load(range)
      assert.equal(res.status, 416)
      assert.equal(res.headers.get('content-range'), 'bytes */' + content.length)
    }
    const stream = await load()
    await stream.body.cancel()
    const output = path.join(dir, '旋转 90°.mov')
    await encode(
      '-i',
      source,
      '-vf',
      'scale=320:180',
      '-frames:v',
      '3',
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-an',
      path.join(dir, 'wide.mp4'),
    )
    await encode('-display_rotation', '90', '-i', path.join(dir, 'wide.mp4'), '-c', 'copy', output)
    const rotated = await media.inspect(output, engine)
    assert.deepEqual([rotated.width, rotated.height, Math.abs(rotated.rotation)], [180, 320, 90])
    const res = await media.response(request(), { ...job, output }, 'output', engine)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), await fs.readFile(output))
  },
)

test(
  'PNG, WebP, JPEG orientation and thumbnail cache reuse, invalidation and cleanup',
  integration,
  async (t) => {
    const { dir, media, encode } = await workspace(t)
    const source = path.join(dir, '彩色图片.png')
    const sample = path.join(kit, 'test', 'input.png')
    if (existsSync(sample)) {
      await fs.copyFile(sample, source)
    } else {
      await encode('-f', 'lavfi', '-i', 'testsrc=s=512x512', '-frames:v', '1', source)
    }
    const info = await media.inspect(source, engine)
    assert.deepEqual(
      [info.kind, info.width, info.height, info.duration, info.fps],
      ['image', 512, 512, 0, 0],
    )
    const job = { source, ...info }
    const res = await media.response(request(), job, 'source', engine)
    assert.equal(res.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), await fs.readFile(source))
    const thumb = async () => {
      const r = await media.response(request(), job, 'thumb', engine)
      assert.equal(r.status, 200)
      assert.equal(r.headers.get('content-type'), 'image/jpeg')
      return Buffer.from(await r.arrayBuffer())
    }
    const [first, second] = await Promise.all([thumb(), thumb()])
    assert.deepEqual(first, second)
    assert.equal(first.readUInt16BE(), 0xffd8)
    const cache = path.join(dir, 'media-v1')
    const entries = await fs.readdir(cache)
    assert.equal(entries.length, 1)
    const cached = path.join(cache, entries[0])
    assert.equal((await media.inspect(cached, engine)).width, 360)
    const before = await fs.stat(cached)
    await thumb()
    assert.equal((await fs.stat(cached)).mtimeMs, before.mtimeMs)
    const webp = path.join(dir, '测试.webp')
    await encode('-i', source, '-vf', 'scale=320:180', '-frames:v', '1', webp)
    assert.equal((await media.inspect(webp, engine)).mime, 'image/webp')
    const jpg = path.join(dir, '相机.jpg')
    await encode('-i', webp, '-frames:v', '1', jpg)
    const raw = await fs.readFile(jpg)
    // Minimal EXIF orientation 6 (a quarter turn) on an asymmetric JPEG.
    const exif = Buffer.from(
      'ffe1002245786966000049492a0008000000010012010300010000000600000000000000',
      'hex',
    )
    await fs.writeFile(jpg, Buffer.concat([raw.subarray(0, 2), exif, raw.subarray(2)]))
    const portrait = await media.inspect(jpg, engine)
    assert.deepEqual([portrait.width, portrait.height, portrait.mime], [180, 320, 'image/jpeg'])
    await encode('-y', '-i', webp, '-frames:v', '1', source)
    assert.notDeepEqual(await thumb(), first)
    assert.equal((await fs.readdir(cache)).length, 2)
    await fs.writeFile(path.join(cache, 'keep.txt'), 'unrelated')
    await media.clearCache()
    assert.deepEqual(await fs.readdir(cache), ['keep.txt'])
    assert.equal((await media.inspect(source, engine)).width, 320)
  },
)

test(
  'incompatible short video gets a seekable MP4 proxy, long video only a JPEG',
  integration,
  async (t) => {
    const { dir, media, encode } = await workspace(t)
    for (const duration of [1, 65]) {
      const source = path.join(dir, '片段-' + duration + '.mkv')
      await encode('-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=2:d=' + duration, '-c:v', 'mpeg4', source)
      const info = await media.inspect(source, engine)
      const short = duration === 1
      assert.equal(info.preview, short ? 'proxy' : 'still')
      const job = { source, ...info }
      const r = await media.response(request('bytes=0-31'), job, 'source', engine)
      assert.equal(r.status, 206)
      const prefix = Buffer.from(await r.arrayBuffer())
      assert.equal(prefix.length, 32)
      if (short) {
        assert.equal(r.headers.get('content-type'), 'video/mp4')
        assert.equal(prefix.toString('ascii', 4, 8), 'ftyp')
      } else {
        assert.equal(r.headers.get('content-type'), 'image/jpeg')
        assert.equal(prefix.readUInt16BE(), 0xffd8)
      }
      const thumb = await media.response(request(), job, 'thumb', engine)
      assert.equal(thumb.headers.get('content-type'), 'image/jpeg')
      assert.equal(Buffer.from(await thumb.arrayBuffer()).readUInt16BE(), 0xffd8)
    }
  },
)

test(
  'poster and thumbnail decode frame zero, including a black first frame, without a video proxy',
  integration,
  async (t) => {
    const { dir, media, encode } = await workspace(t)
    // Only frame zero has the requested color. A seek or a representative frame would be blue.
    async function make(name, first) {
      const file = path.join(dir, name)
      await encode(
        '-f',
        'lavfi',
        '-i',
        'color=blue:size=640x360:rate=24:duration=2',
        '-vf',
        'drawbox=c=' + first + ":t=fill:enable='eq(n,0)'",
        '-threads',
        '2',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        file,
      )
      return file
    }
    const source = await make('第一帧.mkv', 'red')
    const output = await make('黑场.mp4', 'black')
    const job = { source, output, start: 0.5 }
    assert.equal((await media.inspect(source, engine)).preview, 'proxy')
    async function read(variant, view = '') {
      const req = new Request('luma://studio/media/test/' + variant + '?view=' + view)
      const result = await media.response(req, job, variant, engine)
      assert.equal(result.status, 200)
      assert.equal(result.headers.get('content-type'), 'image/jpeg')
      const file = path.join(dir, variant + view + '.jpg')
      await fs.writeFile(file, Buffer.from(await result.arrayBuffer()))
      const info = await media.inspect(file, engine)
      assert.equal(info.width, variant === 'thumb' ? 360 : 640)
      const { stdout } = await run(
        ffmpeg,
        [
          '-v',
          'error',
          '-nostdin',
          '-i',
          file,
          '-vf',
          'scale=1:1',
          '-pix_fmt',
          'rgb24',
          '-frames:v',
          '1',
          '-f',
          'rawvideo',
          '-',
        ],
        { windowsHide: true, encoding: 'buffer' },
      )
      assert.equal(stdout.length, 3)
      return [...stdout]
    }
    for (const variant of ['thumb', 'poster']) {
      const [r, g, b] = await read(variant)
      assert.ok(r > 230 && g < 15 && b < 15, 'Expected red frame zero, got ' + [r, g, b])
    }
    const [r, g, b] = await read('poster', 'trim')
    assert.ok(b > 230 && g < 15 && r < 15, 'Trimmed source must show the clip in-point')
    assert.ok(
      (await read('poster', 'output')).every((v) => v < 10),
      'Black first frame must stay black',
    )
    const cache = path.join(dir, 'media-v1')
    assert.ok((await fs.readdir(cache)).every((name) => name.endsWith('.jpg')))
    await media.clearCache()
    assert.deepEqual(await fs.readdir(cache), [])
  },
)

test(
  'TIFF uses a JPEG preview without changing the input, and disguised playlists are rejected',
  integration,
  async (t) => {
    const { dir, media, encode } = await workspace(t)
    const image = path.join(dir, '样片.tiff')
    await encode('-f', 'lavfi', '-i', 'testsrc=s=129x95', '-frames:v', '1', image)
    const source = path.join(dir, '样片 %03d.tiff')
    await fs.rename(image, source)
    const original = await fs.readFile(source)
    const info = await media.inspect(source, engine)
    assert.deepEqual([info.kind, info.preview, info.mime], ['image', 'proxy', 'image/jpeg'])
    const result = await media.response(request(), { source }, 'source', engine)
    assert.equal(result.headers.get('content-type'), 'image/jpeg')
    assert.equal(Buffer.from(await result.arrayBuffer()).readUInt16BE(), 0xffd8)
    assert.deepEqual(await fs.readFile(source), original)
    const playlist = path.join(dir, 'playlist.mp4')
    await fs.writeFile(playlist, "ffconcat version 1.0\nfile 'sample.tiff'\n")
    await assert.rejects(media.inspect(playlist, engine))
  },
)
