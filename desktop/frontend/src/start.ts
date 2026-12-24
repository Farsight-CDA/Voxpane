import type { Model } from "./ipc"
import { effort, span } from "./modelPicker"

type Choices = {
  models: Model[]
  // Models of the latest voice conversations, newest first.
  recent: string[]
  standard: string
  selected: string
  listener: string
}

// A new conversation has nothing to show yet. Offer the models to start it with.
export function startModels(root: HTMLElement, choose: (choice: string) => void, listen: () => void) {
  let last = ""

  function row({ models, selected, listener }: Choices, choice: string) {
    const [id, variant = ""] = choice.split("#")
    const model = models.find(m => m.id === id)!
    const card = document.createElement("div")
    card.className = "startModel"
    const label = document.createElement("label")
    label.className = "model-summary"
    label.dataset.provider = id.split("/")[0]
    const radio = document.createElement("input")
    radio.type = "radio"
    radio.name = root.id
    radio.value = choice
    radio.checked = choice === selected
    radio.onchange = () => choose(choice)
    const text = span("startText")
    text.append(span("modelName", model.name), span(model.audio ? "audioKind" : "textKind", model.audio ? "Native audio" : "Text only"))
    label.append(radio, text)
    if (model.variants.length) label.append(effort(variant))
    card.append(label)
    if (model.audio || !radio.checked) return card
    const [listenerId, level] = listener.split("#")
    const known = models.find(m => m.audio && m.id === listenerId && (!level || m.variants.includes(level)))
    const button = document.createElement("button")
    button.className = "startListener"
    button.classList.toggle("missing", !known)
    button.append(span("cardText"), span("cardArrow", "›"))
    button.firstElementChild!.append(span("cardRole", "Listening model"), span("modelName", known?.name ?? "Choose listening model"))
    button.onclick = listen
    card.append(button)
    return card
  }

  return function render(choices: Choices | null) {
    root.hidden = !choices
    if (!choices) return
    const key = JSON.stringify(choices)
    if (key === last) return
    last = key
    const { models, recent, standard, selected } = choices
    const model = (choice: string) => choice.split("#")[0]
    // The preselected model is always in the list, with the level it will use.
    const list = recent.map(choice => model(choice) === model(standard) ? standard : choice)
    if (!list.includes(standard)) list.unshift(standard)
    const focused = root.contains(document.activeElement)
    root.replaceChildren(span("startTitle", "Model for this conversation"),
      ...list.filter(choice => models.some(m => m.id === model(choice))).map(choice => row(choices, choice)))
    if (focused) root.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true })
  }
}
