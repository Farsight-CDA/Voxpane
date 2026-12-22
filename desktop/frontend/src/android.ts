import { utilities } from "./tailwind"
import type { Model, Page } from "./ipc"

const el = (id: string) => document.getElementById(id)!
const button = (id: string) => el(id) as HTMLButtonElement
const model = el("model") as HTMLSelectElement
const sessions = el("sessions") as HTMLSelectElement
let current = ""
const frame = document.querySelector("iframe")!
const talk = button("talk")
const retry = button("retry")
const status = (text: string) => document.querySelector("footer")!.textContent = text
const invoke = <T = void>(op: string, input = {}) =>
  window.__TAURI_INTERNALS__.invoke<T>("voice", { op, input })
const pages: Page[] = []
let index = 0
let generation = 0
let ready = false
let busy = false
let pointer: number | undefined
let deadline: number
let started: Promise<void>
type Connection = { server: string; models: Model[] }
type Update = { pages: Page[]; busy: boolean; title: string | null; session: string; resume: string[] }

function screen(id: string) {
  for (const section of document.querySelectorAll("section")) section.hidden = section.id !== id
  button("settings").hidden = id !== "conversation"
  retry.hidden = true
  status(id === "conversation" ? ready ? "Hold to talk" : "Tap to enable the microphone" : "")
}

function lock(value: boolean) {
  busy = value
  sessions.disabled = value
  for (const id of ["settings", "new", "connect", "forget", "done"]) button(id).disabled = value
  talk.disabled = value && pointer === undefined
}

async function connect(pair?: object) {
  lock(true)
  retry.hidden = true
  status("Connecting…")
  try {
    const info = await invoke<Connection | null>(pair ? "pair" : "connect", pair)
    if (!info) return screen("pairing")
    el("host").textContent = info.server
    model.replaceChildren(...info.models.flatMap(m => [
      new Option(m.name, m.id),
      ...m.variants.map(v => new Option(`${m.name} · ${v}`, `${m.id}#${v}`)),
    ]))
    screen("conversation")
  } catch (e) {
    screen("pairing")
    status(String(e))
    retry.hidden = false
    retry.onclick = () => connect()
  } finally { lock(false) }
}

document.querySelector("form")!.onsubmit = event => {
  event.preventDefault()
  if (busy) return
  const field = document.querySelector<HTMLInputElement>("input[type=password]")!
  const link = field.value
  field.value = ""
  void connect({ link, remember: (el("remember") as HTMLInputElement).checked })
}
button("settings").onclick = () => screen("preferences")
button("done").onclick = () => screen("conversation")

function clearPages() {
  generation++
  pages.length = 0
  frame.srcdoc = ""
  frame.hidden = document.querySelector("nav")!.hidden = true
  el("title").textContent = ""
}

async function reset(forget: boolean) {
  lock(true)
  try {
    await invoke(forget ? "forget" : "new")
    clearPages()
    current = ""
    sessions.replaceChildren()
    sessions.hidden = true
    screen(forget ? "pairing" : "conversation")
  } catch (e) { status(String(e)) }
  finally { lock(false) }
}
button("forget").onclick = () => reset(true)
button("new").onclick = () => reset(false)

async function follow(href: string, page: Page, i: number) {
  if (busy) return
  lock(true)
  try {
    if (/^https?:\/\//i.test(href)) {
      await invoke("link", { url: href })
      return
    }
    if (!href || /^(?:[a-z][\w+.-]*:|\/\/)|\\|[\x00-\x1f]/i.test(href)) throw Error("Unsupported link")
    const url = new URL(href, "https://snapshot.invalid/" + (page.source ?? ""))
    if (url.origin !== "https://snapshot.invalid") throw Error("Invalid file path")
    const path = url.pathname.slice(1)
    status("Downloading…")
    const result = await invoke<{ saved: boolean }>("download", { index: i, path })
    status(result.saved ? "File saved" : "Download cancelled")
  } catch (e) { status(String(e)) }
  finally { lock(false) }
}

async function show(i: number) {
  if (!pages[i]) return
  index = i
  const version = ++generation
  const page = pages[i]
  const { html } = page
  const css = await utilities(html)
  if (version !== generation) return
  // Only the parent handles trusted taps. Never allow scripts in this sandbox.
  frame.onload = () => {
    const doc = frame.contentDocument
    if (!doc || version !== generation) return
    for (const link of doc.querySelectorAll("a,area")) {
      const href = (link.getAttribute("href") ?? link.getAttribute("xlink:href"))?.trim()
      if (!href) continue
      link.removeAttribute("href")
      link.removeAttributeNS("http://www.w3.org/1999/xlink", "href")
      link.setAttribute("role", "link")
      link.setAttribute("tabindex", "0")
      const activate = (event: Event) => {
        event.preventDefault()
        if (!event.isTrusted || version !== generation) return
        if (href.startsWith("#")) doc.getElementById(href.slice(1))?.scrollIntoView()
        else void follow(href, page, i)
      }
      link.addEventListener("click", activate)
      link.addEventListener("keydown", e => { if ((e as KeyboardEvent).key === "Enter") activate(e) })
    }
  }
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
    <meta name="color-scheme" content="dark">
    <style>:root{color-scheme:only dark;--paper:#191c23;--ink:#eef1f7;--accent:#92bcff;--tint:#243652;--line:#383f4e}
    html,body{background:#191c23;color:var(--ink);min-height:100%;margin:0}
    body{box-sizing:border-box;font:16px/1.5 system-ui;padding:14px;overflow-wrap:anywhere}
    img,svg{max-width:100%}pre{overflow:auto}a{color:var(--accent);cursor:pointer;text-decoration:underline}${css}</style><body>${html}</body>`
  frame.hidden = document.querySelector("nav")!.hidden = false
  el("position").textContent = `${i + 1} / ${pages.length}`
  button("prev").disabled = i === 0
  button("next").disabled = i === pages.length - 1
}
button("prev").onclick = () => show(index - 1)
button("next").onclick = () => show(index + 1)

function remember(id: string, title?: string | null) {
  const existing = Array.from(sessions.options).find(o => o.value === id)
  if (!existing) sessions.add(new Option(title || `Conversation ${sessions.length + 1}`, id))
  else if (title) existing.text = title
  sessions.hidden = sessions.length < 2
}

async function resume(id: string) {
  status("Opening conversation…")
  retry.hidden = true
  try {
    const history = await invoke<{title: string; pages: Page[]; model: string; busy: boolean}>("resume", { id })
    current = id
    clearPages()
    remember(id, history.title)
    sessions.value = id
    el("title").textContent = history.title
    if (Array.from(model.options).some(o => o.value === history.model)) model.value = history.model
    pages.push(...history.pages)
    if (pages.length) await show(pages.length - 1)
    status(ready ? "Hold to talk" : "Tap to enable the microphone")
    return history.busy
  } catch (e) {
    sessions.value = current
    status(`Could not open conversation: ${e}`)
    retry.hidden = false
    retry.onclick = () => switchTo(id)
    return false
  }
}

async function switchTo(id: string) {
  lock(true)
  try {
    if (await resume(id)) await updates()
  } finally { lock(false) }
}
sessions.onchange = () => switchTo(sessions.value)

async function updates() {
  lock(true)
  retry.hidden = true
  status("Waiting for OpenCode…")
  try {
    for (let n = 0; n < 180; n++) {
      await new Promise(resolve => setTimeout(resolve, n < 10 ? 1000 : 3000))
      const update = await invoke<Update>("updates")
      current = update.session
      remember(current, update.title)
      sessions.value = current
      if (update.title) el("title").textContent = update.title
      if (update.pages.length) {
        pages.push(...update.pages)
        if (!el("title").textContent) el("title").textContent = "Conversation"
        await show(pages.length - 1)
      }
      if (update.resume.length) {
        for (const id of update.resume) remember(id)
        if (await resume(update.resume[0])) continue
        return
      }
      if (!update.busy && (update.pages.length || n >= 3)) {
        status(update.pages.length ? "Hold to talk" : "No new answer. Hold to talk.")
        return
      }
    }
    throw new Error("Still waiting. Retry to check for answers.")
  } catch (e) { offerRefresh(e) }
  finally { lock(false) }
}

function offerRefresh(e: unknown) {
  status(String(e))
  retry.hidden = false
  retry.onclick = updates
}

talk.oncontextmenu = e => e.preventDefault()
talk.onpointerdown = e => {
  if (busy || !e.isPrimary || e.button !== 0) return
  if (!ready) {
    lock(true)
    void invoke("permission").then(() => {
      ready = true
      status("Hold to talk")
    }).catch(e => status(String(e))).finally(() => lock(false))
    return
  }
  pointer = e.pointerId
  talk.setPointerCapture(pointer)
  lock(true)
  retry.hidden = true
  talk.classList.add("starting")
  status("Starting microphone…")
  started = invoke("start").then(() => {
    if (pointer === undefined) return
    talk.classList.remove("starting")
    talk.classList.add("live")
    status("Release to send")
  })
  void started.catch(e => {
    if (pointer === undefined) return
    ready = false
    void finish(false)
    status(String(e))
  })
  deadline = setTimeout(() => finish(false), 120000)
}

async function finish(send: boolean) {
  if (pointer === undefined) return
  pointer = undefined
  clearTimeout(deadline)
  send = send && talk.classList.contains("live")
  talk.classList.remove("live", "starting")
  lock(true)
  try {
    if (!send) {
      await Promise.all([invoke("cancel"), started.catch(() => {})])
      status("Recording cancelled")
      return
    }
    await started
    status("Sending…")
    await invoke("send", { model: model.value })
    if (!document.hidden) void invoke("warmup").catch(() => {})
    await updates()
  } catch (e) {
    if (send && pages.length) offerRefresh(e)
    else status(String(e))
  } finally { lock(false) }
}
talk.onpointerup = e => { if (pointer === e.pointerId) void finish(true) }
talk.onpointercancel = talk.onlostpointercapture = e => {
  if (pointer === e.pointerId) void finish(false)
}
document.addEventListener("visibilitychange", () => { if (document.hidden) void finish(false) })
void connect()
