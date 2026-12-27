import { utilities } from "./tailwind"

const common = `
  :root{color-scheme:dark;--paper:#191c23;--ink:#eef1f7;--accent:#92bcff;--tint:#243652;--line:#383f4e}
  :root[data-voxpane-focused]{--paper:#1e2430}
  *{box-sizing:border-box}body{margin:0;padding:22px 26px;font:16px/1.5 "Segoe UI Variable","Segoe UI",system-ui,sans-serif;background:var(--paper);color:var(--ink);overflow-wrap:anywhere}
  img,svg{max-width:100%}pre{white-space:pre-wrap}pre,blockquote{background:var(--tint);padding:.75em 1em;border-radius:8px}
  h1,h2,h3{line-height:1.25;font-weight:650;margin:1em 0 .45em}h1{font-size:1.65em;letter-spacing:-.025em}h2{font-size:1.2em}h3{font-size:1em}
  p,ul,ol,blockquote,pre,table{margin:.75em 0}ul,ol{padding-left:1.4em}li+li{margin-top:.3em}blockquote{border-left:3px solid var(--accent)}
  table{width:100%;border-collapse:collapse;font-size:.94em;font-variant-numeric:tabular-nums}th,td{text-align:left;padding:.5em .7em;border-bottom:1px solid var(--line)}th{background:var(--tint)}
  a,h3,code,li::marker{color:var(--accent)}a{text-underline-offset:.15em}mark,code{background:var(--tint);padding:.08em .3em;border-radius:4px}body>:first-child{margin-top:0}body>:last-child{margin-bottom:0}
`
const mobile = `
  :root{color-scheme:only dark;background:var(--paper);touch-action:pan-x pan-y}
  body{padding:16px 18px max(36px,env(safe-area-inset-bottom))}
  pre{overflow:auto}a{cursor:pointer;text-decoration:underline}
`

// Desktop receives its policy and document URL from the child WebView protocol.
// Android's scriptless srcdoc needs an explicit base for browser-native URL resolution.
export async function answerDocument(html: string, androidBase?: string) {
  let head = ""
  if (androidBase !== undefined) {
    const url = new URL(androidBase)
    if (url.origin !== "https://answer.localhost" || url.username || url.password) throw Error("Invalid answer URL")
    // Restrict even WebView cache hits, which can bypass the native resource handler.
    const root = `${url.origin}/${url.pathname.split("/")[1]}/`
    head = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline' ${root}; img-src data: ${root}; font-src data: ${root}; base-uri ${root}; form-action 'none'">
      <meta name="color-scheme" content="dark"><base href="${url.href}">`
  }
  const css = await utilities(html)
  const base = common + (androidBase ? mobile : "")
  const styles = css ? `@layer theme, base, utilities; @layer base {${base}}${css}` : base
  return `<!doctype html><meta charset="utf-8">${head}<style>${styles}</style><body>${html}</body>`
}
