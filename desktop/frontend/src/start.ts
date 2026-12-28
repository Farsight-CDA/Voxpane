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
export function startModels(root: HTMLElement, choose: (choice: string) => void) {
  let last = ""

  function row({ models, selected }: Choices, choice: string) {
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
    return card
  }

  return function render(choices: Choices | null) {
    root.hidden = !choices
    if (!choices) return
    const key = JSON.stringify(choices)
    if (key === last && root.querySelector<HTMLInputElement>("input:checked")?.value === choices.selected) return
    last = key
    const { models, recent, standard, listener, selected } = choices
    const model = (choice: string) => choice.split("#")[0]
    const [listenerId, level] = listener.split("#")
    const listens = models.some(m => m.audio && m.id === listenerId && (!level || m.variants.includes(level)))
    // Without a listening model, text models cannot start a conversation.
    const usable = (choice: string) => {
      const [id, variant] = choice.split("#")
      return models.some(m => m.id === id && (!variant || m.variants.includes(variant)) && (m.audio || listens || choice === standard))
    }
    // The preselected model is always in the list, with the level it will use.
    const list = recent.map(choice => model(choice) === model(standard) ? standard : choice)
    if (!list.includes(standard)) list.unshift(standard)
    // The full desktop picker can select another model or reasoning level.
    if (!list.includes(selected)) {
      const index = list.findIndex(choice => model(choice) === model(selected))
      if (index < 0) list.push(selected)
      else list[index] = selected
    }
    const focused = root.contains(document.activeElement)
    root.replaceChildren(span("startTitle", "Model for this conversation"),
      ...list.filter(usable).map(choice => row(choices, choice)))
    if (focused) root.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true })
  }
}
