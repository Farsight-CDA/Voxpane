import {
  getDocument, GlobalWorkerOptions, TextLayer, AnnotationType,
  type PageViewport, type PDFDocumentProxy, type PDFPageProxy, type RenderTask,
} from "pdfjs-dist/legacy/build/pdf.mjs"
import { swipe } from "./swipe"
import { zoomable } from "./zoom"

const mobile = parent !== window
const status = document.querySelector("p")!
const local = (path: string) => new URL(path, location.href).href
const notify = (data: object) => parent.postMessage(data, "https://tauri.localhost")

async function bytes(name: string) {
  const response = await fetch(local(name))
  if (!response.ok) throw Error(`Cannot load ${name}`)
  return response.arrayBuffer()
}

// Only create workers from the two fixed, app-supplied resources.
async function worker(name: "worker" | "renderer") {
  const blob = new Blob([await bytes(`${name}.js`)], { type: "application/javascript" })
  const url = URL.createObjectURL(blob)
  try {
    const port = new Worker(url, { name: `pdf-${name}` })
    window.addEventListener("pagehide", () => port.terminate(), { once: true })
    return port
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function open(hash: string, y: number) {
  const data = await bytes("document.pdf")
  const [parser, renderer] = await Promise.all([
    worker("worker"),
    typeof OffscreenCanvas !== "undefined" ? worker("renderer").catch(() => null) : null,
  ])
  GlobalWorkerOptions.workerPort = parser
  if (renderer) GlobalWorkerOptions.rendererPorts = [renderer]
  const task = getDocument({
    data, standardFontDataUrl: local("standard_fonts/"), cMapUrl: local("cmaps/"),
    wasmUrl: local("wasm/"), iccUrl: local("iccs/"), useWorkerFetch: false,
    maxImageSize: 32_000_000, canvasMaxAreaInBytes: 32 * 1024 * 1024,
  })
  parser.onerror = () => {
    status.textContent = "Could not start the PDF reader."
    void task.destroy()
  }
  try {
    const pdf = await task.promise
    if (pdf.numPages > 5000) {
      status.textContent = "Cannot display more than 5,000 pages."
      parser.terminate()
      renderer?.terminate()
      return
    }
    const first = await pdf.getPage(1)
    const start = Number(new URLSearchParams(hash.slice(1)).get("page"))
    show(pdf, first, Number.isInteger(start) && start >= 1 && start <= pdf.numPages ? start : 1, y)
  } catch (e) {
    parser.terminate()
    renderer?.terminate()
    throw e
  }
}

type Slot = {
  node: HTMLElement
  number: number
  page?: PDFPageProxy
  canvas?: HTMLCanvasElement
  text?: TextLayer
  resolution?: number
  render?: RenderTask
  failed?: boolean
}

function show(pdf: PDFDocumentProxy, first: PDFPageProxy, start: number, y: number) {
  const zoom = mobile ? zoomable(document, schedule) : { scale: 1 }
  if (mobile) swipe(document, zoom, delta => notify({ delta }))
  const initial = first.getViewport({ scale: 1 })
  const slots: Slot[] = Array.from({ length: pdf.numPages }, (_, i) => {
    const node = document.createElement("section")
    node.style.aspectRatio = `${initial.width} / ${initial.height}`
    node.setAttribute("aria-label", `Page ${i + 1}`)
    return { node, number: i + 1 }
  })
  document.body.replaceChildren(...slots.map(s => s.node))
  const near = new Set<Slot>()
  const held = new Set<Slot>()
  let running = false
  let timer: number
  let jump = 0

  async function go(number: number, dest?: unknown[]) {
    const slot = slots[number - 1]
    if (!slot) return
    const request = ++jump
    const page = await pdf.getPage(number)
    if (request !== jump) return
    const view = fit(slot, page)
    const rect = slot.node.getBoundingClientRect()
    const kind = (dest?.[1] as { name?: string } | undefined)?.name
    const top = kind === "XYZ" ? dest?.[3] : kind === "FitR" ? dest?.[5] :
      kind === "FitH" || kind === "FitBH" ? dest?.[2] : null
    const offset = typeof top === "number" ? view.convertToViewportPoint(0, top)[1] : 0
    scrollTo(0, scrollY + rect.top - 8 + Math.max(0, Math.min(view.height, offset)) * zoom.scale)
  }

  async function follow(target: unknown) {
    const dest = typeof target === "string" ? await pdf.getDestination(target) : target
    if (!Array.isArray(dest) || dest[0] == null) return
    const index = Number.isInteger(dest[0]) ? dest[0] : await pdf.getPageIndex(dest[0])
    await go(index + 1, dest)
  }

  async function links(slot: Slot, page: PDFPageProxy, view: PageViewport, layer: TextLayer) {
    const annotations = await page.getAnnotations()
    if (slot.text !== layer) return
    for (const { annotationType, rect, url, dest } of annotations) {
      if (annotationType !== AnnotationType.LINK || !Array.isArray(rect)) continue
      const external = typeof url === "string" && /^https?:\/\//i.test(url)
      if (!external && !dest) continue
      const [x, y] = view.convertToViewportPoint(rect[0], rect[1])
      const [x2, y2] = view.convertToViewportPoint(rect[2], rect[3])
      const link = document.createElement("a")
      link.setAttribute("role", "link")
      link.tabIndex = 0
      link.title = external ? url : "Go to destination"
      Object.assign(link.style, {
        left: `${100 * Math.min(x, x2) / view.width}%`, top: `${100 * Math.min(y, y2) / view.height}%`,
        width: `${100 * Math.abs(x2 - x) / view.width}%`, height: `${100 * Math.abs(y2 - y) / view.height}%`,
      })
      if (external && !mobile) {
        // The desktop child already forwards trusted anchor clicks.
        link.href = url
      } else {
        const activate = (e: Event) => {
          e.preventDefault()
          if (!e.isTrusted) return
          if (external) notify({ href: url })
          else void follow(dest).catch(console.warn)
        }
        link.onclick = activate
        link.onkeydown = e => { if (e.key === "Enter") activate(e) }
      }
      slot.node.append(link)
    }
  }

  function fit(slot: Slot, page: PDFPageProxy) {
    const base = page.getViewport({ scale: 1 })
    const { node } = slot
    const rect = node.getBoundingClientRect()
    const scale = node.clientWidth / base.width
    node.style.aspectRatio = `${base.width} / ${base.height}`
    node.style.setProperty("--total-scale-factor", String(scale * page.userUnit))
    // A previously unseen landscape page above the viewport must not move
    // the page being read when its estimate is replaced.
    if (rect.bottom <= 0) scrollBy(0, node.getBoundingClientRect().height - rect.height)
    return page.getViewport({ scale })
  }

  function release(slot: Slot) {
    slot.render?.cancel()
    if (slot.canvas) {
      slot.canvas.remove()
      slot.canvas.width = slot.canvas.height = 0
    }
    slot.canvas = undefined
    slot.resolution = undefined
    const selection = getSelection()
    if (!document.hidden && selection && !selection.isCollapsed && selection.containsNode(slot.node, true)) {
      held.add(slot)
      return
    }
    held.delete(slot)
    slot.text?.cancel()
    slot.text = undefined
    slot.node.replaceChildren()
    slot.page?.cleanup()
    slot.page = undefined
    slot.failed = false
  }

  async function draw(slot: Slot, resolution: number) {
    const page = await pdf.getPage(slot.number)
    if (!near.has(slot) || document.hidden) return
    slot.page = page
    const view = fit(slot, page)
    // Limit both the pixel area and individual dimensions at high zoom.
    const factor = Math.min(resolution / view.width, Math.sqrt(5_000_000 / (view.width * view.height)),
      8192 / Math.max(view.width, view.height))
    const canvas = document.createElement("canvas")
    canvas.width = Math.ceil(view.width * factor)
    canvas.height = Math.ceil(view.height * factor)
    const render = page.render({ canvas, viewport: view, transform: [factor, 0, 0, factor, 0, 0] })
    slot.render = render
    try {
      await render.promise
    } finally {
      slot.render = undefined
    }
    if (!near.has(slot) || document.hidden) return
    slot.canvas?.remove()
    slot.node.prepend(canvas)
    slot.canvas = canvas
    slot.resolution = resolution
    if (slot.text) return
    const container = document.createElement("div")
    container.className = "textLayer"
    slot.node.append(container)
    slot.text = new TextLayer({ container, viewport: view, textContentSource: page.streamTextContent() })
    void links(slot, page, view, slot.text).catch(console.warn)
    await slot.text.render().catch(() => { /* Keep the image on malformed text streams. */ })
  }

  function distance(slot: Slot) {
    const rect = slot.node.getBoundingClientRect()
    return Math.max(0, -rect.bottom, rect.top - innerHeight)
  }

  // Serial rendering bounds peak memory. Re-evaluate the viewport after
  // every page so a fast scroll never builds a backlog.
  async function update() {
    if (running) return
    running = true
    try {
      while (!document.hidden) {
        const resolution = Math.round(slots[0].node.clientWidth * devicePixelRatio * zoom.scale)
        const slot = [...near].filter(s => !s.failed && s.resolution !== resolution)
          .sort((a, b) => distance(a) - distance(b))[0]
        if (!slot || !resolution) break
        try {
          await draw(slot, resolution)
        } catch (e) {
          if (!near.has(slot) || document.hidden || (e as Error).name === "RenderingCancelledException") continue
          slot.failed = true
          if (!slot.canvas) slot.node.textContent = `Cannot display page ${slot.number}.`
        }
      }
    } finally {
      running = false
    }
  }
  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(update, 120)
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const slot = slots[Number((entry.target as HTMLElement).dataset.index)]
      if (entry.isIntersecting) {
        near.add(slot)
        held.delete(slot)
      } else if (near.delete(slot)) release(slot)
    }
    void update()
  }, { root: document, rootMargin: "50% 0px" })
  slots.forEach(({ node }, i) => {
    node.dataset.index = String(i)
    observer.observe(node)
  })
  document.addEventListener("selectionchange", () => {
    for (const slot of held) release(slot)
  })
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      for (const slot of [...held, ...near]) release(slot)
    } else void update()
  })
  window.addEventListener("resize", schedule)
  if (y) scrollTo(0, y)
  else if (start !== 1) void go(start).catch(console.warn)
}

function start({ hash, y }: { hash: string; y: number }) {
  open(hash, y).catch(e => {
    console.warn(e)
    status.textContent = e.name === "PasswordException" ? "Password-protected PDF." :
      "Cannot open this PDF. Check the file and the 16 MiB display limit."
  })
}
if (mobile) start({ hash: location.hash, y: 0 })
else window.addEventListener("pdf-open", e => start((e as CustomEvent).detail), { once: true })
