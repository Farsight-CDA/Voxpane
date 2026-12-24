export interface Upload {
  // From 0 to 1, which means that OpenCode has the recording.
  progress: number
  waiting: number
  error: string | null
}

type Hooks = {
  retry: () => Promise<unknown>
  discard: () => Promise<unknown>
  // Appeared, disappeared or changed its state.
  change?: () => void
}

// A recording on its way to OpenCode fills the line below the title bar.
// If it could not be sent, the line stops there and the bar offers what to do about it.
export function uploads({ retry, discard, change }: Hooks) {
  const line = document.querySelector<HTMLElement>(".progress")!
  const text = document.getElementById("uploadNote")!
  const host = document.getElementById("upload")!
  const icon = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`
  host.innerHTML = `<button class="upload-discard" title="Discard recording" aria-label="Discard recording">${
    icon("M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7")}</button>
    <button class="upload-retry" title="Send recording again" aria-label="Send recording again">${
    icon("M20 11a8 8 0 1 0-2.3 6.6M20 4v7h-7")}<span>Send</span></button>`
  const buttons = [...host.querySelectorAll("button")]
  const [discardButton, retryButton] = buttons
  let armed: number | undefined
  line.setAttribute("aria-label", "Sending recording")
  let current: Upload | null = null
  let state = ""
  let farewell: number | undefined

  function show(next: string) {
    const changed = state !== next
    state = next
    host.hidden = next !== "failed"
    line.classList.toggle("sending", next === "sending")
    line.classList.toggle("failed", next === "failed")
    document.body.classList.toggle("unsent", next === "failed")
    if (next !== "failed") {
      disarm()
      text.textContent = text.title = ""
    }
    if (next === "sending") line.setAttribute("role", "progressbar")
    else line.removeAttribute("role")
    if (changed) change?.()
  }

  function render(upload: Upload | null | undefined) {
    const delivered = current?.progress === 1
    if (!upload && !current) return
    clearTimeout(farewell)
    current = upload ?? null
    if (!upload) {
      // Let the line reach its end.
      if (delivered) farewell = setTimeout(() => show(""), 300)
      else show("")
      return
    }
    line.style.setProperty("--sent", String(upload.progress))
    line.setAttribute("aria-valuenow", String(Math.round(upload.progress * 100)))
    show(upload.error ? "failed" : "sending")
    if (armed === undefined) describe()
  }

  function describe() {
    if (!current?.error) return
    const label = `${current.waiting ? `${current.waiting + 1} not sent` : "Not sent"} · ${current.error}`
    if (text.textContent !== label) text.textContent = text.title = label
  }

  function disarm() {
    clearTimeout(armed)
    armed = undefined
    discardButton.classList.remove("armed")
  }

  async function run(action: () => Promise<unknown>) {
    for (const button of buttons) button.disabled = true
    try {
      await action()
    } catch (e) {
      text.textContent = text.title = String(e)
    } finally {
      for (const button of buttons) button.disabled = false
    }
  }
  retryButton.onclick = () => {
    disarm()
    describe()
    void run(retry)
  }
  // A recording cannot be brought back, and the button is small.
  discardButton.onclick = () => {
    if (armed !== undefined) {
      disarm()
      describe()
      return void run(discard)
    }
    discardButton.classList.add("armed")
    text.textContent = "Press again to discard"
    armed = setTimeout(() => {
      disarm()
      describe()
    }, 3000)
  }

  return {
    render,
    // Another conversation is on screen now.
    clear() {
      clearTimeout(farewell)
      current = null
      show("")
    },
    get current() { return current },
    get sending() { return state === "sending" },
    get failed() { return state === "failed" },
  }
}
