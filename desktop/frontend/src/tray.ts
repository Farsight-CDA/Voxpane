import type { TrayStatus } from "./ipc"
import { icon } from "./statusIcon"

type Menu = { tray: TrayStatus; notice?: string; profiles: { id: string; name: string; local: boolean }[] }
const ipc = window.__TAURI_INTERNALS__
const button = (id: string) => document.getElementById(id) as HTMLButtonElement
const main = document.querySelector("main")!
const summary = document.getElementById("summary")!
const quick = button("quick")

function run(op: string, value: string | null = null) {
  void ipc.invoke("action", {op, value})
}
for (const id of ["settings", "quit"]) {
  button(id).prepend(icon(id))
  button(id).onclick = () => run(id)
}
document.addEventListener("pointerdown", e => {
  if (!(e.target as Element).closest('[role="menu"]')) run("close")
})
document.addEventListener("keydown", e => {
  const items = [...main.querySelectorAll<HTMLButtonElement>("button:not([hidden], :disabled)")]
  const current = items.indexOf(document.activeElement as HTMLButtonElement)
  if (e.key === "Escape") return run("close")
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    items[(current + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus()
  } else return
  e.preventDefault()
})
let revision = 0
window.refresh = async () => {
  const request = ++revision
  const { tray: t, notice, profiles } = await ipc.invoke<Menu>("snapshot", {index:null, shown:null})
  if (revision !== request) return
  summary.dataset.state = t.kind
  summary.querySelector(".tone")!.replaceChildren(icon(t.kind))
  summary.querySelector("b")!.textContent = t.name
  summary.querySelector("small")!.textContent = notice || t.text
  summary.title = `${t.name} · ${notice || t.text}`
  const glyph = { disconnect:"disconnected", add:"empty", select:t.kind === "locked" ? "locked" : "connections" }[t.command] || t.command
  quick.replaceChildren(icon(t.kind === "retry" ? "stop" : glyph), t.action)
  quick.hidden = !t.command
  quick.onclick = () => run(t.command)
  document.getElementById("connections")!.replaceChildren(...profiles.filter(p => p.id !== t.id).map(p => {
    const row = document.createElement("button")
    row.setAttribute("role", "menuitem")
    const name = document.createElement("span")
    name.textContent = row.title = p.name
    row.append(icon(p.local ? "local" : "server"), name)
    row.disabled = t.switching || t.recording
    row.onclick = () => run("switch", p.id)
    return row
  }))
  main.hidden = false
}
void window.refresh()
