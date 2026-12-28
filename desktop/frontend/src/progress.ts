// Keep commentary out of the answer document. Repeated snapshots should
// neither announce the same text again nor reset its scroll position.
export function showProgress(text: string | null | undefined, failed: boolean) {
  document.getElementById("waiting")!.classList.toggle("failed", failed)
  document.getElementById("turnError")!.hidden = !failed
  const target = document.getElementById("waitingProgress")!
  const message = failed ? "" : text ?? ""
  if (target.textContent === message) return
  target.textContent = message
  target.scrollTop = 0
}
