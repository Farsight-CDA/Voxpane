export function scrollToHash(doc: Document, hash: string) {
  let id = hash.slice(1)
  try { id = decodeURIComponent(id) } catch { /* literal percent sign */ }
  doc.getElementById(id)?.scrollIntoView()
}
