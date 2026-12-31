'use strict'

const { execFile } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { Readable } = require('node:stream')
const { promisify } = require('node:util')

const run = promisify(execFile)
const imageTypes = {
  mjpeg: 'image/jpeg',
  png: 'image/png',
  apng: 'image/apng',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  av1: 'image/avif',
}
// Limit input to local, self-contained media. In particular, do not open playlists.
const inputOptions = [
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  'mov,matroska,avi,mpeg,mpegts,asf,flv,webm,ogg,mxf,jpeg_pipe,png_pipe,webp_pipe,tiff_pipe,bmp_pipe,gif,apng,jpegxl_pipe',
]
const maxProxySeconds = 60

// Prevent image2 interpreting a filename (e.g. "%03d") as a sequence pattern.
function input(file) {
  const demux = {
    '.jpg': 'jpeg_pipe',
    '.jpeg': 'jpeg_pipe',
    '.jfif': 'jpeg_pipe',
    '.png': 'png_pipe',
    '.webp': 'webp_pipe',
    '.bmp': 'bmp_pipe',
    '.tif': 'tiff_pipe',
    '.tiff': 'tiff_pipe',
  }[path.extname(file).toLowerCase()]
  return [...inputOptions, ...(demux ? ['-f', demux] : []), '-i', file]
}

function localFile(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    /^[\\/]{2}/.test(name) ||
    (/^[a-z][\w+.-]*:/i.test(name) && !/^[a-z]:[\\/]/i.test(name))
  ) {
    throw new Error('请选择本地媒体文件。')
  }
  return path.resolve(name)
}

async function tool(engineDir, name, args, timeout = 20000) {
  const binary = path.resolve(engineDir, 'ffmpeg', name + '.exe')
  try {
    const { stdout } = await run(binary, ['-v', 'error', ...args], {
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
    })
    return stdout
  } catch (cause) {
    if (cause.code === 'ENOENT') throw new Error('请检查引擎目录中的 FFmpeg 工具。', { cause })
    if (cause.killed) throw new Error('媒体读取超时。', { cause })
    throw new Error('媒体文件损坏或格式不受支持。', { cause })
  }
}

function rate(value) {
  const [n, d = 1] = String(value).split('/').map(Number)
  return n > 0 && d > 0 && Number.isFinite(n / d) ? n / d : 0
}

async function probe(file, bytes, engineDir) {
  // JPEG EXIF orientation is attached to the decoded frame, not the stream.
  const still = /\.(jpe?g|jfif|png|webp|tiff?|avif|heic|heif)$/i.test(file)
  const fields =
    'stream=codec_type,codec_name,width,height,pix_fmt,duration,avg_frame_rate,r_frame_rate' +
    ':stream_tags=rotate:stream_side_data=rotation:stream_disposition=attached_pic,still_image' +
    ':format=format_name,duration' +
    (still ? ':frame_side_data=rotation' : '')
  const data = JSON.parse(
    await tool(engineDir, 'ffprobe', [
      '-threads',
      '2',
      '-show_entries',
      fields,
      '-of',
      'json',
      ...(still ? ['-read_intervals', '%+#1'] : []),
      ...input(file),
    ]),
  )
  const streams = data.streams || []
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (!video?.width || !video.height) throw new Error('没有找到可用的图片或视频画面。')
  const matrix = (s) => s?.side_data_list?.find((row) => row.rotation != null)?.rotation
  const angle = Number(matrix(video) ?? matrix(data.frames?.[0]) ?? video.tags?.rotate) || 0
  const turn = Math.abs(Math.round(angle / 90)) % 2 === 1
  const format = data.format?.format_name?.split(',')[0]
  const image =
    format?.endsWith('_pipe') ||
    ['gif', 'apng'].includes(format) ||
    video.disposition?.still_image ||
    (format === 'mov' && /\.(avif|heic|heif)$/i.test(file))
  const duration = image ? 0 : rate(video.duration) || rate(data.format?.duration)
  const codec = video.codec_name
  const audio = streams.find((s) => s.codec_type === 'audio')?.codec_name
  let mime
  if (image) {
    mime = imageTypes[codec]
  } else if (
    format === 'mov' &&
    codec === 'h264' &&
    ['yuv420p', 'yuvj420p'].includes(video.pix_fmt) &&
    (!audio || ['aac', 'mp3'].includes(audio))
  ) {
    mime = 'video/mp4'
  } else if (
    format === 'matroska' &&
    /\.webm$/i.test(file) &&
    ['vp8', 'vp9', 'av1'].includes(codec) &&
    (!audio || ['opus', 'vorbis'].includes(audio))
  ) {
    mime = 'video/webm'
  }
  // Only short, incompatible videos are transcoded on first playback.
  const proxy = image || (duration > 0 && duration <= maxProxySeconds && bytes <= 256 * 1024 ** 2)
  return {
    kind: image ? 'image' : 'video',
    width: turn ? video.height : video.width,
    height: turn ? video.width : video.height,
    duration,
    fps: image ? 0 : rate(video.avg_frame_rate) || rate(video.r_frame_rate),
    bytes,
    codec,
    rotation: angle,
    preview: mime ? 'direct' : proxy ? 'proxy' : 'still',
    mime: mime || (image || !proxy ? 'image/jpeg' : 'video/mp4'),
  }
}

async function generate(file, dest, kind, engineDir, start = 0) {
  const video = kind === 'video'
  const size = kind === 'thumb' ? 360 : video ? 1280 : 1920
  const scale =
    "scale=w='min(iw," +
    size +
    ")':h='min(ih," +
    size +
    ")'" +
    ':force_original_aspect_ratio=decrease' +
    (video ? ':force_divisible_by=2' : '') +
    ',setsar=1'
  const args = video
    ? [
        '-map',
        '0:a:0?',
        '-t',
        String(maxProxySeconds),
        '-fpsmax',
        '30',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-threads',
        '2',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        '-c:a',
        'aac',
        '-ac',
        '2',
        '-movflags',
        '+faststart',
      ]
    : ['-frames:v', '1', '-an', '-c:v', 'mjpeg', '-q:v', kind === 'poster' ? '2' : '3', '-update', '1']
  const temp = dest + '.' + randomUUID() + path.extname(dest)
  try {
    await tool(
      engineDir,
      'ffmpeg',
      [
        '-nostdin',
        '-filter_threads',
        '1',
        '-threads',
        '2',
        // No offset for a normal poster or thumbnail, even if the first frame is black.
        // Completed clips seek to their source in-point before decoding a single frame.
        ...(start > 0 ? ['-ss', String(start)] : []),
        ...input(file),
        '-map',
        '0:V:0',
        '-map_metadata',
        '-1',
        '-map_chapters',
        '-1',
        '-vf',
        scale,
        ...args,
        temp,
      ],
      video ? 90000 : 20000,
    )
    if (!(await fs.stat(temp)).size) throw new Error('预览为空。')
    await fs.rename(temp, dest)
  } finally {
    await fs.rm(temp, { force: true })
  }
}

function rangeFor(header, size) {
  if (!header) return [0, size - 1]
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0)
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return start <= end ? [start, end] : null
}

async function streamFile(request, file, mime) {
  const handle = await fs.open(file, 'r')
  let stream
  try {
    const { size } = await handle.stat()
    const range = request.headers.get('Range')
    const bounds = rangeFor(range, size)
    const headers = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    }
    if (!bounds) {
      headers['Content-Range'] = 'bytes */' + size
      return new Response(null, { status: 416, headers })
    }
    const [start, end] = bounds
    headers['Content-Length'] = String(end - start + 1)
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size
    const init = { status: range ? 206 : 200, headers }
    if (request.method === 'HEAD') return new Response(null, init)
    stream = handle.createReadStream({ start, end, signal: request.signal })
    // Measure the web stream queue in bytes so paused players cannot buffer an entire movie.
    return new Response(
      Readable.toWeb(stream, {
        strategy: { highWaterMark: 256 * 1024, size: (chunk) => chunk.byteLength },
      }),
      init,
    )
  } finally {
    if (!stream) await handle.close()
  }
}

class Media {
  #dir
  #metadata = new Map()
  #pending = new Map()
  #waiting = []
  #free = 2

  constructor(cacheDir) {
    this.#dir = path.resolve(cacheDir, 'media-v1')
  }

  // Share simultaneous range/thumbnail requests and bound concurrent child processes.
  #once(key, task) {
    if (this.#pending.has(key)) return this.#pending.get(key)
    let ready
    if (this.#free) {
      this.#free--
      ready = Promise.resolve()
    } else {
      ready = new Promise((resolve) => this.#waiting.push(resolve))
    }
    const work = ready.then(task).finally(() => {
      this.#pending.delete(key)
      if (this.#waiting.length) this.#waiting.shift()()
      else this.#free++
    })
    this.#pending.set(key, work)
    return work
  }

  async #details(source, engineDir) {
    const file = localFile(source)
    const stat = await fs.stat(file, { bigint: true })
    if (!stat.isFile() || !stat.size) throw new Error('请选择非空的媒体文件。')
    const key = createHash('sha256')
      .update([file, stat.size, stat.ino, stat.ctimeNs, stat.mtimeNs].join('\0'))
      .digest('hex')
    if (this.#metadata.has(key)) return this.#metadata.get(key)
    return this.#once(key, async () => {
      const info = await probe(file, Number(stat.size), engineDir)
      const details = { key, file, info }
      if (this.#metadata.size >= 256) this.#metadata.delete(this.#metadata.keys().next().value)
      this.#metadata.set(key, details)
      return details
    })
  }

  async inspect(source, engineDir) {
    return { ...(await this.#details(source, engineDir)).info }
  }

  async response(request, job, variant, engineDir) {
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    }
    // Paths must come from the trusted job record, never from the request URL.
    const poster = variant === 'poster'
    const view = poster ? new URL(request.url).searchParams.get('view') : null
    const name =
      variant === 'output' || view === 'output'
        ? job?.output
        : ['source', 'thumb', 'poster'].includes(variant)
          ? job?.source
          : null
    if (!name) return new Response(null, { status: 404 })
    try {
      const { key, file, info } = await this.#details(name, engineDir)
      if (poster && info.kind !== 'video') return new Response(null, { status: 404 })
      if (!poster && variant !== 'thumb' && info.preview === 'direct') {
        return await streamFile(request, file, info.mime)
      }
      const kind =
        variant === 'thumb' ? 'thumb' : poster || info.preview === 'still' ? 'poster' : info.kind
      const start =
        view === 'trim' && job.output && Number.isFinite(job.start) && job.start > 0 ? job.start : 0
      const cacheKey = start
        ? createHash('sha256')
            .update(key + ':' + start)
            .digest('hex')
        : key
      const dest = path.join(this.#dir, cacheKey + '-' + kind + (kind === 'video' ? '.mp4' : '.jpg'))
      await this.#once(dest, async () => {
        const cached = await fs.stat(dest).catch((error) => {
          if (error.code !== 'ENOENT') throw error
        })
        if (cached?.size) return
        await fs.mkdir(this.#dir, { recursive: true })
        await generate(file, dest, kind, engineDir, start)
      })
      return await streamFile(request, dest, kind === 'video' ? 'video/mp4' : 'image/jpeg')
    } catch (error) {
      return new Response(null, { status: error.code === 'ENOENT' ? 404 : 422 })
    }
  }

  // Call after closing previews. Only our thumbnails and playback proxies are removed.
  async clearCache() {
    await Promise.allSettled([...this.#pending.values()])
    this.#metadata.clear()
    const entries = await fs.readdir(this.#dir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const owned =
      /^[a-f0-9]{64}-(?:thumb|poster|image|video)\.(?:jpg|mp4)(?:\.[a-f0-9-]{36}\.(?:jpg|mp4))?$/
    for (const entry of entries) {
      if (entry.isFile() && owned.test(entry.name)) await fs.unlink(path.join(this.#dir, entry.name))
    }
  }
}

module.exports = { Media }
