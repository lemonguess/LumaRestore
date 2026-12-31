import { useState, useEffect, useRef } from 'react'
import { X, FolderOpen, HardDrive, Boxes, FolderOutput, History, Layers } from 'lucide-react'
import { api, message, size, type Preferences, type FolderKey, type Sensitivity } from './model'
export function SensitivityPicker({
  value,
  onChange,
  disabled = false,
}: {
  value: Sensitivity
  onChange: (v: Sensitivity) => void
  disabled?: boolean
}) {
  return (
    <div className="seg sens">
      {(['low', 'normal', 'high'] as const).map((s, i) => (
        <button
          disabled={disabled}
          key={s}
          onClick={() => onChange(s)}
          className={value === s ? 'on' : ''}
        >
          {['低', '标准', '高'][i]}
        </button>
      ))}
    </div>
  )
}
export function Strength({
  value,
  onChange,
  disabled = false,
}: {
  value: number
  onChange: (v: number) => void
  disabled?: boolean
}) {
  const [local, setLocal] = useState(value)
  const moving = useRef(false)
  useEffect(() => {
    if (!moving.current) setLocal(value)
  }, [value])
  return (
    <div className="strength">
      <label>
        修复强度 <b>{local.toFixed(2)}</b>
      </label>
      <input
        type="range"
        disabled={disabled}
        min={0.7}
        max={1.2}
        step={0.05}
        value={local}
        style={{ '--fill': (local - 0.7) * 200 + '%' } as React.CSSProperties}
        aria-label="修复强度"
        onPointerDown={(e) => {
          moving.current = true
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onLostPointerCapture={(e) => {
          moving.current = false
          onChange(Number(e.currentTarget.value))
        }}
        onChange={(e) => {
          setLocal(+e.target.value)
          if (!moving.current) onChange(+e.target.value)
        }}
      />
      <div className="ends">
        <span>保留原貌</span>
        <span>增强细节</span>
      </div>
    </div>
  )
}
export function Settings({
  initial,
  close,
  notify,
}: {
  initial: Preferences
  close: () => void
  notify: (text: string) => void
}) {
  const [data, set] = useState(initial),
    [error, setError] = useState(''),
    [report, setReport] = useState('')
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [close])
  async function folder(key: FolderKey) {
    try {
      const dir = await api.folder(key)
      if (dir) {
        setError('')
        set({ ...data, [key]: dir })
      }
    } catch (e) {
      setError(message(e))
    }
  }
  async function submit() {
    try {
      await api.configure(data)
      notify(
        data.concurrency !== initial.concurrency
          ? '设置已保存，任务并发数已更新'
          : '设置已保存，默认参数用于新导入的素材',
      )
      close()
    } catch (e) {
      setError(message(e))
    }
  }
  async function cleanup() {
    try {
      const r = await api.cleanup()
      setReport('已清理 ' + r.deleted + ' 个工作目录，释放 ' + size(r.bytes))
    } catch (e) {
      setError(message(e))
    }
  }
  return (
    <div
      className="scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <section className="modal" role="dialog" aria-label="偏好设置" aria-modal="true">
        <div className="mhead">
          <h2>偏好设置</h2>
          <button className="icon" title="关闭设置" onClick={close}>
            <X />
          </button>
        </div>
        <div className="mbody">
          <h4>文件位置</h4>
          <div className="sheet">
            {(
              [
                ['outputDir', '输出文件夹', FolderOutput],
                ['workspaceDir', '工作区文件夹', HardDrive],
                ['engineDir', 'Kukkiri 引擎目录', Boxes],
              ] as const
            ).map(([key, title, Icon]) => (
              <div className="dir" key={key}>
                <Icon />
                <div>
                  <strong>{title}</strong>
                  <p dir="ltr" title={data[key]}>
                    {data[key]}
                  </p>
                </div>
                <button className="linebtn" onClick={() => folder(key)}>
                  <FolderOpen size={14} /> 选择
                </button>
              </div>
            ))}
          </div>
          <p className="explain">
            超分模型放在引擎目录下的 models/super-resolution/RealESRGAN_x2plus.pth
          </p>
          <h4>任务队列</h4>
          <div className="sheet">
            <div className="dir concurrency">
              <Layers />
              <div>
                <strong>任务并发数</strong>
                <p id="concurrency-help">资源不足时自动等待，调低并发不打断运行中任务。</p>
              </div>
              <select
                aria-label="任务并发数"
                aria-describedby="concurrency-help"
                value={data.concurrency}
                onChange={(e) => set({ ...data, concurrency: Number(e.target.value) })}
              >
                {[1, 2, 3, 4].map((count) => (
                  <option key={count} value={count}>
                    {count === 1 ? '1 个（默认）' : count + ' 个'}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <h4>定时清理</h4>
          <div className="sheet">
            <div className="clean">
              <History />
              <strong>临时文件保留时间</strong>
              <select
                aria-label="保留时间"
                value={data.retentionDays}
                onChange={(e) => set({ ...data, retentionDays: +e.target.value })}
              >
                {[0, 1, 3, 7, 14, 30, 60, 90].map((d) => (
                  <option key={d} value={d}>
                    {d ? d + ' 天' : '不自动清理'}
                  </option>
                ))}
              </select>
              <button
                className="linebtn"
                disabled={!initial.retentionDays || data.retentionDays !== initial.retentionDays}
                onClick={cleanup}
              >
                清理到期文件
              </button>
            </div>
          </div>
          <p className="explain">
            启动时及运行期间每小时检查一次。只清理已结束任务的临时目录，保留原文件、导出结果和任务记录。
            {report}
          </p>
          <h4>新任务默认值</h4>
          <div className="sheet defaults">
            <div className="budget default-mode">
              处理模式
              <select
                aria-label="新任务处理模式"
                value={data.defaultMode}
                onChange={(e) =>
                  set({ ...data, defaultMode: e.target.value === 'upscale' ? 'upscale' : 'repair' })
                }
              >
                <option value="repair">局部修复</option>
                <option value="upscale">超分放大 2×</option>
              </select>
            </div>
            <div>
              <Strength value={data.strength} onChange={(strength) => set({ ...data, strength })} />
            </div>
            <div>
              <label>检测灵敏度</label>
              <SensitivityPicker
                value={data.sensitivity}
                onChange={(sensitivity) => set({ ...data, sensitivity })}
              />
            </div>
            <div className="budget">
              修复范围
              <select
                value={data.manual ? 'manual' : 'auto'}
                onChange={(e) => set({ ...data, manual: e.target.value === 'manual' })}
              >
                <option value="auto">自动检测</option>
                <option value="manual">手动画框</option>
              </select>
            </div>
            <div className="budget memory">
              显存预算
              <select
                value={data.gpuMemory}
                onChange={(e) => set({ ...data, gpuMemory: +e.target.value })}
              >
                {[8, 12, 16, 20, 24].map((n) => (
                  <option key={n} value={n}>
                    {n} GB
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
        <footer>
          {error && <span className="err">{error}</span>}
          <button className="soft" onClick={close}>
            取消
          </button>
          <button className="primary" onClick={submit}>
            保存设置
          </button>
        </footer>
      </section>
    </div>
  )
}
