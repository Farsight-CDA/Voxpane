import { action, asset, snapshot, type Page, type Preferences, type Settings } from "./ipc"
import { modelPicker } from "./modelPicker"
import { utilities } from "./tailwind"

function $(id: "delay" | "link" | "launch" | "alwaysOnTop" | "newName" | "profileName"): HTMLInputElement
function $(id: "mic" | "activation" | "forward"): HTMLSelectElement
function $(id: "stop" | "prev" | "next" | "pair" | "clear" | "pin" | "sessionModel"): HTMLButtonElement
function $(id: string): HTMLElement
function $(id: string) {
  const element = document.getElementById(id)
  if (!element) throw new Error(`Missing element #${id}`)
  return element
}
function error(e: unknown) {
  $("status").textContent = String(e)
}
window.addEventListener("unhandledrejection", (e) => error(e.reason))
let current = 0,
  count = 0,
  revision = 0,
  initialized = false,
  online = false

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
const defaults = modelPicker($("defaultPicker"), $("defaultModel"), (model) => {
  prefs.model = model
  save()
}, selectListener)
const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
function showTab(tab: HTMLButtonElement) {
  if (picking) picked()
  for (const item of tabs) {
    item.tabIndex = item === tab ? 0 : -1
    item.setAttribute("aria-selected", String(item === tab))
    $(item.getAttribute("aria-controls")!).hidden = item !== tab
  }
  tab.focus()
  if (tab.id === "modelTab") defaults.reveal()
}
tabs.forEach((tab, index) => {
  tab.onclick = () => showTab(tab)
  tab.onkeydown = (event) => {
    const next = {
      ArrowDown: (index + 1) % tabs.length,
      ArrowUp: (index + tabs.length - 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key]
    if (next === undefined) return
    event.preventDefault()
    showTab(tabs[next])
  }
})
function gestures() {
  const available = isWindows && /^(Middle|Mouse[45]|F(?:[1-9]|1\d|2[0-4]))$/.test(prefs.shortcut)
  $("gestures").hidden = !isWindows
  $("activation").disabled = !available
  $("forward").disabled = !available || $("activation").value !== "tap"
  $("delay").disabled = $("forward").disabled || $("forward").value === "0"
  $("pick").textContent = prefs.shortcut || "Set shortcut"
  $("clear").disabled = !prefs.shortcut
}
let connecting = false
let adding = false, editing = "", activeId: string | undefined, latest: Settings
function selectMode(remote: boolean) {
  $("localMode").setAttribute("aria-pressed", String(!remote))
  $("remoteMode").setAttribute("aria-pressed", String(remote))
  $("localPanel").hidden = remote
  $("remotePanel").hidden = !remote
  $("connectionMessage").textContent = ""
  if (remote) $("link").focus()
  else $("link").value = ""
  preview()
}
$("localMode").onclick = () => selectMode(false)
$("remoteMode").onclick = () => selectMode(true)
$("link").onkeydown = (e) => {
  if (e.key === "Enter") $("pair").click()
}
$("addProfile").onclick = () => {
  adding = !adding
  editing = ""
  showConnections(latest)
  selectMode(latest.profiles.entries.some((p) => p.local))
  if (adding) $("setup").scrollIntoView({block: "nearest"})
}
$("cancelEdit").onclick = () => {
  editing = ""
  $("editProfile").hidden = true
}
$("applyName").onclick = () => {
  const profile = { id: editing, name: $("profileName").value }
  return connectionAction(() => action("rename", profile))
}
$("removeProfile").onclick = () => {
  const id = editing
  if ($("removeHint").textContent) return connectionAction(() => action("forget", { id }))
  $("removeHint").textContent = "Remove this connection and its saved settings from this computer?"
  $("removeProfile").textContent = "Confirm removal"
}
$("saveLater").onclick = () => {
  $("saveLater").hidden = true
  $("protection").hidden = false
  $("newName").focus()
}
function preview() {
  let origin = ""
  try {
    const url = new URL($("link").value.trim())
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
        /^\/auth\/connect\/[\w-]+$/.test(url.pathname))
      origin = url.origin
  } catch {}
  $("destination").textContent = origin ? `Connect to ${origin}` : $("link").value ? "Enter a valid HTTPS pairing link." : ""
  $("pair").disabled = connecting || !origin
}
$("link").oninput = preview
$("pair").onclick = () => {
  const link = $("link").value
  return connectionAction(() => action("pair", { link }))
}
$("remember").onclick = () => {
  const name = $("newName").value
  return connectionAction(
    () => action("remember", { name }),
    "Create your passkey, then confirm it to encrypt the connection.",
  )
}
$("disconnect").onclick = () => connectionAction(() => action("disconnect"), "Disconnecting…")
for (const op of ["local", "sessionOnly"] as const) {
  $(op).onclick = () => connectionAction(() => action(op))
}
async function connectionAction(run: () => Promise<void>, message = "Working…") {
  if (connecting) return
  connecting = true
  const controls = $("connection").querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, #link")
  for (const control of controls) control.disabled = true
  $("connectionMessage").textContent = message
  $("link").value = ""
  try {
    await saving
    await run()
    adding = false
    editing = ""
    $("connectionMessage").textContent = ""
    await refresh()
  } catch (e) {
    $("connectionMessage").textContent = String(e)
  } finally {
    connecting = false
    for (const control of controls) control.disabled = false
    preview()
  }
}
function showConnections(s: Settings) {
  latest = s
  const entries = s.profiles.entries
  const empty = !entries.length && !s.server
  $("listHeader").hidden = empty
  $("setup").hidden = !empty && !adding
  $("addProfile").textContent = adding ? "Cancel" : "+ Add connection"
  $("account").hidden = !s.server || s.saved || adding
  $("editProfile").hidden = !editing
  $("localMode").hidden = entries.some((p) => p.local)
  $("profiles").replaceChildren(...entries.map((profile) => {
    const active = s.connectionId === profile.id && s.active
    const row = document.createElement("div")
    row.className = active ? "profile current" : "profile"
    const info = document.createElement("div")
    const title = document.createElement("b")
    title.textContent = profile.name
    const detail = document.createElement("small")
    detail.textContent = active
      ? `${s.connected ? "Connected" : "Connecting…"} · ${profile.local ? "This computer" : s.server}`
      : profile.local ? "Disconnected · This computer" : "Disconnected · Passkey protected"
    info.append(title, detail)
    const button = document.createElement("button")
    button.textContent = active ? "Disconnect" : profile.local ? "Connect" : "Unlock & connect"
    button.onclick = () => connectionAction(
      () => action(active ? "disconnect" : "select", { id: profile.id }),
      active ? "Disconnecting…" : "Working…",
    )
    const edit = document.createElement("button")
    edit.className = "edit"
    edit.textContent = "⋯"
    edit.setAttribute("aria-label", `Manage ${profile.name}`)
    edit.onclick = () => {
      editing = profile.id
      adding = false
      $("profileName").value = profile.name
      $("removeProfile").hidden = active
      $("removeProfile").textContent = "Forget…"
      $("removeHint").textContent = ""
      showConnections(s)
      $("profileName").focus()
    }
    row.append(info, button, edit)
    return row
  }))
  const canSave = s.windows && s.active && !s.saved
  $("connectionState").classList.toggle("online", s.connected)
  $("connectionState").textContent = s.connected ? "Connected to OpenCode" : s.active ? "Connecting…" : "Disconnected"
  $("endpoint").textContent = `${s.server} · Session only`
  $("protection").hidden = !canSave || s.sessionOnly
  $("saveLater").hidden = !canSave || !s.sessionOnly
}
function configure(s: Settings, opened = false) {
  document.body.classList.add("settings")
  $("settings").hidden = false
  if (activeId !== s.connectionId) {
    activeId = s.connectionId
    adding = false
    editing = ""
    $("newName").value = s.server ? new URL(s.server).host : ""
    prefs = s.settings
  }
  showConnections(s)
  $("title").textContent = "Voxpane — Settings"
  $("status").textContent = ["Ready", "Connecting…", "Disconnected"].includes(s.status) ? "" : s.status
  if (!initialized) prefs = s.settings
  $("alwaysOnTop").checked = prefs.always_on_top
  $("modelHint").textContent = s.models.length
    ? "Choose the default for new conversations."
    : "Connect to OpenCode to see available voice models."
  $("defaultPicker").hidden = $("defaultPreview").hidden = !s.models.length
  defaults.render(s.models, prefs.model || s.models[0]?.id || "", s.listeningModel, s.connectionId)
  if (!initialized) {
    isWindows = s.windows
    for (let i = 13; i <= 24; i++)
      $("forward").append(new Option(`Send F${i} to another app`, String(i + 111)))
    $("forward").value = String(s.settings.forward)
    $("delay").value = String(s.settings.delay)
    $("activation").value = s.settings.tap ? "tap" : "hold"
    gestures()
    action("autostart").then((enabled) => {
      $("launch").parentElement!.hidden = false
      $("launch").checked = enabled
      $("launch").disabled = false
    })
    opened = initialized = true
  }
  if (opened) {
    devices()
    if (s.connected) action("refresh").then(() => refresh())
  }
}

function wrap(html: string, css: string) {
  const base = `
    :root{color-scheme:dark;--paper:light-dark(#fff,#191c23);--ink:light-dark(#202531,#eef1f7);--accent:light-dark(#1756b7,#92bcff);--tint:light-dark(#edf4ff,#243652);--line:light-dark(#dce3ed,#383f4e)}
    :root[data-voxpane-focused]{--paper:#1e2430}
    *{box-sizing:border-box}body{margin:0;padding:22px 26px;font:16px/1.5 "Segoe UI Variable","Segoe UI",system-ui,sans-serif;background:var(--paper);color:var(--ink);overflow-wrap:anywhere}
    img,svg{max-width:100%}pre{white-space:pre-wrap}pre,blockquote{background:var(--tint);padding:.75em 1em;border-radius:8px}
    h1,h2,h3{line-height:1.25;font-weight:650;margin:1em 0 .45em}h1{font-size:1.65em;letter-spacing:-.025em}h2{font-size:1.2em}h3{font-size:1em}
    p,ul,ol,blockquote,pre,table{margin:.75em 0}ul,ol{padding-left:1.4em}li+li{margin-top:.3em}blockquote{border-left:3px solid var(--accent)}
    table{width:100%;border-collapse:collapse;font-size:.94em;font-variant-numeric:tabular-nums}th,td{text-align:left;padding:.5em .7em;border-bottom:1px solid var(--line)}th{background:var(--tint)}
    a,h3,code,li::marker{color:var(--accent)}a{text-underline-offset:.15em}mark,code{background:var(--tint);padding:.08em .3em;border-radius:4px}body>:first-child{margin-top:0}body>:last-child{margin-bottom:0}
  `
  const styles = css ? `@layer theme, base, utilities; @layer base {${base}}${css}` : base
  return `<!doctype html><meta charset="utf-8"><style>${styles}</style><body>${html}</body>`
}

const scroll = new Map<string, number>()
let clock: number, resize: number
let displayed: { index: number; request: number; source: string | null; height: number; y: number } | null = null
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
      if (e.button !== 0) return
      e.preventDefault()
      action("resize", direction).catch(error)
    }
    document.body.append(edge)
  }
}
const panel = $("sessionPicker")
const trigger = $("sessionModel")
let pendingModel = 0
function selectListener(model: string) {
  selectModel("listeningModel", model)
}
const conversation = modelPicker(panel, trigger, model => selectModel("model", model), selectListener)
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
function togglePicker(open: boolean) {
  if (panel.hidden === !open) return
  if (!open) conversation.back()
  panel.hidden = !open
  trigger.setAttribute("aria-expanded", String(open))
  if (open) {
    conversation.reveal()
    const active = panel.querySelector<HTMLInputElement>("input:checked:enabled")
      ?? panel.querySelector<HTMLInputElement>("input:enabled")
    active?.focus({ preventScroll: true })
  }
  layout()?.catch(error)
}
trigger.onclick = () => togglePicker(!!panel.hidden)
document.addEventListener("pointerdown", (e) => {
  if (e.target instanceof Node && !panel.contains(e.target) && !trigger.contains(e.target)) togglePicker(false)
})
window.addEventListener("blur", () => togglePicker(false))
function footerHeight() {
  return document.querySelector("footer")!.offsetHeight || 4
}
function insets() {
  // The answer is a separate native webview. Reserve its lower edge for the picker.
  return {
    top: 46 + $("status").offsetHeight,
    bottom: footerHeight() + (panel.hidden ? 0 : 248),
  }
}
async function display(page: Page, index: number, request: number, hash: string | null = null) {
  const css = await utilities(page.html)
  if (request !== revision) return
  const y = hash === null ? scroll.get(String(index)) || 0 : 0
  displayed = { index, request, source: page.source, height: 64, y }
  return action("display", {
    index, revision: request, source: page.source, html: wrap(page.html, css), y, hash, ...insets(),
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
      if (displayed?.request === request) await action("view", { index, y: displayed.y })
      break
    case "scroll":
      displayed.y = event.y
      scroll.set(String(index), event.y)
      await action("view", { index, y: event.y })
      break
    case "key":
      if (!panel.hidden) togglePicker(false)
      else if (event.key === "Escape") await action("escape")
      else if (event.key === "ArrowLeft") browse(-1)
      else if (event.key === "ArrowRight") browse(1)
      break
    case "follow": {
      if (/^https?:\/\//i.test(event.href)) return action("link", event.href)
      const url = new URL(event.href, "https://snapshot.invalid/" + (displayed.source ?? ""))
      if (url.origin !== "https://snapshot.invalid") return
      const path = url.pathname.slice(1)
      if (!event.download && path.endsWith(".html")) return openPage({ index, path, hash: url.hash })
      return action("download", { index, path })
    }
  }
}
function layout(page = false) {
  if (initialized) return
  const { top, bottom } = insets()
  const height = top + Math.max(bottom, (displayed?.height || 0) + footerHeight())
  return action("layout", { index: current, height, top, bottom, page })
}
function scheduleLayout() {
  clearTimeout(resize)
  resize = setTimeout(() => layout(), 180)
}
function browse(delta: number) {
  if (current + delta >= 0 && current + delta < count) refresh(current + delta)
}
function mouse(e: MouseEvent) {
  if (e.button === 3 || e.button === 4) {
    e.preventDefault()
    if (e.type === "mouseup") browse(e.button === 3 ? -1 : 1)
  }
}
function keys(e: KeyboardEvent) {
  if (!panel.hidden) {
    if (e.key === "Escape") {
      e.preventDefault()
      if (e.repeat || conversation.back()) return
      togglePicker(false)
      trigger.focus()
    }
    return
  }
  if (e.key === "Escape") {
    e.preventDefault()
    if (!e.repeat) {
      if (initialized && !$("modelPanel").hidden && defaults.back()) return
      if (initialized) closeWindow()
      else action("escape").catch(error)
    }
    return
  }
  if (initialized || e.target instanceof HTMLSelectElement) return
  if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
    e.preventDefault()
    browse(e.key === "ArrowLeft" ? -1 : 1)
  }
}
async function openPage({ index, path, hash }: { index: number; path: string; hash: string }) {
  const request = ++revision
  const bytes = await asset(index, path)
  if (request !== revision) return
  const text = new TextDecoder().decode(Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)))
  return display({ html: text, source: path }, index, request, hash)
}
async function refresh(index: number | null = null, opened = false): Promise<void> {
  const request = ++revision
  const s = await snapshot(index)
  if (request !== revision) return
  $("status").textContent = s.status
  if ("settings" in s) return configure(s, opened)
  if (!document.querySelector(".resize-edge")) installResizeEdges()
  if (!count) for (const [i, y] of Object.entries(s.scroll)) scroll.set(i, y)
  $("title").textContent = s.title
  $("pin").hidden = false
  $("pin").setAttribute("aria-pressed", String(s.pinned))
  document.title = s.title
  const running = s.elapsed !== null
  document.body.classList.toggle("running", running)
  document.querySelector("footer")!.hidden = !s.session && !running
  $("stop").hidden = !running
  $("stop").disabled = s.stopping
  document.querySelector("nav")!.hidden = s.count < 2
  clearInterval(clock)
  if (s.elapsed !== null) {
    const start = performance.now() - s.elapsed
    const tick = () => {
      const t = Math.floor((performance.now() - start) / 1000)
      $("time").textContent = s.stopping
        ? "Stopping…"
        : `${innerWidth < 450 ? "" : "Working…  "}${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`
    }
    tick()
    clock = setInterval(tick, 250)
  } else $("time").textContent = s.page ? `◷  ${s.page.seconds.toFixed(1)}s` : ""
  if (!pendingModel) {
    trigger.disabled = s.busy || !s.session || !s.models.length
    if (trigger.disabled) togglePicker(false)
    trigger.title = `Session: ${s.model}\nAnswer: ${s.page?.model || s.model}`
    conversation.render(s.models, s.model, s.listeningModel, s.session ?? "")
  }
  if (index === null && count === s.count && count && current !== s.index) return refresh(current)
  current = s.index
  count = s.count
  $("position").textContent = count ? `${current + 1} / ${count}` : ""
  $("prev").disabled = current === 0
  $("next").disabled = current + 1 >= count
  const reconnected = !online && s.connected
  online = s.connected
  if (s.page && (displayed?.index !== current || (s.page.source && reconnected))) {
    return display(s.page, current, request)
  }
  return layout()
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
    pin.setAttribute("aria-pressed", String(pinned))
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
  if (e.button === 0 && e.target instanceof Element && !e.target.closest("button")) action("drag")
}
$("prev").onclick = () => refresh(current - 1)
$("next").onclick = () => refresh(current + 1)
$("stop").onclick = () => action("stop")
for (const id of ["mic", "activation", "forward", "delay", "alwaysOnTop"]) $(id).onchange = () => save()
function picked(value?: string) {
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
  $("pick").textContent = isWindows ? "F1–F24 or mouse…" : "Press shortcut…"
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
  const tap = !$("activation").disabled && $("activation").value === "tap"
  prefs = {
    ...prefs,
    mic: $("mic").options.length ? $("mic").value : prefs.mic,
    tap,
    forward: tap ? Number($("forward").value) : 0,
    delay: Number($("delay").value),
    always_on_top: $("alwaysOnTop").checked,
  }
  gestures()
  const next = { ...prefs }
  saving = saving
    .then(() => action("save", next))
    .then(() => {
      $("status").textContent = ""
    })
    .catch(async (e) => {
      const s = await snapshot(null)
      if (!("settings" in s)) throw e
      prefs = s.settings
      $("activation").value = prefs.tap ? "tap" : "hold"
      $("forward").value = String(prefs.forward)
      $("mic").value = prefs.mic
      $("delay").value = String(prefs.delay)
      gestures()
      configure(s)
      error(e)
    })
}
document.addEventListener("keydown", (e) => {
  if (!picking) return keys(e)
  e.preventDefault()
  if (e.key === "Escape") return picked()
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
