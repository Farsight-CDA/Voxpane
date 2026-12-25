import { answerDocument } from "./answer"
import { attachments, type Upload as Attachment } from "./attachments"
import { questions, type Draft, type Question } from "./question"
import { uploads, type Upload } from "./upload"
import { settingsTabs } from "./tabs"
import { modelPicker, modelSummary } from "./modelPicker"
import { startModels } from "./start"
import { zoomable } from "./zoom"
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
const attach = button("attach")
const sheet = attachments(attach, {
  camera: () => invoke("camera"),
  gallery: async limit => (await invoke<{ files: Attachment[] }>("gallery", { limit })).files,
  clipboard: () => invoke("clipboard"),
  sheetVisible: registerBack,
})
attach.onclick = () => sheet.open(frame.hidden || asked.covers ? undefined : captureAnswer)

async function captureAnswer() {
  const version = generation
  // Let the sheet, its backdrop and the floating microphone disappear first.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const bounds = frame.getBoundingClientRect()
  if (!sheet.dialog.open || frame.hidden || asked.covers || !bounds.height) throw Error("No answer to capture.")
  const { data } = await invoke<{ data: string }>("answerPreview", {
    top: bounds.top / innerHeight, bottom: bounds.bottom / innerHeight,
    left: bounds.left / innerWidth, right: bounds.right / innerWidth,
  })
  const now = frame.getBoundingClientRect()
  if (version !== generation || asked.covers || bounds.width !== now.width || bounds.height !== now.height || bounds.top !== now.top)
    throw Error("Answer changed. Try again.")
  return `data:image/png;base64,${data}`
}
const retry = button("retry")
const status = (text: string) => {
  document.querySelector("footer")!.textContent = text
}
const invoke = <T = void>(op: string, input = {}) =>
  window.__TAURI_INTERNALS__.invoke<T>("voice", { op, input })
const pages: Page[] = []
const answerMic = document.createElement("button")
answerMic.setAttribute("aria-label", "Answer by voice")
answerMic.append(...Array.from(talk.children, icon => icon.cloneNode(true)))
const asked = questions(el("question"), answerMic, {
  discard: draft => invoke("discardTake", draft),
  submit: async (id, reply) => {
    if (busy) throw Error("Try again in a moment")
    // Other conversations stay usable while the recordings are sent.
    const session = current
    const files = reply.voice.length ? sheet.files : []
    await invoke("answer", { id, ...reply, files })
    if (session !== current) return
    if (files.length) sheet.removeSent(files)
    schedule()
  },
})
const upload = uploads({
  retry: () => invoke("retryUpload"),
  discard: () => invoke("discardUpload"),
  change: () => {
    workingState(working)
    renderStart()
  },
})
// Recordings of the other conversations. The new one has no ID yet.
let elsewhere = new Map<string, Upload>()
const unsent = () => [...elsewhere.values()].some(u => u.error)
// Keep only snapshot paths and scroll positions, not another copy of each document.
type Visit = { path: string | null; y: number }
let trail: Visit[] = []
let index = 0
let generation = 0
let ready = false
let busy = false
let pointer: number | undefined
let started: Promise<void>
type Dock = { x: number; y: number }
type Profile = { id: string; name: string; mode: string; server?: string }
type Catalog = { profiles: Profile[]; warning?: string }
type Connection = Catalog & { id: string; server: string; models: Model[]; settings: { model?: string; listeningModel?: string; dock?: Dock; open?: string[] } }
let defaultModel = ""
let listener = ""
let models: Model[] = []
// The new conversation has no ID yet.
let choices = new Map<string, string>()
const conversations = new Map<string, { sessions: typeof sessions; choices: typeof choices; recent: string[]; current: string }>()
let profile = ""
let profiles: Profile[] = []

function available(choice = "") {
  const [id, variant] = choice.split("#")
  return models.some(m => m.id === id && (!variant || m.variants.includes(variant))) ? choice : ""
}

function selectModel(choice: string) {
  choices.set(current, choice)
  const [id, level] = choice.split("#")
  const name = models.find(m => m.id === id)?.name || id
  el("currentModel").textContent = level ? `${name} · ${level}` : name
  renderStart()
}

let recentModels: string[] | undefined
const showStart = startModels(el("start"), selectModel)
function renderStart() {
  const visible = !current && recentModels && !upload.current
  showStart(visible ? { models, recent: recentModels!, standard: defaultModel, selected: choices.get("") || defaultModel, listener } : null)
}
// Every new conversation shows the last known list until the server has answered.
async function loadRecentModels() {
  const id = profile
  const items = await invoke<string[]>("recentModels").catch(() => recentModels ?? [])
  // The list must not change anymore once the user has chosen from it.
  if (id !== profile || (recentModels && choices.get("") !== defaultModel)) return
  recentModels = items
  renderStart()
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
  renderStart()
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
type Update = Snapshot & { pages: Page[]; session: string; resume: string[]; errors: string[]; refresh: boolean; upload?: Upload | null }
type Failure = { error: string; retry: boolean; delay: number }
function elapsed(since: number) {
  const seconds = Math.floor((performance.now() - since) / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

const waiting = el("waiting")
let waitClock: number
function waitForFirstAnswer(visible: boolean) {
  if (visible === !waiting.hidden) return
  waiting.hidden = !visible
  clearInterval(waitClock)
  if (!visible) return
  const since = performance.now()
  const tick = () => { el("elapsed").textContent = elapsed(since) }
  tick()
  waitClock = setInterval(tick, 1000)
}

const stopButton = button("stop")
let working = false
function workingState(active: boolean) {
  working = active
  const session = sessions.get(current)
  if (session) session.busy = active
  waitForFirstAnswer(active && !pages.length && !session?.question)
  active ||= upload.sending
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
// A command that could not open its conversations. Keep offering it.
let blocked: { reason: string; ids: string[] } | undefined
let pendingSend = false
let sentAt = 0
let backRegistration = Promise.resolve()

// Adding a connection is part of the settings, unless there is none yet.
const inSettings = () => !el("preferences").hidden || (!el("pairing").hidden && !!profile)

// Without anything to close or leave, system back exits the app.
function registerBack() {
  const visible = inSettings() || menu.open || sheet.dialog.open || trail.length > 0
  backRegistration = backRegistration
    .then(() => invoke("settingsVisible", { visible }))
    .catch(e => status(String(e)))
}

function screen(id: string) {
  const wasSettings = inSettings()
  for (const section of document.querySelectorAll("section")) section.hidden = section.id !== id
  if (wasSettings !== inSettings()) registerBack()
  document.body.classList.toggle("in-chat", id === "conversation")
  if (id === "conversation") place()
  retry.hidden = true
  status(id === "conversation" ? ready ? "" : "Tap to enable the microphone" : "")
}

function lock(value: boolean) {
  busy = value
  for (const id of ["pairing", "connection", "editStorage", "editName", "closeProfile", "start"]) el(id).inert = value
  button("switcher").disabled = value
  for (const id of ["attach", "settings", "new", "connect", "forget", "done", "doneModels", "backModels"]) button(id).disabled = value
  talk.disabled = answerMic.disabled = value && pointer === undefined && hold !== "locked"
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
  elsewhere.delete(id)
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
  elsewhere.clear()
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
  recentModels = undefined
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
    if (validDock(info.settings.dock)) dock = info.settings.dock
    screen("conversation")
    showProfiles(info)
    await enableMic()
    let next = reopen
    while (next && await resume(next) === "deleted") next = recent[0]
    if (!current) void loadRecentModels()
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
    status("")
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
  button("switcher").classList.toggle("unsent", unsent())
  button("switcher").setAttribute("aria-description", unsent() ? "Recording not sent" : unread ? "Unread replies" : "")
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
  }
}

function leavePicker() {
  if (!editing) return
  sessionPicker.back()
  editing = ""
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
menu.onclose = () => {
  leavePicker()
  registerBack()
}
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
    // Takes the place of the model.
    const note = (text: string) => {
      const summary = item.querySelector("small")!
      delete summary.dataset.provider
      summary.textContent = text
    }
    if (session.question) {
      row.classList.add("asking")
      note("Waiting for your answer")
    }
    const sending = current === id ? upload.current : elsewhere.get(id)
    const kept = !!sending?.error || (current === id && asked.recorded)
    if (sending || kept) {
      row.dataset.session = id
      row.classList.add(kept ? "unsent" : "sending")
      row.style.setProperty("--sent", String(sending?.progress ?? 0))
      note(kept ? "Recording not sent" : "Sending recording")
    }
    row.setAttribute("aria-current", String(current === id))
    row.setAttribute("aria-busy", String(session.busy))
    row.onclick = () => {
      menu.close()
      if (current !== id) void switchTo(id)
    }
    const close = item.querySelector<HTMLButtonElement>(".close-session")!
    close.setAttribute("aria-label", `Close conversation: ${label}`)
    let asking = kept
    close.onclick = async () => {
      if (asking) {
        asking = false
        note("Close again to discard the recording")
        return
      }
      // Closing dismisses the question like Escape in OpenCode, which also ends the turn.
      if (session.question) void invoke("dismiss", { session: id, id: session.question }).catch(() => {})
      const active = current === id
      removeSession(id)
      renderSessions()
      if (active) {
        menu.close()
        await reset()
      }
      if (kept) {
        await invoke("discardUpload", { session: id }).catch(e => status(String(e)))
        elsewhere.delete(id)
        updateBadge()
      }
      if (!active) return
      const next = recent[0] ?? sessions.keys().next().value
      if (next && !current) await switchTo(next)
    }
    return item
  })
  el("sessions").replaceChildren(...rows.reverse())
  button("new").querySelector("small")!.hidden = !elsewhere.get("")?.error
}
function openMenu() {
  menu.showModal()
  registerBack()
}
button("switcher").onclick = () => {
  openMenu()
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
  else if (!el("pairing").hidden) {
    if (profile && !busy) button("cancelPair").click()
  }
  else if (!el("modelPanel").hidden && defaults.back()) return
  else closeSettings()
})

function clearPages() {
  sheet.clear()
  if (trail.length) {
    trail = []
    registerBack()
  }
  epoch++
  clearTimeout(timer)
  blocked = undefined
  asked.render(null)
  upload.clear()
  dirty = pendingSend = false
  deferred = undefined
  workingState(false)
  generation++
  pages.length = 0
  frame.srcdoc = ""
  frame.hidden = el("position").hidden = true
  el("title").textContent = "New conversation"
}

type Outbox = { upload: Upload | null; elsewhere: [string, Upload][] }
function showUploads(box: Outbox) {
  upload.render(box.upload)
  elsewhere = new Map(box.elsewhere)
  updateBadge()
}

type UploadEvent = { event: "changed" | "created" | "delivered" | "failed"; session: string | null; upload: Upload | null; answered: string | null }
// Rebuild the open list only for a new state. Progress arrives too often for that.
function followUpload(id: string, item: Upload | null) {
  if (!menu.open || editing) return
  const row = el("sessions").querySelector<HTMLElement>(`[data-session="${id}"]`)
  if (item && !item.error && (row || !sessions.has(id))) row?.style.setProperty("--sent", String(item.progress))
  else renderSessions()
}
window.addEventListener("voice-upload", e => {
  const { event, session, upload: item, answered } = (e as CustomEvent<UploadEvent>).detail
  if (event === "created" && session && !current) {
    const model = choices.get("") || defaultModel
    current = session
    selectModel(model)
    remember(session)
  }
  const id = session ?? ""
  if (id !== current) {
    // A closed conversation finishes in the background. It comes back only if the user has to act.
    if (session && (event === "created" || event === "failed")) remember(session)
    if (session && !sessions.has(session)) return
    if (item) elsewhere.set(id, item)
    else elsewhere.delete(id)
    if (event === "delivered" && session) queueStatus(session)
    updateBadge()
    followUpload(id, item)
    return
  }
  upload.render(item)
  followUpload(id, item)
  if (event !== "delivered") return
  if (answered && asked.draft?.id === answered) {
    asked.settle(answered)
    // Its microphone is gone, and with it the way to send.
    if (mic === answerMic) void finish("keep")
  }
  pendingSend = true
  sentAt = Date.now()
  workingState(true)
  status("")
  schedule()
})

async function reset() {
  lock(true)
  try {
    const box = await invoke<Outbox>("new")
    current = ""
    clearPages()
    showUploads(box)
    selectModel(defaultModel)
    void loadRecentModels()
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
  if (href === "resume:" && pages[i].resume) return reopen(pages[i].resume!)
  if (!href || /^(?:[a-z][\w+.-]*:|\/\/)|\\|[\x00-\x1f]/i.test(href)) throw Error("Unsupported link")
  const url = new URL(href, "https://snapshot.invalid/" + (source ?? ""))
  if (url.origin !== "https://snapshot.invalid") throw Error("Invalid file path")
  const path = url.pathname.slice(1)
  if (!download && path.endsWith(".html")) {
    const previous = { path: trail.length ? source : null, y: (frame.contentWindow?.scrollY ?? 0) / zoom.scale }
    return navigate(i, [...trail, previous], { path, y: 0 }, url.hash)
  }
  status("Downloading…")
  const result = await invoke<{ saved: boolean }>("download", { index: i, path })
  status(result.saved ? "File saved" : "Download cancelled")
}

let zoom = { scale: 1 }
function swipe(doc: Document, version: number) {
  let start: Touch | undefined
  let scrolled = 0
  doc.addEventListener("touchstart", e => {
    start = undefined
    // As in a photo gallery, swiping never changes an enlarged answer.
    if (e.touches.length !== 1 || zoom.scale > 1) return
    let node = e.target as HTMLElement | null
    if (node?.closest("input,textarea,select,button,[contenteditable],[role=slider]")) return
    while (node && node !== doc.body) {
      if (node.scrollWidth > node.clientWidth + 2 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return
      node = node.parentElement
    }
    start = e.touches[0]
    scrolled = doc.defaultView!.scrollX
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
    // The gesture moved an answer wider than the screen. At its edge, the same swipe changes the answer.
    if (Math.abs(doc.defaultView!.scrollX - scrolled) > 8) return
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
  if (wasLinked !== (trail.length > 0)) registerBack()
  // Only the parent handles trusted taps. Never allow scripts in this sandbox.
  frame.onload = () => {
    const doc = frame.contentDocument
    if (!doc || version !== generation) return
    zoom = zoomable(doc)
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
    const history = await invoke<Snapshot & Outbox & {pages: Page[]; summaries: Summary[]; deleted?: boolean}>("resume", { id, ids })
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
    showUploads(history)
    if (pages.length) await show(pages.length - 1)
    status(ready ? "" : "Tap to enable the microphone")
    workingState(history.busy)
    asked.render(history.question, pages.length > 0)
    schedule()
    return true
  } catch (e) {
    status(`Could not open conversation: ${e}`)
    retry.hidden = false
    retry.onclick = () => switchTo(id)
    return false
  }
}

// Without any content of its own, a conversation has served its purpose once it opened another.
async function reopen(ids: string[]) {
  const source = current
  const { busy, question } = sessions.get(source)!
  const spent = !busy && !question && !ids.includes(source) && pages.every(p => p.blank)
  lock(true)
  try {
    for (const id of ids) remember(id)
    let opened: Awaited<ReturnType<typeof resume>> = "deleted"
    while (ids.length && opened === "deleted") {
      opened = await resume(ids[0])
      if (opened === "deleted") ids = ids.slice(1)
    }
    if (opened === true) {
      if (spent && !elsewhere.has(source)) removeSession(source)
    } else {
      blocked = { reason: document.querySelector("footer")!.textContent, ids }
      offerBlocked()
    }
  } finally { lock(false) }
}

function offerBlocked() {
  retry.hidden = !blocked?.ids.length
  if (blocked) retry.onclick = () => reopen(blocked!.ids)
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
    // Keep deferred pages, but the recording may have changed the outbox since this read.
    const delayed = !!deferred
    deferred = undefined
    if (update.busy || update.pages.length) blocked = undefined
    offerBlocked()
    remember(current, update)
    if (update.pages.length) {
      pages.push(...update.pages)
      void show(pages.length - 1)
    }
    if (update.resume.length) {
      await reopen(update.resume)
      return
    }
    if (update.busy || update.pages.length || update.errors.length || Date.now() - sentAt > 5000) pendingSend = false
    if (!delayed) upload.render(update.upload)
    workingState(update.busy || pendingSend)
    asked.render(update.question, pages.length > 0)
    status(update.errors.join(" · ") || blocked?.reason || (working || ready ? "" : "Tap to enable the microphone"))
    if (delayed || update.refresh) schedule()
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
    upload.render(await invoke<Upload | null>("stop"))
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
function validDock(value?: Dock): value is Dock {
  return !!value && [value.x, value.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)
}
let mic = talk
let recordingDraft: Draft | null = null
let originX = 0, originY = 0
let dragging = false
let cancelDrag: Promise<void> | undefined

function place(x = dock.x, y = dock.y) {
  const width = Math.max(0, overlay.clientWidth - talk.offsetWidth)
  const height = Math.max(0, overlay.clientHeight - talk.offsetHeight)
  talk.style.left = `${x * width}px`
  talk.style.top = `${y * height}px`
}
new ResizeObserver(() => {
  place()
  if (hold) spread()
}).observe(overlay)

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

// While recording, the finger can go to one of two targets next to the microphone.
// Anywhere else it changes nothing, and releasing it sends.
type Hold = "free" | "discard" | "lock" | "locked"
const targets = { discard: button("discard"), lock: el("lock") }
const spots = { discard: { x: 0, y: 0 }, lock: { x: 0, y: 0 } }
let hold: Hold | undefined
let began = 0, lockedAt = 0
let clock: number

// Place the targets on the sides with room for them.
function spread() {
  const reach = 140, radius = 28
  const room = overlay.getBoundingClientRect(), box = mic.getBoundingClientRect()
  const x = box.left + box.width / 2, y = box.top + box.height / 2
  const side = x > room.left + room.width / 2 ? -reach : reach
  const above = y - reach - radius >= room.top || y > room.top + room.height / 2
  spots.discard = { x: Math.min(room.right - radius, Math.max(room.left + radius, x + side)), y }
  spots.lock = { x, y: Math.min(room.bottom - radius, Math.max(room.top + radius, y + (above ? -reach : reach))) }
  for (const name of ["discard", "lock"] as const) {
    targets[name].style.left = `${spots[name].x}px`
    targets[name].style.top = `${spots[name].y}px`
  }
  // Keep the hint clear of a target at the top.
  document.body.classList.toggle("low-hint", y < room.top + 65)
}

function aim(e: PointerEvent): Hold {
  const hit = (["discard", "lock"] as const).find(name =>
    Math.hypot(e.clientX - spots[name].x, e.clientY - spots[name].y) < 48)
  return hit ?? "free"
}

function setHold(next?: Hold) {
  if (hold === next) return
  hold = next
  clearInterval(clock)
  if (next) document.body.dataset.hold = next
  else delete document.body.dataset.hold
  const locked = next === "locked"
  mic.setAttribute("aria-label", locked ? "Send recording" : mic === talk ? "Hold to talk" : "Answer by voice")
  // Do not read every second aloud into the recording.
  document.querySelector("footer")!.ariaLive = locked ? "off" : null
  if (!next) return asked.live(false)
  const hint = (text: string) => {
    if (mic === talk) status(text)
    asked.live(true, text)
  }
  if (!locked) hint(next === "free" ? "" : `Release to ${next}`)
  else {
    const tick = () => hint(`Recording ${elapsed(began)}`)
    lockedAt = performance.now()
    clock = setInterval(tick, 500)
    tick()
  }
  if (next === "discard" || next === "lock") void invoke("haptic").catch(() => {})
}

// The mouse click that ends the locking gesture must not press a button as well.
const pressed = () => hold === "locked" && performance.now() - lockedAt > 300
targets.discard.onclick = () => { if (pressed()) void finish("cancel") }

function microphone(target: HTMLButtonElement) {
  let pressedAt = 0
  target.onclick = () => { if (mic === target && pressed()) void finish("send") }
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
    recordingDraft = target === answerMic ? asked.draft : null
    pointer = e.pointerId
    originX = e.clientX
    originY = e.clientY
    pressedAt = e.timeStamp
    mic.setPointerCapture(pointer)
    lock(true)
    retry.hidden = true
    mic.classList.add("starting")
    status("")
    started = invoke("start", { model: choices.get(current) || defaultModel })
    const capture = started
    void started.then(() => {
      if (started !== capture || pointer !== e.pointerId || dragging) return
      mic.classList.remove("starting")
      mic.classList.add("live")
      began = performance.now()
      spread()
      setHold("free")
    }).catch(e => {
      if (started !== capture || pointer === undefined || dragging) return
      ready = false
      void finish("cancel").then(() => status(String(e)))
    })
  }

  target.onpointermove = e => {
    if (pointer !== e.pointerId) return
    if (!dragging) {
      // Only a swipe right after the press moves the button. Later the finger may wander while speaking.
      const swiped = mic === talk && e.timeStamp - pressedAt < 250
        && Math.hypot(e.clientX - originX, e.clientY - originY) >= 22
      if (!swiped) {
        if (hold) setHold(aim(e))
        return
      }
      dragging = true
      setHold()
      talk.classList.remove("live", "starting")
      talk.classList.add("dragging")
      status("")
      cancelDrag = invoke("cancel")
      void cancelDrag.catch(() => {})
    }
    moveMic(e, false)
  }

  target.onpointerup = e => {
    if (pointer !== e.pointerId) return
    if (dragging) moveMic(e, true)
    else if (hold) setHold(aim(e))
    if (hold === "lock") {
      pointer = undefined
      setHold("locked")
    } else void finish(hold === "discard" ? "cancel" : "send")
  }
  target.onpointercancel = target.onlostpointercapture = e => {
    if (pointer === e.pointerId) void finish("keep")
  }
}
microphone(talk)
microphone(answerMic)

// Keep a recording that was interrupted, so the user can decide whether to send it.
async function finish(end: "send" | "keep" | "cancel") {
  if (pointer === undefined && hold !== "locked") return
  pointer = undefined
  const moved = dragging
  dragging = false
  if (moved) place()
  // Released before the microphone was on.
  const early = !mic.classList.contains("live")
  if (moved || early) end = "cancel"
  mic.classList.remove("live", "starting", "dragging")
  setHold()
  if (mic === talk) status("")
  lock(true)
  try {
    if (end === "cancel") {
      await Promise.all([cancelDrag ?? invoke("cancel"), started.catch(() => {})])
      status("")
      return
    }
    await started
    const result = await invoke<{ upload: Upload | null } | Draft | null>("send", {
      model: choices.get(current) || defaultModel, files: sheet.files, draft: recordingDraft, keep: end === "keep",
    })
    if (!document.hidden) void invoke("warmup").catch(() => {})
    if (!result) status("Too short or quiet · Nothing sent")
    else if ("key" in result) asked.take(result)
    else {
      sheet.clear()
      upload.render(result.upload)
      status("")
    }
  } catch (e) {
    if (end !== "cancel" && pages.length) offerRefresh(e)
    else status(String(e))
  } finally { cancelDrag = undefined; lock(false) }
}
document.addEventListener("visibilitychange", () => { if (document.hidden) void finish("keep") })
void connect()
