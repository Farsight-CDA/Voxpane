export function scrollToHash(doc: Document, hash: string) {
  // Fragment navigation activates CSS :target, even when the target starts
  // hidden. Android's <base> points at the artifact, not the live srcdoc.
  const location = doc.defaultView?.location
  if (!location || !hash.startsWith("#")) return
  const url = new URL(location.href)
  url.hash = hash
  // Keep the host's Back gesture in charge of page history.
  location.replace(url.href)
}
