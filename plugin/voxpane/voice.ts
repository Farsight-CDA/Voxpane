import type { Plugin } from "@opencode/plugin"
import { lstat, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { createSnapshot } from "./artifacts.ts"
import { artifactSource } from "./response.ts"

const marker = "[Voxpane]"
export const maxCardBytes = 128 * 1024
const htmlSupport = "Prefer Tailwind CSS v4 utilities for styling. Inline CSS, SVG and HTTP(S) links supported. No scripts."
export const cardDesign = `${htmlSupport} Max ${maxCardBytes / 1024} KiB.`

const instructions = `Reply normally unless the current user message is exactly ${marker} with audio.
Response = Actions* View? (nonempty, max ${maxCardBytes / 1024} KiB).

Actions:
<rename title="..."/> — Once on first answer, later only to rename.
<resume sessionId="ses_..."/> — Reopen session. Repeatable.

View:
HTML — Inline fragment.
<view width="45%">HTML</view>
<view src="index.html"/>

width: Optional on either view tag, 1–80%.
src: Relative to the working directory. All files there are published together. Use relative resources and simple ASCII filenames.
HTML: ${htmlSupport}`

const scratch = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "opencode/scratch")

function isVoice(session: Awaited<ReturnType<Plugin.Context["session"]["get"]>>) {
  const metadata = session.metadata?.voxpane
  return !session.parentID && !session.fork && session.projectID.startsWith("scratch-")
    && typeof metadata === "object" && metadata !== null && "voiceSessionID" in metadata && metadata.voiceSessionID === session.id
}

export async function registerVoice(ctx: Plugin.Context) {
  if (!ctx.location.project.id.startsWith("scratch-")) return
  const voice = async (sessionID: string) => isVoice(await ctx.session.get({ sessionID }))

  await ctx.tool.transform(editor => {
    editor.add({
      name: "voice_history",
      description: "List earlier Voxpane voice conversations with their session IDs, titles and last update times.",
      input: { type: "object", properties: {}, additionalProperties: false },
      options: { codemode: false },
      execute: async (_, { signal, sessionID }) => {
        if (!await voice(sessionID)) throw new Error("Voice history requires a Voxpane session.")
        return { content: JSON.stringify(await voiceHistory(ctx, signal)) }
      },
    })
  })

  await ctx.session.hook("context", async event => {
    if (!await voice(event.sessionID)) delete event.tools.voice_history
  })

  await ctx.session.hook("prompt", async event => {
    const { sessionID, prompt } = event
    if (!await voice(sessionID)) return
    const recording = prompt.files?.length === 1 && prompt.files[0].name === "question.wav"
    event.metadata = { ...event.metadata, voxpane: recording && prompt.text === marker }
  })

  await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
    if (!await voice(sessionID)) return
    const messages = await ctx.session.context({ sessionID })
    // Compaction can remove the prompt. The file view itself requests publication in a Voxpane session.
    const last = messages.findLast(message => message.type === "assistant" || message.type === "user" || message.type === "idle")
    if (last?.type !== "assistant") return
    const text = last.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim()
    if (Buffer.byteLength(text) > maxCardBytes || text.includes("\0")) return
    const source = artifactSource(text)
    if (source) {
      await createSnapshot({ sessionId: sessionID, messageId: last.id }, ctx.location.directory, source)
    }
  })

  // Check the delivered turn, not a queued prompt or the session's origin.
  await ctx.permission.hook("evaluate", async event => {
    if (event.effect !== "ask" && event.action !== "question") return
    if (!await voice(event.sessionID)) return
    const messages = await ctx.session.context({ sessionID: event.sessionID })
    const current = messages.findLast(message => message.type === "user" || message.type === "idle")
    if (current?.type !== "user" || current.metadata?.voxpane !== true) return
    event.effect = "deny"
    event.message = event.action === "question"
      ? "Ask for clarification in the popup answer."
      : "Approval is unavailable during voice requests."
  })
}

export async function voiceHistory(ctx: Plugin.Context, signal: AbortSignal) {
  const sessions: { id: string, title: string, updated: string }[] = []
  let cursor: string | undefined
  do {
    const page = await ctx.session.list(cursor ? { cursor } : { parentID: null, order: "desc" }, { signal })
    for (const item of page.data) {
      if (!isVoice(item) || !item.title || !item.time.idle || (item.time.busy ?? 0) > item.time.idle) continue
      sessions.push({ id: item.id, title: item.title, updated: new Date(item.time.updated).toISOString() })
    }
    cursor = page.cursor.next ?? undefined
  } while (cursor)
  return { sessions }
}

const modelPattern = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/

export async function listModels(ctx: Plugin.Context, signal: AbortSignal, location: { directory: string } = ctx.location) {
  const { data } = await ctx.model.list({ location, types: ["chat"] }, { signal })
  return data.filter(m => m.enabled && m.status !== "deprecated" && (!m.type || m.type === "chat")
      && m.capabilities.tools && m.capabilities.input.includes("audio") && m.capabilities.output.includes("text"))
    .map(m => ({ id: `${m.providerID}/${m.id}`, name: m.name, variants: m.variants.map(v => v.id) }))
}

export async function createSession(ctx: Plugin.Context, signal: AbortSignal, location: { directory: string }, model: string) {
  const { session } = ctx
  const selected = modelPattern.exec(model)
  if (!selected) throw new Error("Invalid model selection.")
  const [, providerID, id, variant] = selected
  const { directory } = location
  const name = basename(directory)
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(name) || directory !== join(scratch, name)
      || !(await lstat(directory)).isDirectory() || (await readdir(directory)).length) {
    throw new Error("Expected an empty OpenCode scratch directory.")
  }
  const available = (await listModels(ctx, signal, location)).find(m => m.id === `${providerID}/${id}`)
  if (!available || (variant && !available.variants.includes(variant))) throw new Error("Unavailable audio model or variant.")
  const sessionID = `ses_${crypto.randomUUID()}`
  signal.throwIfAborted()
  await session.create({
    id: sessionID,
    // OpenCode's automatic title sees only the marker.
    title: "Voxpane voice question",
    location,
    metadata: { voxpane: { voiceSessionID: sessionID } },
    model: { providerID, id, variant },
  }, { signal })
  await session.instructions.entry.put({ sessionID, key: "voxpane", value: instructions }, { signal })
  return { sessionId: sessionID }
}
