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

export function modelSummary(summary: HTMLElement, catalog: Model[], selection: string) {
  const [id, variant = ""] = selection.split("#")
  const current = catalog.find(m => m.id === id)
  summary.replaceChildren(span("modelName", current?.name || id || "Choose model"))
  summary.dataset.provider = id.split("/")[0]
  if (id && (!current || (variant && !current.variants.includes(variant)))) summary.append(span("missing", "(unavailable)"))
  else if (current?.variants.length) summary.append(effort(variant))
}

export function modelPicker(root: HTMLElement, summary: HTMLElement | null, change: (value: string) => void, listen?: (value: string) => void) {
  const models = column("Model")
  const levels = column("Reasoning")
  const empty = span("emptyModels", "No matching models")
  let query = ""
  function filter(text: string) {
    query = text
    const terms = text.toLowerCase().trim().split(/\s+/)
    let matches = 0
    for (const row of models.querySelectorAll("label")) {
      const key = `${row.title} ${row.textContent} ${row.dataset.provider || ""}`.toLowerCase()
      row.hidden = !terms.every(term => key.includes(term))
      if (!row.hidden) matches++
    }
    empty.hidden = matches > 0
    models.scrollTop = 0
    reveal()
  }
  const nav = document.createElement("button")
  nav.type = "button"
  nav.className = "listeningNav"
  nav.hidden = true
  const primaryLevels = new Map<string, string>()
  const listeningLevels = new Map<string, string>()
  root.classList.add("modelPicker")
  root.append(models, levels, nav)
  let connection = "", last = ""
  let listening = false
  let catalog: Model[] = [], main = "", listener = ""

  function navigate(next: boolean) {
    listening = next
    render(catalog, main, listener, connection)
    if (next) {
      const active = models.querySelector<HTMLInputElement>("input:checked:enabled") ?? models.querySelector<HTMLInputElement>("input:enabled")
      active?.focus({ preventScroll: true })
    } else nav.focus({ preventScroll: true })
  }
  nav.onclick = () => navigate(!listening)
  function back() {
    if (!listening) return false
    navigate(false)
    return true
  }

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

  function render(all: Model[], primary: string, audio: string, scope = "") {
    const primaryId = primary.split("#")[0]
    const external = !!listen && all.find(m => m.id === primaryId)?.audio === false
    if (!external || scope !== connection) listening = false
    const key = JSON.stringify([all, primary, audio, scope, listening])
    if (key === last) return
    last = key
    catalog = all
    main = primary
    listener = audio
    const list = listening ? all.filter(m => m.audio) : all
    const selection = listening ? listener : main
    root.classList.toggle("external", external)
    root.classList.toggle("listening", listening)
    nav.hidden = !external
    nav.title = "Listening model for this connection. Recordings and recognition hints are sent to this model."
    nav.replaceChildren()
    if (listening) nav.append("‹  Listening model", span("providerName", "For this connection"))
    else if (external) {
      const [id, variant] = audio.split("#")
      const selected = all.find(m => m.audio && m.id === id)
      const valid = selected && (!variant || selected.variants.includes(variant))
      nav.append(span("navLabel", "Listening"), span("modelName", valid ? selected.name : audio ? "Unavailable" : "Choose model"))
      if (valid && selected.variants.length) nav.append(effort(variant || ""))
      nav.append("›")
    }
    if (scope !== connection) {
      connection = scope
      primaryLevels.clear()
      listeningLevels.clear()
    }
    const remembered = listening ? listeningLevels : primaryLevels
    const [id, variant = ""] = selection.split("#")
    const current = list.find(m => m.id === id)
    const variants = current?.variants ?? []
    const missing = !current || (!!variant && !variants.includes(variant))
    if (!missing) remembered.set(id, variant)
    const focused = document.activeElement?.closest('[role="radiogroup"]')
    for (const group of [models, levels]) group.replaceChildren(group.firstChild!)
    const choose = (model: Model, value: string) => {
      const next = model.id + (value ? "#" + value : "")
      if (listening) {
        render(all, main, next, scope)
        listen?.(next)
      } else {
        render(all, next, listener, scope)
        change(next)
      }
    }
    for (const model of list) {
      const text = span("modelName", model.name)
      const provider = model.id.split("/")[0]
      text.append(span("providerName", provider))
      const radio = option(models, model.id, model === current, text)
      radio.parentElement!.dataset.provider = provider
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
    if (!listening && summary) modelSummary(summary, all, main)
    models.append(empty)
    filter(query)
    if (focused === models || focused === levels) {
      focused.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true })
    }
  }

  function reveal() {
    for (const group of [models, levels]) {
      const row = group.querySelector("label:not([hidden]) input:checked")?.parentElement
      group.scrollTop = row ? row.offsetTop - (group.clientHeight - row.offsetHeight) / 2 : 0
    }
  }
  return { render, reveal, back, filter }
}
