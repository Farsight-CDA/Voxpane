// Read the directive prefix only. The inline HTML need not be well-formed XML.
export function viewTitle(answer: string): string | undefined {
  let text = answer.trim()
  const attribute = /\s+([a-zA-Z]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y
  while (true) {
    const tag = /^<(resume|view)\b/.exec(text)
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
    if (tag[1] === "resume") {
      if (!rest.startsWith("/>")) return
      if (attrs.size !== 1 || !/^ses_[\w-]{1,128}$/.test(attrs.get("sessionId") ?? "")) return
      text = rest.slice(2).trimStart()
      continue
    }
    if (!rest.startsWith(">") || !rest.endsWith("</view>")) return
    const html = rest.slice(1, -7).trim()
    if (!html || html.includes("</view>")) return
    attrs.delete("size")
    const title = attrs.get("title")?.trim()
    if (attrs.size !== 1 || !title || title.length > 100 || /\p{Cc}/u.test(title)) return
    return title
  }
}
