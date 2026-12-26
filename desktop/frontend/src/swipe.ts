// Shared by scriptless answer documents (installed by their parent) and the
// sandboxed PDF viewer. Leave horizontal scrolling and text selection alone.
export function swipe(doc: Document, zoom: { scale: number }, move: (delta: number) => void) {
  let start: Touch | undefined
  let scrolled = 0
  doc.addEventListener("touchstart", e => {
    start = undefined
    if (e.touches.length !== 1 || zoom.scale > 1 || doc.getSelection()?.toString()) return
    let node = e.target as HTMLElement | null
    if (node?.closest("input,textarea,select,button,[contenteditable],[role=slider]")) return
    while (node && node !== doc.body) {
      if (node.scrollWidth > node.clientWidth + 2 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return
      node = node.parentElement
    }
    start = e.touches[0]
    scrolled = doc.defaultView!.scrollX
  }, { passive: true })
  doc.addEventListener("touchcancel", () => { start = undefined })
  doc.addEventListener("touchmove", e => {
    if (start && Math.abs(e.touches[0].clientY - start.clientY) > 48) start = undefined
  }, { passive: true })
  doc.addEventListener("touchend", e => {
    if (!start || e.touches.length) return
    const dx = e.changedTouches[0].clientX - start.clientX
    const dy = e.changedTouches[0].clientY - start.clientY
    start = undefined
    if (Math.abs(doc.defaultView!.scrollX - scrolled) > 8) return
    if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.8 || doc.getSelection()?.toString()) return
    if (e.cancelable) e.preventDefault()
    move(dx < 0 ? 1 : -1)
  }, { passive: false })
}
