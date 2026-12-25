import { captureRegion } from "./region"

export interface Upload { name: string; data: string; size: number; region?: boolean; localId?: number }
const attachmentMiB = 64
const maxFiles = 16

function bytes(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${+(size / 1024).toFixed(1)} KiB`
  return `${+(size / (1024 * 1024)).toFixed(1)} MiB`
}

function encode(file: File): Promise<Upload> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve({
      name: file.name, size: file.size, data: String(reader.result).split(",")[1],
    })
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

type Sources = {
  clipboard: () => Promise<Upload>
  camera?: () => Promise<Upload | null>
  gallery?: (limit: number) => Promise<Upload[]>
  sheetVisible?: (visible: boolean) => void
}

function thumbnail(file: Upload) {
  const icon = document.createElement("div")
  icon.className = "thumbnail"
  icon.setAttribute("aria-hidden", "true")
  icon.innerHTML = `<svg viewBox="0 0 24 24"><path d="M5 3h10l4 4v14H5Z M14 3v5h5M8 12h8M8 16h6"/></svg>`
  const ext = /\.(jpe?g|png|gif|webp|avif)$/i.exec(file.name)?.[1]?.toLowerCase()
  if (ext) {
    const image = new Image()
    image.alt = ""
    image.loading = "lazy"
    image.decoding = "async"
    image.onerror = () => image.remove()
    image.src = `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${file.data}`
    icon.append(image)
  }
  return icon
}

function enableSwipe(dialog: HTMLDialogElement, close: HTMLButtonElement) {
  const heading = dialog.querySelector<HTMLElement>(".attachment-heading")!
  let start = 0
  let distance = 0
  function reset() {
    dialog.style.removeProperty("transform")
    distance = 0
  }
  heading.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0 || close.disabled || close.contains(e.target as Node)) return
    heading.setPointerCapture(e.pointerId)
    start = e.clientY
  }
  heading.onpointermove = e => {
    if (!heading.hasPointerCapture(e.pointerId)) return
    distance = Math.max(0, e.clientY - start)
    dialog.style.transform = `translateY(${distance}px)`
  }
  heading.onpointerup = e => {
    if (!heading.hasPointerCapture(e.pointerId)) return
    if (distance > Math.min(90, dialog.offsetHeight / 3)) close.click()
    reset()
  }
  heading.onlostpointercapture = reset
  dialog.addEventListener("close", reset)
}

export function attachments(trigger: HTMLButtonElement, sources: Sources, change?: (files: Upload[]) => Promise<void>, layout?: () => void) {
  trigger.setAttribute("aria-haspopup", "dialog")
  trigger.setAttribute("aria-controls", "attachments")
  const badge = document.createElement("span")
  badge.className = "attachment-count"
  badge.setAttribute("aria-live", "polite")
  trigger.append(badge)
  const dialog = document.createElement("dialog")
  dialog.id = "attachments"
  dialog.classList.toggle("sheet", !!sources.sheetVisible)
  dialog.setAttribute("aria-labelledby", "attachments-title")
  dialog.innerHTML = `<div class="attachment-heading">
    <div><h2 id="attachments-title">Attachments</h2><small></small></div>
    <button aria-label="Close attachments" title="Close" class="dismiss">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>
    </button>
  </div>
  <progress max="${attachmentMiB * 1024 * 1024}" value="0" aria-label="Attachment size"></progress>
  <ul></ul><span role="alert"></span><input type="file" multiple hidden>
  <div class="sources">
    ${sources.camera ? `<button class="camera">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h3l2-3h6l2 3h3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z"/><circle cx="12" cy="13" r="4"/></svg>
      Camera
    </button>` : ""}
    ${sources.gallery ? `<button class="gallery">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>
      Gallery
    </button>` : ""}
    <button class="choose" autofocus>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 6a2 2 0 0 1 2-2h6l3 3h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2ZM2 10h20"/></svg>
      Files
    </button>
    <button class="clipboard">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5H5v16h14V5h-4M9 3h6v4H9Z"/></svg>
      Paste
    </button>
    <button class="region">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5"/><rect x="7" y="7" width="10" height="10" rx="1" stroke-dasharray="2 2"/></svg>
      ${sources.sheetVisible ? "Capture region" : "Region"}
    </button>
  </div>`
  document.body.append(dialog)
  const input = dialog.querySelector("input")!
  const buttons = dialog.querySelectorAll("button")
  const done = dialog.querySelector<HTMLButtonElement>(".dismiss")!
  const choose = dialog.querySelector<HTMLButtonElement>(".choose")!
  if (sources.sheetVisible) enableSwipe(dialog, done)
  const error = dialog.querySelector("[role=alert]")!
  const summary = dialog.querySelector("small")!
  const progress = dialog.querySelector("progress")!
  const previews = new WeakMap<Upload, HTMLElement>()
  const list = dialog.querySelector("ul")!
  // Each submission includes the whole selection. Later additions always have higher IDs.
  let nextId = Date.now(), sentThrough = 0
  let files: Upload[] = []
  const pending = (file: Upload) => file.localId! > sentThrough
  function render(next: Upload[]) {
    files = next.filter(pending)
    badge.textContent = files.length ? String(files.length) : ""
    const total = files.reduce((sum, file) => sum + file.size, 0)
    summary.textContent = files.length
      ? `${files.length} of ${maxFiles} files · ${bytes(total)} of ${attachmentMiB} MiB`
      : ""
    progress.value = total
    progress.hidden = !files.length
    list.replaceChildren(...files.map((file, index) => {
      const row = document.createElement("li")
      const remove = document.createElement("button")
      remove.setAttribute("aria-label", `Remove ${file.name}`)
      const name = document.createElement("span")
      name.textContent = name.title = file.name
      const size = document.createElement("small")
      size.textContent = bytes(file.size)
      remove.title = "Remove"
      remove.className = "dismiss"
      remove.append(done.querySelector("svg")!.cloneNode(true))
      remove.onclick = () => update(files.filter((_, i) => i !== index))
      const details = document.createElement("div")
      details.append(name, size)
      const preview = previews.get(file) ?? thumbnail(file)
      previews.set(file, preview)
      row.append(preview, details, remove)
      return row
    }))
  }
  window.addEventListener("attachments-sent", e => {
    sentThrough = Math.max(sentThrough, (e as CustomEvent<number>).detail)
    if (!done.disabled) render(files)
  })
  async function update(next: Upload[], added: File[] = [], read?: () => Promise<Upload | Upload[] | null>) {
    if (done.disabled) return
    buttons.forEach(button => button.disabled = true)
    list.inert = true
    error.textContent = ""
    try {
      const current = files
      if (next.length + added.length + Number(!!read) > maxFiles)
        throw Error(`Select up to ${maxFiles} files.`)
      if (read) {
        // A cancelled camera resolves without a name, a cancelled gallery without files.
        const uploads = [await read()].flat().filter(upload => !!upload?.name) as Upload[]
        if (!uploads.length) return
        // Files acknowledged while the picker was open no longer count toward the limit.
        next = [...next.filter(pending), ...uploads]
        // Some document pickers ignore the requested limit.
        if (next.length > maxFiles) throw Error(`Select up to ${maxFiles} files.`)
      }
      if ([...next, ...added].reduce((n, file) => n + file.size, 0) > attachmentMiB * 1024 * 1024)
        throw Error(`Select up to ${maxFiles} files totaling at most ${attachmentMiB} MiB.`)
      const result = [...next, ...await Promise.all(added.map(encode))]
      if (current !== files) return
      for (const file of result) file.localId ??= ++nextId
      await change?.(result.filter(pending))
      if (current !== files) return
      render(result)
      return true
    } catch (e) { error.textContent = String(e) }
    finally {
      buttons.forEach(button => button.disabled = false)
      list.inert = false
      if (!files.every(pending)) render(files)
    }
  }
  const camera = dialog.querySelector<HTMLButtonElement>(".camera")
  if (camera) camera.onclick = () => update(files, [], sources.camera)
  const gallery = dialog.querySelector<HTMLButtonElement>(".gallery")
  if (gallery) gallery.onclick = () => update(files, [], () => sources.gallery!(maxFiles - files.length))
  const paste = dialog.querySelector<HTMLButtonElement>(".clipboard")!
  paste.onclick = () => update(files, [], sources.clipboard)
  const region = dialog.querySelector<HTMLButtonElement>(".region")!
  const sourcesRow = region.parentElement!
  let preview: (() => Promise<string>) | undefined
  region.onclick = async () => {
    if (!preview) return
    error.textContent = ""
    try {
      if (files.length >= maxFiles) throw Error(`Select up to ${maxFiles} files.`)
      await captureRegion(dialog, preview, crop => update(files, [], async () => {
        let i = 1
        while (files.some(file => file.name === `region-${i}.png`)) i++
        const file = new File([await crop()], `region-${i}.png`, { type: "image/png" })
        return { ...await encode(file), region: true }
      }))
    } catch (e) { error.textContent = String(e) }
  }
  dialog.onkeydown = e => {
    if (dialog.querySelector(".region-editor")) return
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "v") {
      e.preventDefault()
      if (!e.repeat) paste.click()
    }
  }
  choose.onclick = () => input.click()
  input.onchange = () => {
    void update(files, Array.from(input.files ?? []))
    input.value = ""
  }
  done.onclick = () => dialog.close()
  // Backdrop clicks target the dialog too. Only dismiss a click that starts
  // and ends outside its bounds, never a click on padding or a dragged row.
  function outside(e: MouseEvent) {
    const r = dialog.getBoundingClientRect()
    return e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom
  }
  let backdrop = false
  dialog.onpointerdown = e => { backdrop = e.button === 0 && outside(e) }
  dialog.onclick = e => {
    if (backdrop && e.target === dialog && outside(e) && !done.disabled) dialog.close()
    backdrop = false
  }
  // Switching native webviews can blur the shell while the dialog opens.
  // Dismiss only via the backdrop, close button or Escape.
  dialog.oncancel = e => { if (done.disabled) e.preventDefault() }
  dialog.onclose = () => {
    preview = undefined
    sources.sheetVisible?.(false)
    layout?.()
  }
  function open(source?: () => Promise<string>) {
    preview = source
    if (source) sourcesRow.append(region)
    else region.remove()
    error.textContent = ""
    render(files)
    dialog.showModal()
    sources.sheetVisible?.(true)
    layout?.()
  }
  return {
    dialog,
    open,
    close: () => done.click(),
    get files() { return files },
    clear() { render([]) },
  }
}
