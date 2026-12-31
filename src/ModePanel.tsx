import { CircleAlert, Expand, Scaling, ScanLine } from 'lucide-react'
import type { Job, ProcessingMode } from './model'
import './modes.css'

type PickerProps = {
  disabled: boolean
  mode: ProcessingMode
  onChange: (mode: ProcessingMode) => void
}

export function ModePicker({ disabled, mode, onChange }: PickerProps) {
  return (
    <div className="seg mode-picker" role="group" aria-label="处理模式">
      {(['repair', 'upscale'] as const).map((value) => (
        <button
          type="button"
          key={value}
          data-mode={value}
          disabled={disabled}
          aria-pressed={mode === value}
          className={mode === value ? 'on' : ''}
          onClick={() => {
            if (mode !== value) onChange(value)
          }}
        >
          {value === 'repair' ? <ScanLine size={15} aria-hidden /> : <Scaling size={15} aria-hidden />}
          {value === 'repair' ? '局部修复' : '超分放大'}
        </button>
      ))}
    </div>
  )
}

type UpscaleProps = {
  job?: Job
  ready: boolean
  configure: () => void
}

export function UpscalePanel({ job, ready, configure }: UpscaleProps) {
  const overLimit = !!job && Math.max(job.width, job.height) * 2 > 8192
  const dimensions = (factor: number) => (job ? job.width * factor + ' × ' + job.height * factor : '—')
  return (
    <section className="upscale-panel" aria-label="超分放大">
      <div className="model">
        <div className="modelmark">
          <Expand aria-hidden />
        </div>
        <div>
          <strong>
            Real-ESRGAN <small>x2plus</small>
          </strong>
          <p>本地处理 · 全图 2× 增强</p>
        </div>
      </div>
      <dl className="upscale-size" aria-label="分辨率（像素）">
        <div>
          <dt>输入尺寸</dt>
          <dd>{dimensions(1)}</dd>
        </div>
        <div className={overLimit ? 'exceeds-limit' : ''}>
          <dt>预计输出</dt>
          <dd>{dimensions(2)}</dd>
        </div>
      </dl>
      <p className="note">
        {!job ? '导入素材后可查看输出尺寸。' : null}
        {job?.kind === 'video' &&
          (job.width * job.height >= 3840 * 2160
            ? '4K 逐帧放大耗时较长，建议先试跑 5 秒。'
            : '影片逐帧处理。')}
        {job?.rect ? '整幅放大，切回局部修复可恢复选区。' : '结果另存，保留原件。'}
      </p>
      {overLimit && (
        <div className="upscale-limit" role="alert">
          <CircleAlert size={15} aria-hidden />
          <span>输出单边超过 8192 像素，请选择长边不超过 4096 像素的素材。</span>
        </div>
      )}
      {!ready && (
        <div className="upscale-missing" role="status">
          <CircleAlert size={15} aria-hidden />
          <span>超分模型未就绪</span>
          <button type="button" className="link" onClick={configure}>
            打开设置
          </button>
        </div>
      )}
    </section>
  )
}
