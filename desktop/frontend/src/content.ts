import { scrollToHash } from "./anchor"
import { action, type ContentEvent } from "./ipc"

// Host code only. The response CSP disallows scripts from the document.
const send = (event: ContentEvent) => action("content", { path: location.pathname, ...event })
const measure = () => Math.ceil(document.body.getBoundingClientRect().height)
// The height depends on the width, and a new one takes a moment to arrive here.
const atWidth = new Promise<void>(resolve => {
  const check = () => { if (!(Math.abs(innerWidth - (window.answerWidth ?? innerWidth)) > 1.5)) resolve() }
  window.addEventListener("resize", check)
  setTimeout(resolve, 200)
  check()
})
document.addEventListener(
  "keydown",
  (e) => {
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
  settled = setTimeout(() => send({ type: "scroll", y: Math.max(0, Math.round(scrollY)) }), 100)
})
atWidth.then(() => {
  let timer: number
  new ResizeObserver(() => {
    clearTimeout(timer)
    timer = setTimeout(() => send({ type: "size", height: measure() }), 120)
  }).observe(document.body)
  return send({ type: "ready", height: measure() })
}).then(position => {
  if (!position) return
  if (document.body.hasAttribute("data-pdf-viewer")) {
    window.dispatchEvent(new CustomEvent("pdf-open", { detail: position }))
    return
  }
  requestAnimationFrame(() => {
    window.scrollTo(0, position.y)
    if (position.hash) scrollToHash(document, position.hash)
  })
})
