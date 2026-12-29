const paths: Record<string, string> = {
  ready: "M8 12l3 3 5-6M12 21a9 9 0 1 1 .01 0",
  connecting: "M21 12a9 9 0 1 1-9-9",
  retry: "M3 11a9 9 0 1 1 2.4 7.3M3 4v7h7",
  offline: "M2 2l20 20M9 5a16 16 0 0 1 13 3M2 8l3-2M5 12l4-2M15 10l4 2M8 16a7 7 0 0 1 7 0M12 20h.1",
  local: "M2 4h20v14H2zM12 18v3M8 21h8",
  server: "M3 4h18v7H3zM3 13h18v7H3zM7 7.5h.1M7 16.5h.1",
  locked: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3",
  denied: "M5.7 5.7l12.6 12.6M12 21a9 9 0 1 1 .01 0",
  disconnected: "M6 12h12M12 21a9 9 0 1 1 .01 0",
  recording: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8",
  empty: "M12 4v16M4 12h16",
  pair: "M10 14a5 5 0 1 1-7 7 5 5 0 0 1 7-7zM10 14 21 3m-4 4 3 3m-6 0 2 2",
  connections: "M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2",
  settings: "M10 2h4l.6 2.6 2 .9 2.4-1.1 2 3.5-2 1.8v4.6l2 1.8-2 3.5-2.4-1.1-2 .9L14 22h-4l-.6-2.6-2-.9L5 19.6l-2-3.5 2-1.8V9.7L3 7.9l2-3.5 2.4 1.1 2-.9ZM12 15.3a3.3 3.3 0 1 1 .01 0",
  edit: "m15 5 4 4M4 20l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L5 15Z",
  quit: "M12 2v10M6.5 5.2a9 9 0 1 0 11 0",
  cancel: "M6 6l12 12M6 18 18 6",
  stop: "M6 6h12v12H6z",
  check: "m5 12 4 4L19 6",
  swap: "M4 8h15m-4-4 4 4-4 4M20 16H5m4-4-4 4 4 4",
  chevron: "m9 6 6 6-6 6",
  down: "m6 9 6 6 6-6",
  back: "M20 12H4m7-7-7 7 7 7",
  models: "M12 21a9 9 0 1 1 .01 0M12 7v6m0 4h.01",
}

export function icon(name: string) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  const path = document.createElementNS(svg.namespaceURI, "path")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("aria-hidden", "true")
  svg.classList.add("symbol")
  path.setAttribute("d", paths[name] ?? paths.models)
  svg.append(path)
  return svg
}
