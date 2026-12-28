import { execFileSync } from "node:child_process"
import { cp, rm } from "node:fs/promises"
import { build } from "esbuild"

function version() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  try {
    const revision = git("rev-parse", "--verify", "HEAD").slice(0, 10)
    const changes = git("--no-optional-locks", "status", "--porcelain", "--", "..")
    return changes ? `${revision}-dirty` : revision
  } catch {
    return `Build ${Date.now()}`
  }
}

await build({
  entryPoints: ["src/app.ts", "src/picker.ts", "src/tray.ts", "src/recording.ts", "src/content.ts", "src/android.ts"],
  bundle: true,
  minify: true,
  loader: { ".css": "text" },
  target: "es2020",
  outdir: "../ui/dist",
  define: { VOXPANE_VERSION: JSON.stringify(version()) },
})

// Only the isolated PDF document loads this bundle. Keep the parser and
// renderer at the exact same version and ship all fallback resources locally.
const pdf = "node_modules/pdfjs-dist"
const out = "../ui/dist/pdf"
await rm(out, { recursive: true, force: true })
await build({
  entryPoints: ["src/pdf.ts"],
  bundle: true,
  minify: true,
  target: "es2022",
  outfile: `${out}/viewer.js`,
})
for (const name of ["LICENSE", "cmaps", "standard_fonts", "iccs", "wasm"]) {
  await cp(`${pdf}/${name}`, `${out}/${name}`, { recursive: true, filter: path => !/quickjs/i.test(path) })
}
// Chromium rejects module workers created from blob:null in sandboxed
// frames. Compile the self-contained worker entry points as classic scripts.
await build({
  entryPoints: { worker: `${pdf}/legacy/build/pdf.worker.mjs`, renderer: `${pdf}/legacy/build/pdf.renderer.mjs` },
  bundle: true,
  minify: true,
  target: "es2022",
  define: { "import.meta.url": "self.location.href" },
  outdir: out,
})
await cp(`${pdf}/web/pdf_viewer.css`, `${out}/viewer.css`)
