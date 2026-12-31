export type Rect = { x: number; y: number; w: number; h: number }
export type Sensitivity = 'low' | 'normal' | 'high'
export type ProcessingMode = 'repair' | 'upscale'
export type Preferences = {
  defaultMode: ProcessingMode
  concurrency: number
  manual: boolean
  engineDir: string
  workspaceDir: string
  outputDir: string
  strength: number
  sensitivity: Sensitivity
  retentionDays: number
  gpuMemory: number
}
export type FolderKey = 'workspaceDir' | 'outputDir' | 'engineDir'
export type Job = {
  mode?: ProcessingMode
  manual: boolean
  id: string
  name: string
  source: string
  kind: 'video' | 'image'
  width: number
  height: number
  duration: number
  fps: number
  bytes: number
  preview: 'direct' | 'proxy' | 'still'
  status: 'ready' | 'queued' | 'running' | 'done' | 'cancelled' | 'error'
  progress: number
  stage: string
  output?: string
  createdAt: number
  updatedAt: number
  eta?: number
  startedAt?: number
  finishedAt?: number
  strength: number
  sensitivity: Sensitivity
  start: number
  clipDuration: number
  rect: Rect | null
  rects?: Rect[]
  waitReason?: 'resources' | null
  retryAt?: number | null
}
export type Patch = Partial<
  Pick<
    Job,
    'mode' | 'manual' | 'strength' | 'sensitivity' | 'start' | 'clipDuration' | 'rect' | 'rects'
  >
>
export type Snapshot = {
  jobs: Job[]
  settings: Preferences
  paused: boolean
  engineReady: boolean
  upscaleReady: boolean
}
export type Capacity = { free: number; total: number }
export type Resources = {
  gpu: (Capacity & { name: string }) | null
  ram: Capacity | null
  commit: Capacity | null
  limits: { ram: number; commit: number; autoVideo: number; other: number; upscale: number }
}
type ImportResult = { ids: string[]; rejected: string[] }
interface StudioAPI {
  state(): Promise<Snapshot>
  resources(): Promise<Resources | null>
  pick(): Promise<ImportResult>
  drop(files: File[]): Promise<ImportResult>
  folder(key: FolderKey): Promise<string | null>
  configure(settings: Preferences): Promise<Preferences>
  edit(id: string, patch: Patch): Promise<Job>
  queue(ids: string[]): Promise<void>
  pause(value: boolean): Promise<void>
  cancel(id: string): Promise<void>
  duplicate(id: string): Promise<Job>
  remove(id: string): Promise<void>
  control(action: 'minimize' | 'toggle' | 'close'): Promise<void>
  reveal(id?: string): Promise<void>
  cleanup(): Promise<{ deleted: number; bytes: number }>
  subscribe(listener: (snapshot: Snapshot) => void): () => void
}
declare global {
  interface Window {
    studio: StudioAPI
  }
}
export const api = window.studio
export const uri = (job: Job, variant: 'thumb' | 'source' | 'output' | 'poster') =>
  '/media/' + job.id + '/' + variant
export const seconds = (n: number) =>
  [...(n >= 3600 ? [Math.floor(n / 3600)] : []), Math.floor(n / 60) % 60, Math.floor(n % 60)]
    .map((v) => String(v).padStart(2, '0'))
    .join(':')
export const size = (bytes: number) =>
  bytes < 1e6
    ? (bytes / 1024).toFixed(0) + ' KB'
    : bytes < 1e9
      ? (bytes / 1048576).toFixed(1) + ' MB'
      : (bytes / 1073741824).toFixed(1) + ' GB'
export const statusName = {
  queued: '排队中',
  ready: '待处理',
  running: '处理中',
  done: '已完成',
  error: '失败',
  cancelled: '已取消',
}
export const busy = (job: Job) => ['running', 'queued'].includes(job.status)
export const editable = (job: Job) => !busy(job) && job.status !== 'done'
export const message = (e: unknown) =>
  String(e instanceof Error ? e.message : e).replace(
    /^Error invoking remote method '[^']+': (?:\w+Error|Error): /,
    '',
  )
