import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ChevronsLeftRight,
  Play,
  Pause,
  Maximize2,
  Minimize2,
  Volume2,
  VolumeX,
  Scan,
  ImageOff,
  RotateCcw,
} from 'lucide-react'
import { type Job, type Rect, uri, seconds } from './model'
const clamp = (n: number) => Math.max(0, Math.min(1, n))
type Props = {
  job?: Job
  draw: boolean
  onRect: (r: Rect | null) => void
  onCursor: (t: number) => void
}
export default function Viewer({ job, draw, onRect, onCursor }: Props) {
  const demo = !job,
    output = !!job?.output
  const [mode, setMode] = useState<'source' | 'split' | 'result'>(demo || output ? 'split' : 'source')
  const [split, setSplit] = useState(demo ? 32 : 50)
  const [expanded, setExpanded] = useState(false)
  const [frame, setFrame] = useState({ width: 1, height: 1 })
  const [rect, setRect] = useState<Rect | null>(null)
  const [cursor, setCursor] = useState(0)
  const [playing, setPlaying] = useState(false),
    [muted, setMuted] = useState(true)
  const [lost, setLost] = useState(false)
  const stage = useRef<HTMLDivElement>(null),
    video = useRef<HTMLVideoElement>(null),
    after = useRef<HTMLVideoElement>(null),
    pixel = useRef<HTMLCanvasElement>(null)
  const anchor = useRef<{ x: number; y: number } | null>(null)
  const movie = job?.kind === 'video',
    still = movie && job.preview === 'still'
  const duration = job?.duration ?? 0
  const begin = output ? job?.start || 0 : 0
  const end = output && job?.clipDuration ? begin + job.clipDuration : duration
  const aspect = job ? job.width / job.height : 1.5
  const canCompare = demo || (output && !still)
  const show = mode === 'split' && canCompare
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
      if (e.key === 'Escape') setExpanded(false)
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
  function position(e: React.PointerEvent<HTMLDivElement>) {
    const b = e.currentTarget.getBoundingClientRect()
    return { x: clamp((e.clientX - b.left) / b.width), y: clamp((e.clientY - b.top) / b.height) }
  }
  function move(e: React.PointerEvent<HTMLDivElement>) {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    const p = position(e),
      a = anchor.current
    if (draw && a) {
      setRect({
        x: Math.min(a.x, p.x),
        y: Math.min(a.y, p.y),
        w: Math.abs(p.x - a.x),
        h: Math.abs(p.y - a.y),
      })
    } else if (show) setSplit(Math.max(2, Math.min(98, p.x * 100)))
  }
  const selected = rect || job?.rect
  function toggle() {
    const el = video.current
    if (!el) return
    if (!el.paused) {
      el.pause()
      return
    }
    if (el.currentTime >= end - 0.03) el.currentTime = begin
    el.play().catch(() => setLost(true))
  }
  function synchronize() {
    const main = video.current,
      other = after.current
    if (!main) return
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
            if ((!draw && !show) || e.button !== 0) return
            e.currentTarget.setPointerCapture(e.pointerId)
            anchor.current = position(e)
            move(e)
          }}
          onPointerMove={move}
          onPointerCancel={() => {
            setRect(null)
            anchor.current = null
          }}
          onPointerUp={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              e.currentTarget.releasePointerCapture(e.pointerId)
            if (draw && rect && job && rect.w * job.width >= 12 && rect.h * job.height >= 12)
              onRect(rect)
            anchor.current = null
            setRect(null)
          }}
        >
          {movie && !still ? (
            <video
              ref={video}
              src={source}
              muted={muted}
              preload="auto"
              poster={uri(job, 'thumb')}
              onLoadedMetadata={(e) => {
                e.currentTarget.currentTime = begin
              }}
              onTimeUpdate={synchronize}
              onSeeked={synchronize}
              onPlay={() => {
                setPlaying(true)
                after.current?.play().catch(() => {})
              }}
              onPause={() => {
                setPlaying(false)
                after.current?.pause()
              }}
              onError={() => setLost(true)}
            />
          ) : (
            <img src={source} onError={() => setLost(true)} />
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
                <video
                  muted
                  ref={after}
                  onLoadedMetadata={synchronize}
                  preload="auto"
                  src={uri(job, 'output')}
                  onError={() => setLost(true)}
                />
              ) : (
                <img src={demo ? source : uri(job!, 'output')} onError={() => setLost(true)} />
              )}
            </div>
          )}
          {still && output && <video className="static-result" src={uri(job, 'output')} controls />}
          {show && (
            <>
              <div className="split" style={{ left: split + '%' }}>
                <span>
                  <ChevronsLeftRight size={18} />
                </span>
              </div>
              <span className="stamp left">{demo ? '像素化' : '修复前'}</span>
              <span className="stamp right">{demo ? '清晰原图' : '修复后'}</span>
            </>
          )}
          {selected && !output && (
            <div
              className="rect"
              style={{
                left: selected.x * 100 + '%',
                top: selected.y * 100 + '%',
                width: selected.w * 100 + '%',
                height: selected.h * 100 + '%',
              }}
            >
              <i />
              <i />
              <i />
              <i />
            </div>
          )}
          {lost && (
            <div className="lost">
              <ImageOff />
              无法预览，请检查源文件或引擎目录
            </div>
          )}
        </div>
      </div>
      {movie && !still ? (
        <div className="playbar">
          <button className="icon" title={playing ? '暂停' : '播放'} onClick={toggle}>
            {playing ? <Pause /> : <Play />}
          </button>
          {draw && job?.rect && (
            <button className="icon" title="清除选区" onClick={() => onRect(null)}>
              <RotateCcw />
            </button>
          )}
          <span>{seconds(cursor)}</span>
          <input
            type="range"
            aria-label="视频进度"
            min={0}
            max={Math.max(0.01, end - begin)}
            step={0.01}
            value={cursor}
            onChange={(e) => {
              if (video.current) {
                video.current.currentTime = Number(e.target.value) + begin
                synchronize()
              }
            }}
          />
          <span>{seconds(end - begin)}</span>
          <button className="icon" onClick={() => setMuted(!muted)} title={muted ? '开启声音' : '静音'}>
            {muted ? <VolumeX /> : <Volume2 />}
          </button>
        </div>
      ) : (
        <div className="viewerhint">
          {demo ? (
            '拖动分隔线体验对比 · 原创示例，未运行模型'
          ) : still ? (
            '当前格式提供静帧预览'
          ) : draw ? (
            <>
              <Scan size={14} /> 在画面上拖动框选，重新拖动可重画
            </>
          ) : show ? (
            '拖动分隔线查看修复前后'
          ) : (
            '原始尺寸 ' + job.width + ' × ' + job.height
          )}
          {draw && job?.rect && (
            <button onClick={() => onRect(null)}>
              <RotateCcw size={12} />
              清除
            </button>
          )}
        </div>
      )}
    </section>
  )
}
