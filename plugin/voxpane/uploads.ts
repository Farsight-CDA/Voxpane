import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { home, missing, sha256 } from "./artifacts.ts"
import type { Content } from "./rpc.ts"

const folder = join(home, "uploads")
const limit = 64 * 1024 * 1024
const retention = 24 * 60 * 60 * 1000

// Clients write parts here with OpenCode's file API, each named after its SHA-256. The parts stay
// after delivery, so a client that missed the response can send the same message again.
export async function uploadDirectory() {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  for (const name of await readdir(folder)) {
    const path = join(folder, name)
    const info = await stat(path).catch(() => undefined)
    if (info && Date.now() - info.mtimeMs > retention) await rm(path, { force: true })
  }
  return folder
}

function decode(data: string) {
  if (data.length > 4 * Math.ceil(limit / 3)) throw Error("Upload too large")
  const bytes = Buffer.from(data, "base64")
  if (bytes.toString("base64") !== data) throw Error("Invalid upload")
  return bytes
}

/** Reads what the client sent along or uploaded before, and names the parts that did not arrive. */
export async function collect(contents: readonly Content[]) {
  const absent = new Set<string>()
  const result: Buffer[] = []
  let total = 0
  const count = (size: number) => { if ((total += size) > limit) throw Error("Upload too large") }
  for (const content of contents) {
    if (typeof content === "string") {
      const bytes = decode(content)
      count(bytes.length)
      result.push(bytes)
      continue
    }
    const parts: Buffer[] = []
    for (const hash of content) {
      const path = join(folder, hash)
      try {
        count((await stat(path)).size)
        const bytes = await readFile(path)
        if (sha256(bytes) === hash) parts.push(bytes)
        else absent.add(hash)
      } catch (e) {
        if (!missing(e)) throw e
        absent.add(hash)
      }
    }
    result.push(Buffer.concat(parts))
  }
  return { contents: result, missing: [...absent] }
}
