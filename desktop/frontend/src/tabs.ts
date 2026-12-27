declare const VOXPANE_VERSION: string

export function settingsTabs(onChange?: (tab: HTMLButtonElement) => void) {
  document.getElementById("version")!.textContent = VOXPANE_VERSION
  const list = document.querySelector('[role="tablist"]')!
  const vertical = list.getAttribute("aria-orientation") === "vertical"
  const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  function show(tab: HTMLButtonElement) {
    for (const item of tabs) {
      item.tabIndex = item === tab ? 0 : -1
      item.setAttribute("aria-selected", String(item === tab))
      document.getElementById(item.getAttribute("aria-controls")!)!.hidden = item !== tab
    }
    tab.focus()
    onChange?.(tab)
  }
  tabs.forEach(tab => {
    tab.onclick = () => show(tab)
    tab.onkeydown = event => {
      const available = tabs.filter(t => !t.hidden)
      const index = available.indexOf(tab)
      const next = {
        [vertical ? "ArrowDown" : "ArrowRight"]: (index + 1) % available.length,
        [vertical ? "ArrowUp" : "ArrowLeft"]: (index + available.length - 1) % available.length,
        Home: 0,
        End: available.length - 1,
      }[event.key]
      if (next === undefined) return
      event.preventDefault()
      show(available[next])
    }
  })
}
