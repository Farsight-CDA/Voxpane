import type { TrayStatus } from "./ipc"
import { icon } from "./statusIcon"

type Menu = { tray: TrayStatus; notice?: string }
const ipc = window.__TAURI_INTERNALS__
const button = (id: string) => document.getElementById(id) as HTMLButtonElement
const main = document.querySelector("main")!
const summary = document.getElementById("summary")!
const quick = button("quick")

function run(op: string) {
  void ipc.invoke("action", {op, value: null})
}
for (const id of ["settings", "quit"]) {
  button(id).prepend(icon(id))
  button(id).onclick = () => run(id)
}
document.addEventListener("pointerdown", e => {
  if (!(e.target as Element).closest('[role="menu"]')) run("close")
})
document.addEventListener("keydown", e => {
  const items = [...main.querySelectorAll<HTMLButtonElement>("button:not([hidden])")]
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
  const { tray: t, notice } = await ipc.invoke<Menu>("snapshot", {index:null, shown:null})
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
  main.hidden = false
}
void window.refresh()
