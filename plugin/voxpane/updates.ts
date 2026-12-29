import type { OpenCodeClient } from "@opencode/client"
import { sha256 } from "./artifacts.ts"
import type { UpdateRequest, UpdateRequests } from "./rpc.ts"
import { readUpdate, serviceClient, withElapsed } from "./voice.ts"

// Proxies often close a silent request after a minute.
const hold = 50_000
// Some changes have no event, for example when the files of an answer are archived.
// Reading again on this machine costs the client nothing.
const recheck = 2_000
// Events come in bursts. Answer once with all of them.
const burst = 150
const types = [
  "session.renamed", "session.model.selected", "session.status", "session.idle", "session.step.streamed", "session.deleted",
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "experimental.job.updated", "form.created", "form.replied", "form.cancelled",
] as const

type Update = Awaited<ReturnType<typeof readUpdate>>
type Failure = { error: string, deleted?: true }

async function read(client: OpenCodeClient, { id, after }: UpdateRequest, signal: AbortSignal): Promise<Update | Failure> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    try {
      return await readUpdate(client, id, after, signal)
    } catch (error) {
      signal.throwIfAborted()
      const { _tag, message } = error as { _tag?: string, message?: string }
      if (_tag === "SessionNotFoundError") return { error: message || "Session not found.", deleted: true }
      if (attempt === 3) return { error: message || "Session unavailable." }
      await Bun.sleep(100 * attempt)
    }
  }
}

// Bound concurrent history scans while preserving request order.
async function readAll(client: OpenCodeClient, requests: readonly UpdateRequest[], signal: AbortSignal) {
  const results = []
  for (let i = 0; i < requests.length; i += 4) {
    results.push(...await Promise.all(requests.slice(i, i + 4).map(async request => {
      const update = await read(client, request, signal)
      // Answers follow from the checkpoint. The jobs behind "busy" are of no interest to clients.
      const { answers, after, owners = [], ...status } = update as Partial<Update> & Failure
      const state = sha256(Buffer.from(JSON.stringify(status))).slice(0, 10)
      const fresh = state !== request.state || (after !== undefined && after !== request.after)
      return { request, update, state, owners, fresh }
    })))
  }
  return results
}

function sessionOf(data: { sessionID?: string, info?: { sessionID?: string }, form?: { sessionID?: string } }) {
  return data.sessionID ?? data.info?.sessionID ?? data.form?.sessionID
}

/** Collects the sessions that change from now on. */
async function observe(client: OpenCodeClient, signal: AbortSignal) {
  const changed = new Set<string>()
  let failure: { error: unknown } | undefined
  let wake = () => {}
  const events = client.event.subscribe({ types: [...types], signal })[Symbol.asyncIterator]()
  // The first event confirms the subscription.
  await events.next()
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await events.next()
        if (done) throw Error("OpenCode events ended.")
        const id = sessionOf((value as { data: object }).data)
        if (id) changed.add(id)
        wake()
      }
    } catch (error) {
      failure = { error }
      wake()
    }
  })()
  return {
    changed,
    async until(ready: () => boolean, ms: number) {
      const end = Date.now() + ms
      while (!failure && !ready() && Date.now() < end) {
        const { promise, resolve } = Promise.withResolvers<void>()
        wake = resolve
        const timer = setTimeout(resolve, end - Date.now())
        await promise
        clearTimeout(timer)
      }
      signal.throwIfAborted()
      if (failure) throw failure.error
    },
  }
}

/** Reads conversations, or waits until one of them has something new. */
export async function voiceUpdate({ sessions, wait }: UpdateRequests, signal: AbortSignal, limit = hold) {
  const client = await serviceClient()
  if (!wait) {
    const results = await readAll(client, sessions, signal)
    return { sessions: results.map(({ request, update, state }) => ({ id: request.id, state, ...withElapsed(update) })) }
  }
  const deadline = Date.now() + limit
  const stop = new AbortController()
  signal = AbortSignal.any([signal, stop.signal])
  try {
    const { changed, until } = await observe(client, signal)
    const working = new Set<string>()
    // A conversation also changes with the jobs of its subagents.
    const tracked = new Map(sessions.map(s => [s.id, [s.id]]))
    const affected = ({ id }: UpdateRequest) => tracked.get(id)!.some(id => changed.has(id))
    let due: readonly UpdateRequest[] = sessions
    for (;;) {
      for (const { id } of due) for (const one of tracked.get(id)!) changed.delete(one)
      const results = await readAll(client, due, signal)
      for (const { request: { id }, update, owners } of results) {
        tracked.set(id, [id, ...owners])
        if ("error" in update ? !update.deleted : update.busy) working.add(id)
        else working.delete(id)
      }
      const fresh = results.filter(r => r.fresh)
      const left = deadline - Date.now()
      if (fresh.length || left <= 0) {
        return { sessions: fresh.map(({ request, update, state }) => {
          const { owners, ...rest } = update as Partial<Update>
          return { id: request.id, state, ...withElapsed(rest) }
        }) }
      }
      await until(() => sessions.some(affected), Math.min(left, working.size ? recheck : left))
      if (sessions.some(affected)) await Bun.sleep(burst)
      due = sessions.filter(s => affected(s) || working.has(s.id))
    }
  } finally { stop.abort() }
}
