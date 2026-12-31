import { useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { Eraser, Redo2, Trash2, Undo2 } from 'lucide-react'
import type { Job, Rect } from './model'
import './regions.css'

const limit = 8
const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
const clamp = (n: number, low = 0, high = 1) => Math.max(low, Math.min(high, n))
type Point = { x: number; y: number }
type View = { boxes: Rect[]; selected: number }
type Drag = {
  base: View
  index: number
  mode: string
  origin: Point
  pointer: number
}
type Mouse = PointerEvent<HTMLDivElement>

function point(e: Mouse): Point {
  const b = e.currentTarget.getBoundingClientRect()
  return { x: clamp((e.clientX - b.left) / b.width), y: clamp((e.clientY - b.top) / b.height) }
}

// Calculate every update from the initial source-relative coordinates, avoiding
// rounding drift and the letterbox margins around the fitted video or image.
function changed(drag: Drag, p: Point, job: Job): View {
  const { index, mode, base, origin } = drag
  const boxes = [...base.boxes]
  const dx = p.x - origin.x,
    dy = p.y - origin.y
  if (mode === 'new') {
    boxes.push({
      x: Math.min(origin.x, p.x),
      y: Math.min(origin.y, p.y),
      w: Math.abs(dx),
      h: Math.abs(dy),
    })
  } else {
    const box = boxes[index]
    if (mode === 'move') {
      boxes[index] = { ...box, x: clamp(box.x + dx, 0, 1 - box.w), y: clamp(box.y + dy, 0, 1 - box.h) }
    } else {
      const minW = Math.min(1, 12.000001 / job.width),
        minH = Math.min(1, 12.000001 / job.height)
      const right = box.x + box.w,
        bottom = box.y + box.h
      const x = mode.includes('w') ? clamp(box.x + dx, 0, right - minW) : box.x
      const y = mode.includes('n') ? clamp(box.y + dy, 0, bottom - minH) : box.y
      const w = mode.includes('e')
        ? clamp(box.w + dx, minW, 1 - x)
        : mode.includes('w')
          ? right - x
          : box.w
      const h = mode.includes('s')
        ? clamp(box.h + dy, minH, 1 - y)
        : mode.includes('n')
          ? bottom - y
          : box.h
      boxes[index] = { x, y, w, h }
    }
  }
  return { boxes, selected: index }
}

export function useRegions(
  job: Job | undefined,
  draw: boolean,
  onRects: (boxes: Rect[]) => void,
  pause: () => void,
) {
  const mask = useId()
  const saved = job?.rects ?? (job?.rect ? [job.rect] : [])
  const fingerprint = JSON.stringify(saved)
  const [view, setView] = useState<View>({ boxes: saved, selected: saved.length - 1 })
  const [draft, setDraft] = useState<View | null>(null)
  const [notice, setNotice] = useState('')
  const drag = useRef<Drag | null>(null)
  const past = useRef<View[]>([])
  const future = useRef<View[]>([])
  const pending = useRef<string[]>([])
  const layer = useRef<HTMLDivElement>(null)
  const { boxes, selected } = draft || view

  // The main process batches IPC notifications. Do not rewind a newer gesture
  // when an older save arrives, but respect an external reset or a mode change.
  useLayoutEffect(() => {
    const ack = pending.current.lastIndexOf(fingerprint)
    if (draw && ack >= 0) {
      pending.current.splice(0, ack + 1)
      return
    }
    pending.current = []
    past.current = []
    future.current = []
    drag.current = null
    setDraft(null)
    setNotice('')
    setView({ boxes: saved, selected: saved.length - 1 })
  }, [draw, fingerprint, job?.id])

  function cancel() {
    const active = drag.current
    drag.current = null
    if (active && layer.current?.hasPointerCapture(active.pointer))
      layer.current.releasePointerCapture(active.pointer)
    setDraft(null)
    setNotice('')
  }
  function publish(next: View) {
    setView(next)
    setNotice('')
    pending.current = [...pending.current.slice(-63), JSON.stringify(next.boxes)]
    onRects(next.boxes)
  }
  function commit(next: View) {
    if (JSON.stringify(next.boxes) !== JSON.stringify(view.boxes)) {
      past.current = [...past.current.slice(-49), view]
      future.current = []
      publish(next)
    } else setView(next)
  }
  function travel(redo: boolean) {
    if (drag.current) return cancel()
    const next = (redo ? future : past).current.pop()
    if (!next) return
    ;(redo ? past : future).current.push(view)
    publish(next)
  }
  function remove() {
    if (drag.current || view.selected < 0) return
    const rest = view.boxes.filter((_, i) => i !== view.selected)
    commit({ boxes: rest, selected: Math.min(view.selected, rest.length - 1) })
  }
  useEffect(() => {
    if (!draw) return
    const key = (e: KeyboardEvent) => {
      if (
        document.querySelector('[role="dialog"]') ||
        e.isComposing ||
        e.altKey ||
        (e.target instanceof Element &&
          e.target.closest('input,textarea,select,[contenteditable=true]'))
      )
        return
      const control = e.ctrlKey || e.metaKey
      if (control && e.key.toLowerCase() === 'z') travel(e.shiftKey)
      else if (control && e.key.toLowerCase() === 'y') travel(true)
      else if (!control && e.key === 'Delete') remove()
      else if (e.key === 'Escape' && (drag.current || view.selected >= 0 || notice)) {
        if (!drag.current) setView({ ...view, selected: -1 })
        cancel()
      } else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })
  function begin(e: Mouse) {
    if (!draw || !job || e.button !== 0 || !e.isPrimary || drag.current) return
    e.preventDefault()
    pause()
    e.currentTarget.focus({ preventScroll: true })
    const target = e.target as HTMLElement
    const hit = e.shiftKey ? null : target.closest<HTMLElement>('.rect')
    const index = hit ? Number(hit.dataset.index) : view.boxes.length
    if (!hit && index >= limit) {
      setNotice('已达 8 个选区，请调整现有选区或删除一个后再画。')
      return
    }
    setNotice('')
    const mode = hit ? target.dataset.handle || 'move' : 'new'
    drag.current = { pointer: e.pointerId, origin: point(e), base: view, index, mode }
    e.currentTarget.setPointerCapture(e.pointerId)
    if (hit) setView({ ...view, selected: index })
  }
  function move(e: Mouse) {
    const active = drag.current
    if (job && active?.pointer === e.pointerId) setDraft(changed(active, point(e), job))
  }
  function end(e: Mouse) {
    const active = drag.current
    if (!job || active?.pointer !== e.pointerId) return
    const next = changed(active, point(e), job)
    cancel()
    const box = next.boxes[active.index]
    if (box.w * job.width < 12 || box.h * job.height < 12) {
      setView({ ...view, selected: -1 })
      if (box.w || box.h) setNotice('选区太小，请至少框选原图中的 12 × 12 像素。')
      return
    }
    commit(next)
  }
  const selectedBox = boxes[selected]
  const overlay = job && !job.output && (draw || boxes.length > 0) && (
    <div
      ref={layer}
      className={'region-layer' + (draw ? ' editable' : '')}
      tabIndex={draw ? -1 : undefined}
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={cancel}
      onLostPointerCapture={() => {
        if (drag.current) cancel()
      }}
    >
      {boxes.length > 0 && (
        <svg className="region-shade" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden>
          <defs>
            <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="1" height="1">
              <rect width="1" height="1" fill="white" />
              {boxes.map((b, i) => (
                <rect key={i} x={b.x} y={b.y} width={b.w} height={b.h} fill="black" />
              ))}
            </mask>
          </defs>
          <rect width="1" height="1" fill="#071432" opacity=".28" mask={'url(#' + mask + ')'} />
        </svg>
      )}
      {boxes.map((b, i) => (
        <div
          key={i}
          className={'rect' + (draw && selected === i ? ' selected' : '')}
          data-index={i}
          style={{
            left: b.x * 100 + '%',
            top: b.y * 100 + '%',
            width: b.w * 100 + '%',
            height: b.h * 100 + '%',
          }}
        >
          <span className="region-number">{i + 1}</span>
          {draw && selected === i && handles.map((dir) => <span key={dir} data-handle={dir} />)}
        </div>
      ))}
    </div>
  )
  const tools = draw && job && (
    <div className="region-tools">
      <div role="toolbar" aria-label="选区编辑">
        <label>
          选区 {boxes.length}/{limit}
          {boxes.length > 1 && (
            <select
              aria-label="当前选区"
              value={selected}
              onChange={(e) => {
                setView({ ...view, selected: Number(e.target.value) })
                layer.current?.focus({ preventScroll: true })
              }}
            >
              <option value={-1}>未选</option>
              {boxes.map((_, i) => (
                <option key={i} value={i}>
                  #{i + 1}
                </option>
              ))}
            </select>
          )}
        </label>
        <button
          title="撤销"
          aria-keyshortcuts="Control+Z"
          disabled={!past.current.length}
          onClick={() => travel(false)}
        >
          <Undo2 size={15} />
          撤销
        </button>
        <button
          title="重做"
          aria-keyshortcuts="Control+Shift+Z"
          disabled={!future.current.length}
          onClick={() => travel(true)}
        >
          <Redo2 size={15} />
          重做
        </button>
        <button title="删除选中" aria-keyshortcuts="Delete" disabled={!selectedBox} onClick={remove}>
          <Trash2 size={15} />
          删除选中
        </button>
        <button
          title="清空选区"
          disabled={!boxes.length}
          onClick={() => commit({ boxes: [], selected: -1 })}
        >
          <Eraser size={15} />
          清空
        </button>
      </div>
      <div className="region-help" role="status">
        {notice ||
          (draft && selectedBox
            ? '第 ' +
              (selected + 1) +
              ' 框 · ' +
              Math.round(selectedBox.w * job.width) +
              ' × ' +
              Math.round(selectedBox.h * job.height) +
              ' 像素 · Esc 取消拖动'
            : !boxes.length
              ? '拖动画框，可添加 8 个选区 · Ctrl+Z 撤销 · Ctrl+Shift+Z 重做'
              : '拖动框内移动，拖边角缩放 · Shift 拖动叠加 · Delete 删除 · Esc 取消选择')}
      </div>
    </div>
  )
  return { overlay, tools }
}
