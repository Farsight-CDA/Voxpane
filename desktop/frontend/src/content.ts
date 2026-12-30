import { scrollToHash } from "./anchor"
import { action, type ContentEvent } from "./ipc"
import { keyStep, wheelStep, zoomed } from "./zoom"

// Host code only. The response CSP disallows scripts from the document.
const send = (event: ContentEvent) => action("content", { path: location.pathname, ...event })
const pdf = document.body.hasAttribute("data-pdf-viewer")
let zoom = window.answerZoom ?? 1
// Keep the height of the window until the PDF is open.
const measure = () => Math.ceil(pdf ? window.pdfView?.height() ?? innerHeight
  : document.body.getBoundingClientRect().height * zoom)
// The height depends on the width, and a new one takes a moment to arrive here.
const atWidth = new Promise<void>(resolve => {
  const check = () => { if (!(Math.abs(innerWidth - (window.answerWidth ?? innerWidth * zoom) / zoom) > 1.5)) resolve() }
  window.addEventListener("resize", check)
  setTimeout(resolve, 200)
  check()
})
let zooming = false
window.zoomAnswer = async (step, x, y) => {
  if (pdf) return window.pdfView?.zoom(step, x, y)
  zoom = zoomed(zoom, step)
  zoomedJustNow = true
  report()
  if (zooming) return
  zooming = true
  try {
    // One at a time, so that the latest zoom is also the last to arrive.
    for (let sent = 0; sent !== zoom;) await send({ type: "zoom", zoom: sent = zoom })
  } finally {
    zooming = false
  }
  report()
}
document.addEventListener("wheel", e => {
  if (!e.ctrlKey) return
  e.preventDefault()
  if (e.isTrusted && e.deltaY) window.zoomAnswer(wheelStep(e), e.clientX, e.clientY)
}, { capture: true, passive: false })
document.addEventListener(
  "keydown",
  (e) => {
    const step = keyStep(e)
    if (step !== undefined) {
      e.preventDefault()
      if (e.isTrusted) window.zoomAnswer(step)
      return
    }
    if (!e.isTrusted || !["Escape", "ArrowLeft", "ArrowRight"].includes(e.key)) return
    // Checkboxes use Space. Leave arrows to controls that use them for editing or selection.
    if (
      e.key !== "Escape" &&
      e.target instanceof Element &&
      ((e.target instanceof HTMLElement && e.target.isContentEditable) ||
        e.target.closest(
          'textarea,select,input:not([type="checkbox"],[type="button"],[type="submit"],[type="reset"])',
        ))
    )
      return
    e.preventDefault()
    if (e.key === "Escape" && e.repeat) return
    send({ type: "key", key: e.key })
  },
  true,
)
for (const type of ["mouseup", "mousedown"] as const) {
  document.addEventListener(
    type,
    (e) => {
      if (!e.isTrusted || ![3, 4].includes(e.button)) return
      e.preventDefault()
      if (type === "mouseup") send({ type: "key", key: e.button === 3 ? "ArrowLeft" : "ArrowRight" })
    },
    true,
  )
}
document.addEventListener(
  "click",
  (e) => {
    if (!(e.target instanceof Element)) return
    const el = e.target.closest("a,area")
    if (!el) return
    e.preventDefault()
    if (!e.isTrusted) return
    const href = el.getAttribute("href") || el.getAttribute("xlink:href")
    if (!href) return
    if (href.startsWith("#")) scrollToHash(document, href)
    else send({ type: "follow", href, download: el.hasAttribute("download") })
  },
  true,
)
let settled: number
window.addEventListener("scroll", () => {
  clearTimeout(settled)
  settled = setTimeout(() => send({ type: "scroll", y: window.pdfView?.position() ?? Math.max(0, Math.round(scrollY)) }), 100)
})
// The window follows the content, but zooming must not resize it. After a zoom,
// only what the content gains or loses changes the height.
let timer: number
let zoomedJustNow = false
let content = 0, height = 0
function report() {
  clearTimeout(timer)
  timer = setTimeout(() => {
    const next = measure()
    if (!zoomedJustNow) send({ type: "size", height: height += next - content })
    zoomedJustNow = false
    content = next
  }, zoomedJustNow ? 300 : 120)
}
atWidth.then(() => {
  new ResizeObserver(report).observe(document.body)
  return send({ type: "ready", height: height = content = measure() })
}).then(position => {
  if (!position) return
  if (pdf) {
    window.dispatchEvent(new CustomEvent("pdf-open", { detail: position }))
    return
  }
  requestAnimationFrame(() => {
    window.scrollTo(0, position.y)
    if (position.hash) scrollToHash(document, position.hash)
  })
})
