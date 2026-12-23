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
  tabs.forEach((tab, index) => {
    tab.onclick = () => show(tab)
    tab.onkeydown = event => {
      const next = {
        [vertical ? "ArrowDown" : "ArrowRight"]: (index + 1) % tabs.length,
        [vertical ? "ArrowUp" : "ArrowLeft"]: (index + tabs.length - 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key]
      if (next === undefined) return
      event.preventDefault()
      show(tabs[next])
    }
  })
}
