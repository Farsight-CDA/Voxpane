// Keep commentary out of the answer document. Repeated snapshots should
// neither announce the same text again nor reset its scroll position.
export function showProgress(text: string | null | undefined) {
  const target = document.getElementById("waitingProgress")!
  if (target.textContent === (text ?? "")) return
  target.textContent = text ?? ""
  target.scrollTop = 0
}
