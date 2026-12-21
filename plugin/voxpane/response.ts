import { validPath } from "./artifacts.ts"

// Only an artifact view needs server-side work. Validate the entire prefix before publishing.
export function artifactSource(answer: string): string | undefined {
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
    } else {
      const src = attrs.get("src")
      const width = attrs.get("width")
      if (width !== undefined && !/^(?:[1-9]|[1-7][0-9]|80)%$/.test(width)) return
      if (text || attrs.size !== (width ? 2 : 1) || !src?.endsWith(".html") || !validPath(src)) return
      return src
    }
  }
}
