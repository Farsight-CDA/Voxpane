import type { Model } from "./ipc"

export function span(className: string, text = "") {
  const node = document.createElement("span")
  node.className = className
  node.textContent = text
  return node
}

const strength = new Map(Object.entries({ minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 4 }))

export function effort(value: string) {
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

type PickerOptions = {
  confirm?: boolean
  primaryLabel?: string
  header?: { title: HTMLElement; back: HTMLButtonElement; subtitle?: (listening: boolean) => string }
}

export function modelPicker(root: HTMLElement, change: (value: string) => void, listen: (value: string) => void,
  { confirm = false, header, primaryLabel = "Model" }: PickerOptions = {}) {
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
    for (const section of models.querySelectorAll<HTMLElement>(".modelGroup")) {
      section.hidden = !section.querySelector("label:not([hidden])")
    }
    models.scrollTop = 0
    reveal()
  }
  const cards = document.createElement("div")
  cards.className = "modelCards"
  const detail = document.createElement("div")
  detail.className = "modelPicker"
  const toolbar = document.createElement("div")
  toolbar.className = "modelTools"
  const nav = document.createElement("button")
  nav.type = "button"
  nav.setAttribute("aria-label", "Back to model cards")
  const search = document.createElement("input")
  search.type = "search"
  search.autocomplete = "off"
  search.id = root.id.replace("Picker", "Search")
  search.placeholder = "Search models"
  search.setAttribute("aria-label", search.placeholder)
  search.oninput = () => filter(search.value)
  toolbar.append(nav, search)
  detail.append(models, levels)
  function card(label: string, audio: boolean) {
    const button = document.createElement("button")
    button.type = "button"
    button.className = "modelCard model-summary"
    button.onclick = () => navigate(audio)
    const text = span("cardText")
    const name = span("modelName")
    text.append(span("cardRole", label), name)
    const level = span("cardLevel")
    button.append(text, level, span("cardArrow", "›"))
    cards.append(button)
    return { button, update(value: string) {
      const [id, variant = ""] = value.split("#")
      const model = catalog.find(m => m.id === id && (!audio || m.audio))
      button.dataset.provider = id.split("/")[0]
      const missing = id && (!model || (variant && !model.variants.includes(variant)))
      name.textContent = (model?.name || id || "Choose model") + (missing ? " (unavailable)" : "")
      level.replaceChildren()
      if (!missing && model?.variants.length) level.append(effort(variant))
    } }
  }
  const primaryCard = card(primaryLabel, false)
  const audioCard = card("Listening model", true)
  audioCard.button.title = "Applies to all conversations on this connection"
  const primaryLevels = new Map<string, string>()
  const listeningLevels = new Map<string, string>()
  root.classList.add("modelBrowser")
  root.append(cards, toolbar, detail)
  let draft: string | undefined
  const actions = document.createElement("div")
  if (confirm) {
    actions.className = "modelActions"
    const cancel = document.createElement("button")
    cancel.textContent = "Cancel"
    cancel.className = "quiet"
    cancel.onclick = () => back()
    const done = document.createElement("button")
    done.textContent = "Done"
    done.className = "primary"
    done.onclick = () => {
      const value = draft
      const save = listening ? listen : change
      if (value !== undefined) {
        if (listening) listener = value
        else main = value
      }
      back()
      if (value !== undefined) save(value)
    }
    actions.append(cancel, done)
    root.append(actions)
  }
  let connection = "", last = ""
  let listening = false, open = false
  let catalog: Model[] = [], main = "", listener = ""

  function navigate(next: boolean) {
    open = true
    listening = next
    search.value = query = ""
    render(catalog, main, listener, connection)
    reveal()
    ;(header?.back ?? nav).focus({ preventScroll: true })
  }
  nav.onclick = () => back()
  function back() {
    if (!open) return false
    const target = listening ? audioCard : primaryCard
    draft = undefined
    open = listening = false
    search.value = query = ""
    render(catalog, main, listener, connection)
    target.button.focus({ preventScroll: true })
    return true
  }

  function option(group: HTMLElement, value: string, checked: boolean, content: HTMLElement, unavailable = false) {
    const row = document.createElement("label")
    const radio = document.createElement("input")
    radio.type = "radio"
    radio.name = root.id + (group === levels ? "Effort" : "Model")
    radio.value = value
    radio.disabled = unavailable
    radio.checked = checked
    row.title = value || "Model default"
    row.append(radio, content)
    group.append(row)
    return radio
  }

  function render(all: Model[], primary: string, audio: string, scope = "", levelsByModel?: Record<string, string>[]) {
    const primaryId = primary.split("#")[0]
    const external = all.find(m => m.id === primaryId)?.audio === false
    if (scope !== connection || (listening && !external)) {
      draft = undefined
      open = listening = false
      search.value = query = ""
    }
    const key = JSON.stringify([all, primary, audio, scope, listening, open, draft])
    if (key === last) return
    last = key
    catalog = all
    main = primary
    listener = audio
    const list = listening ? all.filter(m => m.audio) : all
    const selection = draft ?? (listening ? listener : main)
    cards.hidden = open
    toolbar.hidden = detail.hidden = actions.hidden = !open
    primaryCard.update(main)
    audioCard.button.hidden = !external
    audioCard.update(listener)
    const title = listening ? "Listening model" : "Model"
    if (header) {
      header.title.textContent = open ? title : ""
      const subtitle = header.subtitle?.(listening) ?? (listening ? "For all conversations on this connection" : "")
      if (open && subtitle) header.title.append(span("cardRole", subtitle))
      if (!header.subtitle) header.back.setAttribute("aria-label", open ? "Back to model cards" : "Back to conversations")
      nav.hidden = true
    }
    nav.textContent = (confirm ? "‹ Back   /   " : "‹ ") + title
    if (listening) nav.append(span("cardRole", "For this connection"))
    if (scope !== connection) {
      connection = scope
      primaryLevels.clear()
      listeningLevels.clear()
      if (levelsByModel) {
        for (const [id, level] of Object.entries(levelsByModel[0])) primaryLevels.set(id, level)
        for (const [id, level] of Object.entries(levelsByModel[1])) listeningLevels.set(id, level)
      }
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
      if (confirm) {
        draft = next
        render(all, main, listener, scope)
      } else if (listening) {
        render(all, main, next, scope)
        listen(next)
      } else {
        render(all, next, listener, scope)
        change(next)
      }
    }
    function section(title: string, kind: string) {
      const group = document.createElement("div")
      group.className = "modelGroup " + kind
      group.setAttribute("role", "group")
      group.setAttribute("aria-label", title)
      group.append(span("groupTitle", title))
      models.append(group)
      return group
    }
    models.firstElementChild!.toggleAttribute("hidden", !listening)
    const native = listening ? models : section("Native audio", "nativeAudio")
    const textOnly = listening ? models : section("Requires listening model", "textOnly")
    for (const model of list) {
      const text = span("modelName", model.name)
      const provider = model.id.split("/")[0]
      text.append(span("providerName", provider))
      const radio = option(model.audio ? native : textOnly, model.id, model === current, text)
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
  return { render, reveal, back }
}
