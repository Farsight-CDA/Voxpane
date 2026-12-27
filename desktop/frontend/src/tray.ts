import type { TrayStatus } from "./ipc"
import { icon } from "./statusIcon"

type Entry = { id: string; name: string; active: boolean; local: boolean }
type Menu = { tray: TrayStatus; entries: Entry[]; notice?: string }
const ipc = window.__TAURI_INTERNALS__
const button = (id: string) => document.getElementById(id) as HTMLButtonElement
const main = document.querySelector("main")!
const summary = document.getElementById("summary")!
const profiles = document.getElementById("profiles")!
const connections = button("connections")
const quick = button("quick")
const right = (window as Window & { openRight?: boolean }).openRight
main.classList.toggle("right", !!right)

function run(op: string, value?: string) {
  void ipc.invoke("action", {op, value: value ?? null})
}
function expand(show: boolean) {
  profiles.hidden = !show || connections.disabled || connections.hidden
  connections.setAttribute("aria-expanded", String(!profiles.hidden))
}
for (const id of ["settings", "quit"]) {
  button(id).prepend(icon(id))
  button(id).onclick = () => run(id)
}
connections.prepend(icon("connections"))
connections.append(icon("next"))
connections.onclick = () => expand(!!profiles.hidden)
document.addEventListener("pointerdown", e => {
  if (!(e.target as Element).closest('[role="menu"]')) run("close")
})
document.addEventListener("keydown", e => {
  const sub = !profiles.hidden
  const items = [...(sub ? profiles : document.getElementById("menu")!).querySelectorAll<HTMLButtonElement>("button:enabled:not([hidden])")]
  const current = items.indexOf(document.activeElement as HTMLButtonElement)
  if (e.key === "Escape" || (sub && e.key === (right ? "ArrowLeft" : "ArrowRight"))) {
    if (!sub) return run("close")
    expand(false)
    connections.focus()
  } else if (e.target === connections && e.key === (right ? "ArrowRight" : "ArrowLeft")) {
    expand(true)
    profiles.querySelector<HTMLButtonElement>("button:enabled")?.focus()
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    items[(current + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus()
  } else return
  e.preventDefault()
})
let last = ""
let revision = 0
window.refresh = async () => {
  const request = ++revision
  const { tray: t, entries, notice } = await ipc.invoke<Menu>("snapshot", {index:null, shown:null})
  if (revision !== request) return
  summary.dataset.state = t.kind
  summary.querySelector(".tone")!.replaceChildren(icon(t.kind))
  summary.querySelector("b")!.textContent = t.name
  summary.querySelector("small")!.textContent = notice || t.text
  summary.title = `${t.name} · ${notice || t.text}`
  const glyph = { disconnect:"disconnected", add:"empty", select:t.kind === "locked" ? "locked" : "retry" }[t.command] || t.command
  quick.replaceChildren(icon(t.kind === "retry" ? "stop" : glyph), t.action)
  quick.hidden = !t.command
  quick.onclick = () => run(t.command, t.id)
  connections.disabled = t.recording || t.switching
  connections.hidden = !entries.length
  if (connections.disabled || connections.hidden) expand(false)
  const key = JSON.stringify(entries)
  if (key !== last) {
    last = key
    const manage = document.createElement("button")
    manage.setAttribute("role", "menuitem")
    manage.append(icon("settings"), "Manage connections…")
    manage.onclick = () => run("connections")
    profiles.replaceChildren(...entries.map(p => {
      const item = document.createElement("button")
      item.setAttribute("role", "menuitemradio")
      item.setAttribute("aria-checked", String(p.active))
      const name = document.createElement("span")
      name.textContent = item.title = p.name
      item.append(icon(p.active ? "check" : p.local ? "local" : "server"), name)
      if (!p.active && !p.local) item.append(icon("locked"))
      item.disabled = p.active
      item.classList.toggle("current", p.active)
      item.onclick = () => run("select", p.id)
      return item
    }), document.createElement("hr"), manage)
  }
  main.hidden = false
}
void window.refresh()
