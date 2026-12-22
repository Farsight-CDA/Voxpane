import { answerDocument } from "./answer"
import { settingsTabs } from "./tabs"
import { modelPicker, modelSummary } from "./modelPicker"
import type { Model, Page } from "./ipc"

const el = (id: string) => document.getElementById(id)!
const button = (id: string) => el(id) as HTMLButtonElement
const sessions = new Map<string, string>()
let recent: string[] = []
let unnamed = 0
const menu = el("menu") as HTMLDialogElement
let current = ""
const frame = document.querySelector("iframe")!
const talk = button("talk")
const retry = button("retry")
const status = (text: string) => {
  document.querySelector("footer")!.textContent = text === "Hold to talk" && pages.length ? "" : text
}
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
type Dock = { x: number; y: number }
type Connection = { server: string; models: Model[]; settings: { model?: string; dock?: Dock } }
let defaultModel = ""
let models: Model[] = []
const choices = new Map<string, string>()

function available(choice = "") {
  const [id, variant] = choice.split("#")
  return models.some(m => m.id === id && (!variant || m.variants.includes(variant))) ? choice : ""
}

function selectModel(choice: string) {
  if (current) choices.set(current, choice)
  const [id, level] = choice.split("#")
  const name = models.find(m => m.id === id)?.name || id
  el("currentModel").textContent = level ? `${name} · ${level}` : name
}

let server = "", editing = ""
let pendingChanges = 0
let writes = Promise.resolve()
const defaults = modelPicker(el("defaultPicker"), el("defaultModel"), value => saveChoice("", value))
const sessionPicker = modelPicker(el("sessionPicker"), null, value => saveChoice(editing, value))
const defaultSearch = el("defaultSearch") as HTMLInputElement
const sessionSearch = el("sessionSearch") as HTMLInputElement
defaultSearch.oninput = () => defaults.filter(defaultSearch.value)
sessionSearch.oninput = () => sessionPicker.filter(sessionSearch.value)

// Model and reasoning taps can arrive before the first change is acknowledged.
function saveChoice(id: string, value: string) {
  const error = el(id ? "sessionError" : "defaultError")
  error.textContent = ""
  pendingChanges++
  lock(true)
  writes = writes.then(async () => {
    try {
      if (id) {
        await invoke("sessionModel", { id, model: value })
        choices.set(id, value)
        if (id === current) selectModel(value)
      } else {
        await invoke("saveModel", { model: value })
        defaultModel = value
        if (!current) selectModel(value)
      }
    } catch (e) {
      if (pendingChanges === 1) {
        error.textContent = String(e)
        if (id) sessionPicker.render(models, choices.get(id) || "", "", id)
        else defaults.render(models, defaultModel, "", server)
      }
    } finally {
      if (--pendingChanges === 0) lock(false)
    }
  })
}
type Update = { pages: Page[]; busy: boolean; title: string | null; session: string; resume: string[]; errors: string[]; refresh: boolean }
type Failure = { error: string; retry: boolean; delay: number }
const stopButton = button("stop")
function workingState(active: boolean) {
  stopButton.hidden = !active
  button("switcher").setAttribute("aria-busy", String(active))
  el("sessions").querySelector('[aria-current="true"]')?.setAttribute("aria-busy", String(active))
  const edit = el("sessions").querySelector<HTMLButtonElement>(".active .edit-session")
  if (edit) edit.disabled = active
  el("sessionPicker").inert = !!editing && editing === current && active
}
let reading = false
let dirty = false
let epoch = 0
let timer: number
let deferred: Update | undefined
let pendingSend = false
let sentAt = 0
let backRegistration = Promise.resolve()

function registerBack(visible: boolean) {
  backRegistration = backRegistration
    .then(() => invoke("settingsVisible", { visible }))
    .catch(e => status(String(e)))
}

function screen(id: string) {
  const wasSettings = !el("preferences").hidden
  for (const section of document.querySelectorAll("section")) section.hidden = section.id !== id
  if (wasSettings !== (id === "preferences")) registerBack(id === "preferences")
  document.body.classList.toggle("in-chat", id === "conversation")
  if (id === "conversation") place()
  retry.hidden = true
  status(id === "conversation" ? ready ? "Hold to talk" : "Tap to enable the microphone" : "")
}

function lock(value: boolean) {
  busy = value
  button("switcher").disabled = value
  for (const id of ["settings", "new", "connect", "forget", "done", "doneModels", "backModels"]) button(id).disabled = value
  talk.disabled = value && pointer === undefined
  stopButton.disabled = value
  if (!busy && (dirty || deferred)) schedule()
}

async function connect(pair?: object) {
  lock(true)
  retry.hidden = true
  status("Connecting…")
  try {
    const info = await invoke<Connection | null>(pair ? "pair" : "connect", pair)
    if (!info) return screen("pairing")
    el("host").textContent = info.server
    models = info.models
    server = info.server
    defaultModel = available(info.settings.model) || models[0]?.id || ""
    defaults.render(models, defaultModel, "", server)
    selectModel(defaultModel)
    restoreDock(info.settings.dock)
    screen("conversation")
    await enableMic()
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
async function enableMic() {
  try {
    await invoke("permission")
    ready = true
    status("Hold to talk")
  } catch (e) {
    ready = false
    status(String(e))
  }
}

type Summary = { id: string; title: string; model: string } | { id: string; error: string }
const loading = new Set<string>()
function missingSessions(except = "") {
  return [...sessions.keys()].filter(id => id !== except && !choices.has(id) && !loading.has(id))
}

function cacheSummaries(items: Summary[]) {
  for (const info of items) {
    if ("error" in info || !sessions.has(info.id) || choices.has(info.id)) continue
    if (info.title) sessions.set(info.id, info.title)
    if (info.model) choices.set(info.id, info.model)
  }
}

// Retry failed entries on menu open and fetch overflow beyond the first batch.
async function loadMissing() {
  const ids = missingSessions()
  const version = epoch
  for (let i = 0; i < ids.length && menu.open && epoch === version; i += 64) {
    const batch = ids.slice(i, i + 64).filter(id => sessions.has(id) && !choices.has(id) && !loading.has(id))
    if (!batch.length) continue
    batch.forEach(id => loading.add(id))
    try {
      const items = await invoke<Summary[]>("sessionStatuses", { ids: batch })
      if (epoch === version) cacheSummaries(items)
    } catch {
      break
    } finally {
      batch.forEach(id => loading.delete(id))
      if (menu.open && !editing) renderSessions()
    }
  }
}

function sessionOptions(item: HTMLElement, id: string, title: string) {
  const edit = item.querySelector<HTMLButtonElement>(".edit-session")!
  const summary = item.querySelector("small")!
  edit.append(button("settings").querySelector("svg")!.cloneNode(true))
  edit.setAttribute("aria-label", `Model settings: ${title}`)
  edit.disabled = current === id && !stopButton.hidden
  const known = choices.get(id)
  if (known) modelSummary(summary, models, known)
  else {
    summary.textContent = loading.has(id) ? "Loading…" : "Model unavailable"
    edit.disabled = loading.has(id)
  }
  edit.onclick = () => {
    if (busy) return
    editing = id
    menu.setAttribute("aria-labelledby", "editingTitle")
    el("editingTitle").textContent = title
    el("menuHeader").hidden = el("new").hidden = el("sessions").hidden = true
    el("editor").hidden = false
    el("sessionError").textContent = ""
    el("sessionPicker").inert = false
    sessionSearch.value = ""
    sessionPicker.render(models, choices.get(id) || "", "", id)
    sessionPicker.filter("")
    button("backModels").focus()
    registerBack(true)
  }
}

function leavePicker() {
  if (!editing) return
  editing = ""
  registerBack(false)
  menu.setAttribute("aria-labelledby", "menu-title")
  el("editor").hidden = true
  el("menuHeader").hidden = el("new").hidden = el("sessions").hidden = false
  if (menu.open) renderSessions()
}
button("backModels").onclick = leavePicker
button("doneModels").onclick = () => {
  menu.close()
  leavePicker()
}
menu.onclose = leavePicker
menu.oncancel = e => {
  if (editing) {
    e.preventDefault()
    if (!pendingChanges) leavePicker()
  }
}

function renderSessions() {
  const template = el("sessionRow") as HTMLTemplateElement
  const rows = Array.from(sessions, ([id, title]) => {
    const item = template.content.firstElementChild!.cloneNode(true) as HTMLElement
    item.classList.toggle("active", current === id)
    const row = item.querySelector<HTMLButtonElement>(".open-session")!
    row.querySelector("span")!.textContent = title
    row.setAttribute("aria-label", title)
    sessionOptions(item, id, title)
    row.setAttribute("aria-current", String(current === id))
    if (current === id) row.setAttribute("aria-busy", String(!stopButton.hidden))
    row.onclick = () => {
      menu.close()
      if (current !== id) void switchTo(id)
    }
    const close = item.querySelector<HTMLButtonElement>(".close-session")!
    close.setAttribute("aria-label", `Close conversation: ${title}`)
    close.onclick = async () => {
      sessions.delete(id)
      choices.delete(id)
      recent = recent.filter(s => s !== id)
      renderSessions()
      if (current !== id) return
      menu.close()
      const next = recent[0] ?? sessions.keys().next().value
      await reset(false)
      if (next && !current) await switchTo(next)
    }
    return item
  })
  el("sessions").replaceChildren(...rows.reverse())
}
button("switcher").onclick = () => {
  menu.showModal()
  void loadMissing()
  renderSessions()
}
menu.onclick = e => {
  if (!pendingChanges && e.target === menu && e.clientY < menu.getBoundingClientRect().top) menu.close()
}
button("close").onclick = () => menu.close()
settingsTabs(tab => { if (tab.id === "modelTab") defaults.reveal() })
button("settings").onclick = () => {
  screen("preferences")
  defaultSearch.value = ""
  defaults.filter("")
}
function closeSettings() {
  if (!el("preferences").hidden && !busy) screen("conversation")
}
button("done").onclick = closeSettings
window.addEventListener("settings-back", () => {
  if (editing && !pendingChanges) leavePicker()
  else closeSettings()
})

function clearPages() {
  epoch++
  clearTimeout(timer)
  dirty = pendingSend = false
  deferred = undefined
  workingState(false)
  generation++
  pages.length = 0
  frame.srcdoc = ""
  frame.hidden = el("position").hidden = true
  el("title").textContent = "New conversation"
}

async function reset(forget: boolean) {
  lock(true)
  try {
    await invoke(forget ? "forget" : "new")
    clearPages()
    current = ""
    selectModel(defaultModel)
    if (forget) {
      sessions.clear()
      choices.clear()
      recent = []
      unnamed = 0
      ready = false
    }
    screen(forget ? "pairing" : "conversation")
  } catch (e) { status(String(e)) }
  finally { lock(false) }
}
button("forget").onclick = () => reset(true)
button("new").onclick = () => { menu.close(); void reset(false) }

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

function swipe(doc: Document, version: number) {
  let start: Touch | undefined
  doc.addEventListener("touchstart", e => {
    start = undefined
    if (e.touches.length !== 1) return
    let node = e.target as HTMLElement | null
    if (node?.closest("input,textarea,select,button,[contenteditable],[role=slider]")) return
    while (node && node !== doc.body) {
      if (node.scrollWidth > node.clientWidth + 2 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return
      node = node.parentElement
    }
    start = e.touches[0]
  }, { passive: true })
  doc.addEventListener("touchcancel", () => { start = undefined })
  doc.addEventListener("touchmove", e => {
    if (start && Math.abs(e.touches[0].clientY - start.clientY) > 48) start = undefined
  }, { passive: true })
  doc.addEventListener("touchend", e => {
    if (!start || version !== generation || e.touches.length) return
    const dx = e.changedTouches[0].clientX - start.clientX
    const dy = e.changedTouches[0].clientY - start.clientY
    start = undefined
    if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.8 || doc.getSelection()?.toString()) return
    if (e.cancelable) e.preventDefault()
    void show(index + (dx < 0 ? 1 : -1))
  }, { passive: false })
}

async function show(i: number) {
  if (!pages[i]) return
  index = i
  const version = ++generation
  const page = pages[i]
  let html: string
  try {
    const base = await invoke<string>("document", { index: i, source: page.source })
    html = await answerDocument(page.html, base)
  } catch (e) {
    if (version === generation) status(String(e))
    return
  }
  if (version !== generation) return
  // Only the parent handles trusted taps. Never allow scripts in this sandbox.
  frame.onload = () => {
    const doc = frame.contentDocument
    if (!doc || version !== generation) return
    swipe(doc, version)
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
  frame.srcdoc = html
  frame.hidden = false
  el("position").hidden = pages.length < 2
  el("position").textContent = `${i + 1}/${pages.length}`
}

function remember(id: string, title?: string | null) {
  const previous = sessions.get(id)
  sessions.set(id, title || previous || `Conversation ${++unnamed}`)
  if (id === current) {
    el("title").textContent = sessions.get(id)!
    if (recent[0] !== id) recent = [id, ...recent.filter(s => s !== id)]
  }
  if (menu.open && previous !== sessions.get(id)) renderSessions()
}

async function resume(id: string) {
  status("Opening conversation…")
  retry.hidden = true
  try {
    const ids = missingSessions(id).slice(0, 63)
    const history = await invoke<{title: string; pages: Page[]; model: string; busy: boolean; summaries: Summary[]}>("resume", { id, ids })
    cacheSummaries(history.summaries)
    current = id
    clearPages()
    selectModel(history.model || defaultModel)
    remember(id, history.title)
    pages.push(...history.pages)
    if (pages.length) await show(pages.length - 1)
    status(ready ? "Hold to talk" : "Tap to enable the microphone")
    workingState(history.busy)
    schedule()
  } catch (e) {
    status(`Could not open conversation: ${e}`)
    retry.hidden = false
    retry.onclick = () => switchTo(id)
    return false
  }
}

async function switchTo(id: string) {
  lock(true)
  try {
    await resume(id)
  } finally { lock(false) }
}

// Coalesce events while a snapshot is in flight. Never hold the microphone lock
// while the model is working, and never retry a prompt after a network error.
function schedule(delay = 0) {
  if (!current) return
  clearTimeout(timer)
  timer = setTimeout(() => {
    dirty = true
    void updates()
  }, delay)
}
window.addEventListener("voice-refresh", () => schedule())
document.addEventListener("visibilitychange", () => { if (!document.hidden) schedule() })

async function updates() {
  if (!current || reading || busy || document.hidden) return
  const version = epoch
  reading = true
  dirty = false
  try {
    const update = deferred ?? await invoke<Update | Failure | null>("updates")
    if (epoch !== version || !update) return
    if ("error" in update) {
      if (!busy) offerRefresh(update.retry ? "Reconnecting…" : update.error)
      if (update.retry) schedule(update.delay)
      return
    }
    if (busy) {
      deferred = update
      return
    }
    deferred = undefined
    retry.hidden = true
    remember(current, update.title)
    if (update.pages.length) {
      pages.push(...update.pages)
      void show(pages.length - 1)
    }
    if (update.resume.length) {
      for (const id of update.resume) remember(id)
      await switchTo(update.resume[0])
      return
    }
    if (update.busy || update.pages.length || update.errors.length || Date.now() - sentAt > 5000) pendingSend = false
    const working = update.busy || pendingSend
    workingState(working)
    status(update.errors.join(" · ") || (working ? pages.length ? "" : "Working…" :
      ready ? "Hold to talk" : "Tap to enable the microphone"))
    if (update.refresh) schedule()
    else if (working) schedule(3000)
  } catch (e) {
    if (epoch === version && !busy) offerRefresh(e)
  } finally {
    reading = false
    if (dirty && !busy) schedule()
  }
}

stopButton.onclick = async () => {
  if (busy) return
  lock(true)
  status("Stopping…")
  try {
    await invoke("stop")
    pendingSend = false
    schedule()
  } catch (e) { offerRefresh(e) }
  finally { lock(false) }
}

function offerRefresh(e: unknown) {
  status(String(e))
  retry.hidden = false
  retry.onclick = updates
}

const overlay = el("overlay")
let dock: Dock = { x: 1, y: 1 }
function restoreDock(saved?: Dock) {
  if (!saved) {
    try {
      saved = JSON.parse(localStorage.getItem("mic-position") ?? "null")
    } catch { return }
    if (validDock(saved)) {
      void invoke("saveDock", saved).then(() => localStorage.removeItem("mic-position")).catch(() => {})
    }
  }
  if (validDock(saved)) dock = saved
}
function validDock(value?: Dock): value is Dock {
  return !!value && [value.x, value.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)
}
let originX = 0, originY = 0
let dragging = false
let cancelDrag: Promise<void> | undefined

function place(x = dock.x, y = dock.y) {
  const width = Math.max(0, overlay.clientWidth - talk.offsetWidth)
  const height = Math.max(0, overlay.clientHeight - talk.offsetHeight)
  talk.style.left = `${x * width}px`
  talk.style.top = `${y * height}px`
}
new ResizeObserver(() => place()).observe(overlay)

function moveMic(e: PointerEvent, snap: boolean) {
  const rect = overlay.getBoundingClientRect()
  const w = Math.max(1, rect.width - talk.offsetWidth)
  const h = Math.max(1, rect.height - talk.offsetHeight)
  let x = Math.min(w, Math.max(0, e.clientX - rect.left - talk.offsetWidth / 2))
  let y = Math.min(h, Math.max(0, e.clientY - rect.top - talk.offsetHeight / 2))
  if (snap) {
    if (Math.min(x, w - x) <= Math.min(y, h - y)) x = x < w / 2 ? 0 : w
    else y = y < h / 2 ? 0 : h
    dock = { x: x / w, y: y / h }
    void invoke("saveDock", dock).catch(e => status(String(e)))
  }
  place(x / w, y / h)
}

talk.oncontextmenu = e => e.preventDefault()
talk.addEventListener("touchmove", e => {
  if (e.cancelable) e.preventDefault()
}, { passive: false })
talk.onpointerdown = e => {
  if (busy || !e.isPrimary || e.button !== 0) return
  if (!ready) {
    lock(true)
    void enableMic().finally(() => lock(false))
    return
  }
  pointer = e.pointerId
  originX = e.clientX
  originY = e.clientY
  talk.setPointerCapture(pointer)
  lock(true)
  retry.hidden = true
  talk.classList.add("starting")
  status("")
  started = invoke("start").then(() => {
    if (pointer === undefined || dragging) return
    talk.classList.remove("starting")
    talk.classList.add("live")
  })
  void started.catch(e => {
    if (pointer === undefined || dragging) return
    ready = false
    void finish(false)
    status(String(e))
  })
  deadline = setTimeout(() => finish(false), 120000)
}

talk.onpointermove = e => {
  if (pointer !== e.pointerId) return
  if (!dragging) {
    if (Math.hypot(e.clientX - originX, e.clientY - originY) < 22) return
    dragging = true
    talk.classList.remove("live", "starting")
    talk.classList.add("dragging")
    status("")
    cancelDrag = invoke("cancel")
    void cancelDrag.catch(() => {})
  }
  moveMic(e, false)
}

async function finish(send: boolean) {
  if (pointer === undefined) return
  pointer = undefined
  clearTimeout(deadline)
  const moved = dragging
  dragging = false
  if (moved) place()
  send = send && !moved && talk.classList.contains("live")
  talk.classList.remove("live", "starting", "dragging")
  lock(true)
  try {
    if (!send) {
      await Promise.all([cancelDrag ?? invoke("cancel"), started.catch(() => {})])
      status(moved ? "Hold to talk" : "Recording cancelled")
      return
    }
    await started
    const selected = choices.get(current) || defaultModel
    const session = await invoke<string | null>("send", { model: selected })
    if (!document.hidden) void invoke("warmup").catch(() => {})
    if (!session) {
      status("Recording too quiet · Nothing sent")
      return
    }
    current = session
    selectModel(selected)
    remember(current)
    pendingSend = true
    sentAt = Date.now()
    workingState(true)
    status("Working… Hold to add a follow-up")
    schedule()
  } catch (e) {
    if (send && pages.length) offerRefresh(e)
    else status(String(e))
  } finally { cancelDrag = undefined; lock(false) }
}
talk.onpointerup = e => {
  if (pointer !== e.pointerId) return
  if (dragging) moveMic(e, true)
  void finish(true)
}
talk.onpointercancel = talk.onlostpointercapture = e => {
  if (pointer === e.pointerId) void finish(false)
}
document.addEventListener("visibilitychange", () => { if (document.hidden) void finish(false) })
void connect()
