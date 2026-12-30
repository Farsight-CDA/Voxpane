export function isPdf(path?: string | null): path is string {
  return !!path && /\.pdf$/i.test(path)
}

// Parse only a potential single-link answer. Template contents stay inert:
// never attach agent HTML to the shell or let it fetch resources here.
export function directPdf(html: string) {
  if (!/^\s*<a\b/i.test(html)) return
  const template = document.createElement("template")
  template.innerHTML = html.trim()
  const { firstChild, lastChild } = template.content
  if (firstChild !== lastChild || !(firstChild instanceof HTMLAnchorElement)) return
  if (firstChild.hasAttribute("download") || firstChild.querySelector("img,picture,canvas,iframe,object,embed")) return
  const href = firstChild.getAttribute("href")?.trim()
  if (!href || /^(?:[a-z][\w+.-]*:|\/)|\\|[\x00-\x1f]/i.test(href)) return
  const url = new URL(href, "https://snapshot.invalid/")
  const path = url.pathname.slice(1)
  if (!isPdf(path) || path.length > 512 || !path.split("/").every(p => /^[\w][\w.-]{0,127}$/.test(p))) return
  return { path, hash: url.hash }
}

// The title that an HTML page gives itself, or else its file name
export function pageTitle(html: string, path: string) {
  return new DOMParser().parseFromString(html, "text/html").title || path.slice(path.lastIndexOf("/") + 1, -5)
}

export function documentTitle(title: HTMLElement, path: string | null, fallback: string) {
  title.classList.toggle("pdf-title", isPdf(path))
  if (!isPdf(path)) {
    title.textContent = fallback
    return
  }
  const file = path.slice(path.lastIndexOf("/") + 1)
  const stem = document.createElement("span")
  stem.textContent = file.slice(0, -4)
  title.replaceChildren(stem, file.slice(-4))
}
