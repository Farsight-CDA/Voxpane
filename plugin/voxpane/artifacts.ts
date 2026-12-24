import { randomUUID } from "node:crypto"
import { constants, type BigIntStats } from "node:fs"
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, unlink, writeFile, type FileHandle } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export interface Snapshot { sessionId: string; messageId: string }
export interface Artifact extends Snapshot { path: string }
interface Entry { hash: string; size: number; stamp: string }
interface Manifest { version: 1; files: Record<string, Entry> }

const xdg = process.env.XDG_DATA_HOME || join(homedir(), ".local/share")
const base = process.env.XDG_DATA_HOME || (process.platform === "win32" ? process.env.LOCALAPPDATA || xdg :
  process.platform === "darwin" ? join(homedir(), "Library/Application Support") : xdg)
export const root = join(base, "voxpane", "artifacts")
const objects = join(root, "objects")
const host = globalThis as typeof globalThis & { voxpaneSessions?: Map<string, Promise<void>> }
const sessions = host.voxpaneSessions ??= new Map()
const MiB = 1024 * 1024
const budget = 512 * MiB
const attachmentLimit = 64 * MiB
const inlineLimit = 16 * MiB
export const recordingName = "question.wav"
const segment = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/
const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

function directory({ sessionId, messageId }: Snapshot) {
  if (!/^ses_[\w-]{1,128}$/.test(sessionId) || !/^msg_[\w-]{1,128}$/.test(messageId)) throw Error("Invalid snapshot ID")
  return join(root, "snapshots", sessionId)
}

export function validPath(path: string) {
  return path.length <= 512 && path.split("/").every(name => segment.test(name))
}

function validate(path: string) {
  if (!validPath(path)) throw Error("Invalid artifact path")
}

function missing(e: unknown) {
  return (e as NodeJS.ErrnoException).code === "ENOENT"
}

async function exists(path: string) {
  try { await lstat(path); return true }
  catch (e) { if (missing(e)) return false; throw e }
}

function objectPath(hash: string) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw Error("Invalid object ID")
  return join(objects, hash.slice(0, 2), hash)
}

export async function manifest(path: string): Promise<Manifest | undefined> {
  let text
  try { text = await readFile(path, "utf8") }
  catch (e) { if (missing(e)) return; throw e }
  const parsed = JSON.parse(text)
  if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files))
    throw Error("Unsupported artifact manifest")
  return parsed
}

async function syncDirectory(path: string) {
  if (process.platform === "win32") return
  const fd = await open(path, "r")
  try { await fd.sync() } finally { await fd.close() }
}

// Only link private, fully written temporary files. Unlike rename, link cannot
// replace an object or manifest published concurrently by another process.
async function publishTemp(temp: string, dest: string) {
  try { await link(temp, dest) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false
    throw e
  }
  return true
}

function stamp(s: BigIntStats) {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":")
}

async function archive(file: FileHandle, info: BigIntStats, previous: Entry | undefined, buffer: Buffer): Promise<Entry> {
  const size = Number(info.size)
  const key = stamp(info)
  // Windows timestamps may not reflect an open writer. On coarse filesystems
  // prefer a cache miss to accidentally reusing a previous file's contents.
  if (process.platform !== "win32" && info.ino && info.ctimeNs % 1_000_000n !== 0n &&
      previous?.stamp === key && previous.size === size) {
    const stored = await lstat(objectPath(previous.hash)).catch(e => { if (!missing(e)) throw e })
    if (stored?.isFile() && stored.size === size) return previous
  }

  return store(size, key, async output => {
    const hash = new Bun.CryptoHasher("sha256")
    let remaining = size
    while (remaining) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(remaining, buffer.length), null)
      if (!bytesRead) throw Error("Artifact truncated during publication")
      hash.update(buffer.subarray(0, bytesRead))
      for (let offset = 0; offset < bytesRead;) {
        const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, null)
        if (!bytesWritten) throw Error("Could not write artifact")
        offset += bytesWritten
      }
      remaining -= bytesRead
    }
    return hash.digest("hex")
  })
}

async function store(size: number, key: string, write: (file: FileHandle) => Promise<string>): Promise<Entry> {
  const temp = join(objects, randomUUID())
  const output = await open(temp, "wx", 0o600)
  try {
    const id = await write(output)
    const dest = objectPath(id)
    if (!await exists(dest)) {
      await output.sync()
      const shard = join(objects, id.slice(0, 2))
      if (await mkdir(shard, { recursive: true, mode: 0o700 })) await syncDirectory(objects)
      await publishTemp(temp, dest)
      await syncDirectory(shard)
    }
    const stored = await lstat(dest)
    if (!stored.isFile() || stored.size !== size) throw Error("Damaged artifact")
    return { hash: id, size, stamp: key }
  } finally {
    await output.close()
    await unlink(temp)
  }
}

async function prepare(dir: string) {
  if (await mkdir(objects, { recursive: true, mode: 0o700 })) await syncDirectory(root)
  if (await mkdir(dir, { recursive: true, mode: 0o700 })) {
    await syncDirectory(join(root, "snapshots"))
    await syncDirectory(root)
  }
}

async function publish(snapshot: Snapshot, workspace: string) {
  const dir = directory(snapshot)
  const dest = join(dir, snapshot.messageId + ".json")
  if (await exists(dest)) return
  const latest = join(dir, "latest.json")
  const previous = await manifest(latest)
  const files: Record<string, Entry> = Object.create(null)
  const buffer = Buffer.allocUnsafe(MiB)
  let count = 0
  let bytes = 0
  async function tree(prefix: string) {
    const folder = join(workspace, prefix)
    if (!(await lstat(folder)).isDirectory()) throw Error("Expected artifact directory")
    const items = await readdir(folder, { withFileTypes: true })
    if (!prefix && items.length) await prepare(dir)
    for (const item of items) {
      const path = prefix + item.name
      validate(path)
      if (++count > 512) throw Error("Too many artifacts")
      if (item.isDirectory()) { await tree(path + "/"); continue }
      if (!item.isFile()) throw Error("Expected regular artifact file")
      const source = join(workspace, path)
      const file = await open(source, flags)
      try {
        const info = await file.stat({ bigint: true })
        if (!info.isFile() || info.nlink !== 1n) throw Error("Linked artifact")
        if ((bytes += Number(info.size)) > budget) throw Error(`Snapshot exceeds ${budget / MiB} MiB`)
        const old = previous && Object.hasOwn(previous.files, path) ? previous.files[path] : undefined
        // Best effort: the model can still edit the workspace during traversal.
        files[path] = await archive(file, info, old, buffer)
      } finally { await file.close() }
    }
  }
  await tree("")
  if (count) await publishManifest(dir, dest, files, latest)
}

async function publishManifest(dir: string, dest: string, files: Manifest["files"], latest?: string) {
  const temp = join(dir, randomUUID())
  const output = await open(temp, "wx", 0o600)
  try {
    try {
      await output.writeFile(JSON.stringify({ version: 1, files }))
      await output.sync()
    } finally { await output.close() }
    if (await publishTemp(temp, dest)) {
      // latest is a cache only. Never edit its contents in place.
      if (latest) await rename(temp, latest)
      await syncDirectory(dir)
    }
  } finally {
    await unlink(temp).catch(e => { if (!missing(e)) throw e })
  }
}

// Shared across plugin locations. A failed operation must not block the next turn.
async function writeSession<T>(sessionId: string, run: () => Promise<T>) {
  const write = (sessions.get(sessionId) ?? Promise.resolve()).then(async () => {
    // Announce writers before checking the collector's marker and vice versa.
    await mkdir(root, { recursive: true, mode: 0o700 })
    const marker = join(root, `writer-${randomUUID()}`)
    await mkdir(marker)
    try {
      if (await exists(join(root, "collecting"))) throw Error("Artifact maintenance in progress")
      return await run()
    } finally { await rmdir(marker) }
  })
  const tail = write.then(() => {}, () => {})
  sessions.set(sessionId, tail)
  try { return await write }
  finally { if (sessions.get(sessionId) === tail) sessions.delete(sessionId) }
}

export function createSnapshot(snapshot: Snapshot, workspace: string) {
  return writeSession(snapshot.sessionId, () => publish(snapshot, workspace))
}

export interface Upload { name: string; data: string }

function decode(data: string, limit: number) {
  if (data.length > 4 * Math.ceil(limit / 3)) throw Error("Upload too large")
  const bytes = Buffer.from(data, "base64")
  if (bytes.length > limit || bytes.toString("base64") !== data) throw Error("Invalid upload")
  return bytes
}

// Link only the completed, private staging file. The archived object is a
// separate copy, so editing the workspace can never alter an earlier input.
async function install(temp: string, folder: string, name: string) {
  const clean = name.replace(/^.*[\\/]/s, "").replace(/[^a-zA-Z0-9_.-]/g, "_")
    .replace(/^[.-]+|[.]+$/g, "").slice(0, 110) || "file"
  const dot = clean.lastIndexOf(".")
  const stem = dot > 0 ? clean.slice(0, dot) : clean
  const ext = clean.slice(stem.length)
  for (let i = 1; i <= 512; i++) {
    const file = stem + (i === 1 ? "" : `-${i}`) + ext
    try { await link(temp, join(folder, file)) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue
      throw e
    }
    await unlink(temp)
    return `attachments/${file}`
  }
  throw Error("Too many attachments with the same name")
}

// Input manifests contain just this message's originals. They must never
// replace latest.json, the incremental cache for whole-workspace snapshots.
// A repeated delivery keeps the files of the first one.
export async function receive<T>(snapshot: Snapshot, workspace: string, wav: string, uploads: Upload[],
  accept: (attachments: { path: string; hash: string; size: number }[]) => Promise<T>) {
  const dir = directory(snapshot)
  if (uploads.length > 16) throw Error("Too many attachments")
  const recording = decode(wav, budget)
  const stage = uploads.length ? await mkdtemp(join(workspace, "..", "voxpane-")) : undefined
  try {
    let remaining = attachmentLimit
    const pending: { name: string; temp: string; bytes: Buffer }[] = []
    if (stage) for (const [index, input] of uploads.entries()) {
      const bytes = decode(input.data, remaining)
      remaining -= bytes.length
      const temp = join(stage, String(index))
      await writeFile(temp, bytes, { flag: "wx", mode: 0o600 })
      pending.push({ name: input.name, temp, bytes })
    }
    return await writeSession(snapshot.sessionId, async () => {
      await prepare(dir)
      const dest = join(dir, snapshot.messageId + ".json")
      const previous = await manifest(dest)
      if (previous) {
        return accept(Object.entries(previous.files).filter(([path]) => path !== recordingName)
          .map(([path, { hash, size }]) => ({ path, hash, size })))
      }
      const folder = join(workspace, "attachments")
      if (stage) {
        if (!(await lstat(workspace)).isDirectory()) throw Error("Expected workspace directory")
        await mkdir(folder, { recursive: true, mode: 0o700 })
        if (!(await lstat(folder)).isDirectory()) throw Error("Expected attachments directory")
      }
      const files: Manifest["files"] = Object.create(null)
      const attachments = []
      const original = (bytes: Buffer) => store(bytes.length, "", async output => {
        await output.writeFile(bytes)
        return new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
      })
      files[recordingName] = await original(recording)
      for (const { name, temp, bytes } of pending) {
        const entry = await original(bytes)
        const path = await install(temp, folder, name)
        files[path] = entry
        attachments.push({ path, hash: entry.hash, size: entry.size })
      }
      await publishManifest(dir, dest, files)
      return accept(attachments)
    })
  } finally { if (stage) await rm(stage, { recursive: true, force: true }) }
}

async function lookup(input: Artifact) {
  const { messageId, path } = input
  validate(path)
  const dir = directory(input)
  const snapshot = await manifest(join(dir, messageId + ".json"))
  if (!snapshot) throw Error("Snapshot not found")
  if (!Object.hasOwn(snapshot.files, path)) throw Error("File not in snapshot")
  const { size, hash } = snapshot.files[path]
  if (!Number.isSafeInteger(size) || size < 0 || size > budget) throw Error("Invalid artifact size")
  return { size, hash }
}

export async function download(input: Artifact) {
  const entry = await lookup(input)
  const info = await lstat(objectPath(entry.hash))
  if (!info.isFile() || info.size !== entry.size) throw Error("Damaged artifact")
  return { directory: objects, ...entry }
}

export async function resource(input: Artifact) {
  const { size, hash } = await lookup(input)
  if (size > inlineLimit) throw Error("Resource exceeds 16 MiB. Use a download link.")
  return { data: (await read(hash, size)).toString("base64") }
}

export async function recording(snapshot: Snapshot) {
  const { size, hash } = await lookup({ ...snapshot, path: recordingName })
  return read(hash, size)
}

async function read(hash: string, size: number) {
  const file = await open(objectPath(hash), flags)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size !== size) throw Error("Damaged artifact")
    const data = Buffer.allocUnsafe(size)
    for (let n = 0; n < data.length;) {
      const { bytesRead } = await file.read(data, n, data.length - n, n)
      if (!bytesRead) throw Error("Truncated artifact")
      n += bytesRead
    }
    return data
  } finally { await file.close() }
}
