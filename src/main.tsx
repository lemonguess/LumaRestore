import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUpFromLine,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Copy,
  FolderOpen,
  GalleryHorizontalEnd,
  Images,
  Film,
  Layers3,
  LoaderCircle,
  PanelLeft,
  Pause,
  Play,
  Plus,
  ScanLine,
  Settings2,
  SlidersHorizontal,
  SquareDashed,
  Sparkles,
  Trash2,
  X,
  OctagonAlert,
  RotateCcw,
  FolderOutput,
  HardDrive,
  ChevronDown,
} from 'lucide-react'
import Viewer from './Viewer'
import { ModePicker, UpscalePanel } from './ModePanel'
import { useResources, ResourcePanel, ResourceMessage } from './Resources'
import { Settings, SensitivityPicker, Strength } from './Settings'
import {
  api,
  busy,
  editable,
  message,
  seconds,
  size,
  statusName,
  uri,
  type Job,
  type Patch,
  type Snapshot,
} from './model'
import './style.css'

const filters = [
  { id: 'all', label: '全部素材', icon: GalleryHorizontalEnd, match: (_j: Job) => true },
  { id: 'video', label: '影片', icon: Film, match: (j: Job) => j.kind === 'video' },
  { id: 'image', label: '照片', icon: Images, match: (j: Job) => j.kind === 'image' },
  { id: 'queue', label: '处理中', icon: Clock3, match: busy },
  { id: 'done', label: '已完成', icon: CheckCircle2, match: (j: Job) => j.status === 'done' },
  { id: 'error', label: '需检查', icon: OctagonAlert, match: (j: Job) => j.status === 'error' },
]
function Mark() {
  return (
    <svg width="38" height="38" viewBox="0 0 40 40" className="brandmark" aria-hidden>
      <defs>
        <linearGradient id="o" x1="0" x2="1" y2="1">
          <stop stopColor="#86e5ff" />
          <stop offset=".5" stopColor="#338cff" />
          <stop offset="1" stopColor="#6653e9" />
        </linearGradient>
      </defs>
      <rect
        x="1"
        y="1"
        width="38"
        height="38"
        rx="11"
        fill="url(#o)"
        stroke="white"
        strokeOpacity=".48"
      />
      <path d="M7 26 17 10Q18 8 20 10L31 28H9Q6 28 7 26Z" fill="white" fillOpacity=".92" />
      <path d="M12 28 24 15Q25 14 26 16L34 28Z" fill="#a1e8ff" />
      <path d="M12 28 22 17 30 28Z" fill="#739eff" />
      <circle cx="29" cy="10" r="2.5" fill="white" />
    </svg>
  )
}
function App() {
  const [state, setState] = useState<Snapshot | null>(null)
  const [selected, select] = useState(''),
    [filter, filterBy] = useState('all'),
    [cursor, setCursor] = useState(0)
  const [isSettings, settings] = useState(false),
    [collapsed, collapse] = useState(false),
    [dragging, drag] = useState(false),
    [loading, setLoading] = useState(false)
  const [notice, say] = useState(''),
    timer = useRef(0),
    dragCount = useRef(0)
  const [folded, fold] = useState(false)
  const notify = useCallback((s: string) => {
    say(s)
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => say(''), 5200)
  }, [])
  useEffect(() => {
    const off = api.subscribe(setState)
    api
      .state()
      .then(setState)
      .catch((e) => notify(message(e)))
    return off
  }, [notify])
  const jobs = state?.jobs || []
  const currentFilter = filters.find((f) => f.id === filter) ?? filters[0]
  const list = jobs.filter(currentFilter.match)
  const job = list.find((j) => j.id === selected) ?? list[0]
  const mode = job ? (job.mode ?? 'repair') : (state?.settings.defaultMode ?? 'repair')
  const upscale = mode === 'upscale'
  const wantDraw = !upscale && (job ? job.manual || !!job.rect : state?.settings.manual)
  const drawing = !!job && !!wantDraw && editable(job)
  const reading = useResources(
    state?.settings.engineDir,
    (job ? job.kind === 'video' : filter !== 'image') && !wantDraw,
    job?.status === 'error' ? job.finishedAt : undefined,
    upscale,
  )
  const processing = jobs.filter(busy)
  const running = processing.filter((j) => j.status === 'running').length
  const waiting = processing.filter((j) => j.waitReason === 'resources').length
  const tooLarge = (j: Job) => j.mode === 'upscale' && Math.max(j.width, j.height) > 4096
  const ready = list.filter(
    (j) => j.status === 'ready' && (j.mode === 'upscale' ? !tooLarge(j) : !j.manual || j.rect),
  )
  async function handle<T>(promise: Promise<T>) {
    try {
      return await promise
    } catch (e) {
      notify(message(e))
      return undefined
    }
  }
  async function add(files?: File[]) {
    if (loading) return
    setLoading(true)
    const result = await handle(files ? api.drop(files) : api.pick())
    setLoading(false)
    if (!result) return
    if (result.ids.length) {
      filterBy('all')
      select(result.ids[0])
      fold(false)
    }
    if (result.rejected.length) notify(result.rejected.length + ' 项未导入 · ' + result.rejected[0])
  }
  function edit(patch: Patch) {
    if (job) void handle(api.edit(job.id, patch))
  }
  function queue(ids: string[]) {
    if (!state) return
    const requested = new Set(ids)
    const missing = jobs.find(
      (j) => requested.has(j.id) && !(j.mode === 'upscale' ? state.upscaleReady : state.engineReady),
    )
    if (missing) {
      notify(
        missing.mode === 'upscale'
          ? '请先配置 Real-ESRGAN x2plus 超分模型'
          : '请先配置 Kiyo-LTX 修复模型',
      )
      settings(true)
      return
    }
    if (ids.length) void handle(api.queue(ids))
    if (state.paused) notify('已加入暂停的队列，点击继续队列开始处理')
  }
  function changeFilter(id: string) {
    filterBy(id)
    select('')
    fold(false)
  }
  async function copy() {
    const duplicate = await handle(api.duplicate(job.id))
    if (duplicate) {
      filterBy('all')
      select(duplicate.id)
      fold(false)
    }
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isSettings) return
      if (e.ctrlKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        void add()
      }
      if (e.ctrlKey && e.key === ',') {
        e.preventDefault()
        settings(true)
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  if (!state) return <div className="loading">{notice || '正在打开工作台…'}</div>
  const choose = () => void add()
  const reveal = (id?: string) => void handle(api.reveal(id))
  const active = job && busy(job),
    done = job?.status === 'done',
    failed = job?.status === 'error'
  const prefs = state.settings
  const modelReady = upscale ? state.upscaleReady : state.engineReady
  const destination = job?.output
    ? job.output.slice(0, Math.max(job.output.lastIndexOf('/'), job.output.lastIndexOf('\\')))
    : prefs.outputDir
  const range = job?.kind === 'video' && editable(job)
  return (
    <div
      className={'studio' + (collapsed ? ' collapsed' : '')}
      onDragOver={(e) => e.preventDefault()}
      onDragEnter={(e) => {
        e.preventDefault()
        if (!isSettings && e.dataTransfer.types.includes('Files')) {
          dragCount.current++
          drag(true)
        }
      }}
      onDragLeave={() => {
        if (--dragCount.current <= 0) {
          drag(false)
          dragCount.current = 0
        }
      }}
      onDrop={(e) => {
        e.preventDefault()
        drag(false)
        dragCount.current = 0
        if (!isSettings) void add([...e.dataTransfer.files])
      }}
    >
      <aside>
        <div className="signature">
          <Mark />
          <strong>LumaRestore</strong>
        </div>
        <button className="primary import" onClick={choose} disabled={loading}>
          {loading ? <LoaderCircle className="spin" /> : <Plus />}
          {loading ? '导入中' : '导入素材'}
        </button>
        <nav>
          {filters.map((f, i) => (
            <div key={f.id}>
              {(i === 0 || i === 3) && <h5>{i === 0 ? '媒体库' : '任务队列'}</h5>}
              <button className={filter === f.id ? 'nav on' : 'nav'} onClick={() => changeFilter(f.id)}>
                <f.icon />
                {f.label}
                <span>{jobs.filter(f.match).length}</span>
              </button>
            </div>
          ))}
        </nav>
        <div className="sidebottom">
          <ResourcePanel
            reading={reading}
            installed={modelReady}
            running={running > 0}
            waiting={waiting > 0 && !state.paused}
          />
          <button className="nav" onClick={() => reveal()}>
            <FolderOpen />
            输出文件夹
          </button>
          <button className="nav" onClick={() => settings(true)}>
            <Settings2 />
            偏好设置<span>Ctrl ,</span>
          </button>
        </div>
      </aside>
      <main>
        <header>
          <button className="icon" onClick={() => collapse(!collapsed)} title="切换侧边栏">
            <PanelLeft />
          </button>
          <h2>{filter === 'all' ? '处理工作台' : currentFilter.label}</h2>
          <div className="spacer" />
          <button className="queue-summary" title="设置任务并发数" onClick={() => settings(true)}>
            <Layers3 size={15} />
            运行 {running} / {prefs.concurrency}
            {waiting > 0 && !state.paused && <span>等待资源 {waiting}</span>}
          </button>
          {(state.paused || processing.length > 0) && (
            <button className="soft" onClick={() => void handle(api.pause(!state.paused))}>
              {state.paused ? <Play /> : <Pause />}
              {state.paused ? '继续队列' : '暂停排队'}
            </button>
          )}
          {collapsed && (
            <button className="icon" onClick={() => settings(true)} title="偏好设置">
              <Settings2 />
            </button>
          )}
          <button className="soft" title="Ctrl + O" onClick={choose}>
            <ArrowUpFromLine />
            导入
          </button>
          <div className="lights">
            <button className="red" title="关闭" aria-label="关闭" onClick={() => api.control('close')}>
              ×
            </button>
            <button
              className="yellow"
              title="最小化"
              aria-label="最小化"
              onClick={() => api.control('minimize')}
            >
              −
            </button>
            <button
              className="green"
              title="最大化或还原"
              aria-label="最大化或还原"
              onClick={() => api.control('toggle')}
            >
              +
            </button>
          </div>
        </header>
        <div className="work">
          <div className="center">
            <Viewer
              key={(job?.id || 'demo') + String(done)}
              job={job}
              draw={drawing}
              onCursor={setCursor}
              onRects={(rects) => edit({ rects })}
            />
            <section className={'queue glass' + (folded ? ' folded' : '')}>
              <div className="queuehead">
                <button className="subtitle" onClick={() => fold(!folded)}>
                  <ChevronDown className={folded ? 'turn' : ''} />
                  任务列表 <b>{list.length}</b>
                </button>
                <div className="spacer" />
                {ready.length > 0 && (
                  <button className="link" onClick={() => queue(ready.map((j) => j.id))}>
                    <Play size={13} />
                    开始全部 ({ready.length})
                  </button>
                )}
                <button className="icon" onClick={choose} title="添加素材">
                  <Plus />
                </button>
              </div>
              {!folded &&
                (list.length === 0 ? (
                  <button className="dropbox" onClick={choose}>
                    <div className="droplogo">
                      <Layers3 />
                    </div>
                    <div>
                      <strong>{jobs.length ? '当前分类暂无素材' : '拖入照片或影片，开始处理'}</strong>
                      <p>支持多选 · JPG、PNG、WebP、MP4、MOV、MKV 等</p>
                    </div>
                    <ChevronRight size={16} />
                  </button>
                ) : (
                  <div className="rows">
                    {list.map((row) => (
                      <div
                        key={row.id}
                        className={'row ' + (job.id === row.id ? 'selected' : '')}
                        onClick={() => select(row.id)}
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') select(row.id)
                        }}
                      >
                        <img src={uri(row, 'thumb')} loading="lazy" />
                        <div className="file">
                          <strong title={row.source}>{row.name}</strong>
                          <small>
                            {row.mode === 'upscale' && '超分 2× · '}
                            {row.kind === 'video' ? seconds(row.duration) + ' · ' : ''}
                            {row.width} × {row.height} · {size(row.bytes)}
                          </small>
                        </div>
                        <div
                          className={
                            'status ' + row.status + (row.waitReason === 'resources' ? ' waiting' : '')
                          }
                          title={row.status === 'error' ? '上次失败 · ' + row.stage : row.stage}
                        >
                          {row.status === 'running' ? (
                            <>
                              <div className="progressText">
                                {row.stage} · {Math.floor(row.progress)}%
                              </div>
                              <div className="bar">
                                <i style={{ width: row.progress + '%' }} />
                              </div>
                            </>
                          ) : (
                            <>
                              <i />
                              {row.status === 'ready' && tooLarge(row)
                                ? '超出尺寸限制'
                                : row.status === 'ready' &&
                                    row.mode !== 'upscale' &&
                                    row.manual &&
                                    !row.rect
                                  ? '待框选'
                                  : row.status === 'queued' && state.paused
                                    ? '已暂停'
                                    : row.waitReason === 'resources'
                                      ? '等待资源'
                                      : statusName[row.status]}
                            </>
                          )}
                        </div>
                        {row.output && (
                          <button
                            className="icon"
                            title="显示结果"
                            onClick={(e) => {
                              e.stopPropagation()
                              reveal(row.id)
                            }}
                          >
                            <FolderOutput />
                          </button>
                        )}
                        <button
                          className="icon sub"
                          title={busy(row) ? '取消任务' : '移出列表，保留原件和结果'}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handle(busy(row) ? api.cancel(row.id) : api.remove(row.id))
                          }}
                        >
                          {busy(row) ? <X /> : <Trash2 />}
                        </button>
                      </div>
                    ))}
                  </div>
                ))}
            </section>
          </div>
          <section className="inspector glass">
            <div className="inshead">
              <SlidersHorizontal size={17} />
              <h3>{job ? '处理设置' : '新任务默认模式'}</h3>
              <span className="spacer" />
              <button
                className="icon"
                title="恢复默认参数"
                disabled={!job || !editable(job)}
                onClick={() => {
                  edit({
                    mode: prefs.defaultMode,
                    manual: prefs.manual,
                    rect: null,
                    strength: prefs.strength,
                    sensitivity: prefs.sensitivity,
                    start: 0,
                    clipDuration: 0,
                  })
                }}
              >
                <RotateCcw size={15} />
              </button>
            </div>
            <div className="inscontent">
              <ModePicker
                disabled={!!job && !editable(job)}
                mode={mode}
                onChange={(value) =>
                  job
                    ? edit({ mode: value })
                    : void handle(api.configure({ ...prefs, defaultMode: value }))
                }
              />
              {upscale ? (
                <UpscalePanel job={job} ready={state.upscaleReady} configure={() => settings(true)} />
              ) : (
                <>
                  <div className="model">
                    <div className="modelmark">
                      <Sparkles />
                    </div>
                    <div>
                      <strong>
                        Kiyo-LTX <small>v1.2</small>
                      </strong>
                      <p>LTX-2.5 · 本地推理</p>
                    </div>
                  </div>
                  <div className="rule" />
                  <label>修复范围</label>
                  <div className="seg mode">
                    <button
                      className={!wantDraw ? 'on' : ''}
                      disabled={!job || !editable(job)}
                      onClick={() => {
                        edit({ manual: false, rect: null })
                      }}
                    >
                      <ScanLine />
                      自动检测
                    </button>
                    <button
                      disabled={!job || !editable(job)}
                      onClick={() => edit({ manual: true })}
                      className={wantDraw ? 'on' : ''}
                    >
                      <SquareDashed />
                      手动画框
                    </button>
                  </div>
                  <p className="note">
                    {wantDraw
                      ? job?.rect
                        ? '拖动选区可移动，拖动角点可缩放。'
                        : '在空白处拖动以添加选区，每项最多 8 个。'
                      : '识别局部马赛克，保留周围画面。'}
                  </p>
                  <Strength
                    key={job?.id || 'default'}
                    disabled={!job || !editable(job)}
                    value={job?.strength ?? prefs.strength}
                    onChange={(strength) => edit({ strength })}
                  />
                  {!wantDraw && (
                    <>
                      <label>检测灵敏度</label>
                      <SensitivityPicker
                        disabled={!job || !editable(job)}
                        value={job?.sensitivity ?? prefs.sensitivity}
                        onChange={(sensitivity) => edit({ sensitivity })}
                      />
                    </>
                  )}
                </>
              )}
              {range && (
                <>
                  <div className="rule" />
                  <label>
                    导出范围
                    <button className="link" onClick={() => edit({ start: 0, clipDuration: 0 })}>
                      整片
                    </button>
                  </label>
                  <div className="trim">
                    <button
                      className="soft"
                      disabled={cursor >= job.duration - 0.05}
                      onClick={() =>
                        edit({ start: Math.min(job.duration - 0.05, cursor), clipDuration: 0 })
                      }
                    >
                      从 {seconds(cursor)} 开始
                    </button>
                    <button
                      className="soft"
                      onClick={() => edit({ clipDuration: Math.min(5, job.duration - job.start) })}
                    >
                      {upscale ? '试跑 5 秒' : '试修 5 秒'}
                    </button>
                  </div>
                  <p className="note">
                    仅导出 {seconds(job.start)} –{' '}
                    {seconds(job.clipDuration ? job.start + job.clipDuration : job.duration)}
                  </p>
                </>
              )}
              <div className="rule" />
              <button
                className="destination"
                title={destination}
                onClick={() => (done ? reveal(job.id) : settings(true))}
              >
                <HardDrive />
                <div>
                  <small>{done ? '已保存到' : '统一输出到'}</small>
                  <strong>{destination.split(/[\\/]/).filter(Boolean).pop() || destination}</strong>
                </div>
                <ChevronRight />
              </button>
            </div>
            <div className="insfoot">
              {job?.status === 'queued' && (
                <div
                  className={'queue-note' + (job.waitReason === 'resources' ? ' shortage' : '')}
                  role="status"
                >
                  <strong>
                    <Clock3 size={14} />
                    {state.paused
                      ? '已暂停排队'
                      : job.waitReason === 'resources'
                        ? '等待资源'
                        : '排队中'}
                  </strong>
                  <p>
                    {state.paused
                      ? '继续队列后会重新检查资源。'
                      : job.waitReason === 'resources'
                        ? job.retryAt
                          ? job.stage + ' · ' + new Date(job.retryAt).toLocaleTimeString()
                          : job.stage + '。资源充足后自动开始。'
                        : '轮到此任务时自动检查内存和显存。'}
                  </p>
                </div>
              )}
              {job?.status === 'running' && (
                <div className="live">
                  <div>
                    <strong>{job.stage}</strong>
                    <b>{Math.floor(job.progress)}%</b>
                  </div>
                  <div className="bar">
                    <i style={{ width: job.progress + '%' }} />
                  </div>
                  <p>
                    {job.fps ? job.fps.toFixed(1) + ' fps · ' : ''}
                    {job.eta != null ? '剩余约 ' + seconds(job.eta) : '正在估算剩余时间'}
                  </p>
                </div>
              )}
              {job && !active && !done && <ResourceMessage reading={reading} job={job} />}
              {done && (
                <button className="link again" onClick={copy}>
                  <Copy />
                  新建副本再次处理
                </button>
              )}
              <button
                className="primary run"
                disabled={!active && !done && !!job && ((drawing && !job.rect) || tooLarge(job))}
                onClick={() => {
                  if (!modelReady && !done && !active) {
                    settings(true)
                    return
                  }
                  if (!job) {
                    choose()
                    return
                  }
                  if (done) reveal(job.id)
                  else if (active) void handle(api.cancel(job.id))
                  else queue([job.id])
                }}
              >
                {done ? (
                  <>
                    <Check />
                    查看导出文件
                  </>
                ) : active ? (
                  <>
                    <X />
                    取消任务
                  </>
                ) : !modelReady ? (
                  <>
                    <Settings2 />
                    配置引擎
                  </>
                ) : !job ? (
                  <>
                    <Plus />
                    选择照片或影片
                  </>
                ) : failed ? (
                  <>
                    <RotateCcw />
                    {upscale ? '重试超分' : '重试修复'}
                  </>
                ) : (
                  <>
                    <Sparkles />
                    {processing.length || reading.low.length
                      ? '加入队列'
                      : upscale
                        ? '开始超分'
                        : '开始修复'}
                  </>
                )}
              </button>
              <p className="legal">
                {upscale ? 'AI 增强细节仅供参考，保留原文件' : 'AI 补全仅供参考，原文件保持不变'}
              </p>
            </div>
          </section>
        </div>
      </main>
      {isSettings && <Settings initial={prefs} close={() => settings(false)} notify={notify} />}
      {dragging && (
        <div className="drag">
          <ArrowUpFromLine />
          松开即可导入
        </div>
      )}
      {notice && (
        <button className="toast" onClick={() => say('')}>
          {notice}
          <X size={14} />
        </button>
      )}
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
