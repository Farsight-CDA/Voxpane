import { answerDocument } from "./answer"
import { attachments } from "./attachments"
import { questions, type Draft, type Question } from "./question"
import { settingsTabs } from "./tabs"
import { modelPicker, modelSummary } from "./modelPicker"
import type { Model, Page } from "./ipc"

const el = (id: string) => document.getElementById(id)!
const button = (id: string) => el(id) as HTMLButtonElement
type Snapshot = { title: string; model: string; busy: boolean; owners: string[]; lastAnswerId: string; question?: Question | null }
type Session = { title: string; busy: boolean; owners: string[]; lastAnswerId?: string; unread: boolean; question?: string }
let sessions = new Map<string, Session>()
let recent: string[] = []
const menu = el("menu") as HTMLDialogElement
let current = ""
const frame = document.querySelector("iframe")!
const talk = button("talk")
const sheet = attachments(talk, {
  camera: () => invoke("camera"),
  clipboard: () => invoke("clipboard"),
  sheetVisible: registerBack,
})
const tapDuration = 180
talk.onclick = e => { if (e.detail === 0) sheet.open() }
const retry = button("retry")
const status = (text: string) => {
  document.querySelector("footer")!.textContent = text === "Hold to talk" && pages.length ? "" : text
}
const invoke = <T = void>(op: string, input = {}) =>
  window.__TAURI_INTERNALS__.invoke<T>("voice", { op, input })
const pages: Page[] = []
const answerMic = document.createElement("button")
answerMic.setAttribute("aria-label", "Answer by voice")
answerMic.append(talk.querySelector("svg")!.cloneNode(true))
const asked = questions(el("question"), answerMic, {
  submit: async (id, reply) => {
    if (busy) throw Error("Try again in a moment")
    lock(true)
    try {
      await invoke("answer", { id, ...reply, model: choices.get(current) || defaultModel, files: reply.voice.length ? sheet.files : [] })
      if (reply.voice.length) sheet.clear()
    } finally { lock(false) }
    schedule()
  },
})
// Keep only snapshot paths and scroll positions, not another copy of each document.
type Visit = { path: string | null; y: number }
let trail: Visit[] = []
let index = 0
let generation = 0
let ready = false
let busy = false
let pointer: number | undefined
let deadline: number
let started: Promise<void>
type Dock = { x: number; y: number }
type Profile = { id: string; name: string; mode: string; server?: string }
type Catalog = { profiles: Profile[]; warning?: string }
type Connection = Catalog & { id: string; server: string; models: Model[]; settings: { model?: string; listeningModel?: string; dock?: Dock; open?: string[] } }
let defaultModel = ""
let listener = ""
let models: Model[] = []
let choices = new Map<string, string>()
const conversations = new Map<string, { sessions: typeof sessions; choices: typeof choices; recent: string[]; current: string }>()
let profile = ""
let profiles: Profile[] = []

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

let editing = ""
let pendingChanges = 0
let writes = Promise.resolve()
const defaults = modelPicker(el("defaultPicker"), null, value => saveChoice("", value), value => saveChoice("", value, true))
const sessionPicker = modelPicker(el("sessionPicker"), null, value => saveChoice(editing, value), value => saveChoice(editing, value, true), {
  header: { title: el("detailTitle"), back: button("backModels") },
})

function renderModels() {
  defaults.render(models, defaultModel, listener, profile)
  if (editing) sessionPicker.render(models, choices.get(editing) || "", listener, editing)
}

// Model and reasoning taps can arrive before the first change is acknowledged.
function saveChoice(id: string, value: string, listening = false) {
  const error = el(id ? "sessionError" : "defaultError")
  error.textContent = ""
  pendingChanges++
  lock(true)
  writes = writes.then(async () => {
    try {
      if (listening) {
        await invoke("saveListener", { model: value })
        listener = value
      } else if (id) {
        await invoke("sessionModel", { id, model: value })
        choices.set(id, value)
        if (id === current) selectModel(value)
      } else {
        await invoke("saveModel", { model: value })
        defaultModel = value
        if (!current) selectModel(value)
      }
    } catch (e) {
      error.textContent = String(e)
    } finally {
      if (--pendingChanges === 0) {
        renderModels()
        lock(false)
      }
    }
  })
}
type Update = Snapshot & { pages: Page[]; session: string; resume: string[]; errors: string[]; refresh: boolean }
type Failure = { error: string; retry: boolean; delay: number }
const stopButton = button("stop")
function workingState(active: boolean) {
  const session = sessions.get(current)
  if (session) session.busy = active
  stopButton.hidden = !active
  button("switcher").setAttribute("aria-busy", String(active))
  el("sessions").querySelector('[aria-current="true"]')?.setAttribute("aria-busy", String(active))
  const edit = el("sessions").querySelector<HTMLButtonElement>(".active .edit-session")
  if (edit) edit.disabled = active
  el("sessionPicker").inert = !!sessions.get(editing)?.busy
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
  visible ||= trail.length > 0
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
  for (const id of ["pairing", "connection", "editStorage", "editName", "closeProfile"]) el(id).inert = value
  button("switcher").disabled = value
  for (const id of ["settings", "new", "connect", "forget", "done", "doneModels", "backModels"]) button(id).disabled = value
  talk.disabled = answerMic.disabled = value && pointer === undefined
  stopButton.disabled = value
  if (!busy && (dirty || deferred)) schedule()
}

const storageNames: Record<string, string> = { session: "Session only", device: "Device unlock", passkey: "Passkey", yubikey: "YubiKey" }
const input = (id: string) => el(id) as HTMLInputElement
function storage(id: string) {
  const container = el(id)
  container.append((el("storage") as HTMLTemplateElement).content.cloneNode(true))
  const radios = Array.from(container.querySelectorAll("input"))
  for (const radio of radios) radio.name = id
  return {
    get mode() { return radios.find(r => r.checked)!.value },
    set mode(value: string) { for (const r of radios) r.checked = r.value === value },
  }
}
const pairStorage = storage("pairStorage")
const editStorage = storage("editStorage")
el("pairStorage").onchange = () => {
  button("connect").textContent = pairStorage.mode === "session" ? "Connect" : "Connect & save"
}

function showProfiles(catalog: Catalog) {
  profiles = catalog.profiles
  const pairing = !el("pairing").hidden
  button("cancelPair").hidden = !profile
  const rows = profiles.filter(p => !pairing || p.id !== profile).map(p => {
    const row = document.createElement("div")
    const open = document.createElement("button")
    open.textContent = p.name
    const active = p.id === profile
    if (active) {
      row.className = "active"
      open.setAttribute("aria-current", "true")
      open.disabled = true
    }
    const detail = document.createElement("small")
    detail.textContent = [active && "Active", p.name !== p.server && p.server, storageNames[p.mode]].filter(Boolean).join(" · ")
    open.append(detail)
    open.onclick = () => connect(undefined, p.id)
    const edit = document.createElement("button")
    edit.className = "edit-session"
    edit.setAttribute("aria-label", `Connection settings: ${p.name}`)
    edit.append(button("settings").querySelector("svg")!.cloneNode(true))
    edit.onclick = () => editProfile(p)
    row.append(open, edit)
    return row
  })
  el(el("pairing").hidden ? "otherProfiles" : "savedProfiles").replaceChildren(...rows)
}

let sessionWrites = Promise.resolve()
function saveSessions() {
  const ids = [...new Set([...recent, ...sessions.keys()])]
  const input = { profile, ids }
  sessionWrites = sessionWrites.then(() => invoke<void>("saveSessions", input))
    .catch(e => status(`Could not save conversations: ${e}`))
}

function removeSession(id: string) {
  if (!sessions.delete(id)) return
  queued.delete(id)
  choices.delete(id)
  recent = recent.filter(s => s !== id)
  saveSessions()
  updateBadge()
}

function changeProfile(id: string, open: string[] = []) {
  if (profile) conversations.set(profile, { sessions, choices, recent, current })
  profile = id
  current = ""
  clearPages()
  queued.clear()
  const previous = conversations.get(id)
  sessions = previous?.sessions ?? new Map()
  choices = previous?.choices ?? new Map()
  recent = previous?.recent ?? []
  if (!previous) {
    recent = open
    for (const id of [...open].reverse()) {
      sessions.set(id, { title: "", busy: false, owners: [], unread: false })
    }
  }
  ready = false
  updateBadge()
  return previous?.current ?? recent[0]
}

async function connect(pair?: object, id = "") {
  lock(true)
  retry.hidden = true
  status("Connecting…")
  try {
    await sessionWrites
    const info = await invoke<Connection | null>(pair ? "pair" : "connect", pair ?? { id })
    if (!info) {
      screen("pairing")
      showProfiles(await invoke<Catalog>("profiles"))
      return
    }
    const reopen = changeProfile(info.id, info.settings.open)
    if (conversations.has(info.id)) saveSessions()
    models = info.models
    defaultModel = available(info.settings.model) || models[0]?.id || ""
    listener = info.settings.listeningModel || ""
    renderModels()
    selectModel(defaultModel)
    restoreDock(info.settings.dock)
    screen("conversation")
    showProfiles(info)
    await enableMic()
    let next = reopen
    while (next && await resume(next) === "deleted") next = recent[0]
    for (const other of sessions.keys()) if (other !== current) queueStatus(other)
    if (info.warning) status(info.warning)
  } catch (e) {
    screen(profile ? "preferences" : "pairing")
    showProfiles(await invoke<Catalog>("profiles").catch(() => ({ profiles })))
    status(String(e))
    retry.hidden = false
    retry.onclick = () => connect(undefined, id)
  } finally { lock(false) }
}

document.querySelector("form")!.onsubmit = event => {
  event.preventDefault()
  if (busy) return
  const field = document.querySelector<HTMLInputElement>("input[type=password]")!
  const link = field.value
  field.value = ""
  void connect({ link, mode: pairStorage.mode, name: input("profileName").value })
}
button("addProfile").onclick = () => {
  input("profileName").value = ""
  screen("pairing")
  showProfiles({ profiles })
}
button("cancelPair").onclick = () => {
  document.querySelector<HTMLInputElement>("input[type=password]")!.value = ""
  screen("preferences")
  showProfiles({ profiles })
}
const editor = el("profileEditor") as HTMLDialogElement
const feedback = el("profileStatus")
let selectedProfile: Profile
function editProfile(p: Profile) {
  selectedProfile = p
  el("profileHost").textContent = p.server ?? p.name
  input("editName").value = p.name
  input("editName").hidden = el("editStorage").hidden = !p.server
  editStorage.mode = p.mode
  feedback.textContent = ""
  editor.showModal()
}
async function updateProfile(close = false) {
  if (busy) return
  const p = selectedProfile
  const name = input("editName").value.trim() || p.server || p.name
  const mode = editStorage.mode
  if (name === p.name && mode === p.mode) {
    if (close) editor.close()
    return
  }
  lock(true)
  feedback.classList.remove("error")
  feedback.textContent = "Confirm connection protection…"
  try {
    showProfiles(await invoke<Catalog>("protect", { id: p.id, name, mode }))
    selectedProfile = profiles.find(item => item.id === p.id)!
    input("editName").value = selectedProfile.name
    feedback.textContent = "Connection updated"
    if (close) editor.close()
  } catch (e) {
    editStorage.mode = p.mode
    input("editName").value = p.name
    feedback.classList.add("error")
    feedback.textContent = String(e)
  }
  finally { lock(false) }
}
el("editStorage").onchange = () => updateProfile()
input("editName").onkeydown = event => {
  if (event.key === "Enter") {
    input("editName").blur()
    void updateProfile()
  }
}
button("closeProfile").onclick = () => updateProfile(true)
editor.oncancel = event => { event.preventDefault(); void updateProfile(true) }
editor.onclick = event => {
  if (event.target === editor && event.clientY < editor.getBoundingClientRect().top) void updateProfile(true)
}

async function forget(p: Profile) {
  if (busy) return
  const dialog = el("removeProfile") as HTMLDialogElement
  dialog.returnValue = ""
  el("removeInfo").textContent = `You will need a new pairing link to reconnect to ${p.name}.`
  dialog.showModal()
  await new Promise<void>(resolve => { dialog.onclose = () => resolve() })
  if (dialog.returnValue !== "remove") return
  lock(true)
  try {
    const catalog = await invoke<Catalog>("forget", { id: p.id })
    editor.close()
    if (p.id === profile) {
      changeProfile("")
      screen("pairing")
    }
    conversations.delete(p.id)
    showProfiles(catalog)
  } catch (e) { feedback.textContent = String(e) }
  finally { lock(false) }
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

type Summary = ({ id: string } & Snapshot) | { id: string; error: string; deleted?: boolean }
const queued = new Set<string>()
let refreshing = false
let refreshTimer: number | undefined
let fallbackTimer: number
function missingSessions(except = "") {
  return [...sessions.keys()].filter(id => id !== except && !choices.has(id))
}

function updateBadge() {
  const unread = [...sessions.values()].some(s => s.unread)
  button("switcher").classList.toggle("unread", unread)
  button("switcher").setAttribute("aria-description", unread ? "Unread replies" : "")
}

function applySnapshot(id: string, info: Snapshot) {
  const session = sessions.get(id)!
  const { title, busy, unread } = session
  const model = choices.get(id)
  if (info.title && info.title !== "Voxpane voice question") session.title = info.title
  if (id === current) session.unread = false
  else if (session.lastAnswerId !== undefined && info.lastAnswerId && session.lastAnswerId !== info.lastAnswerId) {
    session.unread = true
  }
  const asking = info.question?.id
  const changed = asking !== session.question
  if (id !== current && asking && changed) session.unread = true
  session.question = asking
  session.lastAnswerId = info.lastAnswerId
  session.busy = info.busy
  session.owners = info.owners
  if (info.model && info.model !== model && !pendingChanges) {
    if (id === current) selectModel(info.model)
    else choices.set(id, info.model)
  }
  return changed || title !== session.title || busy !== session.busy || unread !== session.unread || model !== choices.get(id)
}

function cacheSummaries(items: Summary[]) {
  let changed = false
  for (const info of items) {
    if (!sessions.has(info.id) || info.id === current) continue
    if ("error" in info) {
      if (info.deleted) {
        removeSession(info.id)
        changed = true
      }
      continue
    }
    if (applySnapshot(info.id, info)) changed = true
  }
  updateBadge()
  el("sessionPicker").inert = !!sessions.get(editing)?.busy
  if (changed && menu.open && !editing) renderSessions()
  pollWorking()
}

// Coalesce bursts from the event stream. Only working sessions need a fallback
// if the completion event is lost or a child finishes before we learn its ID.
function pollWorking() {
  if (fallbackTimer || document.hidden || ![...sessions].some(([id, s]) => id !== current && s.busy)) return
  fallbackTimer = setTimeout(() => {
    fallbackTimer = 0
    for (const [id, s] of sessions) if (s.busy && id !== current) queueStatus(id)
  }, 4000)
}

function queueStatus(id: string) {
  queued.add(id)
  if (refreshing || refreshTimer !== undefined || document.hidden) return
  refreshTimer = setTimeout(refreshStatuses, 80)
}

async function refreshStatuses() {
  refreshTimer = undefined
  if (refreshing || document.hidden) return
  refreshing = true
  try {
    while (queued.size && !document.hidden) {
      const batch = [...queued].slice(0, 64)
      batch.forEach(id => queued.delete(id))
      const ids = batch.filter(id => sessions.has(id) && id !== current)
      if (!ids.length) continue
      const version = epoch
      const before = ids.map(id => choices.get(id))
      const items = await invoke<Summary[]>("sessionStatuses", { ids })
      if (epoch !== version) {
        for (const id of ids) if (sessions.has(id) && id !== current) queued.add(id)
        continue
      }
      cacheSummaries(items.filter((item, i) => choices.get(item.id) === before[i]))
    }
  } catch {
    // Keep the last known state; reconnect and menu open reconcile the list.
  } finally {
    refreshing = false
    pollWorking()
  }
}

function sessionOptions(item: HTMLElement, id: string, title: string) {
  const edit = item.querySelector<HTMLButtonElement>(".edit-session")!
  const summary = item.querySelector("small")!
  edit.append(button("settings").querySelector("svg")!.cloneNode(true))
  edit.setAttribute("aria-label", `Model settings: ${title}`)
  edit.disabled = sessions.get(id)!.busy
  const known = choices.get(id)
  if (known) modelSummary(summary, models, known)
  else {
    summary.textContent = "Model unavailable"
    edit.disabled = true
  }
  edit.onclick = () => {
    if (busy) return
    editing = id
    menu.setAttribute("aria-labelledby", "editorTitle")
    el("editingTitle").textContent = title
    el("menuHeader").hidden = el("new").hidden = el("sessions").hidden = true
    el("editor").hidden = false
    el("sessionError").textContent = ""
    el("sessionPicker").inert = false
    renderModels()
    button("backModels").focus()
    registerBack(true)
  }
}

function leavePicker() {
  if (!editing) return
  sessionPicker.back()
  editing = ""
  registerBack(false)
  menu.setAttribute("aria-labelledby", "menu-title")
  el("editor").hidden = true
  el("menuHeader").hidden = el("new").hidden = el("sessions").hidden = false
  if (menu.open) renderSessions()
}
function backModels() {
  if (!sessionPicker.back()) leavePicker()
}
button("backModels").onclick = backModels
button("doneModels").onclick = () => {
  menu.close()
  leavePicker()
}
menu.onclose = leavePicker
menu.oncancel = e => {
  if (editing) {
    e.preventDefault()
    if (!pendingChanges) backModels()
  }
}

function renderSessions() {
  const template = el("sessionRow") as HTMLTemplateElement
  const rows = Array.from(sessions, ([id, session]) => {
    const title = session.title
    const label = title || choices.get(id) || id
    const item = template.content.firstElementChild!.cloneNode(true) as HTMLElement
    item.classList.toggle("active", current === id)
    const row = item.querySelector<HTMLButtonElement>(".open-session")!
    row.querySelector("span")!.textContent = label
    row.setAttribute("aria-label", label)
    row.classList.toggle("unread", session.unread)
    if (session.unread) row.setAttribute("aria-description", "Unread reply")
    sessionOptions(item, id, label)
    if (session.question) {
      row.classList.add("asking")
      item.querySelector("small")!.textContent = "Waiting for your answer"
    }
    row.setAttribute("aria-current", String(current === id))
    row.setAttribute("aria-busy", String(session.busy))
    row.onclick = () => {
      menu.close()
      if (current !== id) void switchTo(id)
    }
    const close = item.querySelector<HTMLButtonElement>(".close-session")!
    close.setAttribute("aria-label", `Close conversation: ${label}`)
    close.onclick = async () => {
      // Closing dismisses the question like Escape in OpenCode, which also ends the turn.
      if (session.question) void invoke("dismiss", { session: id, id: session.question }).catch(() => {})
      removeSession(id)
      renderSessions()
      if (current !== id) return
      menu.close()
      const next = recent[0] ?? sessions.keys().next().value
      await reset()
      if (next && !current) await switchTo(next)
    }
    return item
  })
  el("sessions").replaceChildren(...rows.reverse())
}
button("switcher").onclick = () => {
  menu.showModal()
  for (const id of missingSessions()) queueStatus(id)
  renderSessions()
}
menu.onclick = e => {
  if (!pendingChanges && e.target === menu && e.clientY < menu.getBoundingClientRect().top) menu.close()
}
button("close").onclick = () => menu.close()
settingsTabs(tab => { if (tab.id === "modelTab") defaults.reveal() })
button("settings").onclick = () => {
  screen("preferences")
  showProfiles({ profiles })
  defaults.back()
}
function closeSettings() {
  if (!el("preferences").hidden && !busy) screen("conversation")
}
button("done").onclick = closeSettings
window.addEventListener("settings-back", () => {
  if (sheet.dialog.open) return sheet.close()
  const remove = el("removeProfile") as HTMLDialogElement
  if (remove.open) remove.close()
  else if (editor.open) void updateProfile(true)
  else if (editing && !pendingChanges) backModels()
  else if (menu.open) {
    if (!pendingChanges) menu.close()
  }
  else if (!el("conversation").hidden && trail.length) {
    void withNavigationLock(() => navigate(index, trail.slice(0, -1), trail[trail.length - 1]))
  }
  else if (!el("modelPanel").hidden && defaults.back()) return
  else closeSettings()
})

function clearPages() {
  sheet.clear()
  if (trail.length) {
    trail = []
    registerBack(!el("preferences").hidden)
  }
  epoch++
  clearTimeout(timer)
  asked.render(null)
  dirty = pendingSend = false
  deferred = undefined
  workingState(false)
  generation++
  pages.length = 0
  frame.srcdoc = ""
  frame.hidden = el("position").hidden = true
  el("title").textContent = "New conversation"
}

async function reset() {
  lock(true)
  try {
    await invoke("new")
    current = ""
    clearPages()
    selectModel(defaultModel)
    pollWorking()
    screen("conversation")
  } catch (e) { status(String(e)) }
  finally { lock(false) }
}
button("forget").onclick = () => forget(selectedProfile)
button("new").onclick = () => { menu.close(); void reset() }

async function withNavigationLock(action: () => Promise<void>) {
  if (busy) return
  lock(true)
  try {
    await action()
  } catch (e) { status(String(e)) }
  finally { lock(false) }
}

async function navigate(i: number, history: Visit[], visit: Visit, hash = "") {
  const version = generation
  const page = visit.path
    ? { source: visit.path, html: await invoke<string>("page", { index: i, path: visit.path }) }
    : pages[i]
  if (version === generation) await show(i, page, history, visit.y, hash)
}

async function follow(href: string, source: string | null, i: number, download: boolean) {
  if (/^https?:\/\//i.test(href)) return invoke("link", { url: href })
  if (!href || /^(?:[a-z][\w+.-]*:|\/\/)|\\|[\x00-\x1f]/i.test(href)) throw Error("Unsupported link")
  const url = new URL(href, "https://snapshot.invalid/" + (source ?? ""))
  if (url.origin !== "https://snapshot.invalid") throw Error("Invalid file path")
  const path = url.pathname.slice(1)
  if (!download && path.endsWith(".html")) {
    const previous = { path: trail.length ? source : null, y: frame.contentWindow?.scrollY ?? 0 }
    return navigate(i, [...trail, previous], { path, y: 0 }, url.hash)
  }
  status("Downloading…")
  const result = await invoke<{ saved: boolean }>("download", { index: i, path })
  status(result.saved ? "File saved" : "Download cancelled")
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

async function show(i: number, page = pages[i], history: Visit[] = [], y = 0, hash = "") {
  if (!pages[i]) return
  index = i
  const version = ++generation
  let html: string
  try {
    const base = await invoke<string>("document", { index: i, source: page.source })
    html = await answerDocument(page.html, base)
  } catch (e) {
    if (version === generation) status(String(e))
    return
  }
  if (version !== generation) return
  const wasLinked = trail.length > 0
  trail = history
  if (wasLinked !== (trail.length > 0)) registerBack(!el("preferences").hidden || sheet.dialog.open || !!editing)
  // Only the parent handles trusted taps. Never allow scripts in this sandbox.
  frame.onload = () => {
    const doc = frame.contentDocument
    if (!doc || version !== generation) return
    swipe(doc, version)
    const scrollToHash = (fragment: string) => {
      let id = fragment.slice(1)
      try { id = decodeURIComponent(id) } catch { /* literal percent sign */ }
      doc.getElementById(id)?.scrollIntoView()
    }
    if (hash) scrollToHash(hash)
    else if (y) frame.contentWindow?.scrollTo(0, y)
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
        if (href.startsWith("#")) scrollToHash(href)
        else void withNavigationLock(() => follow(href, page.source ?? null, i, link.hasAttribute("download")))
      }
      link.addEventListener("click", activate)
      link.addEventListener("keydown", e => { if ((e as KeyboardEvent).key === "Enter") activate(e) })
    }
  }
  frame.srcdoc = html
  el("title").textContent = pages[i].title ?? sessions.get(current)?.title ?? ""
  frame.hidden = false
  el("position").hidden = pages.length < 2
  el("position").textContent = `${i + 1}/${pages.length}`
}

function remember(id: string, info?: Snapshot) {
  let changed = !sessions.has(id)
  const persist = changed || (id === current && recent[0] !== id)
  if (changed) {
    sessions.set(id, { title: "", busy: false, owners: [], unread: false, lastAnswerId: id === current ? "" : undefined })
  }
  if (info && applySnapshot(id, info)) changed = true
  if (id === current) {
    el("title").textContent = pages[index]?.title ?? sessions.get(id)!.title
    if (recent[0] !== id) recent = [id, ...recent.filter(s => s !== id)]
  }
  if (persist) saveSessions()
  if (changed && menu.open && !editing) renderSessions()
}

async function resume(id: string) {
  status("Opening conversation…")
  retry.hidden = true
  try {
    const ids = missingSessions(id).slice(0, 63)
    const history = await invoke<Snapshot & {pages: Page[]; summaries: Summary[]; deleted?: boolean}>("resume", { id, ids })
    if (history.deleted) {
      removeSession(id)
      status("Conversation deleted")
      return "deleted"
    }
    current = id
    clearPages()
    selectModel(history.model || defaultModel)
    remember(id, history)
    cacheSummaries(history.summaries)
    pages.push(...history.pages)
    if (pages.length) await show(pages.length - 1)
    status(ready ? "Hold to talk" : "Tap to enable the microphone")
    workingState(history.busy)
    asked.render(history.question, pages.length > 0)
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
function refreshChanged(changed?: string) {
  if (document.hidden) return
  for (const [id, session] of sessions) {
    if (changed && id !== changed && !session.owners.includes(changed)) continue
    if (id === current) schedule()
    else queueStatus(id)
  }
}
window.addEventListener("voice-refresh", e => refreshChanged((e as CustomEvent<string>).detail))
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshChanged() })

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
    remember(current, update)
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
    asked.render(update.question, pages.length > 0)
    status(update.errors.join(" · ") || (working ? pages.length || update.question ? "" : "Working…" :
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
let mic = talk
let originX = 0, originY = 0
let pressedAt = 0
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

function microphone(target: HTMLButtonElement) {
  target.oncontextmenu = e => e.preventDefault()
  target.addEventListener("touchmove", e => {
    if (e.cancelable) e.preventDefault()
  }, { passive: false })
  target.onpointerdown = e => {
    if (busy || !e.isPrimary || e.button !== 0) return
    if (!ready) {
      lock(true)
      void enableMic().finally(() => lock(false))
      return
    }
    mic = target
    pointer = e.pointerId
    pressedAt = e.timeStamp
    originX = e.clientX
    originY = e.clientY
    mic.setPointerCapture(pointer)
    lock(true)
    retry.hidden = true
    mic.classList.add("starting")
    status("")
    started = invoke("start")
    const capture = started
    void Promise.all([started, new Promise(resolve => setTimeout(resolve, tapDuration))]).then(() => {
      if (started !== capture || pointer !== e.pointerId || dragging) return
      mic.classList.remove("starting")
      mic.classList.add("live")
      asked.live(true)
    }).catch(e => {
      if (started !== capture || pointer === undefined || dragging) return
      ready = false
      void finish(false)
      status(String(e))
    })
    deadline = setTimeout(() => finish(false), 120000)
  }

  target.onpointermove = e => {
    if (pointer !== e.pointerId) return
    if (mic === answerMic) {
      // This one is not draggable. Sliding far off it discards the recording.
      if (Math.hypot(e.clientX - originX, e.clientY - originY) > 110) void finish(false)
      return
    }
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

  target.onpointerup = e => {
    if (pointer === undefined && busy && !target.disabled) {
      sheet.tap(e.timeStamp)
      return
    }
    if (pointer !== e.pointerId) return
    if (dragging) moveMic(e, true)
    const tap = !dragging && e.timeStamp - pressedAt < tapDuration
    if (tap) sheet.tap(e.timeStamp)
    void finish(!tap, tap)
  }
  target.onpointercancel = target.onlostpointercapture = e => {
    if (pointer === e.pointerId) void finish(false)
  }
}
microphone(talk)
microphone(answerMic)

async function finish(send: boolean, tap = false) {
  if (pointer === undefined) return
  pointer = undefined
  clearTimeout(deadline)
  const moved = dragging
  dragging = false
  if (moved) place()
  send = send && !moved && mic.classList.contains("live")
  mic.classList.remove("live", "starting", "dragging")
  asked.live(false)
  lock(true)
  if (tap) mic.disabled = false
  try {
    if (!send) {
      await Promise.all([cancelDrag ?? invoke("cancel"), started.catch(() => {})])
      status(moved || tap ? "Hold to talk" : "Recording cancelled")
      return
    }
    await started
    const selected = choices.get(current) || defaultModel
    const session = await invoke<string | Draft | null>("send", { model: selected, files: sheet.files, draft: asked.draft })
    if (!document.hidden) void invoke("warmup").catch(() => {})
    if (!session) {
      status("Recording too quiet · Nothing sent")
      return
    }
    if (typeof session === "object") {
      asked.take(session)
      return
    }
    sheet.clear()
    asked.settle()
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
document.addEventListener("visibilitychange", () => { if (document.hidden) void finish(false) })
void connect()
