export interface Upload { name: string; data: string; size: number }
export const tapDuration = 180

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

export function attachments(talk: HTMLButtonElement, change?: (files: Upload[]) => Promise<void>, layout?: () => void) {
  talk.setAttribute("aria-haspopup", "dialog")
  talk.setAttribute("aria-controls", "attachments")
  talk.innerHTML = `<svg viewBox="0 0 24 30" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
    <rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6"/>
    <path d="M7 27h.2M12 27h.2M17 27h.2" stroke-width="2.7"/></svg>`
  const badge = document.createElement("span")
  badge.setAttribute("aria-live", "polite")
  talk.append(badge)
  const dialog = document.createElement("dialog")
  dialog.id = "attachments"
  dialog.setAttribute("aria-label", "Attachments")
  dialog.innerHTML = `<div><b>Attachments</b><button autofocus>Done</button></div>
    <small>Up to 16 files · 16 MiB total</small>
    <ul></ul><span role="alert"></span><input type="file" multiple hidden><button>Choose files…</button>`
  document.body.append(dialog)
  const input = dialog.querySelector("input")!
  const [done, choose] = dialog.querySelectorAll("button")
  const error = dialog.querySelector("span")!
  const list = dialog.querySelector("ul")!
  let files: Upload[] = []
  let lastTap = -Infinity
  function render(next: Upload[]) {
    files = next
    badge.textContent = files.length ? String(files.length) : ""
    list.replaceChildren(...files.map((file, index) => {
      const row = document.createElement("li")
      const remove = document.createElement("button")
      remove.setAttribute("aria-label", `Remove ${file.name}`)
      remove.textContent = "×"
      remove.onclick = () => update(files.filter((_, i) => i !== index))
      row.append(file.name, remove)
      return row
    }))
  }
  async function update(next: Upload[], added: File[] = []) {
    done.disabled = choose.disabled = list.inert = true
    error.textContent = ""
    try {
      if (next.length + added.length > 16 || [...next, ...added].reduce((n, file) => n + file.size, 0) > 16 * 1024 * 1024)
        throw Error("Select up to 16 files totaling at most 16 MiB.")
      const result = [...next, ...await Promise.all(added.map(encode))]
      if (next !== files && added.length) return
      await change?.(result)
      render(result)
    } catch (e) { error.textContent = String(e) }
    finally { done.disabled = choose.disabled = list.inert = false }
  }
  choose.onclick = () => input.click()
  input.onchange = () => {
    void update(files, Array.from(input.files ?? []))
    input.value = ""
  }
  done.onclick = () => dialog.close()
  dialog.oncancel = e => { if (done.disabled) e.preventDefault() }
  dialog.onclose = () => layout?.()
  function open() {
    error.textContent = ""
    dialog.showModal()
    layout?.()
  }
  talk.onclick = e => { if (e.detail === 0) open() }
  return {
    dialog,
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
