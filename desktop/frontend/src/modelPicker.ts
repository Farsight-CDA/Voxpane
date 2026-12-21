import type { Model } from "./ipc"

function span(className: string, text = "") {
  const node = document.createElement("span")
  node.className = className
  node.textContent = text
  return node
}

const strength = new Map(Object.entries({ minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 4 }))

function effort(value: string) {
  const label = value === "xhigh" ? "Extra high" : value ? value[0].toUpperCase() + value.slice(1) : "Default"
  const level = span("effort")
  const count = strength.get(value)
  const icon = span(count ? "bars" : "automatic")
  if (count) {
    for (let i = 0; i < 4; i++) {
      const bar = document.createElement("i")
      bar.style.height = `${4 + 3 * i}px`
      if (i >= count) bar.style.opacity = "0.23"
      icon.append(bar)
    }
  }
  level.title = label
  level.append(icon, span("levelName", label))
  return level
}

function column(title: string) {
  const group = document.createElement("div")
  group.setAttribute("role", "radiogroup")
  group.setAttribute("aria-label", title)
  group.append(span("columnTitle", title))
  return group
}

export function modelPicker(root: HTMLElement, summary: HTMLElement, change: (value: string) => void) {
  const models = column("Model")
  const levels = column("Reasoning")
  const remembered = new Map<string, string>()
  root.classList.add("modelPicker")
  root.append(models, levels)
  let connection = "", last = ""

  function option(group: HTMLElement, value: string, checked: boolean, content: HTMLElement, unavailable = false) {
    const row = document.createElement("label")
    const radio = document.createElement("input")
    radio.type = "radio"
    radio.name = root.id + (group === models ? "Model" : "Effort")
    radio.value = value
    radio.disabled = unavailable
    radio.checked = checked
    row.title = value || "Model default"
    row.append(radio, content)
    group.append(row)
    return radio
  }

  function render(list: Model[], selection: string, scope = "") {
    const key = JSON.stringify([list, selection, scope])
    if (key === last) return
    last = key
    if (scope !== connection) {
      connection = scope
      remembered.clear()
    }
    const [id, variant = ""] = selection.split("#")
    const current = list.find(m => m.id === id)
    const variants = current?.variants ?? []
    const missing = !current || (!!variant && !variants.includes(variant))
    if (!missing) remembered.set(id, variant)
    const focused = document.activeElement?.closest('[role="radiogroup"]')
    for (const group of [models, levels]) group.replaceChildren(group.firstChild!)
    const choose = (model: Model, value: string) => {
      const next = model.id + (value ? "#" + value : "")
      render(list, next, scope)
      change(next)
    }
    for (const model of list) {
      const text = span("modelName", model.name)
      text.append(span("providerName", model.id.split("/")[0]))
      const radio = option(models, model.id, model === current, text)
      radio.onchange = () => {
        const saved = remembered.get(model.id) || ""
        choose(model, model.variants.includes(saved) ? saved : "")
      }
    }
    if (!current && id) option(models, id, true, span("modelName", `${id} (unavailable)`), true)
    if (current && (variants.length || variant)) {
      for (const value of ["", ...variants]) {
        const radio = option(levels, value, variant === value, effort(value))
        radio.onchange = () => choose(current, value)
      }
      if (missing) option(levels, variant, true, span("modelName", `${variant} (unavailable)`), true)
    } else {
      levels.append(span("noLevels", "No reasoning levels"))
    }
    summary.replaceChildren(span("modelName", current?.name || id || "Choose model"))
    if (missing && id) summary.append(span("missing", "(unavailable)"))
    else if (variants.length) summary.append(effort(variant))
    if (focused === models || focused === levels) {
      focused.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true })
    }
    reveal()
  }

  function reveal() {
    for (const group of [models, levels]) {
      const row = group.querySelector("input:checked")?.parentElement
      group.scrollTop = row ? row.offsetTop - (group.clientHeight - row.offsetHeight) / 2 : 0
    }
  }
  return { render, reveal }
}
