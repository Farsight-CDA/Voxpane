type Rect = { x: number; y: number; width: number; height: number }
const clamp = (x: number, max: number) => Math.max(0, Math.min(x, max))

// Keep the selection in source pixels, including across orientation and window changes.
function selection(stage: HTMLElement, image: HTMLImageElement, confirm: HTMLButtonElement, size: HTMLElement) {
  const box = stage.querySelector<HTMLElement>(".region-box")!
  const w = image.naturalWidth, h = image.naturalHeight
  let rect: Rect | undefined
  function draw(next?: Rect) {
    rect = next
    box.hidden = !rect
    confirm.disabled = !rect
    size.textContent = rect ? `${rect.width} × ${rect.height}` : "Drag to select"
    if (!rect) return
    box.style.left = `${100 * rect.x / w}%`
    box.style.top = `${100 * rect.y / h}%`
    box.style.width = `${100 * rect.width / w}%`
    box.style.height = `${100 * rect.height / h}%`
  }
  draw()
  // Keep a fast drag from turning into a fling that consumes the next tap.
  stage.addEventListener("touchstart", e => e.preventDefault(), { passive: false })
  stage.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0 || stage.onpointermove) return
    e.preventDefault()
    stage.setPointerCapture(e.pointerId)
    const before = rect
    const handle = (e.target as HTMLElement).dataset.corner
    const move = e.target === box
    const bounds = image.getBoundingClientRect()
    const dx = (event: PointerEvent) => Math.round((event.clientX - e.clientX) * w / bounds.width)
    const dy = (event: PointerEvent) => Math.round((event.clientY - e.clientY) * h / bounds.height)
    let x = clamp(Math.round((e.clientX - bounds.left) * w / bounds.width), w)
    let y = clamp(Math.round((e.clientY - bounds.top) * h / bounds.height), h)
    let anchorX = x, anchorY = y
    if (handle && before) {
      // Move the corner by the drag distance, even when grabbed off-center.
      const right = before.x + before.width, bottom = before.y + before.height
      x = handle.endsWith("e") ? right : before.x
      y = handle.startsWith("s") ? bottom : before.y
      anchorX = handle.endsWith("e") ? before.x : right
      anchorY = handle.startsWith("s") ? before.y : bottom
    } else if (!move) draw()
    stage.onpointermove = event => {
      if (event.pointerId !== e.pointerId) return
      if (move && before) {
        draw({ ...before, x: clamp(before.x + dx(event), w - before.width), y: clamp(before.y + dy(event), h - before.height) })
        return
      }
      const endX = clamp(x + dx(event), w), endY = clamp(y + dy(event), h)
      const width = Math.abs(endX - anchorX), height = Math.abs(endY - anchorY)
      draw(width && height ? { x: Math.min(anchorX, endX), y: Math.min(anchorY, endY), width, height } : undefined)
    }
    stage.onpointerup = event => {
      if (event.pointerId === e.pointerId) stage.onpointermove?.(event)
    }
    stage.onlostpointercapture = event => {
      if (event.pointerId !== e.pointerId) return
      stage.onpointermove = stage.onpointerup = stage.onlostpointercapture = null
      if (!rect) draw(before)
    }
    stage.onpointercancel = event => { if (event.pointerId === e.pointerId) draw(before) }
  }
  return () => {
    const { x, y, width, height } = rect!
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    // Only the original image gets drawn. The overlay never enters the attachment.
    canvas.getContext("2d")!.drawImage(image, x, y, width, height, 0, 0, width, height)
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(png => png ? resolve(png) : reject(Error("Could not encode the selection.")), "image/png")
    })
  }
}

// Reuse the open modal so the desktop child view stays hidden and Android Back
// cancels selection exactly as it dismisses the attachment sheet.
export async function captureRegion(dialog: HTMLDialogElement, preview: () => Promise<string>,
  submit: (crop: () => Promise<Blob>) => Promise<boolean | undefined>) {
  const editor = document.createElement("div")
  editor.className = "region-editor"
  editor.innerHTML = `<div class="region-area"><div class="region-stage">
    <img alt="Frozen answer" draggable="false">
    <div class="region-box" hidden><i data-corner="nw"></i><i data-corner="ne"></i><i data-corner="sw"></i><i data-corner="se"></i></div>
  </div></div>
  <div class="region-tools"><button>Cancel</button><span role="status"></span><button disabled>Attach</button></div>`
  const image = editor.querySelector("img")!
  const [cancel, confirm] = editor.querySelectorAll("button")
  const size = editor.querySelector("span")!
  function cleanup() {
    dialog.removeEventListener("close", cleanup)
    dialog.classList.remove("capturing", "selecting")
    dialog.removeAttribute("aria-label")
    dialog.setAttribute("aria-labelledby", "attachments-title")
    editor.remove()
  }
  dialog.addEventListener("close", cleanup)
  dialog.classList.add("capturing")
  dialog.append(editor)
  try {
    image.src = await preview()
    await image.decode()
    if (!editor.isConnected || !dialog.open) return
    dialog.classList.replace("capturing", "selecting")
    dialog.removeAttribute("aria-labelledby")
    dialog.setAttribute("aria-label", "Capture region")
    const crop = selection(editor.querySelector(".region-stage")!, image, confirm, size)
    cancel.onclick = () => dialog.close()
    cancel.focus()
    confirm.onclick = async () => {
      editor.inert = true
      if (await submit(crop)) dialog.close()
      else cleanup()
    }
  } catch (error) {
    if (!editor.isConnected) return
    cleanup()
    throw error
  }
}
