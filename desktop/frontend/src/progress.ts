export type Progress = { text: string; at: number }

const element = (id: string) => document.getElementById(id)!
// The scroll position that shows the latest message, and whether the page is still there.
let latest = 0
let resting = true

// Messages are only ever added until the answer arrives. Keep the existing ones,
// so that repeated snapshots neither announce them again nor move the page.
export function showProgress(messages: Progress[], failed: boolean) {
  const waiting = element("waiting")
  const trail = element("trail")
  const log = element("waitingProgress")
  waiting.classList.toggle("failed", failed)
  element("turnError").hidden = !failed
  if (failed) messages = []
  if (messages.length < log.children.length) log.replaceChildren()
  const previous = log.lastElementChild
  const added = messages.length > log.children.length
  // Whoever scrolled up is reading and stays there.
  if (!previous || (added && trail.scrollTop >= latest - 8)) resting = true
  const before = previous?.getBoundingClientRect().top ?? 0
  for (const [i, { text, at }] of messages.entries()) {
    let line = log.children[i] as HTMLElement | undefined
    if (!line) {
      line = document.createElement("p")
      const span = document.createElement("span")
      span.dir = "auto"
      line.append(span)
      // The logo and the clock share the last row.
      line.style.gridRow = String(i + 1)
      log.append(line)
    }
    line.dataset.at = duration(at)
    const span = line.firstElementChild!
    if (span.textContent !== text) span.textContent = text
  }
  // Keep the layout while the page fades out.
  if (!waiting.hidden) waiting.classList.toggle("trail", messages.length > 0)
  trail.style.setProperty("--last", String(messages.length))
  if (!resting) return
  follow()
  // Let earlier messages glide up instead of jumping.
  if (previous && added && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const moved = before - previous.getBoundingClientRect().top
    trail.firstElementChild!.animate([{ transform: `translateY(${moved}px)` }, { transform: "none" }], { duration: 250, easing: "ease-out" })
  }
}

// Show the beginning of the latest message, even if it doesn't fit.
function follow() {
  const trail = element("trail")
  const line = element("waitingProgress").lastElementChild as HTMLElement | null
  trail.scrollTop = line ? line.offsetTop - 30 : 0
  latest = trail.scrollTop
}

element("trail").addEventListener("scroll", e => {
  resting = Math.abs((e.target as HTMLElement).scrollTop - latest) < 8
}, { passive: true })
// The size of the window can change at any time.
new ResizeObserver(() => { if (resting) follow() }).observe(element("trail"))

export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}
