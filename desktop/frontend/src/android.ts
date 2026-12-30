import { scrollToHash } from "./anchor"
import { answerDocument } from "./answer"
import { directPdf, documentTitle, isPdf, pageTitle } from "./document"
import { swipe } from "./swipe"
import { attachments, type Upload as Attachment } from "./attachments"
import { questions, type Draft, type Question } from "./question"
import { uploads, type Upload } from "./upload"
import { countdown, duration, onTryAgain, showProgress, type Progress, type TurnFailure } from "./progress"
import { modelPicker, modelSummary } from "./modelPicker"
import { startModels } from "./start"
import { PAIR, bridge, pairingLink, problem, showProblem, showWaiting as showTarget, terminal, buttons, type ModelFailure, type Step } from "./connect"
import { icon } from "./statusIcon"
import { zoomable } from "./zoom"
import type { Model, Page } from "./ipc"

const el = (id: string) => document.getElementById(id)!
const button = (id: string) => el(id) as HTMLButtonElement
declare const VOXPANE_VERSION: string
el("version").textContent = VOXPANE_VERSION
type Snapshot = { title: string; model: string; busy: boolean; state?: string; lastAnswerId: string; question?: Question | null; progress?: Progress[]; elapsed?: number | null }
type Session = { title: string; busy: boolean; state?: string; lastAnswerId?: string; unread: boolean; question?: string }
let sessions = new Map<string, Session>()
let recent: string[] = []
const menu = el("menu") as HTMLDialogElement
const switcher = el("switchProfile") as HTMLDialogElement
let current = ""
let frame = document.querySelector("iframe")!
let pdfPath: string | null = null

// Never relax sandbox flags on a live answer. A PDF runs in a fresh opaque
// frame, and the next HTML answer gets its own scriptless frame again.
function replaceFrame(pdf: string | null) {
  const next = document.createElement("iframe")
  next.title = "Answer"
  next.referrerPolicy = "no-referrer"
  next.sandbox.add(pdf ? "allow-scripts" : "allow-same-origin")
  next.inert = frame.inert
  frame.replaceWith(next)
  frame = next
  pdfPath = pdf
}

window.addEventListener("message", e => {
  if (!pdfPath || e.source !== frame.contentWindow || e.origin !== "null") return
  const { delta, href } = e.data ?? {}
  if (delta === -1 || delta === 1) turn(delta)
  else if (typeof href === "string" && /^https?:\/\//i.test(href)) {
    void withNavigationLock(() => invoke("link", { url: href }))
  }
})
const talk = button("talk")
const attach = button("attach")
const sheet = attachments(attach, {
  camera: () => invoke("camera"),
  gallery: async limit => (await invoke<{ files: Attachment[] }>("gallery", { limit })).files,
  clipboard: () => invoke("clipboard"),
  sheetVisible: registerBack,
})
attach.onclick = () => sheet.open(frame.hidden || frame.inert || asked.covers ? undefined : captureAnswer)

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
    schedule()
  },
})
const upload = uploads({
  retry: () => invoke("retryUpload"),
  discard: () => invoke("discardUpload"),
  change: () => {
    workingControls()
    renderStart()
  },
})
// Recordings of the other conversations. The new one has no ID yet.
let elsewhere = new Map<string, Upload>()
const unsent = () => [...elsewhere.values()].some(u => u.error)
// Keep only snapshot paths and scroll positions, not another copy of each document.
type Visit = { path: string | null; y: number }
let trail: Visit[] = []
// The title of the page that a link in the answer opened
let linkedTitle = ""
let index = 0
let generation = 0
let ready = false
let busy = false
let pointer: number | undefined
let started: Promise<void>
type Dock = { x: number; y: number }
type Profile = { id: string; name: string; mode: string; server?: string }
type Catalog = { profiles: Profile[]; warning?: string; selected?: string }
type Connection = Catalog & { id: string; server: string; models: Model[]; settings: { model?: string; listeningModel?: string; quality?: string; dock?: Dock; open?: string[] } }
type FailedConnection = Catalog & { id: string; failure: ModelFailure }
let defaultModel = ""
let listener = ""
let quality = "medium"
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
const defaults = modelPicker(el("defaultPicker"), value => saveChoice("", value), value => saveChoice("", value, true), {
  primaryLabel: "New conversations",
  header: {
    title: el("defaultTitle"), back: button("backDefaults"),
    subtitle: listening => `${profiles.find(p => p.id === profile)?.name} · ${listening ? "All conversations" : "New conversations"}`,
  },
})
const sessionPicker = modelPicker(el("sessionPicker"), value => saveChoice(editing, value), value => saveChoice(editing, value, true), {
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

// Shared by all connections. Applies from the next recording.
function showQuality(value = quality) {
  quality = value
  for (const option of el("quality").querySelectorAll("input")) option.checked = option.value === value
}
el("quality").onchange = async e => {
  const previous = quality
  const { value } = e.target as HTMLInputElement
  quality = value
  try {
    await invoke("saveQuality", { quality: value })
  } catch (e) {
    if (quality === value) showQuality(previous)
    status(String(e))
  }
}

type Update = Snapshot & { since?: number; pages: Page[]; resume: string[]; failedTurn: TurnFailure | null; upload?: Upload | null }
type News = { current: Update | { error: string } | null; others: Summary[] }
type Failure = { error: string; retry: boolean; delay: number }

// The server knows when the request began, even if this app has just been opened.
function since({ elapsed }: Snapshot) {
  return elapsed == null ? undefined : Date.now() - elapsed
}

const waiting = el("waiting")
let waitClock: number | undefined
// Unlike performance.now(), this clock keeps running while the phone sleeps.
let workingSince = 0
function waitForAnswer(visible: boolean) {
  waiting.hidden = !visible
  if (!visible || failed) {
    clearInterval(waitClock)
    waitClock = undefined
    return
  }
  if (waitClock !== undefined) return
  const tick = () => { el("elapsed").textContent = duration(Date.now() - workingSince) }
  tick()
  waitClock = setInterval(tick, 1000)
}

const stopButton = button("stop")
let working = false
// Progress and execution failures share one temporary page after the answers.
let failed: TurnFailure | null = null
// Kept until a new request or answer, also while background work goes on.
let unanswered: TurnFailure | null = null
let pending = false
let watching = false
let followed = 0
let sentAfter = 0
let progress: Progress[] = []
function workingState(active: boolean, messages: Progress[] = [], failure: TurnFailure | null = null, since?: number) {
  if (active) workingSince = since ?? (working ? workingSince : Date.now())
  working = active
  failed = failure
  progress = messages
  if (!active) {
    if (!failed) watching = false
    followed = 0
  }
  const session = sessions.get(current)
  if (session) session.busy = active
  showWaiting()
  workingControls()
}
function showWaiting() {
  const visible = (working || !!failed) && !sessions.get(current)?.question
  pending = visible && pages.length > 0
  const followup = pending && watching
  waiting.classList.toggle("followup", followup)
  frame.inert = followup
  waitForAnswer(visible && (!pages.length || watching))
  showProgress(waiting.hidden ? [] : progress, waiting.hidden ? null : failed)
  showPosition()
}
function showPosition() {
  const total = pages.length + Number(pending)
  const position = el("position")
  position.hidden = total < 2
  position.textContent = `${pending && watching ? total : index + 1}/${total}`
  position.classList.toggle("working", pending && !watching && !failed)
  showTitle()
}
function showTitle() {
  const page = pages[index]
  const following = pending && watching
  const linked = !!page && trail.length > 0 && !following
  el("conversation").classList.toggle("linked", linked)
  const heading = page?.title ?? sessions.get(current)?.title ?? ""
  el("origin").textContent = linked ? `from ${heading}` : ""
  if (page) documentTitle(el("title"), following ? null : pdfPath, linked && linkedTitle || heading)
}
function turn(delta: number) {
  if (pending && (watching ? delta < 0 : delta > 0 && index + 1 === pages.length)) {
    watching = !watching
    showWaiting()
  } else if (!(pending && watching)) void show(index + delta)
}
swipe(document, { scale: 1 }, turn, waiting)
function workingControls() {
  const active = working || upload.sending
  stopButton.hidden = !active
  button("switcher").setAttribute("aria-busy", String(active))
  el("sessions").querySelector('[aria-current="true"]')?.setAttribute("aria-busy", String(active))
}
let reading = false
// Read the current conversation again, even if the server has no news.
let stale = false
let epoch = 0
let timer: number
let deferred: Update | undefined
// A command that could not open its conversations. Keep offering it.
let blocked: { reason: string; ids: string[] } | undefined
let pendingSend = false
let sentAt = 0
let backRegistration = Promise.resolve()
let backVisible = false

// Settings can be opened from both the startup screen and a conversation.
const inSettings = () => !el("connections").hidden || (!el("preferences").hidden && !button("done").hidden)
  || (!el("pairing").hidden && !button("cancelPair").hidden) || !el("naming").hidden
  || (!el("startup").hidden && !!profile)

// Without anything to close or leave, system back exits the app.
function registerBack() {
  const visible = inSettings() || menu.open || switcher.open || storageSheet.open || sheet.dialog.open || trail.length > 0
  if (visible === backVisible) return
  backVisible = visible
  backRegistration = backRegistration
    .then(() => invoke("settingsVisible", { visible }))
    .catch(e => status(String(e)))
}

function screen(id: "conversation" | "preferences" | "connections" | "pairing" | "naming" | "startup") {
  const wasSettings = inSettings()
  if (id === "preferences") {
    button("done").hidden = !profile && !startupId
    showCurrent()
  }
  if (id === "pairing") button("cancelPair").hidden = !profiles.length
  for (const section of document.querySelectorAll("section")) section.hidden = section.id !== id
  document.querySelector("main")!.scrollTop = 0
  if (wasSettings !== inSettings()) registerBack()
  document.body.classList.toggle("in-chat", id === "conversation")
  if (id === "conversation") place()
  retry.hidden = true
  status(id === "conversation" ? ready ? "" : "Tap to enable the microphone" : "")
}

let starting = false
function lock(value: boolean) {
  busy = value
  for (const id of ["pairing", "naming", "storageSheet", "profileList", "currentProfile", "switchProfile", "editStorage", "editName", "closeProfile", "start"]) el(id).inert = value
  // Browsing settings never has to wait for the startup request.
  for (const id of ["manageProfiles", "backSettings", "done"]) button(id).disabled = value && !starting
  button("switcher").disabled = value
  for (const id of ["attach", "settings", "new", "forget", "addProfile", "backDefaults", "doneModels", "backModels"]) button(id).disabled = value
  talk.disabled = answerMic.disabled = value && pointer === undefined && hold !== "locked"
  stopButton.disabled = value
  if (!busy) void updates()
}

const storages = { device: "Device unlock", passkey: "Passkey", yubikey: "YubiKey", session: "Don’t save" }
type Storage = keyof typeof storages
const input = (id: string) => el(id) as HTMLInputElement
function storageRow(id: Storage, name: string, end: string) {
  const text = document.createElement("strong")
  text.textContent = name
  return [icon(id), text, ...(end ? [icon(end)] : [])]
}
function storage(id: string, change: (mode: Storage) => void) {
  const rows = (Object.keys(storages) as Storage[]).map(mode => {
    const row = document.createElement("button")
    row.className = "profile"
    row.value = mode
    row.setAttribute("role", "radio")
    row.append(...storageRow(mode, storages[mode], "check"))
    row.onclick = () => change(mode)
    return row
  })
  el(id).append(...rows)
  return (selected: string) => {
    for (const row of rows) row.setAttribute("aria-checked", String(row.value === selected))
  }
}
const showEditStorage = storage("editStorage", mode => updateProfile(false, mode))

function profileRow(p: Profile | undefined, icon: "swap" | "chevron" | "check" | "", action: () => void) {
  const template = el("profileRow") as HTMLTemplateElement
  const row = template.content.firstElementChild!.cloneNode(true) as HTMLButtonElement
  row.querySelector("strong")!.textContent = p?.name ?? "Not connected"
  const host = p && p.name !== p.server && p.server?.replace(/^https:\/\//, "")
  row.querySelector("small")!.textContent = p ? [host, p.mode === "session" && "Not saved"].filter(Boolean).join(" · ") : "Choose a connection"
  if (icon) row.querySelector("svg:last-child use")!.setAttribute("href", `#${icon}`)
  else row.querySelector("svg:last-child")!.remove()
  if (p && p.id === profile) {
    row.classList.add("active")
    row.setAttribute("aria-current", "true")
  }
  row.onclick = action
  return row
}

function showCurrent() {
  const active = profiles.find(p => p.id === profile)
  const row = profileRow(active, "swap", openSwitcher)
  row.setAttribute("aria-description", "Switch connection")
  el("currentProfile").replaceChildren(row)
  el("currentProfile").hidden = !active && (starting || !profiles.length)
}

function showProfiles(catalog: Catalog) {
  profiles = catalog.profiles
  el("defaultPicker").hidden = el("quality").hidden = !profiles.some(p => p.id === profile)
  showCurrent()
  el("profileList").replaceChildren(...profiles.map(p => {
    const row = profileRow(p, "chevron", () => editProfile(p))
    row.setAttribute("aria-label", `Connection settings: ${p.name}`)
    return row
  }))
  el("switchList").replaceChildren(...profiles.map(p => {
    const active = p.id === profile
    return profileRow(p, active ? "check" : "", () => active ? keepProfile() : switchProfile(p))
  }))
}
function keepProfile() {
  switcher.close()
  // Leave the page of another connection that failed.
  if (el("startup").hidden) return
  startupId = ""
  screen("conversation")
}

function switchStatus(text = "", error = false) {
  el("switchStatus").textContent = text
  el("switchStatus").classList.toggle("error", error)
}
function openSwitcher() {
  switchStatus()
  switcher.showModal()
  registerBack()
}
function switchProfile(p: Profile) {
  if (busy) return
  switcher.close()
  void connect(p.id)
}
// Leave the choice to the user. Nothing else works without a connection.
function chooseConnection() {
  startupId = ""
  screen("preferences")
  openSwitcher()
}
switcher.onclose = registerBack
switcher.oncancel = e => { if (busy) e.preventDefault() }
switcher.onclick = e => {
  if (!busy && e.target === switcher && e.clientY < switcher.getBoundingClientRect().top) switcher.close()
}
button("switchAdd").onclick = () => {
  switcher.close()
  askForLink()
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
  elsewhere.delete(id)
  choices.delete(id)
  recent = recent.filter(s => s !== id)
  saveSessions()
  updateBadge()
}

function changeProfile(id: string, open: string[] = []) {
  pendingOpen = undefined
  if (profile) conversations.set(profile, { sessions, choices, recent, current })
  profile = id
  current = ""
  clearPages()
  showOutage(null)
  elsewhere.clear()
  const previous = conversations.get(id)
  sessions = previous?.sessions ?? new Map()
  choices = previous?.choices ?? new Map()
  recent = previous?.recent ?? []
  if (!previous) {
    recent = open
    for (const id of [...open].reverse()) {
      sessions.set(id, { title: "", busy: false, unread: false })
    }
  }
  ready = false
  recentModels = undefined
  updateBadge()
  return previous?.current ?? recent[0]
}

let startupId = ""
let pendingOpen: { reopen?: string; warning?: string } | undefined

async function openConversation({ reopen, warning }: NonNullable<typeof pendingOpen>) {
  pendingOpen = undefined
  screen("conversation")
  await enableMic()
  let next = reopen
  while (next && await resume(next) === "deleted") next = recent[0]
  if (!current) void loadRecentModels()
  if (warning) status(warning)
}

const stage = el("stageView")
// Paired, but not saved yet. The user names these connections after the first success.
const unsaved = new Map<string, Storage>()
type Pair = { link: string; host: string; id: string }
// The plugin version that the user connected to anyway, see version.rs.
const accepted = (id: string) => localStorage.getItem(`accepted:${id}`) ?? ""

function showConnecting(name = "Connecting…") {
  showTarget(stage, name, "server", [{ label: "Cancel", quiet: true, run: () => invoke("cancelConnect") }])
}
function showFailure(id: string, failure: { detail: string; models?: ModelFailure }) {
  const target = profiles.find(p => p.id === id) ?? { name: "OpenCode" }
  const found = problem(target, failure)
  const again: Step = { label: "Try again", run: () => connect(id) }
  const steps: Step[] = found.fix === "pair" ? linkSources(id)
    : found.fix === "download" ? [{ label: "Download", run: () => invoke("releases") }, { ...again, secondary: true }]
    : [again]
  if (found.accept) steps.push({ label: "Connect anyway", quiet: true, run: () => {
    localStorage.setItem(`accepted:${id}`, found.accept!)
    return connect(id)
  } })
  if (profiles.length > 1) steps.push({ label: "Switch connection", quiet: true, run: openSwitcher })
  showProblem(stage, found.fix === "pair" ? { ...found, command: PAIR } : found, failure, steps)
}

async function connect(id = "", pair?: Pair) {
  if (busy) return
  starting = !profile && !pair
  lock(true)
  retry.hidden = true
  const known = profiles.find(p => p.id === (pair?.id || id))
  startupId = known?.id ?? ""
  showConnecting(known?.name ?? pair?.host)
  screen("startup")
  button("startupSettings").disabled = !starting || !id
  try {
    await sessionWrites
    if (starting && !id) {
      const catalog = await invoke<Catalog>("profiles")
      showProfiles(catalog)
      const target = profiles.find(p => p.id === catalog.selected) ?? profiles.find(p => p.mode !== "session")
      if (!target) {
        starting = false
        if (profiles.length) chooseConnection()
        else askForLink()
        return
      }
      id = startupId = target.id
      showConnecting(target.name)
      button("startupSettings").disabled = false
    }
    const info = await invoke<Connection | FailedConnection | null>(pair ? "pair" : "connect", pair
      ? { link: pair.link, id: pair.id, name: known?.name ?? pair.host, mode: known?.mode ?? "session" }
      : { id, accepted: accepted(id) })
    if (!info) {
      // The user cancelled the unlock or the request.
      starting = false
      showProfiles(await invoke<Catalog>("profiles"))
      if (pair && !known) askForLink()
      else if (profiles.length) chooseConnection()
      else askForLink()
      return
    }
    showProfiles(info)
    const mode = profiles.find(p => p.id === info.id)?.mode
    if (pair && mode === "session" && known?.mode !== "session") unsaved.set(info.id, (known?.mode as Storage) ?? "device")
    if ("failure" in info) {
      // Pairing can have succeeded before loading the models failed. Retry by ID,
      // without ever retaining or redeeming the one-time link again.
      startupId = info.id
      showFailure(info.id, { detail: info.failure.detail, models: info.failure })
      return
    }
    startupId = ""
    const reopen = changeProfile(info.id, info.settings.open)
    if (conversations.has(info.id)) saveSessions()
    models = info.models
    defaultModel = available(info.settings.model) || models[0]?.id || ""
    listener = info.settings.listeningModel || ""
    renderModels()
    selectModel(defaultModel)
    showQuality(info.settings.quality)
    if (validDock(info.settings.dock)) dock = info.settings.dock
    showProfiles(info)
    const naming = unsaved.has(info.id)
    pendingOpen = { reopen, warning: naming ? "" : info.warning }
    if (naming) askToSave(info.warning)
    // Never pull the user out of Settings if the request finishes there.
    else if (!(starting && inSettings() && el("startup").hidden)) await openConversation(pendingOpen)
  } catch (e) {
    const detail = String(e)
    if (pair) {
      // The link was not accepted.
      showProfiles(await invoke<Catalog>("profiles").catch(() => ({ profiles })))
      askForLink(pair.id, detail)
    } else if (profile) {
      leaveStartup()
      openSwitcher()
      switchStatus(detail, true)
    } else showFailure(id, { detail })
  } finally {
    starting = false
    button("startupSettings").disabled = !startupId && !profile
    showCurrent()
    lock(false)
  }
}

// ---------- A new connection, or a new link for a saved one
let renewing = ""
el("pairCommand").append(terminal(PAIR))
function askForLink(id = "", error = "") {
  renewing = id
  const known = profiles.find(p => p.id === id)
  el("pairTitle").textContent = known ? `Reconnect ${known.name}` : profiles.length ? "Add connection" : "Connect to OpenCode"
  el("linkError").textContent = error
  screen("pairing")
}
function linkSources(id?: string): Step[] {
  const read = async (op: "scan" | "clipboardText") => {
    if (busy) return
    const target = id ?? renewing
    try {
      const { text } = await invoke<{ text?: string }>(op)
      // The user closed the scanner.
      if (text === undefined) return
      const parsed = pairingLink(text)
      if ("error" in parsed) return askForLink(target, parsed.error)
      await connect("", { ...parsed, id: target })
    } catch (e) { askForLink(target, String(e)) }
  }
  return [
    { label: "Scan QR code", icon: "scan", run: () => read("scan") },
    { label: "Paste link", icon: "paste", secondary: true, run: () => read("clipboardText") },
  ]
}
el("linkSources").append(...buttons(linkSources()).children)
button("addProfile").onclick = () => askForLink()
button("cancelPair").onclick = () => {
  if (startupId) screen("startup")
  else if (profile) screen("connections")
  else chooseConnection()
}

// ---------- Name and protect a new connection
el("naming").querySelector(".message")!.prepend(bridge("server", "done"))
const storageSheet = el("storageSheet") as HTMLDialogElement
let newStorage: Storage = "device"
const showNewStorages = storage("newStorages", mode => {
  showNewStorage(mode)
  storageSheet.close()
})
function showNewStorage(mode: Storage) {
  newStorage = mode
  showNewStorages(mode)
  button("newStorage").replaceChildren(...storageRow(mode, storages[mode], "down"))
}
button("newStorage").onclick = () => {
  storageSheet.showModal()
  registerBack()
}
storageSheet.onclose = registerBack
storageSheet.onclick = e => {
  if (e.target === storageSheet && e.clientY < storageSheet.getBoundingClientRect().top) storageSheet.close()
}
function askToSave(warning = "") {
  input("newName").value = profiles.find(p => p.id === profile)!.name
  el("saveError").textContent = warning
  showNewStorage(unsaved.get(profile)!)
  screen("naming")
}
async function saveNew(mode: Storage) {
  if (busy) return
  const p = profiles.find(p => p.id === profile)!
  const name = input("newName").value.trim() || p.name
  lock(true)
  el("saveError").textContent = ""
  try {
    if (mode !== p.mode || name !== p.name) showProfiles(await invoke<Catalog>("protect", { id: p.id, name, mode }))
    unsaved.delete(p.id)
    await openConversation(pendingOpen ?? {})
  } catch (e) {
    el("saveError").textContent = String(e)
  } finally { lock(false) }
}
button("saveNew").onclick = () => saveNew(newStorage)
input("newName").onkeydown = e => { if (e.key === "Enter") input("newName").blur() }

// The previous connection stays usable after a failed switch.
function leaveStartup() {
  if (profile) startupId = ""
  screen("preferences")
}
button("startupSettings").onclick = leaveStartup
const editor = el("profileEditor") as HTMLDialogElement
const feedback = el("profileStatus")
let selectedProfile: Profile
function editProfile(p: Profile) {
  selectedProfile = p
  el("profileTitle").textContent = p.name
  input("editName").value = p.name
  showEditStorage(p.mode)
  feedback.textContent = ""
  editor.showModal()
}
async function updateProfile(close = false, mode = selectedProfile.mode) {
  if (busy) return
  const p = selectedProfile
  const name = input("editName").value.trim() || p.server || p.name
  if (name === p.name && mode === p.mode) {
    if (close) editor.close()
    return
  }
  lock(true)
  feedback.classList.remove("error")
  feedback.textContent = mode === p.mode ? "" : "Confirm connection protection…"
  try {
    showProfiles(await invoke<Catalog>("protect", { id: p.id, name, mode }))
    selectedProfile = profiles.find(item => item.id === p.id)!
    el("profileTitle").textContent = input("editName").value = selectedProfile.name
    showEditStorage(selectedProfile.mode)
    feedback.textContent = ""
    if (close) editor.close()
  } catch (e) {
    input("editName").value = p.name
    feedback.classList.add("error")
    feedback.textContent = String(e)
  }
  finally { lock(false) }
}
input("editName").onkeydown = event => {
  if (event.key === "Enter") {
    input("editName").blur()
    void updateProfile()
  }
}
button("closeProfile").onclick = () => updateProfile(true)
editor.oncancel = event => { event.preventDefault(); void updateProfile(true) }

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
    if (p.id === profile) changeProfile("")
    conversations.delete(p.id)
    unsaved.delete(p.id)
    localStorage.removeItem(`accepted:${p.id}`)
    showProfiles(catalog)
    if (p.id === startupId) startupId = ""
    if (!profiles.length) askForLink()
    else if (!profile) chooseConnection()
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

type Summary = ({ id: string } & Snapshot) | { id: string; state: string; error: string; deleted?: boolean }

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
  session.state = info.state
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
      } else sessions.get(info.id)!.state = info.state
      continue
    }
    if (applySnapshot(info.id, info)) changed = true
  }
  updateBadge()
  if (changed && menu.open && !editing) renderSessions()
}

function sessionOptions(item: HTMLElement, id: string, title: string) {
  const edit = item.querySelector<HTMLButtonElement>(".edit-session")!
  const summary = item.querySelector("small")!
  edit.append(button("settings").querySelector("svg")!.cloneNode(true))
  edit.setAttribute("aria-label", `Model settings: ${title}`)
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
  renderSessions()
}
menu.onclick = e => {
  if (!pendingChanges && e.target === menu && e.clientY < menu.getBoundingClientRect().top) menu.close()
}
button("close").onclick = () => menu.close()
button("settings").onclick = () => screen("preferences")
button("manageProfiles").onclick = () => screen("connections")
button("backSettings").onclick = () => screen("preferences")
button("backDefaults").onclick = () => defaults.back()
async function closeSettings() {
  if (el("preferences").hidden || (busy && !starting)) return
  if (pendingOpen) {
    lock(true)
    try { await openConversation(pendingOpen) }
    finally { lock(false) }
  } else if (profile) screen("conversation")
  else if (startupId) screen("startup")
}
button("done").onclick = closeSettings
window.addEventListener("settings-back", () => {
  if (sheet.dialog.open) return sheet.close()
  const remove = el("removeProfile") as HTMLDialogElement
  if (remove.open) remove.close()
  else if (storageSheet.open) storageSheet.close()
  else if (switcher.open) {
    if (!busy) switcher.close()
  }
  else if (editor.open) void updateProfile(true)
  else if (editing && !pendingChanges) backModels()
  else if (menu.open) {
    if (!pendingChanges) menu.close()
  }
  else if (!el("conversation").hidden && trail.length) {
    void withNavigationLock(() => navigate(index, trail.slice(0, -1), trail[trail.length - 1]))
  }
  else if (!el("startup").hidden) {
    if (busy) void invoke("cancelConnect")
    else leaveStartup()
  }
  else if (!el("naming").hidden) {
    showNewStorage("session")
    void saveNew("session")
  }
  else if (!busy && !el("pairing").hidden && !button("cancelPair").hidden) button("cancelPair").click()
  else if ((!busy || starting) && !el("connections").hidden) screen("preferences")
  else if ((!busy || starting) && !defaults.back()) void closeSettings()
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
  stale = pendingSend = false
  unanswered = null
  deferred = undefined
  if (reading) interrupt()
  workingState(false)
  generation++
  pages.length = 0
  if (pdfPath) replaceFrame(null)
  frame.srcdoc = ""
  frame.hidden = el("position").hidden = true
  el("conversation").classList.remove("linked")
  documentTitle(el("title"), null, "New conversation")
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
  unanswered = null
  pendingSend = true
  sentAt = Date.now()
  // An answer to a question continues the same request. Also never leave an
  // answer that arrived while the recording was on its way.
  if (!answered && !sessions.get(current)?.question && pages.length === sentAfter && followed !== sentAfter) {
    followed = sentAfter
    watching = true
  }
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
  let page: Page = pages[i]
  if (visit.path) {
    const html = isPdf(visit.path) ? "" : await invoke<string>("page", { index: i, path: visit.path })
    page = { source: visit.path, html, title: html && pageTitle(html, visit.path) }
  }
  if (version === generation) await show(i, page, history, visit.y, hash)
}

async function follow(href: string, source: string | null, i: number, download: boolean) {
  if (/^https?:\/\//i.test(href)) return invoke("link", { url: href })
  if (href === "resume:" && pages[i].resume) return reopen(pages[i].resume!)
  if (!href || /^(?:[a-z][\w+.-]*:|\/\/)|\\|[\x00-\x1f]/i.test(href)) throw Error("Unsupported link")
  const url = new URL(href, "https://snapshot.invalid/" + (source ?? ""))
  if (url.origin !== "https://snapshot.invalid") throw Error("Invalid file path")
  const path = url.pathname.slice(1)
  if (!download && (path.endsWith(".html") || isPdf(path))) {
    const previous = { path: trail.length ? source : null, y: (frame.contentWindow?.scrollY ?? 0) / zoom.scale }
    return navigate(i, [...trail, previous], { path, y: 0 }, url.hash)
  }
  status("Downloading…")
  const result = await invoke<{ saved: boolean }>("download", { index: i, path })
  status(result.saved ? "File saved" : "Download cancelled")
}

let zoom = { scale: 1 }

async function show(i: number, page = pages[i], history: Visit[] = [], y = 0, hash = "") {
  if (!pages[i]) return
  index = i
  const version = ++generation
  const direct = page.source ? undefined : directPdf(page.html)
  const pdf = direct?.path ?? (isPdf(page.source) ? page.source : null)
  let content: string
  try {
    const base = await invoke<string>("document", { index: i, source: direct?.path ?? page.source })
    content = pdf ? base + (direct?.hash ?? hash) : await answerDocument(page.html, base)
  } catch (e) {
    if (version === generation) status(String(e))
    return
  }
  if (version !== generation) return
  const wasLinked = trail.length > 0
  trail = history
  if (wasLinked !== (trail.length > 0)) registerBack()
  if (pdf || pdfPath) replaceFrame(pdf)
  linkedTitle = page.title ?? ""
  frame.hidden = false
  showPosition()
  if (pdf) {
    frame.src = content
    return
  }
  // Only the parent handles trusted taps. Never allow scripts in this sandbox.
  frame.onload = () => {
    const doc = frame.contentDocument
    if (!doc || version !== generation) return
    zoom = zoomable(doc)
    swipe(doc, zoom, delta => { if (version === generation) turn(delta) })
    if (hash) scrollToHash(doc, hash)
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
        if (href.startsWith("#")) scrollToHash(doc, href)
        else void withNavigationLock(() => follow(href, page.source ?? null, i, link.hasAttribute("download")))
      }
      link.addEventListener("click", activate)
      link.addEventListener("keydown", e => { if ((e as KeyboardEvent).key === "Enter") activate(e) })
    }
  }
  frame.srcdoc = content
}

function remember(id: string, info?: Snapshot) {
  let changed = !sessions.has(id)
  const persist = changed || (id === current && recent[0] !== id)
  if (changed) {
    sessions.set(id, { title: "", busy: false, unread: false, lastAnswerId: id === current ? "" : undefined })
    if (id !== current) interrupt()
  }
  if (info && applySnapshot(id, info)) changed = true
  if (id === current) {
    if (pages[index]) showTitle()
    else el("title").textContent = sessions.get(id)!.title
    if (recent[0] !== id) recent = [id, ...recent.filter(s => s !== id)]
  }
  if (persist) saveSessions()
  if (changed && menu.open && !editing) renderSessions()
}

async function resume(id: string) {
  // Keep the old answer in place but prevent interaction until the switch settles.
  const conversation = el("conversation")
  conversation.inert = true
  status("Opening conversation…")
  retry.hidden = true
  try {
    const history = await invoke<Snapshot & Outbox & { pages: Page[]; deleted?: boolean }>("resume", { id })
    if (history.deleted) {
      removeSession(id)
      status("Conversation deleted")
      return "deleted"
    }
    current = id
    clearPages()
    selectModel(history.model || defaultModel)
    remember(id, history)
    updateBadge()
    pages.push(...history.pages)
    showUploads(history)
    if (pages.length) await show(pages.length - 1)
    status(ready ? "" : "Tap to enable the microphone")
    workingState(history.busy, history.progress, null, since(history))
    asked.render(history.question, pages.length > 0)
    return true
  } catch (e) {
    status(`Could not open conversation: ${e}`)
    retry.hidden = false
    retry.onclick = () => switchTo(id)
    return false
  } finally {
    conversation.inert = false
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

// Never retry a prompt after a network error.
function schedule(delay = 0) {
  if (!current) return
  clearTimeout(timer)
  timer = setTimeout(() => {
    stale = true
    interrupt()
  }, delay)
}

let endPause = () => {}
function pause(delay: number) {
  return new Promise<void>(resolve => {
    endPause = resolve
    setTimeout(resolve, delay)
  })
}
// Ask again now, with the conversations and states known by then.
function interrupt() {
  if (!reading) return void updates()
  endPause()
  void invoke("wake").catch(() => {})
}
// In the background, nothing waits for news. Returning asks for everything missed.
document.addEventListener("visibilitychange", () => { if (reading || !document.hidden) interrupt() })

// One request at a time follows all conversations. The server holds it until something is new.
// Never hold the microphone lock meanwhile.
async function updates() {
  if (reading) return
  reading = true
  let failures = 0
  try {
    while (!busy && !document.hidden && sessions.size) {
      const version = epoch
      const before = new Map(choices)
      if (deferred) {
        const update = deferred
        deferred = undefined
        await apply(update, true)
        continue
      }
      const others = [...sessions].filter(([id]) => id !== current).map(([id, { state }]) => ({ id, state }))
      const fresh = stale
      stale = false
      const news = await invoke<News | Failure | null>("updates", { fresh, others })
      if (!news) {
        // Interrupted, maybe by something else.
        stale ||= fresh && epoch === version
        continue
      }
      if ("error" in news) {
        // A single lost request is not worth a message.
        if (failures++ || !news.retry) showOutage(news)
        if (!news.retry) return
        await pause(news.delay)
        if (document.body.classList.contains("offline")) showOutage({ ...news, delay: 0 })
        continue
      }
      failures = 0
      showOutage(null)
      const unchanged = (id: string) => choices.get(id) === before.get(id)
      cacheSummaries(news.others.filter(item => unchanged(item.id)))
      const update = news.current
      if (epoch !== version || !current || !update) continue
      if (!("error" in update)) update.since = since(update)
      if ("error" in update) {
        if (!busy) offerRefresh(update.error)
      } else if (busy) deferred = update
      // A read can finish during a model change or after it was acknowledged.
      else await apply(update, false, !unchanged(current))
    }
  } catch (e) {
    if (current && !busy) offerRefresh(e)
  } finally { reading = false }
}

// A delayed update keeps its pages, but the model or the outbox may have changed since.
async function apply(update: Update, delayed: boolean, staleModel = delayed) {
  if (update.busy || update.pages.length || update.failedTurn) blocked = undefined
  offerBlocked()
  // Keep the pages without reverting the selection.
  remember(current, staleModel ? { ...update, model: "" } : update)
  if (update.pages.length) {
    // The new answer takes the place of its progress.
    watching = false
    pages.push(...update.pages)
    void show(pages.length - 1)
  }
  if (update.resume.length) {
    if (!update.failedTurn) {
      await reopen(update.resume)
      return
    }
    // An older command in the same batch must not switch away from the failure.
    for (const id of update.resume) remember(id)
  }
  if (update.busy || update.pages.length || update.failedTurn || Date.now() - sentAt > 5000) pendingSend = false
  if (!delayed) upload.render(update.upload)
  // Updates contain only new answers. Polling an idle session keeps its failure page.
  const active = update.busy || pendingSend
  if (update.failedTurn || update.pages.length) unanswered = update.failedTurn
  else if (active && !unanswered?.unreadable) unanswered = null
  const failure = active ? null : unanswered
  if (failure && failure.id !== failed?.id) {
    watching = true
    if (index < pages.length - 1) void show(pages.length - 1)
  }
  workingState(active, update.progress, failure, update.since)
  asked.render(update.question, pages.length > 0)
  status(blocked?.reason || (working || ready ? "" : "Tap to enable the microphone"))
  if (staleModel) stale = true
  // OpenCode may not have started yet.
  else if (pendingSend) schedule(5000)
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

// The connection affects every conversation, so its row stays until it is back.
let ticking: number | undefined
function showOutage(down: Failure | null) {
  clearInterval(ticking)
  document.body.classList.toggle("offline", !!down)
  if (!down) return
  const name = profiles.find(p => p.id === profile)?.name ?? "OpenCode"
  const until = performance.now() + down.delay
  const show = () => {
    const text = !down.retry ? `${name} needs a new link` : down.delay ? `Can’t reach ${name} · ${countdown(until)}` : `Reconnecting to ${name}…`
    if (el("linkNote").textContent !== text) el("linkNote").textContent = text
  }
  show()
  if (down.retry && down.delay) ticking = setInterval(show, 250)
  el("linkFix").textContent = !down.retry ? "Pair again" : down.delay ? "Retry" : ""
  el("linkFix").onclick = () => down.retry ? interrupt() : askForLink(profile)
}
onTryAgain(async () => {
  if (busy || !failed) return
  const { id } = failed
  await invoke("tryAgain", { id })
  if (failed?.id !== id) return
  unanswered = null
  pendingSend = watching = true
  sentAt = Date.now()
  workingState(true)
  schedule()
}, e => status(String(e)))

function offerRefresh(e: unknown) {
  status(String(e))
  retry.hidden = false
  retry.onclick = () => schedule()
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
    const tick = () => hint(`Recording ${duration(performance.now() - began)}`)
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
    // Multipart replies send their attachments once, with "Send all".
    const files = recordingDraft && asked.multipart ? [] : sheet.files
    sentAfter = pages.length
    const result = await invoke<{ upload: Upload | null } | Draft | null>("send", {
      model: choices.get(current) || defaultModel, files, draft: recordingDraft, keep: end === "keep", quality,
    })
    if (!document.hidden) void invoke("warmup").catch(() => {})
    if (!result) status("Too short or quiet · Nothing sent")
    else if ("key" in result) asked.take(result)
    else {
      if (files.length) sheet.clear()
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
