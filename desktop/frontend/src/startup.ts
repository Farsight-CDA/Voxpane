type Target = { name: string; server?: string }
export type ModelFailure = { status: number | null; network: boolean; detail: string; attempts: number; elapsedMs: number }

const el = (id: string) => document.getElementById(id)!

export function connecting(target?: Target) {
  el("targetName").textContent = target?.name ?? ""
  el("connecting").hidden = false
  el("connectError").hidden = true
}

export function connectionFailed(target: Target | undefined, failure: ModelFailure | { detail: string }, others: boolean) {
  const name = target?.name ?? "OpenCode"
  const models = "attempts" in failure
  const code = models && failure.status
  const denied = code === 401 || code === 403
  const network = models && failure.network
  const panel = el("connectError")
  el("connectionSettings").hidden = !target
  el("connectionSettings").textContent = others && !denied ? "Switch connection" : "Connection settings"
  panel.classList.toggle("denied", denied)
  el("denied").toggleAttribute("hidden", !denied)
  el("unreachable").toggleAttribute("hidden", !network)
  el("otherProblem").toggleAttribute("hidden", denied || network)
  el("errorTitle").textContent = denied ? `${name} denied access` : network ? `Can't reach ${name}` : `Can't open ${name}`
  el("errorHint").textContent = denied ? `Check your access to ${name} or pair again with a new link.`
    : network ? "Check your internet connection and make sure OpenCode is running."
    : code === 404 ? "Check that the Voxpane plugin is installed and running."
    : models ? "OpenCode couldn’t load the available models. Check the plugin and model configuration."
    : failure.detail
  // Match tab and screen-reader order to the primary action.
  const first = el(denied ? "connectionSettings" : "tryAgain")
  first.after(el(denied ? "tryAgain" : "connectionSettings"))
  const details = el("technical") as HTMLDetailsElement
  details.open = false
  const rows = el("diagnostics")
  rows.replaceChildren()
  function row(title: string, value: string) {
    const key = document.createElement("dt")
    key.textContent = title
    const text = document.createElement("dd")
    text.textContent = value
    rows.append(key, text)
  }
  if (target?.server) row("Server", target.server.replace(/^https:\/\//, ""))
  if (models) {
    row("Request", "models")
    row("Response", failure.detail)
    row("Attempts", `${failure.attempts} in ${(failure.elapsedMs / 1000).toFixed(1)} s`)
  }
  details.hidden = !models
  el("connecting").hidden = true
  panel.hidden = false
}
