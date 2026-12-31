'use strict'
const path = require('node:path')
const { execFile } = require('node:child_process')

// Only the trusted local runtime can supply the same counters used by the worker.
function probeResources(engineDir) {
  return new Promise((resolve) => {
    execFile(
      path.join(engineDir, 'python.exe'),
      ['-I', '-S', '-B', path.resolve(__dirname, '../engine/luma_resources.py')],
      {
        cwd: engineDir,
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 16384,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error) return resolve(null)
        try {
          const data = JSON.parse(stdout)
          for (const key of ['gpu', 'ram', 'commit']) {
            const counter = data[key]
            if (
              !counter ||
              !Number.isFinite(counter.free) ||
              !Number.isFinite(counter.total) ||
              counter.total <= 0 ||
              counter.free < 0
            )
              data[key] = null
          }
          if (
            !['ram', 'commit', 'autoVideo', 'other', 'upscale'].every(
              (k) => Number.isFinite(data.limits?.[k]) && data.limits[k] > 0,
            )
          )
            return resolve(null)
          resolve(data)
        } catch {
          resolve(null)
        }
      },
    )
  })
}

const labels = { gpu: '显存', ram: '内存', commit: '提交余量' }

// Workers load weights asynchronously. Two consecutive readings can report the
// same free memory while both children are still starting. Reserve against the
// initial free pool and always honour a fresh, lower reading as well.
function planStart(sample, job, settings, active) {
  const keys = Object.keys(labels)
  if (!sample?.limits || keys.some((k) => !Number.isFinite(sample[k]?.free))) {
    return { reason: '无法读取系统资源，请检查显卡驱动' }
  }
  const { limits } = sample
  const gpuMinimum =
    job.mode === 'upscale'
      ? limits.upscale
      : job.kind === 'video' && !job.rect
        ? limits.autoVideo
        : limits.other
  const required = { gpu: gpuMinimum, ram: limits.ram, commit: limits.commit }
  const pool = {},
    free = {},
    short = []
  for (const k of keys) {
    const measured = sample[k].free
    const reserved = active.reduce((n, a) => n + a.reserve[k], 0)
    pool[k] = Math.min(sample[k].total, Math.max(measured, ...active.map((a) => a.pool[k])))
    free[k] = Math.min(measured, pool[k] - reserved)
    if (free[k] + 1e-8 < required[k]) short.push(labels[k])
  }
  if (short.length)
    return { reason: (active.length ? '含运行任务预留，' : '') + short.join('、') + '不足' }
  const slots = Math.max(1, (settings.concurrency ?? 1) - active.length)
  // Share available VRAM without lowering a worker below its model's startup
  // requirement. The worker independently keeps 0.6 GiB for the CUDA context.
  const share = Math.max(gpuMinimum, free.gpu / slots)
  // Upscaling can use smaller tiles when sharing the GPU. A single worker
  // only needs capacity for the larger tile, even on a high-memory GPU.
  const gpuMemory =
    job.mode === 'upscale'
      ? Number(
          (
            Math.min(free.gpu, (settings.concurrency ?? 1) > 1 || active.length ? gpuMinimum : 5) - 0.6
          ).toFixed(3),
        )
      : slots === 1 && !active.length
        ? settings.gpuMemory
        : Math.min(settings.gpuMemory, Number((share - 0.6).toFixed(3)))
  const reserve = { ...required, gpu: Math.min(free.gpu, Math.max(gpuMinimum, gpuMemory + 0.6)) }
  return { pool, reserve, gpuMemory }
}
module.exports = { probeResources, planStart }
