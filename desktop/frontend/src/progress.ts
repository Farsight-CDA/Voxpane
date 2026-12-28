// Keep commentary out of the answer document. Repeated snapshots should
// neither announce the same text again nor reset its scroll position.
export function showProgress(text: string | null | undefined, first: boolean) {
  const waiting = document.getElementById("waitingProgress")!
  const followup = document.getElementById("followupProgress")!
  const target = first ? waiting : followup
  const other = first ? followup : waiting
  if (other.textContent) other.textContent = ""
  if (target.textContent === (text ?? "")) return
  target.textContent = text ?? ""
  target.scrollTop = 0
}
