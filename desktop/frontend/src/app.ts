import { action, asset, snapshot, type Outage, type Page, type Preferences, type Settings } from "./ipc"
import { PAIR, bridge, pairingLink, problem, showProblem, showWaiting, terminal, type Failure, type Problem, type Step, type Target } from "./connect"
import { modelPicker, modelSummary } from "./modelPicker"
import { startModels } from "./start"
import { answerDocument } from "./answer"
import { directPdf, documentTitle, isPdf, pageTitle } from "./document"
import { settingsTabs } from "./tabs"
import { icon } from "./statusIcon"
import { attachments } from "./attachments"
import { questions, type Draft } from "./question"
import { uploads, type Upload } from "./upload"
import { countdown, duration, onTryAgain, showProgress, trouble, type TurnFailure } from "./progress"
import { keyStep } from "./zoom"

function $(id: "modifierDelay" | "feedbackDelay" | "feedbackRange" | "escapeDelay" | "escapeRange" | "link" | "launch" | "newName" | "profileName"): HTMLInputElement
function $(id: "mic" | "quality" | "alwaysOnTop"): HTMLSelectElement
function $(id: "stop" | "prev" | "next" | "clear" | "pin" | "sessionModel" | "talk" | "attach"): HTMLButtonElement
function $(id: string): HTMLElement
function $(id: string) {
  const element = document.getElementById(id)
  if (!element) throw new Error(`Missing element #${id}`)
  return element
}
function error(e: unknown) {
  if (initialized) $("status").textContent = String(e)
  else flash(String(e))
}
// The footer has room for one note. It covers neither the answer nor moves it.
let flashed = "", standing = ""
let flashing: number | undefined
let outage: Outage | null = null, attempt = 0, ticking: number | undefined
// Whether the window has nothing else to show
let vacant = false
function flash(text: string) {
  flashed = text.replace(/^Error: /, "")
  clearTimeout(flashing)
  flashing = setTimeout(() => {
    flashed = ""
    showNote()
  }, 6000)
  showNote()
}
window.addEventListener("notice", e => flash((e as CustomEvent<string>).detail))
const fixes = { retry: "Retry", pair: "Pair again", connections: "Connections" }
function showNote() {
  const next = outage && outage.retry !== null ? countdown(attempt) : ""
  // An unsent recording already says that there is no connection.
  const down = outage && !vacant && !upload.failed ? [outage.text, next].filter(Boolean).join(" · ") : ""
  const main = vacant ? "" : standing
  const text = flashed || main || down
  const note = $("note")
  if (note.textContent !== text) note.textContent = note.title = text
  document.body.classList.toggle("noted", !!text)
  const fix = $("noteFix")
  fix.hidden = !text || text !== down || !outage?.fix
  $("center").hidden = !vacant
  const large = $("center").querySelector("button")!
  if (vacant) trouble($("center"), outage?.text ?? standing, next && next[0].toUpperCase() + next.slice(1))
  fix.textContent = large.textContent = outage?.fix ? fixes[outage.fix] : ""
}
function showOutage(next: Outage | null) {
  outage = next
  clearInterval(ticking)
  document.body.classList.toggle("offline", !!next)
  if (next?.retry == null) return
  attempt = performance.now() + next.retry
  ticking = setInterval(showNote, 250)
}
window.addEventListener("unhandledrejection", (e) => error(e.reason))
// The connection chosen in the tray
let wanted = ""
let current = 0,
  count = 0,
  revision = 0,
  initialized = false
// Progress and execution failures share one temporary page after the answers.
let pending = false, watching = false
let failedTurn: TurnFailure | null = null
let followed = 0, sending = false, sent = false
const following = () => watching && pending

type Choice = [value: string, label: string]
function options(select: HTMLSelectElement, choices: Choice[], selected: string) {
  if (!choices.some(([key]) => key === selected)) choices.push([selected, `${selected} (unavailable)`])
  select.replaceChildren(...choices.map(([value, name]) => new Option(name, value)))
  select.value = selected
}
async function devices() {
  const names = await action("devices")
  options($("mic"), [["", "System default"], ...names.map((n): Choice => [n, n])], prefs.mic)
}
let picking = false,
  isWindows = false,
  prefs: Preferences,
  saving = Promise.resolve()
const defaults = modelPicker($("defaultPicker"), (model) => {
  prefs.model = model
  save()
}, selectListener, { confirm: true, primaryLabel: "New conversations" })
$("generalTab").prepend(icon("settings"))
$("connectionTab").prepend(icon("connections"))
$("back").append(icon("back"))
$("paste").append(icon("paste"))
$("disconnect").prepend(icon("disconnected"))
for (const id of ["switchAdd", "addProfile"]) $(id).prepend(icon("add"))
$("remember").prepend(icon("passkey"))
$("pairCommand").append(terminal(PAIR))
$("protection").querySelector(".message")!.prepend(bridge("server", "done"))
settingsTabs(() => {
  if (picking) picked()
  defaults.back()
  if (!connecting) closePage()
})
const modifier = /^(Alt|Control|Shift)(Left|Right)$/
let pendingKey = ""
function gestures() {
  const reserved = isWindows && modifier.test(prefs.shortcut)
  $("modifierWarning").hidden = !reserved
  $("feedbackDelay").value = $("feedbackRange").value = String(prefs.feedback_delay)
  $("escapeDelay").value = $("escapeRange").value = String(prefs.escape_delay)
  $("modifierDelay").value = String(prefs.modifier_delay)
  $("pick").textContent = prefs.shortcut || "Set shortcut"
  $("clear").disabled = !prefs.shortcut
}
let connecting = false
// The page within the list of connections
let page: "list" | "edit" | "link" | "stage" | "save" = "list"
// The connection being edited, or getting a new link
let editing = "", renewing = ""
let activeId: string | undefined, latest: Settings
const profileOf = (id: string) => latest.profiles.entries.find(p => p.id === id)
function message(text: string) {
  for (const status of document.querySelectorAll(".connectionMessage")) status.textContent = text
}
function open(next: typeof page) {
  page = next
  message("")
  showConnections(latest)
}
function closePage() {
  if (page === "edit") rename()
  editing = renewing = ""
  $("link").value = ""
  linkChanged()
  open("list")
}
// Return to the list of connections from one of its pages.
function back() {
  if ($("connection").hidden || connecting || page === "list") return false
  closePage()
  return true
}
$("back").onclick = back

const menu = $("switchMenu")
menu.addEventListener("beforetoggle", event => {
  if ((event as ToggleEvent).newState !== "open") return
  const row = $("switch").getBoundingClientRect()
  menu.style.cssText = `left:${row.left}px; top:${row.bottom + 6}px; width:${row.width}px`
})
async function switchTo(id: string, accepted?: string) {
  await connectionAction(() => action("select", { id, accepted }), "")
  // Leave the menu open to choose another connection after a failed switch.
  const done = latest.active && latest.connectionId === id
  if (done || !latest.active) menu.hidePopover()
  return done
}
function rename() {
  const id = editing, name = $("profileName").value.trim()
  if (!name || profileOf(id)?.name === name) return
  return connectionAction(() => action("rename", { id, name }), "")
}
$("profileName").onkeydown = e => { if (e.key === "Enter") back() }
$("removeProfile").onclick = () => {
  const id = editing, button = $("removeProfile")
  if (!button.classList.contains("confirm")) {
    button.classList.add("confirm")
    button.textContent = "Remove from this computer"
    return
  }
  return connectionAction(async () => {
    if (latest.active && latest.connectionId === id) await action("disconnect")
    await action("forget", { id })
  }).then(() => { if (!profileOf(id)) open("list") })
}
$("disconnect").onclick = () => {
  menu.hidePopover()
  return connectionAction(() => action("disconnect"), "Disconnecting…")
}

// A pairing link works only once. Keep it until the connection succeeds, so that it can be tried again.
function askForLink(id = "") {
  menu.hidePopover()
  if ($("connection").hidden) $("connectionTab").click()
  renewing = id
  open("link")
  $("link").focus()
}
$("addProfile").onclick = $("switchAdd").onclick = () => askForLink()
function linkChanged(reason = "") {
  $("linkError").textContent = reason
  $("link").toggleAttribute("aria-invalid", !!reason)
  ;($("submitLink") as HTMLButtonElement).disabled = !$("link").value.trim()
}
$("link").oninput = () => linkChanged()
$("link").onkeydown = e => { if (e.key === "Enter") return pair() }
$("paste").onclick = async () => {
  $("link").value = (await action("clipboardText")).trim()
  linkChanged()
  $("link").focus()
}
async function pair(accepted?: string) {
  const parsed = pairingLink($("link").value)
  if ("error" in parsed) return linkChanged(parsed.error)
  if (connecting) return
  connecting = true
  linkChanged()
  const id = renewing, name = profileOf(id)?.name ?? parsed.host
  showWaiting($("pairStage"), name, "server", [{ label: "Cancel", quiet: true, run: () => action("cancelConnect") }])
  open("stage")
  let connected = false, failure = ""
  try {
    await saving
    connected = await action("pair", { link: parsed.link, id, accepted })
  } catch (e) {
    failure = String(e)
  }
  connecting = false
  await refresh()
  if (connected) {
    $("link").value = ""
    linkChanged()
    // Only Windows can keep a remote connection.
    if (!latest.windows) return $("currentTab").click()
    $("newName").value = name
    open("save")
    if (id) await remember()
  } else if (latest.pairing) {
    const { pairing } = latest
    const found = problem({ name }, pairing)
    const choices = solutions(found, () => void pair(), accept => void pair(accept), () => {
      $("link").value = ""
      askForLink(id)
    })
    showProblem($("pairStage"), found, pairing, choices)
  } else {
    askForLink(id)
    linkChanged(failure)
  }
}
$("submitLink").onclick = () => pair()
function solutions(found: Problem, retry: () => void, accept: (plugin: string) => void, renew: () => void): Step[] {
  const { fix, accept: plugin } = found
  return [
    fix === "download" ? { label: "Download", run: () => action("releases") }
      : fix === "pair" ? { label: "Reconnect", run: renew }
      : { label: "Try again", run: retry },
    ...(fix === "download" ? [{ label: "Try again", secondary: true, run: retry }] : []),
    ...(plugin ? [{ label: "Connect anyway", quiet: true, run: () => accept(plugin) }] : []),
  ]
}
async function remember() {
  const name = $("newName").value
  await connectionAction(() => action("remember", { name }).then(() => {}), "Create your passkey, then confirm it.")
  if (latest.saved) $("currentTab").click()
}
$("remember").onclick = remember
$("newName").onkeydown = e => { if (e.key === "Enter") return remember() }
$("sessionOnly").onclick = async () => {
  await connectionAction(() => action("sessionOnly"))
  $("currentTab").click()
}
$("saveLater").onclick = () => {
  $("connectionTab").click()
  $("newName").value = profileOf(latest.connectionId)?.name ?? host(latest)
  open("save")
}
async function connectionAction(run: () => Promise<unknown>, progress = "Working…") {
  if (connecting) return
  connecting = true
  const controls = document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
    "#current > button:enabled, #currentConnection > button:enabled, #currentStage button:enabled, #connection button:enabled, #connection input:enabled")
  for (const control of controls) control.disabled = true
  message(progress)
  try {
    await saving
    await run()
    message("")
    await refresh()
  } catch (e) {
    await refresh()
    // The current connection and the menu explain a failed connection themselves.
    message(latest.tray.failure && page === "list" ? "" : String(e))
  } finally {
    connecting = false
    for (const control of controls) control.disabled = false
    linkChanged()
    showConnections(latest)
  }
}

function editProfile(id: string) {
  editing = id
  $("profileName").value = profileOf(id)!.name
  $("removeProfile").textContent = "Remove"
  $("removeProfile").classList.remove("confirm")
  open("edit")
  $("profileName").focus()
}

const host = (s: Settings) => s.server ? new URL(s.server).host : ""

let stage = ""
function showStage(view: HTMLElement | null, state: unknown, render: (view: HTMLElement) => void) {
  const next = view ? JSON.stringify(state) : ""
  $("currentStage").hidden = !view
  // Keep the focus and running animations while nothing changes.
  if (stage === next) return
  stage = next
  if (view) render(view)
}
function selectedProfile(s: Settings) {
  const t = s.tray
  const selected = profileOf(t.id)
  const active = s.active && s.connectionId === t.id
  const others = s.profiles.entries.some(p => p.id !== t.id)
  const target: Target = { name: selected?.name || (active && host(s)) || "Not connected", local: selected ? selected.local : s.local }
  $("current").dataset.state = t.kind
  const toggle = $("switch") as HTMLButtonElement
  toggle.querySelector(".tone")!.replaceChildren(icon(target.local ? "local" : "server"))
  toggle.querySelector(":scope > svg")?.remove()
  toggle.append(icon("swap"))
  toggle.title = "Switch connection"
  // Without another connection, only the problem below matters.
  toggle.hidden = !active && (t.switching || !others)
  $("selectedName").textContent = target.name
  $("selectedState").textContent = active ? t.text : ""
  const tab = $("currentTab")
  tab.querySelector("svg")?.remove()
  tab.prepend(icon(target.local ? "local" : "server"))
  $("currentName").textContent = tab.title = target.name
  tab.classList.toggle("online", active && t.kind === "ready")
  const elsewhere = t.failure && t.failure.id !== t.id && profileOf(t.failure.id)
  $("switchFailure").textContent = elsewhere ? `Can’t connect to ${elsewhere.name}: ${t.failure!.detail}` : ""
  const connect = (accepted?: string) => void switchTo(t.id, accepted)
  if (active || !selected) showStage(null, null, () => {})
  else if (t.switching) {
    const cancel = t.command === "cancel"
    showStage($("currentStage"), [t.id, cancel, t.text], view => showWaiting(view, target.name, target.local ? "local" : "server",
      cancel ? [{ label: "Cancel", quiet: true, run: () => action("cancelConnect") }] : [], t.kind === "connecting" ? "" : t.text))
  } else {
    const failure: Failure | null = t.failure?.id === t.id ? t.failure : null
    const unlock = t.kind === "locked"
    const found: Problem = failure && !unlock ? problem(target, failure)
      : { icon: unlock ? "locked" : target.local ? "local" : "server", title: unlock ? `${target.name} is locked` : "Disconnected", hint: failure?.detail, fix: "retry" }
    const choices = failure && !unlock ? solutions(found, () => connect(), connect, () => askForLink(t.id))
      : [{ label: unlock ? "Unlock" : "Connect", run: () => connect() }]
    showStage($("currentStage"), [t.id, target, failure, unlock], view => showProblem(view, found, unlock ? null : failure, choices))
  }
}

function profileRow(s: Settings, p: Settings["profiles"]["entries"][number], end: string, open?: () => void) {
  const row = document.createElement(open ? "button" : "div") as HTMLButtonElement
  row.className = "profile"
  const info = document.createElement("span")
  const title = document.createElement("b")
  const active = s.active && s.connectionId === p.id
  title.textContent = p.name
  info.append(title)
  const failed = p.id === s.tray.failure?.id
  const detail = failed ? s.tray.failure!.detail : active && !p.local && host(s) !== p.name ? host(s) : ""
  if (detail) {
    const small = document.createElement("small")
    small.textContent = detail
    small.classList.toggle("failed", failed)
    info.append(small)
  }
  row.append(icon(p.local ? "local" : "server"), info)
  if (end) row.append(icon(end))
  if (active) {
    title.classList.toggle("online", s.connected)
    row.setAttribute("aria-current", "true")
  }
  if (open) {
    row.disabled = connecting || s.tray.switching || s.tray.recording
    row.onclick = open
  }
  return row
}

function showConnections(s: Settings) {
  latest = s
  const t = s.tray
  const entries = s.profiles.entries
  if (page === "save" && (!s.active || s.saved)) page = "list"
  if (page === "edit" && !profileOf(editing)) page = "list"
  for (const [id, name] of [["manage", "list"], ["editProfile", "edit"], ["linkForm", "link"], ["pairStage", "stage"], ["protection", "save"]])
    $(id).hidden = page !== name
  $("pageHeader").hidden = page === "save"
  $("back").hidden = page === "list"
  ;($("back") as HTMLButtonElement).disabled = connecting
  const renewed = profileOf(renewing)?.name
  $("pageTitle").textContent = page === "list" ? "Connections"
    : page === "edit" ? profileOf(editing)!.name
    : renewed ? `Reconnect ${renewed}` : "Add connection"
  if ($("current").hidden) menu.hidePopover()
  const busy = connecting || t.switching || t.recording
  for (const id of ["addProfile", "switchAdd", "disconnect"]) ($(id) as HTMLButtonElement).disabled = busy
  selectedProfile(s)
  $("profiles").replaceChildren(...entries.map(p => profileRow(s, p, p.local ? "" : "chevron", p.local ? undefined : () => editProfile(p.id))))
  $("switchList").replaceChildren(...entries.map(p => {
    const active = s.active && s.connectionId === p.id
    return profileRow(s, p, active ? "check" : "", () => active ? menu.hidePopover() : void switchTo(p.id))
  }))
  $("disconnect").hidden = !s.active
  $("saveLater").hidden = !s.windows || !s.active || s.saved
}
function configure(s: Settings, opened = false) {
  document.body.classList.add("settings")
  $("settings").hidden = false
  if (activeId !== s.connectionId) {
    activeId = s.connectionId
    prefs = s.settings
  }
  showConnections(s)
  if (s.settingsPage || !initialized || opened) {
    $("currentTab").click()
    if (s.settingsPage === "pair") askForLink(s.tray.id)
  }
  $("title").textContent = "Voxpane"
  $("status").textContent = ["Ready", "Connecting…", "Disconnected"].includes(s.status) ? "" : s.status
  if (!initialized) prefs = s.settings
  $("alwaysOnTop").value = prefs.always_on_top == null ? "ready" : prefs.always_on_top ? "always" : "never"
  $("quality").value = prefs.quality
  // While switching, the header already shows the next connection.
  $("defaultPicker").hidden = !s.models.length || !s.active || s.tray.id !== s.connectionId
  defaults.render(s.models, prefs.model || s.models[0]?.id || "", s.listeningModel, s.connectionId)
  const requested = wanted, created = !initialized
  wanted = ""
  if (!initialized) {
    isWindows = s.windows
    gestures()
    action("autostart").then((enabled) => {
      $("startupHeading").hidden = false
      $("launch").parentElement!.hidden = false
      $("launch").checked = enabled
      $("launch").disabled = false
    })
    opened = initialized = true
  }
  if (opened) {
    devices()
    if (s.connected && !s.tray.switching && !requested) action("refresh").then(() => refresh())
  }
  // The tray asked for this connection. The passkey dialog needs this window.
  if (requested && requested !== s.connectionId) void switchTo(requested).then(done => { if (done && created) return closeWindow() })
}

const scroll = new Map<string, number>()
let clock: number, resize: number
let displayed: { index: number; request: number; page: Page; height: number; y: number; ready: boolean } | null = null
// The pages to return to from one that was opened in the answer.
type Visit = { page: Page; y: number }
let trail: Visit[] = []
// The title of the answer itself
let heading = ""
// Start native window drags on movement only. On Windows, one that arrives after
// a click has already ended blocks all later ones (tauri-apps/tao#1470).
function dragOnMove(down: MouseEvent, start: () => Promise<unknown>) {
  if (down.button !== 0) return
  const press = new AbortController()
  const { signal } = press
  window.addEventListener("mousemove", move => {
    if (!(move.buttons & 1)) return press.abort()
    if (Math.hypot(move.screenX - down.screenX, move.screenY - down.screenY) < 4) return
    press.abort()
    start().catch(error)
  }, { signal })
  window.addEventListener("mouseup", () => press.abort(), { signal })
}
// Tauri's automatic undecorated resize handler only covers single-view windows.
// The answer view leaves four logical pixels of shell exposed on either side.
function installResizeEdges() {
  for (const [direction, cursor, inset] of [
    ["North", "n", "0 10px auto"],
    ["South", "s", "auto 10px 0"],
    ["West", "w", "10px auto 10px 0"],
    ["East", "e", "10px 0 10px auto"],
    ["NorthWest", "nw", "0 auto auto 0"],
    ["NorthEast", "ne", "0 0 auto auto"],
    ["SouthWest", "sw", "auto auto 0 0"],
    ["SouthEast", "se", "auto 0 0 auto"],
  ]) {
    const edge = document.createElement("div")
    edge.className = "resize-edge"
    edge.style.cssText = `position:fixed;z-index:10;inset:${inset};cursor:${cursor}-resize`
    if (cursor.length === 2) edge.style.width = edge.style.height = "10px"
    else if (cursor === "n" || cursor === "s") edge.style.height = "5px"
    else edge.style.width = "4px"
    edge.onmousedown = (e) => {
      if (e.button === 0) e.preventDefault()
      dragOnMove(e, () => action("resize", direction))
    }
    document.body.append(edge)
  }
}
const talk = $("talk")
const attach = $("attach")
const sheet = attachments(attach, { clipboard: () => action("clipboard") }, files => action("attachments", files), () => {
  // Give the shell a frame to paint the preview before hiding the native view.
  if (modal()) {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (modal()) layout()?.catch(error)
    }))
  } else layout()?.catch(error)
})
// The native answer is above the shell. Put a still of its current viewport
// behind the dialog so the same backdrop filter covers the whole window.
let opening: HTMLImageElement | undefined
async function still() {
  const page = displayed
  const preview = opening = new Image()
  preview.id = "answer-preview"
  preview.alt = ""
  preview.style.top = `${insets().top}px`
  try {
    const png = await action("answerPreview")
    if (png && opening === preview) {
      preview.src = `data:image/png;base64,${png}`
      await preview.decode()
      if (opening === preview && displayed === page) document.body.append(preview)
    }
  } catch {
    // The dialog is still usable if the native view is loading.
  }
  if (opening !== preview) return false
  opening = undefined
  return true
}
function modal() {
  return sheet.dialog.open || covering
}
function uncover() {
  if (!modal()) document.getElementById("answer-preview")?.remove()
}
attach.onclick = async () => {
  if (opening || sheet.dialog.open) return
  if (displayed && !covering && !following() && !await still()) return
  const preview = document.querySelector<HTMLImageElement>("#answer-preview")
  sheet.open(preview && !covering ? async () => preview.src : undefined)
}
sheet.dialog.addEventListener("close", uncover)
// Only the dialog microphone targets the question visible at press time.
const answerMic = document.createElement("button")
answerMic.title = "Hold to answer this question"
answerMic.setAttribute("aria-label", "Answer by voice")
answerMic.append(talk.querySelector("svg")!.cloneNode(true))
const mics = [talk, answerMic]
function micDraft(mic: HTMLButtonElement) {
  return mic === answerMic ? asked.draft : null
}
let press: { mic: HTMLButtonElement; key: number | string; start: Promise<void> } | undefined
let mouseHeld = false
function hold(mic: HTMLButtonElement, key: number | string) {
  mic.classList.add("live")
  const start = action("press", micDraft(mic))
  press = { mic, key, start }
  start.catch(e => {
    if (press?.start === start) {
      press = undefined
      mic.classList.remove("live")
    }
    error(e)
  })
}
for (const mic of mics) mic.onpointerdown = e => {
  if (press || mouseHeld || !e.isPrimary || e.button !== 0) return
  if (isWindows && e.pointerType === "mouse") {
    // Rust owns release even if the overlay causes a blur or lostpointercapture.
    mouseHeld = true
    mic.classList.add("live")
    void action("mouseHold", micDraft(mic)).catch(error).finally(() => {
      mouseHeld = false
      mic.classList.remove("live")
    })
    return
  }
  mic.setPointerCapture(e.pointerId)
  hold(mic, e.pointerId)
}
function release(end: "send" | "keep" | "cancel", key?: number | string) {
  if (!press || (key !== undefined && press.key !== key)) return
  const { start, mic } = press
  press = undefined
  mic.classList.remove("live")
  void start.then(() => action("release", end), () => {}).catch(error)
}
for (const mic of mics) {
  mic.onpointerup = e => release("send", e.pointerId)
  mic.onlostpointercapture = mic.onpointercancel = e => release("keep", e.pointerId)
  mic.onkeydown = e => {
    if (e.key !== " " && e.key !== "Enter") return
    e.preventDefault()
    if (!press && !mouseHeld && !e.repeat) hold(mic, e.key)
  }
  mic.onkeyup = e => release("send", e.key)
  mic.onblur = () => { if (typeof press?.key === "string") release("keep") }
}
// Only Escape discards a recording. After any other interruption the user decides.
window.addEventListener("blur", () => release("keep"))
const trigger = $("sessionModel")
const compose = $("compose")
const showStart = startModels(compose, model => selectModel("model", model))
let standard = "", recent: string[] = []
let pendingModel = 0
function selectListener(model: string) {
  selectModel("listeningModel", model)
}
// The card owns the write queue, even when the picker closes immediately.
window.addEventListener("picker-choice", event => {
  const { listening, model } = (event as CustomEvent).detail
  selectModel(listening ? "listeningModel" : "model", model)
})
function selectModel(op: "model" | "listeningModel", model: string) {
  // The backend accepts one model change at a time.
  pendingModel++
  saving = saving.then(async () => {
    let failure: unknown
    try {
      await action(op, model)
    } catch (e) {
      failure = e
    }
    pendingModel--
    if (!pendingModel) await refresh().catch(error)
    if (failure) error(failure)
  })
}
function pickerAnchor() {
  const rect = trigger.getBoundingClientRect()
  return { left: rect.left, above: innerHeight - rect.top + 6, below: innerHeight - rect.bottom - 6 }
}
const pickerOpen = () => trigger.getAttribute("aria-expanded") === "true"
window.addEventListener("choose-model", () => {
  if (!pickerOpen() && !modal()) trigger.click()
})
let openingPicker: Promise<void> | undefined
async function closePicker() {
  // Escape or a second click can arrive before the native window exists.
  await openingPicker
  if (pickerOpen()) await action("closePicker")
}
window.addEventListener("resize", () => {
  if (pickerOpen() && !trigger.disabled) void action("refreshPicker", pickerAnchor())
})
let dismissed = -Infinity
window.addEventListener("picker-closed", event => {
  trigger.setAttribute("aria-expanded", "false")
  if ((event as CustomEvent).detail) trigger.focus({ preventScroll: true })
  else dismissed = performance.now()
})
// Clicking the trigger can blur the native popup before the click reaches us.
let closing = false
trigger.onpointerdown = () => { closing = pickerOpen() || performance.now() - dismissed < 150 }
trigger.onclick = e => {
  if (pickerOpen() || (e.detail && closing)) return closePicker()
  trigger.setAttribute("aria-expanded", "true")
  openingPicker = action("openPicker", pickerAnchor()).catch(e => {
    trigger.setAttribute("aria-expanded", "false")
    error(e)
  })
}
const question = $("question")
const asked = questions(question, answerMic, {
  submit: (id, reply) => action("answer", { id, ...reply }),
  discard: draft => action("discardTake", draft),
  step: draft => { action("draft", draft).catch(error) },
  change: () => { cover().catch(error) },
})
const upload = uploads({
  retry: () => action("retryUpload"),
  discard: () => action("discardUpload"),
  change: () => {
    showNote()
    layout()?.catch(error)
  },
})
onTryAgain(() => action("tryAgain"), error)
// A short recording can be delivered before the next snapshot. An answer to a
// question continues the same request and is not a new message.
function track(item: Upload | null | undefined, question: boolean) {
  const active = !!item && !item.error && !question
  if (active && !sending) sent = true
  sending = active
}
window.addEventListener("upload", e => {
  const item = (e as CustomEvent<Upload | null>).detail
  track(item, !!asked.draft)
  upload.render(item)
})
window.addEventListener("question-take", e => asked.take((e as CustomEvent<Draft>).detail))
window.addEventListener("voice-recording", e => asked.live((e as CustomEvent<boolean>).detail))
// The native view sits above the shell. Swap it for a still while the dialog is open.
let covering = false
let coverTimer: number | undefined
async function cover(force = false) {
  clearTimeout(coverTimer)
  if (!asked.covers) {
    if (covering) {
      covering = false
      uncover()
    }
    return layout()
  }
  if (covering) return layout()
  if (displayed && !displayed.ready && !force) {
    coverTimer = setTimeout(() => { cover(true).catch(error) }, 1500)
    return
  }
  if (!sheet.dialog.open && displayed && !await still()) return
  if (covering || !asked.covers) return uncover()
  covering = true
  requestAnimationFrame(() => requestAnimationFrame(() => { layout()?.catch(error) }))
}
function footerHeight() {
  return document.querySelector("footer")!.offsetHeight || 4
}
function insets() {
  return {
    top: 46 + $("status").offsetHeight,
    bottom: footerHeight() + (asked.covers ? 0 : question.offsetHeight),
    modal: modal() || following(),
  }
}
async function display(page: Page, index: number, request: number, hash: string | null = null, history: Visit[] = [], restore?: number) {
  const direct = page.source ? undefined : directPdf(page.html)
  if (direct) page = { source: direct.path, html: "" }
  const pdf = isPdf(page.source)
  const html = pdf ? "" : await answerDocument(page.html)
  if (request !== revision) return
  const y = restore ?? (hash === null ? scroll.get(String(index)) || 0 : 0)
  trail = history
  // Keep the height of the window until the page reports its own.
  const { top, bottom } = insets()
  displayed = { index, request, page, height: Math.max(64, innerHeight - top - bottom), y, ready: false }
  updateNavigation()
  // A still of the previous page must not stay behind the question.
  if (covering && !sheet.dialog.open) {
    covering = false
    uncover()
    coverTimer = setTimeout(() => { cover(true).catch(error) }, 1500)
  }
  return action("display", {
    index, revision: request, source: page.source, html, y, hash: direct?.hash ?? hash, ...insets(),
  })
}
window.contentEvent = async (request, event) => {
  if (displayed?.request !== request || displayed.index !== current) return
  const index = displayed.index
  switch (event.type) {
    case "ready":
    case "size":
      displayed.height = Math.max(64, event.height)
      if (event.type === "size") return scheduleLayout()
      await layout(true)
      if (displayed?.request !== request) break
      if (!trail.length) await action("view", { index, y: displayed.y })
      displayed.ready = true
      if (asked.covers) await cover()
      break
    case "scroll":
      displayed.y = event.y
      if (trail.length) break
      scroll.set(String(index), event.y)
      await action("view", { index, y: event.y })
      break
    case "key":
      if (pickerOpen()) await closePicker()
      else if (event.key === "Escape") await escape()
      else if (event.key === "ArrowLeft") browse(-1)
      else if (event.key === "ArrowRight") browse(1)
      break
    case "follow": {
      if (/^https?:\/\//i.test(event.href)) return action("link", event.href)
      if (isPdf(displayed.page.source)) return
      if (event.href === "resume:") return action("resume", index)
      const url = new URL(event.href, "https://snapshot.invalid/" + (displayed.page.source ?? ""))
      if (url.origin !== "https://snapshot.invalid") return
      const path = url.pathname.slice(1)
      if (!event.download && (path.endsWith(".html") || isPdf(path))) return openPage({ index, path, hash: url.hash })
      return action("download", { index, path })
    }
  }
}
// A snapshot that is only partly on screen has no height yet.
let drawn = false
let newPage = false
let laidOut: Promise<unknown> = Promise.resolve()
let nextLayout: Promise<unknown> | undefined
// One at a time, so that each one finds the window at its latest size. Those that wait become one.
function layout(resized = false) {
  if (initialized) return
  newPage ||= resized
  if (!drawn) return
  return nextLayout ??= laidOut.then(() => {
    nextLayout = undefined
    const done = resizeWindow()
    laidOut = done.catch(() => {})
    return done
  })
}
function resizeWindow() {
  const { top, bottom, modal } = insets()
  question.style.inset = asked.covers ? `${top}px 0 ${footerHeight()}px` : ""
  // Leave room for the progress page, so that opening it does not move the buttons.
  const page = pending ? Math.max(failedTurn ? 215 : 190, displayed?.height ?? 0)
    : $("waiting").hidden && !vacant ? displayed?.height || compose.scrollHeight : 190
  const content = asked.covers ? Math.max(page, asked.height + 32) : page + asked.height
  const height = Math.max(sheet.dialog.open ? 320 : 0, top + Math.max(bottom, content + footerHeight()))
  const value = { index: current, height, top, bottom, modal, page: newPage }
  newPage = false
  return action("layout", value)
}
function scheduleLayout() {
  clearTimeout(resize)
  resize = setTimeout(() => layout(), 180)
}
function showTitle() {
  const page = following() ? undefined : displayed?.page
  const linked = !!page && trail.length > 0
  document.body.classList.toggle("linked", linked)
  $("origin").textContent = linked ? `from ${heading}` : ""
  documentTitle($("title"), isPdf(page?.source) ? page!.source! : null, linked && page.title || heading)
  if (displayed) document.title = $("title").textContent!
}
function updateNavigation() {
  showTitle()
  const total = count + Number(pending)
  const open = following()
  const upcoming = pending && !open && current + 1 === count
  document.querySelector("nav")!.hidden = total < 2 && !trail.length
  $("position").textContent = total ? `${open ? total : current + 1} / ${total}` : ""
  $("prev").disabled = current === 0 && !trail.length && !open
  $("next").disabled = open || current + 1 >= total
  $("next").title = upcoming ? failedTurn ? "Show error" : "Show progress" : "Next answer"
  $("next").classList.toggle("working", pending && !open && !failedTurn)
}
function leave() {
  const visit = trail[trail.length - 1]
  if (visit) return display(visit.page, current, ++revision, null, trail.slice(0, -1), visit.y)
}
async function escape() {
  const from = displayed
  // Only cancel a recording if there is one.
  if (await action("escape") || displayed !== from || modal() || following()) return
  return leave()
}
function browse(delta: number) {
  if (following()) {
    if (delta > 0) return
    watching = false
    return refresh(current)
  }
  if (delta > 0 && pending && current + 1 === count) {
    watching = true
    return refresh(current)
  }
  if (delta < 0 && trail.length) return leave()
  if (current + delta >= 0 && current + delta < count) refresh(current + delta)
}
function mouse(e: MouseEvent) {
  if (e.button === 3 || e.button === 4) {
    e.preventDefault()
    if (e.type === "mouseup") browse(e.button === 3 ? -1 : 1)
  }
}
function keys(e: KeyboardEvent) {
  if (sheet.dialog.open) return
  if (opening && !asked.covers && e.key === "Escape") {
    e.preventDefault()
    opening = undefined
    return
  }
  if (mouseHeld && e.key === "Escape") {
    e.preventDefault()
    void action("release", "cancel").catch(error)
    return
  }
  if (press && e.key === "Escape") {
    e.preventDefault()
    release("cancel")
    return
  }
  if (e.key === "Escape") {
    e.preventDefault()
    if (!e.repeat) {
      if (pickerOpen()) return closePicker()
      if (menu.matches(":popover-open")) return menu.hidePopover()
      if (initialized && (defaults.back() || back())) return
      if (initialized) closeWindow()
      else escape().catch(error)
    }
    return
  }
  const step = keyStep(e)
  if (step !== undefined && !initialized) {
    e.preventDefault()
    if (displayed && !modal() && !following()) action("zoom", step).catch(error)
    return
  }
  if (initialized || e.target instanceof HTMLSelectElement || compose.contains(document.activeElement)) return
  if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
    e.preventDefault()
    const delta = e.key === "ArrowLeft" ? -1 : 1
    if (asked.covers) asked.go(delta)
    else browse(delta)
  }
}
async function openPage({ index, path, hash }: { index: number; path: string; hash: string }) {
  const request = ++revision
  // A link back to an earlier page shortens the way to the answer.
  const all = displayed ? [...trail, { page: displayed.page, y: displayed.y }] : trail
  const known = all.findIndex(visit => visit.page.source === path)
  const history = known < 0 ? all : all.slice(0, known)
  if (!path.endsWith(".html")) return display({ html: "", source: path }, index, request, hash, history)
  const bytes = await asset(index, path)
  if (request !== revision) return
  const html = new TextDecoder().decode(Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)))
  return display({ html, source: path, title: pageTitle(html, path) }, index, request, hash, history)
}
async function refresh(index: number | null = null, opened = false): Promise<void> {
  const request = ++revision
  const s = await snapshot(index, displayed?.index ?? null)
  if ("settings" in s && s.switchTo) wanted = s.switchTo
  if (request !== revision) return
  if ("settings" in s) {
    $("status").textContent = s.status
    return configure(s, opened)
  }
  isWindows = s.windows
  if (!document.querySelector(".resize-edge")) installResizeEdges()
  if (!count) for (const [i, y] of Object.entries(s.scroll)) scroll.set(i, y)
  heading = s.composing ? "New conversation" : s.page?.title ?? s.title
  if (!displayed) document.title = s.page?.title ?? s.title
  const conversation = s.session || s.composing
  attach.hidden = talk.hidden = !conversation
  if (s.composing) {
    compose.inert = !s.connected
    if (!standard && s.connected) {
      // Show the default immediately, even when the server has no history.
      standard = s.model
      void action("recentModels").catch(() => []).then(items => {
        if (compose.hidden || !items?.length) return
        recent = items
        return refresh()
      }).catch(error)
    }
    if (!pendingModel) showStart({
      models: s.models, recent, standard: standard || s.model, selected: s.model, listener: s.listeningModel,
    })
  } else showStart(null)
  attach.disabled = talk.disabled = answerMic.disabled = !s.connected || s.stopping
  $("pin").hidden = false
  $("pin").setAttribute("aria-pressed", String(s.pinned))
  $("pin").classList.toggle("manual", s.manualPin)
  $("pin").title = s.manualPin ? "Always on top (set manually)" : "Always on top"
  drawn = false
  upload.render(s.upload)
  const running = s.elapsed !== null || s.busy
  track(s.upload, !!(s.question || asked.draft))
  // Never leave an answer that arrived while the recording was on its way.
  if (sent && s.count && count === s.count && followed !== s.count) {
    followed = s.count
    watching = true
  }
  sent = false
  const newFailure = !!s.failedTurn && s.failedTurn.id !== failedTurn?.id
  failedTurn = s.failedTurn
  if (newFailure) watching = true
  // A lost connection only looks like the end of a request. Keep its progress open.
  if (!running && !s.interrupted) {
    if (!failedTurn) watching = false
    followed = 0
  }
  if (watching && !failedTurn && count !== s.count) {
    // The new answer takes the place of its progress.
    watching = false
    if (index !== null) return refresh()
  }
  // Upload completion can arrive without another snapshot. Keep the first
  // answer area visible throughout the upload and the subsequent work.
  const temporary = (running || !!failedTurn || (s.interrupted && watching && s.count > 0)) && !s.question && !s.stopping && !upload.failed
  pending = temporary && s.count > 0
  const waiting = temporary && (!s.count || watching)
  $("waiting").hidden = !waiting
  showProgress(waiting && (s.connected || s.interrupted) ? s.progress : [], waiting ? failedTurn : null)
  $("turnError").querySelector("button")!.hidden = !s.connected
  // The clock stops with the connection.
  if (waiting && !running) $("elapsed").textContent = ""
  standing = s.status
  vacant = !s.count && !waiting && !s.composing && !s.question && !!(s.outage || standing)
  showOutage(s.outage)
  showNote()
  $("time").hidden = waiting || s.composing
  document.body.classList.toggle("running", running)
  document.querySelector("footer")!.hidden = !conversation && !running && !upload.failed
  drawn = true
  $("stop").hidden = !running
  $("stop").disabled = s.stopping
  clearInterval(clock)
  if (running) {
    const start = performance.now() - (s.elapsed ?? 0)
    const tick = () => {
      const elapsed = duration(performance.now() - start)
      if (waiting) {
        $("elapsed").textContent = elapsed
        return
      }
      $("time").textContent = s.stopping
        ? "Stopping…"
        : upload.sending ? "Sending…"
        : `${innerWidth < 450 ? "" : s.question ? "Waiting for you  " : "Working…  "}${elapsed}`
    }
    tick()
    clock = setInterval(tick, 250)
  } else $("time").textContent = s.page ? `◷  ${duration(s.page.seconds * 1000)}` : ""
  if (!newFailure && index === null && count === s.count && count && current !== s.index) return refresh(current)
  current = s.index
  count = s.count
  updateNavigation()
  trigger.disabled = !s.connected || !conversation || !s.models.length || s.stopping
  if (trigger.disabled && pickerOpen()) void closePicker()
  if (!pendingModel) {
    trigger.title = s.composing ? `Model for this conversation: ${s.model}` : `Session: ${s.model}\nAnswer: ${s.page?.model || s.model}`
    modelSummary(trigger, s.models, s.model)
    if (pickerOpen() && !trigger.disabled) void action("refreshPicker", pickerAnchor())
  }
  if (s.page?.html != null) {
    await display({ html: s.page.html }, current, request)
    if (request === revision) asked.render(s.question, count > 0)
    return
  }
  // A question captures the answer, so bring back its native view first.
  await layout()
  if (request === revision) asked.render(s.question, count > 0)
}
async function closeWindow() {
  await saving
  await action("close")
}
$("close").onclick = closeWindow
$("pin").onclick = async () => {
  const pin = $("pin")
  const pinned = pin.getAttribute("aria-pressed") !== "true"
  pin.disabled = true
  try {
    await action("pin", pinned)
    await refresh()
  } catch (e) {
    error(e)
  } finally {
    pin.disabled = false
  }
}
$("launch").onchange = async () => {
  const input = $("launch")
  input.disabled = true
  try {
    input.checked = await action("autostart", input.checked)
  } catch (e) {
    input.checked = !input.checked
    error(e)
  } finally {
    input.disabled = false
  }
}
document.querySelector("header")!.onmousedown = (e) => {
  if (e.target instanceof Element && !e.target.closest("button")) dragOnMove(e, () => action("drag"))
}
$("prev").onclick = () => browse(-1)
$("next").onclick = () => browse(1)
$("stop").onclick = () => action("stop")
$("noteFix").onclick = $("center").querySelector("button")!.onclick = () => {
  if (outage?.fix) action("reconnect", outage.fix).catch(error)
}
$("modifierDelay").onchange = () => {
  const field = $("modifierDelay")
  if (!field.reportValidity()) {
    field.value = String(prefs.modifier_delay)
    return
  }
  prefs.modifier_delay = field.valueAsNumber
  save()
}
for (const name of ["feedback", "escape"] as const) {
  const range = $(`${name}Range`), field = $(`${name}Delay`)
  range.oninput = () => { field.value = range.value }
  range.onchange = field.onchange = () => {
    if (!field.reportValidity()) {
      field.value = String(prefs[`${name}_delay`])
      return
    }
    prefs[`${name}_delay`] = field.valueAsNumber
    save()
  }
}
for (const id of ["mic", "quality", "alwaysOnTop"]) $(id).onchange = () => save()
function picked(value?: string) {
  pendingKey = ""
  picking = false
  if (value !== undefined) {
    prefs.shortcut = value
    gestures()
    save()
  }
  gestures()
}
$("clear").onclick = () => picked("")
$("pick").onclick = () => {
  if (picking) return picked()
  picking = true
  $("pick").textContent = isWindows ? "Press key or mouse button…" : "Press shortcut…"
}
document.addEventListener(
  "mousedown",
  (e) => {
    if (!picking || !isWindows || e.button === 0) return
    const key = { 1: "Middle", 3: "Mouse4", 4: "Mouse5" }[e.button]
    if (key) {
      e.preventDefault()
      picked(key)
    }
  },
  true,
)
function save() {
  prefs = {
    ...prefs,
    mic: $("mic").options.length ? $("mic").value : prefs.mic,
    quality: $("quality").value,
    always_on_top: $("alwaysOnTop").value === "ready" ? null : $("alwaysOnTop").value === "always",
  }
  gestures()
  const next = { ...prefs }
  saving = saving
    .then(() => action("save", next))
    .then(() => {
      $("status").textContent = ""
    })
    .catch(async (e) => {
      const s = await snapshot(null, null)
      if (!("settings" in s)) throw e
      prefs = s.settings
      $("mic").value = prefs.mic
      gestures()
      configure(s)
      error(e)
    })
}
window.addEventListener("blur", () => { pendingKey = "" })
document.addEventListener("contextmenu", (e) => {
  if (isWindows && picking) e.preventDefault()
})
document.addEventListener("keyup", (e) => {
  if (!picking || !pendingKey) return
  if (e.code === pendingKey) {
    e.preventDefault()
    picked(pendingKey)
  } else pendingKey = ""
})
document.addEventListener("keydown", (e) => {
  if (!picking) return keys(e)
  e.preventDefault()
  if (e.key === "Escape") return picked()
  if (isWindows && !e.repeat) {
    const active = Number(e.ctrlKey) + Number(e.shiftKey) + Number(e.altKey) + Number(e.metaKey)
    pendingKey = ""
    if ((modifier.test(e.code) && active <= 1) || (e.code === "ContextMenu" && !active)) {
      pendingKey = e.code
      return
    }
  }
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return
  const key = e.code.replace(/^Key|^Digit/, "")
  if (!/^F([1-9]|1\d|2[0-4])$/.test(key) && !e.ctrlKey && !e.metaKey && !e.altKey) return
  picked(
    [e.ctrlKey && "Ctrl", e.shiftKey && "Shift", e.altKey && "Alt", e.metaKey && "Super", key]
      .filter(Boolean)
      .join("+"),
  )
})
for (const type of ["mouseup", "mousedown"] as const) document.addEventListener(type, mouse)
window.refresh = refresh
refresh()
