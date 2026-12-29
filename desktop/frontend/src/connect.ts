// What both apps show while connecting: the progress, what is missing, and how to fix it.
import { icon } from "./statusIcon"

export interface Versions {
  app: string
  plugin: string | null
  older: "app" | "plugin"
  // Only the patch version differs.
  compatible: boolean
}
export interface ModelFailure {
  status: number | null
  network: boolean
  missing?: boolean
  versions?: Versions | null
  detail: string
  attempts: number
  elapsedMs: number
}
export interface Failure {
  kind?: string
  detail: string
  server?: string | null
  models?: ModelFailure | null
}
export interface Target {
  name: string
  local?: boolean
}
export interface Problem {
  icon: string
  title: string
  command?: string
  versions?: Versions
  hint?: string
  // What helps, besides the command.
  fix: "retry" | "pair" | "download"
  // The plugin version to accept when connecting anyway.
  accept?: string
}
export interface Step {
  label: string
  icon?: string
  quiet?: boolean
  secondary?: boolean
  run: () => unknown
}

export const PAIR = "opencode pair --remote"
const INSTALL = 'opencode plugin add "github:Farsight-CDA/Voxpane#main::path:plugin/voxpane"'
const UPDATE = "opencode plugin update"

/** Accepts the link itself or the content of the QR code, which lists the code and all addresses. */
export function pairingLink(text: string): { link: string; host: string } | { error: string } {
  const unknown = { error: "This is not a pairing link." }
  let urls = [text.trim()]
  try {
    const { code, urls: bases } = JSON.parse(text)
    urls = bases.map((base: string) => `${base.replace(/\/$/, "")}/auth/connect/${code}`)
  } catch {
    // Not a QR code
  }
  const links = urls.flatMap(value => {
    try {
      const url = new URL(value)
      const valid = !url.username && !url.password && !url.search && !url.hash && /^\/auth\/connect\/[\w-]+$/.test(url.pathname)
      return valid ? [url] : []
    } catch {
      return []
    }
  })
  const secure = links.find(url => url.protocol === "https:")
  if (secure) return { link: secure.href, host: secure.host }
  if (!links.some(url => url.protocol === "http:")) return unknown
  const loopback = links.every(url => /^(localhost|127\.[\d.]+|\[::1\])$/.test(url.hostname))
  return { error: loopback ? "This link only works on the server itself." : `Voxpane needs HTTPS. Run ${PAIR}.` }
}

export function problem(target: Target, failure: Failure): Problem {
  const { models } = failure
  const versions = models?.versions
  if (models?.missing) return { icon: "plug", title: "Voxpane plugin missing", command: INSTALL, fix: "retry" }
  if (versions) {
    const accept = versions.compatible ? versions.plugin ?? undefined : undefined
    return versions.older === "app"
      ? { icon: "plug", title: "Update Voxpane", versions, fix: "download", accept }
      : { icon: "plug", title: "Update the plugin", versions, command: UPDATE, fix: "retry", accept }
  }
  if (failure.kind === "denied" || models?.status === 401 || models?.status === 403) {
    return target.local ? { icon: "locked", title: "Access denied", fix: "retry" }
      : { icon: "locked", title: `${target.name} needs a new link`, fix: "pair" }
  }
  const network = failure.kind === "offline" || models?.network
  if (target.local && (network || failure.kind === "local")) return { icon: "local", title: "OpenCode isn’t running", fix: "retry" }
  if (network) return { icon: "offline", title: `Can’t reach ${target.name}`, fix: "retry" }
  return { icon: "models", title: `Can’t open ${target.name}`, hint: failure.detail, fix: "retry" }
}

export function create<K extends keyof HTMLElementTagNameMap>(tag: K, name = "", ...children: (Node | string)[]) {
  const element = document.createElement(tag)
  if (name) element.className = name
  element.append(...children)
  return element
}

function mark() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.setAttribute("viewBox", "0 0 100 100")
  for (const [fill, d] of [
    ["#b987ff", "M12 21H34L59 78H38Z"], ["#ff805c", "M38 78L64 21H88L61 78Z"], ["#ffd597", "M64 21L88 21L76 46H53Z"],
  ]) {
    const path = document.createElementNS(svg.namespaceURI, "path")
    path.setAttribute("fill", fill)
    path.setAttribute("d", d)
    svg.append(path)
  }
  return svg
}

/** Voxpane on one side, the target on the other. */
export function bridge(target: string, state: "busy" | "done" | "failed") {
  const wire = create("span", "wire")
  if (state === "busy") wire.append(create("i"), create("i"), create("i"))
  else wire.append(icon(state === "done" ? "check" : "cancel"))
  const art = create("div", `bridge ${state}`, create("span", "", mark()), wire, create("span", "", icon(target)))
  art.setAttribute("aria-hidden", "true")
  return art
}

async function write(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // WebKitGTK only offers the older command.
    const field = create("textarea")
    field.value = text
    field.style.cssText = "position:fixed;opacity:0"
    document.body.append(field)
    field.select()
    const done = document.execCommand("copy")
    field.remove()
    if (!done) throw Error("Could not copy")
  }
}

export function terminal(command: string) {
  const copy = create("button", "copy", icon("copy"))
  copy.type = "button"
  copy.title = "Copy"
  copy.setAttribute("aria-label", `Copy ${command}`)
  copy.onclick = async () => {
    await write(command)
    copy.replaceChildren(icon("check"))
    copy.classList.add("copied")
    setTimeout(() => {
      copy.replaceChildren(icon("copy"))
      copy.classList.remove("copied")
    }, 1500)
  }
  return create("div", "terminal", create("code", "", command), copy)
}

function comparison({ app, plugin, older }: Versions) {
  const side = (name: string, version: string, old: boolean) =>
    create("span", old ? "old" : "", create("small", "", name), create("b", "", version))
  return create("div", "versions",
    side("Voxpane", app, older === "app"), side("Plugin", plugin ?? "Unknown", older === "plugin"))
}

export function buttons(choices: Step[]) {
  return create("div", "choices", ...choices.map(({ label, icon: name, quiet, secondary, run }) => {
    const button = create("button", quiet ? "quiet" : secondary ? "" : "primary", ...(name ? [icon(name)] : []), label)
    button.type = "button"
    button.onclick = () => void run()
    return button
  }))
}

function details({ server, models, detail }: Failure) {
  const list = create("dl")
  const row = (key: string, value: string) => list.append(create("dt", "", key), create("dd", "", value))
  if (server) row("Server", server.replace(/^https?:\/\//, ""))
  row("Response", models?.detail ?? detail)
  if (models) row("Attempts", `${models.attempts} in ${(models.elapsedMs / 1000).toFixed(1)} s`)
  return create("details", "", create("summary", "", "Technical details"), list)
}

export function showWaiting(view: HTMLElement, name: string, target: string, choices: Step[], note = "") {
  const body = create("div", "message", bridge(target, "busy"), create("h1", "", name))
  if (note) body.append(create("p", "", note))
  body.setAttribute("role", "status")
  view.replaceChildren(body, buttons(choices))
}

export function showProblem(view: HTMLElement, found: Problem, failure: Failure | null, choices: Step[]) {
  const body = create("div", "message", bridge(found.icon, "failed"), create("h1", "", found.title))
  body.setAttribute("role", "alert")
  if (found.versions) body.append(comparison(found.versions))
  if (found.command) body.append(terminal(found.command))
  if (found.hint) body.append(create("p", "", found.hint))
  view.replaceChildren(body, buttons(choices))
  // A missing or old plugin needs no further explanation.
  const vague = found.fix === "retry" && !found.command
  if (failure && vague) view.append(details(failure))
}
