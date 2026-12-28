import { action, type Model } from "./ipc"
import { modelPicker } from "./modelPicker"

type Selection = {
  session: string
  models: Model[]
  model: string
  listeningModel: string
  levels: Record<string, string>[]
}
if ((window as Window & { opaquePicker?: boolean }).opaquePicker) document.documentElement.classList.add("opaque")
let revision = 0
let height = 0
function choose(op: "model" | "listeningModel", model: string) {
  // An older snapshot must not undo the local choice while the card saves it.
  revision++
  return action(op, model)
}
const panel = document.getElementById("sessionPicker")!
const picker = modelPicker(panel,
  model => choose("model", model), model => choose("listeningModel", model))
function fit() {
  const bounds = panel.getBoundingClientRect()
  const next = Math.ceil(bounds.height)
  if (next === height) return
  height = next
  void action("pickerSize", { height, margin: bounds.left })
}
window.refresh = async () => {
  const request = ++revision
  const s = await window.__TAURI_INTERNALS__.invoke<Selection>("snapshot", { index: null, shown: null })
  if (request !== revision) return
  picker.render(s.models, s.model, s.listeningModel, s.session, s.levels)
  if (!height) {
    document.querySelector<HTMLButtonElement>(".modelCard")!.focus({ preventScroll: true })
    fit()
    new ResizeObserver(fit).observe(panel)
  }
}
// The native window also covers the transparent shadow and the gap between cards.
document.addEventListener("pointerdown", event => {
  if (event.target instanceof Element && (!panel.contains(event.target) || event.target.matches(".modelCards"))) {
    void action("closePicker")
  }
})
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return
  event.preventDefault()
  if (!event.repeat && !picker.back()) void action("escape")
})
void window.refresh()
