const MAX = 5
const MIN = .5
const STEP = .15
const DOUBLE_TAP = 2.5
const controls = "a,area,button,input,label,select,summary,textarea,[contenteditable],[role=link],[role=slider]"

// The desktop zooms with Ctrl and the wheel or a key. Every step is as large as one notch
// of the wheel. A touchpad sends a pinch as many small ones, and 0 returns to normal size.
export function zoomed(scale: number, step: number) {
  return step ? Math.min(MAX, Math.max(MIN, scale * Math.exp(step * STEP))) : 1
}
export function wheelStep(e: WheelEvent) {
  return Math.min(1, Math.max(-1, -e.deltaY / 100 / STEP))
}
export function keyStep(e: KeyboardEvent): number | undefined {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return
  return { "+": 1, "=": 1, "-": -1, "0": 0 }[e.key]
}

// The browser's own pinch magnifies the whole app. This one enlarges only the answer,
// so that the title bar and the microphone keep their place.
export function zoomable(doc: Document, changed?: () => void) {
  const view = doc.defaultView!
  const body = doc.body
  let scale = 1
  let animation = 0
  // The spot in the answer that stays under the fingers, in unscaled pixels.
  type Anchor = { x: number; y: number }
  let pinch: Anchor & { distance: number; scale: number } | undefined
  let press: { x: number; y: number; time: number } | undefined
  let tapped: typeof press

  const at = (x: number, y: number): Anchor => {
    const box = body.getBoundingClientRect()
    return { x: (x - box.left) / scale, y: (y - box.top) / scale }
  }
  function apply(next: number, anchor: Anchor, x: number, y: number) {
    scale = Math.min(MAX, Math.max(1, next))
    body.style.transformOrigin = "0 0"
    body.style.transform = scale === 1 ? "" : `scale(${scale})`
    const box = body.getBoundingClientRect()
    view.scrollBy({ left: box.left + anchor.x * scale - x, top: box.top + anchor.y * scale - y, behavior: "instant" })
    changed?.()
  }
  function animate(target: number, x: number, y: number) {
    const anchor = at(x, y), from = scale, began = performance.now()
    const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 180
    const step = () => {
      const t = duration ? Math.min(1, (performance.now() - began) / duration) : 1
      apply(t === 1 ? target : from + (target - from) * t * (2 - t), anchor, x, y)
      if (t < 1) animation = requestAnimationFrame(step)
    }
    step()
  }
  const fingers = ({ touches: [a, b] }: TouchEvent) => ({
    x: (a.clientX + b.clientX) / 2,
    y: (a.clientY + b.clientY) / 2,
    distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
  })

  doc.addEventListener("touchstart", e => {
    cancelAnimationFrame(animation)
    press = undefined
    if (e.touches.length > 1) {
      const { x, y, distance } = fingers(e)
      pinch = { ...at(x, y), distance, scale }
      tapped = undefined
    } else if (!(e.target as Element).closest(controls)) {
      press = { x: e.touches[0].clientX, y: e.touches[0].clientY, time: e.timeStamp }
    }
  }, { passive: true })
  doc.addEventListener("touchmove", e => {
    if (!pinch || e.touches.length < 2) return
    if (e.cancelable) e.preventDefault()
    const { x, y, distance } = fingers(e)
    apply(pinch.scale * distance / pinch.distance, pinch, x, y)
  }, { passive: false })
  doc.addEventListener("touchend", e => {
    if (pinch) {
      if (e.touches.length < 2) pinch = undefined
      // Nearly normal size would only block swiping between answers.
      if (!pinch && scale < 1.05) apply(1, at(0, 0), 0, 0)
      return
    }
    const { clientX: x, clientY: y } = e.changedTouches[0]
    const tap = press && e.timeStamp - press.time < 300 && Math.hypot(x - press.x, y - press.y) < 12
      ? { x, y, time: e.timeStamp } : undefined
    press = undefined
    if (tap && tapped && tap.time - tapped.time < 350 && Math.hypot(x - tapped.x, y - tapped.y) < 40) {
      if (e.cancelable) e.preventDefault()
      tapped = undefined
      animate(scale > 1 ? 1 : DOUBLE_TAP, x, y)
    } else tapped = tap
  }, { passive: false })
  doc.addEventListener("touchcancel", () => { pinch = press = tapped = undefined })

  return { get scale() { return scale } }
}
