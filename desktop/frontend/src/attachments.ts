export interface Upload { name: string; data: string; size: number }
const attachmentMiB = 64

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

export function attachments(trigger: HTMLButtonElement, change?: (files: Upload[]) => Promise<void>, layout?: () => void) {
  trigger.setAttribute("aria-haspopup", "dialog")
  trigger.setAttribute("aria-controls", "attachments")
  const badge = document.createElement("span")
  badge.className = "attachment-count"
  badge.setAttribute("aria-live", "polite")
  trigger.append(badge)
  const dialog = document.createElement("dialog")
  dialog.id = "attachments"
  dialog.setAttribute("aria-labelledby", "attachments-title")
  dialog.innerHTML = `<div class="attachment-heading">
    <div><h2 id="attachments-title">Attachments</h2><small></small></div>
    <button aria-label="Close attachments" title="Close" class="dismiss">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>
    </button>
  </div>
  <ul></ul><span role="alert"></span><input type="file" multiple hidden>
  <button class="choose" autofocus>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
    Choose files
  </button>`
  document.body.append(dialog)
  const input = dialog.querySelector("input")!
  const [done, choose] = dialog.querySelectorAll("button")
  const error = dialog.querySelector("[role=alert]")!
  const summary = dialog.querySelector("small")!
  const list = dialog.querySelector("ul")!
  let files: Upload[] = []
  let lastTap = -Infinity
  function render(next: Upload[]) {
    files = next
    badge.textContent = files.length ? String(files.length) : ""
    const total = files.reduce((sum, file) => sum + file.size, 0)
    summary.textContent = files.length
      ? `${files.length} of 16 files · ${bytes(total)} of ${attachmentMiB} MiB`
      : `Up to 16 files · ${attachmentMiB} MiB total`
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
      row.append(name, size, remove)
      return row
    }))
  }
  async function update(next: Upload[], added: File[] = []) {
    done.disabled = choose.disabled = list.inert = true
    error.textContent = ""
    try {
      if (next.length + added.length > 16 || [...next, ...added].reduce((n, file) => n + file.size, 0) > attachmentMiB * 1024 * 1024)
        throw Error(`Select up to 16 files totaling at most ${attachmentMiB} MiB.`)
      const result = [...next, ...await Promise.all(added.map(encode))]
      if (next !== files && added.length) return
      await change?.(result)
      render(result)
    } catch (e) { error.textContent = String(e) }
    finally { done.disabled = choose.disabled = list.inert = false }
  }
  let picking = false
  choose.onclick = () => {
    picking = true
    input.click()
  }
  input.addEventListener("cancel", () => { picking = false })
  input.onchange = () => {
    picking = false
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
  // A click outside the desktop window blurs it. The OS file picker does too.
  if (layout) window.addEventListener("blur", () => {
    if (dialog.open && !picking && !done.disabled) dialog.close()
  })
  dialog.oncancel = e => { if (done.disabled) e.preventDefault() }
  dialog.onclose = () => layout?.()
  function open() {
    picking = false
    error.textContent = ""
    render(files)
    dialog.showModal()
    layout?.()
  }
  return {
    dialog,
    open,
    get files() { return files },
    clear() { render([]); lastTap = -Infinity },
    tap(time: number) {
      if (time - lastTap < 350) {
        lastTap = -Infinity
        open()
      } else lastTap = time
    },
  }
}
