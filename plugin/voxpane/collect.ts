import { mkdir, readdir, rmdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import { manifest, root } from "./artifacts.ts"

// Run during maintenance. Retain every published answer, including sessions
// no longer listed by OpenCode. Only orphaned objects and temporary files go.
export async function collect(remove = false) {
  const lock = join(root, "collecting")
  await mkdir(lock)
  try {
    if ((await readdir(root)).some(name => name.startsWith("writer-"))) throw Error("Artifact writer present")
    const live = new Set<string>()
    const unused: string[] = []
    const temporary = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
    const snapshots = join(root, "snapshots")
    for (const session of await readdir(snapshots, { withFileTypes: true })) {
      if (!session.isDirectory()) throw Error("Unexpected snapshot layout")
      const dir = join(snapshots, session.name)
      for (const item of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, item.name)
        if (!item.isFile()) throw Error("Unexpected snapshot entry")
        if (temporary.test(item.name)) { unused.push(path); continue }
        if (item.name === "latest.json") continue
        const snapshot = await manifest(path)
        if (!snapshot) throw Error("Missing manifest")
        for (const file of Object.values(snapshot.files)) {
          if (!/^[a-f0-9]{64}$/.test(file.hash)) throw Error("Invalid manifest hash")
          live.add(file.hash)
        }
      }
    }
    const objects = join(root, "objects")
    for (const shard of await readdir(objects, { withFileTypes: true })) {
      const dir = join(objects, shard.name)
      if (shard.isFile() && temporary.test(shard.name)) unused.push(dir)
      if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue
      for (const file of await readdir(dir, { withFileTypes: true })) {
        if (file.isFile() && /^[a-f0-9]{64}$/.test(file.name) && !live.has(file.name))
          unused.push(join(dir, file.name))
      }
    }
    if (remove) for (const path of unused) await unlink(path)
    return { referenced: live.size, orphaned: unused.length, removed: remove ? unused.length : 0 }
  } finally { await rmdir(lock) }
}

if (import.meta.main) console.log(await collect(process.argv[2] === "--delete"))
