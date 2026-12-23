import { execFileSync } from "node:child_process"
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
  entryPoints: ["src/app.ts", "src/recording.ts", "src/content.ts", "src/android.ts"],
  bundle: true,
  minify: true,
  loader: { ".css": "text" },
  target: "es2020",
  outdir: "../ui/dist",
  define: { VOXPANE_VERSION: JSON.stringify(version()) },
})
