import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { lstat, mkdir, open, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export interface Snapshot { sessionId: string; messageId: string }

const repo = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "voxpane/artifacts.git")
const host = globalThis as typeof globalThis & { voxpaneWrites?: Promise<void> }
const maxFile = 16 * 1024 * 1024
const segment = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/

function reference({ sessionId, messageId }: Snapshot) {
  if (!/^ses_[\w-]{1,128}$/.test(sessionId) || !/^msg_[\w-]{1,128}$/.test(messageId)) throw Error("Invalid snapshot ID")
  return `refs/snapshots/${sessionId}/${messageId}`
}

export function validPath(path: string) {
  return path.length <= 512 && path.split("/").every(name => segment.test(name))
}

function validate(path: string) {
  if (!validPath(path)) throw Error("Invalid artifact path")
}

function git(args: string[], input?: Buffer | string) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile("git", args, { cwd: repo, encoding: "buffer", maxBuffer: maxFile },
      (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin!.on("error", reject).end(input)
  })
}

async function publish(snapshot: Snapshot, workspace: string, entry?: string) {
  const ref = reference(snapshot)
  if (entry) validate(entry)
  else if (!(await readdir(workspace)).length) return
  await mkdir(repo, { recursive: true, mode: 0o700 })
  await git(["init", "-q", "--bare", "--object-format=sha256", "--ref-format=reftable"])
  if ((await git(["for-each-ref", "--format=%(refname)", ref])).length) return

  let count = 0
  let bytes = 0
  let found = !entry
  async function tree(prefix: string): Promise<string> {
    const directory = join(workspace, prefix)
    if (!(await lstat(directory)).isDirectory()) throw Error("Expected artifact directory")
    const entries = []
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = prefix + item.name
      validate(path)
      if (++count > 512) throw Error("Too many artifacts")
      if (item.isDirectory()) {
        entries.push(`040000 tree ${await tree(path + "/")}\t${item.name}\n`)
        continue
      }
      if (!item.isFile()) throw Error("Expected regular artifact file")
      const file = await open(join(workspace, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = await file.stat()
        if (!info.isFile() || info.nlink !== 1 || info.size > maxFile || (bytes += info.size) > 64 * 1024 * 1024) {
          throw Error("Linked or oversized artifact")
        }
        const blob = await git(["hash-object", "-w", "--stdin"], await file.readFile())
        entries.push(`100644 blob ${blob.toString().trim()}\t${item.name}\n`)
        if (path === entry) found = true
      } finally {
        await file.close()
      }
    }
    return (await git(["mktree"], entries.join(""))).toString().trim()
  }
  const id = await tree("")
  if (!found) throw Error("Missing artifact entry point")
  await git(["update-ref", ref, id, "0".repeat(64)])
}

export function createSnapshot(snapshot: Snapshot, workspace: string, entry?: string) {
  const write = (host.voxpaneWrites ?? Promise.resolve()).then(() => publish(snapshot, workspace, entry))
  host.voxpaneWrites = write.catch(() => {})
  return write
}

export async function manifest(snapshot: Snapshot) {
  const listing = await git(["ls-tree", "-r", reference(snapshot)])
  return listing.toString().trimEnd().split("\n").map(line => {
    const [mode, type, oid, path] = line.split(/\s+/)
    if (mode !== "100644" || type !== "blob") throw Error("Invalid artifact tree")
    return { path, oid }
  })
}

export async function resource(snapshot: Snapshot & { path: string }) {
  validate(snapshot.path)
  const data = await git(["cat-file", "blob", `${reference(snapshot)}:${snapshot.path}`])
  return { data: data.toString("base64") }
}
