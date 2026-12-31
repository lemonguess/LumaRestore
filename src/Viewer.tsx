import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ChevronsLeftRight,
  Play,
  Pause,
  Maximize2,
  Minimize2,
  Volume2,
  VolumeX,
  ImageOff,
} from 'lucide-react'
import { type Job, type Rect, uri, seconds } from './model'
import { useRegions } from './Regions'
const clamp = (n: number) => Math.max(0, Math.min(1, n))

// Inspect a tiny copy of the displayed local still. Never skip a dark opening frame.
function darkFrame(image: HTMLImageElement) {
  const canvas = document.createElement('canvas')
  canvas.width = 24
  canvas.height = 16
  const ctx = canvas.getContext('2d')
  if (!ctx) return false
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  return ctx
    .getImageData(0, 0, canvas.width, canvas.height)
    .data.every((value, i) => i % 4 === 3 || value <= 8)
}

type Props = {
  job?: Job
  draw: boolean
  onRects: (rects: Rect[]) => void
  onCursor: (t: number) => void
}
export default function Viewer({ job, draw, onRects, onCursor }: Props) {
  const demo = !job,
    output = !!job?.output
  const [mode, setMode] = useState<'source' | 'split' | 'result'>(demo || output ? 'split' : 'source')
  const [split, setSplit] = useState(demo ? 32 : 50)
  const [expanded, setExpanded] = useState(false)
  const [frame, setFrame] = useState({ width: 1, height: 1 })
  const [black, setBlack] = useState(false)
  const [posterFailed, setPosterFailed] = useState(false)
  const [resultPosterFailed, setResultPosterFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const pendingSeek = useRef<number | null>(null)
  const [cursor, setCursor] = useState(0)
  const [playing, setPlaying] = useState(false),
    [muted, setMuted] = useState(true)
  const [lost, setLost] = useState(false)
  const stage = useRef<HTMLDivElement>(null),
    video = useRef<HTMLVideoElement>(null),
    after = useRef<HTMLVideoElement>(null),
    pixel = useRef<HTMLCanvasElement>(null)
  const movie = job?.kind === 'video',
    still = movie && job.preview === 'still'
  const duration = job?.duration ?? 0
  const begin = output ? job?.start || 0 : 0
  const end = output && job?.clipDuration ? begin + job.clipDuration : duration
  const aspect = job ? job.width / job.height : 1.5
  const canCompare = demo || (output && !still)
  const show = mode === 'split' && canCompare
  const upscale = job?.mode === 'upscale'
  const regions = useRegions(upscale ? undefined : job, draw, onRects, () => video.current?.pause())
  const first = !playing && cursor < 0.001
  const poster = movie ? uri(job, 'poster') + (begin ? '?view=trim' : '') : ''
  useLayoutEffect(() => {
    const el = stage.current!
    const fit = () => {
      const w = Math.min(el.clientWidth, el.clientHeight * aspect)
      setFrame({ width: w, height: w / aspect })
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    return () => observer.disconnect()
  }, [aspect])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[role="dialog"]')) setExpanded(false)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  useEffect(() => {
    if (!demo) return
    const img = new Image()
    img.onload = () => pixel.current?.getContext('2d')?.drawImage(img, 0, 0, 94, 63)
    img.src = '/alpine.png'
    return () => {
      img.onload = null
    }
  }, [demo])
  useEffect(() => {
    onCursor(0)
  }, [job?.id, onCursor])
  useEffect(() => {
    if (draw) video.current?.pause()
  }, [draw])
  function move(e: React.PointerEvent<HTMLDivElement>) {
    if (!show || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const b = e.currentTarget.getBoundingClientRect()
    setSplit(Math.max(2, Math.min(98, clamp((e.clientX - b.left) / b.width) * 100)))
  }

  function seek(t: number) {
    const el = video.current
    if (!el) return
    if (!el.readyState) {
      const startLoad =
        pendingSeek.current === null &&
        el.preload === 'none' &&
        el.networkState !== HTMLMediaElement.NETWORK_LOADING
      pendingSeek.current = begin + t
      setCursor(t)
      onCursor(begin + t)
      setLoading(true)
      if (startLoad) {
        el.preload = 'metadata'
        el.load()
      }
      return
    }
    el.currentTime = begin + t
    synchronize()
  }
  function toggle() {
    const el = video.current
    if (!el) return
    if (!el.paused) {
      el.pause()
      return
    }
    if (el.readyState && el.currentTime >= end - 0.03) seek(0)
    if (el.readyState < 2) setLoading(true)
    el.play().catch((err) => {
      if (err.name !== 'AbortError') setLost(true)
      setLoading(false)
    })
  }
  function synchronize() {
    const main = video.current,
      other = after.current
    if (!main?.readyState) return
    if (main.currentTime >= end && !main.paused) {
      main.pause()
      if (main.currentTime > end) main.currentTime = end
    }
    const t = Math.max(0, main.currentTime - begin)
    if (other && other.readyState > 0 && Math.abs(t - other.currentTime) > (main.paused ? 0.002 : 0.07))
      other.currentTime = t
    setCursor(t)
    onCursor(main.currentTime)
  }
  const source = job ? uri(job, 'source') : '/alpine.png'
  return (
    <section className={'viewer' + (expanded ? ' expanded' : '')}>
      <div className="viewerbar">
        <div className="titlecut">
          {demo ? (
            <>
              <span className="sampletag">示例</span> 山湖晨光
            </>
          ) : (
            job.name
          )}
        </div>
        {canCompare && (
          <div className="seg small">
            {(['source', 'split', 'result'] as const).map((key, i) => (
              <button key={key} onClick={() => setMode(key)} className={mode === key ? 'on' : ''}>
                {(demo ? ['像素化', '对比', '原图'] : ['原始', '对比', '结果'])[i]}
              </button>
            ))}
          </div>
        )}
        <button
          className="icon expandbtn"
          title={expanded ? '退出大图' : '放大预览'}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </button>
      </div>
      <div className="stage" ref={stage}>
        <div
          className="frame"
          style={{ ...frame, cursor: draw ? 'crosshair' : show ? 'ew-resize' : 'default' }}
          onPointerDown={(e) => {
            if (!show || e.button !== 0) return
            e.currentTarget.setPointerCapture(e.pointerId)
            move(e)
          }}
          onPointerMove={move}
        >
          {movie && !still ? (
            <>
              <video
                ref={video}
                src={source}
                muted={muted}
                preload={job.preview === 'proxy' ? 'none' : 'metadata'}
                onLoadedMetadata={(e) => {
                  const t = pendingSeek.current ?? begin
                  pendingSeek.current = null
                  if (t) e.currentTarget.currentTime = t
                }}
                onLoadedData={() => setLoading(false)}
                onTimeUpdate={synchronize}
                onSeeked={() => {
                  setLoading(false)
                  synchronize()
                }}
                onPlay={() => setPlaying(true)}
                onWaiting={() => after.current?.pause()}
                onPlaying={() => {
                  setLoading(false)
                  synchronize()
                  after.current?.play().catch(() => {})
                }}
                onPause={() => {
                  setPlaying(false)
                  setLoading(false)
                  after.current?.pause()
                  synchronize()
                }}
                onError={() => setLost(true)}
              />
              {!posterFailed && (
                <img
                  className="first-frame"
                  alt="原片首帧"
                  src={poster}
                  hidden={!first && !loading}
                  onLoad={(e) => setBlack(darkFrame(e.currentTarget))}
                  onError={() => setPosterFailed(true)}
                />
              )}
            </>
          ) : (
            <img
              className={still ? 'first-frame' : undefined}
              src={still ? poster : source}
              onLoad={(e) => {
                if (still) setBlack(darkFrame(e.currentTarget))
              }}
              onError={() => setLost(true)}
            />
          )}
          {demo && <canvas ref={pixel} width="94" height="63" className="mosaic-demo" />}
          {canCompare && (
            <div
              className="overlay"
              style={{
                clipPath:
                  'inset(0 0 0 ' + (mode === 'source' ? 100 : mode === 'result' ? 0 : split) + '%)',
              }}
            >
              {movie ? (
                <>
                  <video
                    muted
                    ref={after}
                    onLoadedMetadata={synchronize}
                    preload="metadata"
                    src={uri(job, 'output')}
                    onError={() => setLost(true)}
                  />
                  {!resultPosterFailed && (
                    <img
                      className="first-frame"
                      alt="结果首帧"
                      hidden={!first}
                      src={uri(job, 'poster') + '?view=output'}
                      onError={() => setResultPosterFailed(true)}
                    />
                  )}
                </>
              ) : (
                <img src={demo ? source : uri(job!, 'output')} onError={() => setLost(true)} />
              )}
            </div>
          )}
          {still && output && (
            <video
              className="static-result"
              preload="metadata"
              poster={uri(job, 'poster') + '?view=output'}
              src={uri(job, 'output')}
              controls
            />
          )}
          {show && (
            <>
              <div className="split" style={{ left: split + '%' }}>
                <span>
                  <ChevronsLeftRight size={18} />
                </span>
              </div>
              <span className="stamp left">{demo ? '像素化' : upscale ? '超分前' : '修复前'}</span>
              <span className="stamp right">{demo ? '清晰原图' : upscale ? '超分后' : '修复后'}</span>
            </>
          )}
          {regions.overlay}
          {!lost && movie && !still && (loading || (first && black && mode !== 'result')) && (
            <span className="frame-hint">
              {loading ? '正在准备播放…' : '首帧为黑色，拖动进度条查看后续画面'}
            </span>
          )}
          {lost && (
            <div className="lost">
              <ImageOff />
              无法预览，请检查源文件或引擎目录
            </div>
          )}
        </div>
      </div>
      {regions.tools}
      {movie && !still ? (
        <div className="playbar">
          <button className="icon" title={playing ? '暂停' : '播放'} onClick={toggle}>
            {playing ? <Pause /> : <Play />}
          </button>
          <span>{seconds(cursor)}</span>
          <input
            type="range"
            aria-label="视频进度"
            min={0}
            max={Math.max(0.01, end - begin)}
            step={0.01}
            value={cursor}
            onChange={(e) => seek(Number(e.target.value))}
          />
          <span>{seconds(end - begin)}</span>
          <button className="icon" onClick={() => setMuted(!muted)} title={muted ? '开启声音' : '静音'}>
            {muted ? <VolumeX /> : <Volume2 />}
          </button>
        </div>
      ) : draw && !still ? null : (
        <div className="viewerhint">
          {demo
            ? '拖动分隔线体验对比 · 原创示例，未运行模型'
            : still
              ? output
                ? '当前格式仅播放处理结果'
                : black
                  ? '首帧为黑色，当前格式仅支持静帧预览'
                  : '当前格式提供首帧预览'
              : show
                ? '拖动分隔线对比原片和结果'
                : upscale && mode === 'result'
                  ? '输出尺寸 ' + job.width * 2 + ' × ' + job.height * 2
                  : '原始尺寸 ' + job.width + ' × ' + job.height}
        </div>
      )}
    </section>
  )
}
