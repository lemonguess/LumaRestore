import { useCallback, useEffect, useRef, useState } from 'react'
import { Cpu, RefreshCw, TriangleAlert } from 'lucide-react'
import { api, type Job, type Resources } from './model'

const descriptions = {
  gpu: ['空闲显存', '显卡可供模型使用的独立显存'],
  ram: ['可用内存', '系统当前可用的物理内存'],
  commit: ['提交余量', 'Windows 还能承诺分配的内存，受物理内存、分页文件和其他程序占用影响。'],
} as const
type Metric = keyof typeof descriptions

// Avoid rounding e.g. 5.99 up to 6.0 when a 6 GiB check will fail.
function value(n: number, minimum: number) {
  if (n < minimum && Number(n.toFixed(1)) >= minimum) return '<' + minimum
  return n.toFixed(1)
}

export function useResources(
  engineDir: string | undefined,
  autoVideo: boolean,
  failedAt: number | undefined,
  upscale: boolean,
) {
  const [data, update] = useState<Resources | null>(null)
  const [pending, setPending] = useState(false)
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++sequence.current
    setPending(true)
    const sample = await api.resources().catch(() => null)
    if (request === sequence.current) {
      update(sample)
      setPending(false)
    }
  }, [])
  useEffect(() => {
    if (!engineDir) return
    void refresh()
    const interval = window.setInterval(refresh, 7000)
    window.addEventListener('focus', refresh)
    return () => {
      ++sequence.current
      clearInterval(interval)
      window.removeEventListener('focus', refresh)
    }
  }, [refresh, engineDir, failedAt])
  const rows = data
    ? (['gpu', 'ram', 'commit'] as Metric[]).map((key) => {
        const counter = data[key]
        const minimum =
          key === 'gpu'
            ? data.limits[upscale ? 'upscale' : autoVideo ? 'autoVideo' : 'other']
            : data.limits[key]
        const [label, description] = descriptions[key]
        return {
          key,
          minimum,
          label,
          description,
          low: !!counter && counter.free < minimum,
          free: counter ? value(counter.free, minimum) : '—',
          total: counter?.total.toFixed(1) ?? '—',
          fraction: counter ? Math.min(1, counter.free / counter.total) : 0,
        }
      })
    : []
  return {
    data,
    rows,
    low: rows.filter((r) => r.low),
    missing: !data || rows.some((r) => r.free === '—'),
    pending,
    refresh,
  }
}
type Reading = ReturnType<typeof useResources>

export function ResourcePanel({
  reading,
  installed,
  running,
  waiting,
}: {
  reading: Reading
  installed: boolean
  running: boolean
  waiting: boolean
}) {
  const { data, low, missing, pending, rows, refresh } = reading
  const status = !installed
    ? '待配置引擎'
    : waiting
      ? running
        ? '运行中 · 另有任务等待'
        : '队列等待资源'
      : running
        ? '正在处理'
        : low.length
          ? '启动资源不足'
          : missing
            ? pending
              ? '正在读取资源'
              : '资源信息不完整'
            : '启动资源充足'
  return (
    <section className="gpu" aria-label="本机实时资源">
      <strong>
        <Cpu size={15} />
        <span>{data?.gpu?.name || '本机资源'}</span>
        <button
          className="icon"
          onClick={refresh}
          title="刷新资源"
          aria-label="刷新资源"
          disabled={pending}
        >
          <RefreshCw size={13} className={pending ? 'spin' : ''} />
        </button>
      </strong>
      {rows.length > 0 && <div className="memory-caption">实时可用 / 总量 · GiB</div>}
      {rows.map((r) => (
        <div
          key={r.key}
          className={'metric' + (r.low && !running ? ' low' : '')}
          title={r.description + '  当前启动要求 ≥ ' + r.minimum + ' GiB'}
        >
          <div className="usage">
            <span>{r.label}</span>
            <span>
              {r.free} / {r.total}
            </span>
          </div>
          <div className="bar">
            <i style={{ width: 100 * r.fraction + '%' }} />
          </div>
        </div>
      ))}
      <div className="readiness">
        <i
          className={
            installed && !missing && !low.length && !running && !waiting
              ? 'ok'
              : running
                ? 'working'
                : ''
          }
        />
        {status}
      </div>
    </section>
  )
}

export function ResourceMessage({ reading, job }: { reading: Reading; job: Job }) {
  const { low, missing, refresh, pending } = reading
  const failed = job.status === 'error'
  // Existing databases may contain the old combined memory message. Keep the exact
  // failure in history, while distinguishing it from the latest reading.
  const previous =
    failed && /^(启动资源不足|系统空闲内存或可提交内存只剩|当前空闲显存 )/.test(job.stage)
  const history = job.finishedAt
    ? '上次失败于 ' + new Date(job.finishedAt).toLocaleTimeString() + ' · ' + job.stage
    : job.stage
  return (
    <>
      {failed && !previous && <p className="err">{job.stage}</p>}
      {low.length > 0 ? (
        <div className="resource-warning" role="status" title={previous ? history : undefined}>
          <div>
            <strong>
              <TriangleAlert size={14} />
              {previous ? '上次因资源不足未完成' : '资源不足，入队后自动等待'}
            </strong>
            <button className="link" onClick={refresh} disabled={pending}>
              刷新
            </button>
          </div>
          <div className="units">
            <span>实时可用</span>
            <span>当前 / 最低要求 · GiB</span>
          </div>
          {low.map((r) => (
            <div key={r.key} title={r.description}>
              <span>{r.label}</span>
              <span>
                <b>{r.free}</b> / {r.minimum.toFixed(1)}
              </span>
            </div>
          ))}
        </div>
      ) : (
        previous && (
          <p className={missing ? 'warn' : 'recovered'} title={history}>
            {missing
              ? '上次处理时资源不足，暂时无法核实全部余量。'
              : '上次处理时资源不足，当前已满足启动要求，可以重试。'}
          </p>
        )
      )}
    </>
  )
}
