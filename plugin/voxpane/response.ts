import { validPath } from "./artifacts.ts"

// Only a file view requires an HTML entry point.
export function artifactSource(answer: string, onRename?: (title: string) => void): string | undefined {
  let text = answer.trim()
  let renamed = false
  const attribute = /\s+([a-zA-Z]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y
  while (true) {
    const tag = /^<(resume|rename|view)\b/.exec(text)
    if (!tag) return
    const attrs = new Map<string, string>()
    let offset = tag[0].length
    while (true) {
      attribute.lastIndex = offset
      const match = attribute.exec(text)
      if (!match) break
      if (attrs.has(match[1])) return
      attrs.set(match[1], match[2] ?? match[3])
      offset = attribute.lastIndex
    }
    const rest = text.slice(offset).trimStart()
    if (!rest.startsWith("/>")) return
    text = rest.slice(2).trimStart()
    if (tag[1] === "resume") {
      if (attrs.size !== 1 || !/^ses_[\w-]{1,128}$/.test(attrs.get("sessionId") ?? "")) return
    } else if (tag[1] === "rename") {
      const title = attrs.get("title")?.trim()
      if (renamed || attrs.size !== 1 || !title || title.length > 100 || /\p{Cc}/u.test(title)) return
      renamed = true
      onRename?.(title)
    } else {
      const src = attrs.get("src")
      // Only the client interprets presentation hints.
      attrs.delete("size")
      attrs.delete("width")
      if (text || attrs.size !== 1 || !src?.endsWith(".html") || !validPath(src)) return
      return src
    }
  }
}
