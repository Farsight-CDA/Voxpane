import { compile } from "tailwindcss"
import theme from "tailwindcss/theme.css"

// Keep Voxpane typography instead of Preflight. The answer view is always dark,
// even when the OS prefers a light theme.
const input = `
  @layer theme { ${theme} }
  @custom-variant dark (&);
  @layer utilities { @tailwind utilities; }
`

export async function utilities(html: string): Promise<string> {
  if (!/\bclass\s*=/i.test(html)) return ""
  try {
    // Parse in an inert template. Never attach answer markup to the shell.
    const template = document.createElement("template")
    template.innerHTML = html
    const classes = new Set<string>()
    for (const element of template.content.querySelectorAll("[class]")) {
      for (const name of element.classList) {
        if (name.length > 256) continue
        classes.add(name)
        if (classes.size > 1024) return ""
      }
    }
    if (!classes.size) return ""

    // build() accumulates classes, so each document needs its own compiler.
    const compiler = await compile(input)
    const css = compiler.build([...classes])
    if (!css.includes("{") || css.length > 512 * 1024) return ""
    // Escape HTML delimiters in arbitrary values while preserving media queries like (width < 48rem).
    return css.replace(/<(?=[/!])/g, "\\3c ")
  } catch {
    return ""
  }
}
