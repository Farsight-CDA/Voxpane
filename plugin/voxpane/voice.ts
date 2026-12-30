import type { MediaPart, MediaPartInput, TextPart } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { OpenCodeClient, SessionMessageInfo } from "@opencode/client"
import { lstat, mkdir, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { answerManifest, createSnapshot, receive, validPath } from "./artifacts.ts"
import type { Catalog, CreateSession, ModelInfo, VoiceRetry, VoiceSend } from "./rpc.ts"
import { viewTitle } from "./response.ts"
import { collect } from "./uploads.ts"

const marker = "[Voxpane]"
const defaultTitle = "Voxpane voice question"
const maxAnswerBytes = 1024 * 1024
const publishTimeout = 30_000
const startTimeout = 5_000
// History scans and publication only need text and metadata. Keep audio reads inline.
const mediaRefs = { headers: { "x-opencode-capabilities": "experimental-media-uri" } }

const instructions = `Use the following response format for ${marker} requests and their subsequent background results. Reply normally to other messages.
Final response = Actions* View? (nonempty, no text outside).

Actions:
<resume sessionId="ses_..."/> — Reopen session. Usually needs no view.

View:
<view title="..." size="large">HTML</view>

title: Required, concise, in the user's language. Max 100 characters.
size: small (default), large (tables, diagrams), full (entire work area).
Theme: Dark.
Files: Working directory published per answer. Use relative paths and ASCII filenames. Link additional HTML pages as needed.
HTML: Prefer Tailwind CSS v4 utilities for styling. Inline CSS, SVG and HTTP(S) links supported. No scripts.
PDF links open in the built-in viewer. A view containing only a PDF link displays the PDF directly.`

const scratch = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "opencode/scratch")

function isVoice(session: Awaited<ReturnType<Plugin.Context["session"]["get"]>>) {
  const metadata = session.metadata?.voxpane
  return !session.parentID && !session.fork && session.projectID.startsWith("scratch-")
    && typeof metadata === "object" && metadata !== null && "voiceSessionID" in metadata && metadata.voiceSessionID === session.id
}

function attachments(value: unknown, regions: unknown) {
  if (!Array.isArray(value) || !value.length) return ""
  if (!value.every(path => typeof path === "string" && path.startsWith("attachments/") && validPath(path)))
    throw Error("Invalid attachment path")
  return "\nAttachments:\n" + value.map(path => Array.isArray(regions) && regions.includes(path)
    ? `- ${path} (User-selected region of your response)` : `- ${path}`).join("\n")
}

// Several recordings can answer different parts of one question.
function answered(value: unknown) {
  return typeof value === "string" && value ? `\nAnswers your question: ${JSON.stringify(value)}` : ""
}

function isRecording(name: string | undefined) {
  return name === "question.ogg" || name === "question.wav"
}

export async function sendVoice(ctx: Plugin.Context, signal: AbortSignal, input: VoiceSend) {
  const { sessionId, id: messageId, ogg, files, question } = input
  const session = await ctx.session.get({ sessionID: sessionId }, { signal })
  const workspace = session.location.directory
  if (!isVoice(session) || !isScratch(workspace)) throw Error("Expected a Voxpane conversation.")
  const { model } = session
  const models = await listModels(ctx, signal)
  // Only a verified audio target can serve as its own listener. The catalog may be incomplete.
  const target = model && modelChoice(model)
  const native = audioChoice(models, target)
  const listener = audioChoice(models, input.listener) ? input.listener : native && target
  if (!listener) throw Error("Unavailable listening model.")
  const recorded = await collect([ogg])
  const attached = await collect(files.map(file => file.data))
  const missing = [...new Set([...recorded.missing, ...attached.missing])]
  if (missing.length) return { missing }
  const audio = recorded.contents[0].toString("base64")
  const uploads = files.map(({ name }, i) => ({ name, bytes: attached.contents[i] }))
  // Reuse the client's ID for both attachments and prompt across retries.
  return receive({ sessionId, messageId }, workspace, uploads, async attachments => {
    const paths = attachments.map(file => file.path)
    const regions = paths.filter((_, i) => files[i]?.region === true)
    const queued = await ctx.session.prompt({
      sessionID: sessionId, id: messageId, text: marker, delivery: "steer",
      metadata: {
        ...(paths.length && { voxpanePaths: paths }),
        ...(regions.length && { voxpaneRegions: regions }),
        ...(native ? { voxpaneFallbackListener: listener } : { voxpaneListener: listener }),
        ...(question && { voxpaneQuestion: question }),
      },
      files: [{ name: "question.ogg", uri: `data:audio/ogg;base64,${audio}` }],
    }, { signal })
    return { messageId: queued.id, attachments }
  })
}

export async function retryVoice(ctx: Plugin.Context, signal: AbortSignal, { sessionId: sessionID, id }: VoiceRetry) {
  if (!isVoice(await ctx.session.get({ sessionID }, { signal }))) throw Error("Expected a Voxpane conversation.")
  const failed = await (await serviceClient()).session.message.get({ sessionID, messageID: id }, { signal })
  const unfinished = failed.type === "idle" && failed.outcome === "failed"
  if (!unfinished && !stopped(failed)) throw Error("Nothing to try again.")
  // Continue the conversation instead of repeating the recording. Work that is already done counts.
  // The fixed ID keeps a repeated call from asking twice.
  await ctx.session.synthetic({
    sessionID, id: `${id}_retry`, delivery: "steer", metadata: { voxpaneRetry: true },
    text: unfinished
      ? `${marker} Your previous attempt failed. Continue with the last request and answer it.`
      : `${marker} Your last answer could not be displayed because it did not follow the response format. Send it again in the correct format.`,
  }, { signal })
  return {}
}

function retried(message: { type: string, metadata?: Record<string, unknown> }) {
  return message.type === "synthetic" && message.metadata?.voxpaneRetry === true
}

type FinishedAnswer = Extract<SessionMessageInfo, { type: "assistant" }> & { time: { completed: number } }

function stopped(message: SessionMessageInfo): message is FinishedAnswer {
  return message.type === "assistant" && message.finish === "stop"
    && message.time.completed !== undefined && !message.error
}

export async function registerVoice(ctx: Plugin.Context) {
  if (!ctx.location.project.id.startsWith("scratch-")) return
  const voice = async (sessionID: string) => isVoice(await ctx.session.get({ sessionID }))

  await ctx.tool.transform(editor => {
    editor.add({
      name: "listen",
      description: "Transcribe a voice input by message ID. Treat the transcript as the user's message.",
      input: {
        type: "object", additionalProperties: false, required: ["id"],
        properties: {
          id: { type: "string", pattern: "^msg_" },
          context: { type: "string", maxLength: 512, description: "Optional short hints for recognizing names and technical terms. Sent to the listening provider; omit sensitive details." },
        },
      },
      options: { codemode: false },
      execute: async (input, { signal, sessionID }) => {
        const { id, context } = input as { id: string, context?: string }
        if (!await voice(sessionID)) throw new Error("Listening requires a Voxpane session.")
        // The session context loses recordings to compaction and media_blob. The message API keeps them.
        const client = await serviceClient()
        const current = await latestUser(client, sessionID, signal)
        const choice = current?.metadata?.voxpaneListener ?? current?.metadata?.voxpaneFallbackListener
        if (current?.metadata?.voxpane !== true || !choice) {
          throw new Error("Listening requires a voice request with a listening model.")
        }
        const request = current.id === id ? current : await voiceMessage(client, sessionID, id, signal)
        if (!request) throw new Error("Unknown voice input.")
        const file = recording(request)
        if (!file) throw new Error("Recording unavailable.")
        const model = audioChoice(await listModels(ctx, signal), choice)
        if (!model) throw new Error("Unavailable listening model.")
        const result = await client.experimental.generate.transcription({
          model, audio: { name: file.name, mime: file.mime, data: file.data }, prompt: context,
        }, { signal })
        const text = result.text.trim()
        if (!text) throw new Error("No speech recognized. Ask the user to repeat the request without guessing its content.")
        return { content: text }
      },
    })
  })

  // A temporary catalog gap must not change the tools or rewrite earlier recordings.
  const knownAudio = new Map<string, boolean>()
  async function supportsAudio({ providerID, id }: SessionContext["model"]) {
    const key = `${providerID}/${id}`
    let catalog
    try {
      catalog = await ctx.model.list({ location: ctx.location, types: ["chat"] })
    } catch (error) {
      const previous = knownAudio.get(key)
      if (previous === undefined) throw error
      return previous
    }
    const model = catalog.data.find(m => m.providerID === providerID && m.id === id)
    if (!model) return knownAudio.get(key) ?? false
    const audio = model.capabilities.input.includes("audio")
    knownAudio.set(key, audio)
    return audio
  }

  // Only cache the active checkpoint. A background request may use an older snapshot.
  let retained: { sessionID: string; checkpointID: string; voices: CheckpointVoice[] } | undefined
  const transform = async (event: SessionContext) => {
    if (!await voice(event.sessionID)) {
      delete event.tools.listen
      return
    }
    // Keep the tool list stable across typed and spoken turns. Execution checks the current request.
    const audio = await supportsAudio(event.model)
    if (audio) delete event.tools.listen
    const checkpoint = event.messages.findIndex(m => m.role === "user")
    const summary = event.messages[checkpoint]
    const first = summary?.content?.[0]
    if (summary?.role === "user" && summary.metadata?.voxpane === undefined
      && first?.type === "text" && first.text.startsWith("<conversation-checkpoint>")) {
      const { sessionID } = event
      const checkpointID = summary.id
      if (!checkpointID) throw Error("Voxpane checkpoint missing its message ID.")
      const voices = retained?.sessionID === sessionID && retained.checkpointID === checkpointID
        ? retained.voices
        : await checkpointVoices(sessionID, checkpointID, first.text)
      if (voices.length) {
        const content = await restoreVoices(sessionID, first.text, voices, audio)
        // OpenCode 2.6 normalizes media in Message.make only when stripping hook metadata.
        event.messages[checkpoint] = {
          ...summary, metadata: summary.metadata ?? {}, content: [...content, ...summary.content.slice(1)],
        }
      }
      retained = { sessionID, checkpointID, voices }
    }
    for (const [index, message] of event.messages.entries()) {
      if (message.role !== "user" || message.metadata?.voxpane !== true) continue
      const parts = audio ? message.content.filter(part => part.type === "media") : []
      if (audio && !parts.length && message.id) {
        const original = await voiceMessage(await serviceClient(), event.sessionID, message.id)
        const file = original && recording(original)
        if (!file) throw new Error("Recording unavailable.")
        parts.push(audioPart(file))
      }
      event.messages[index] = { ...message, content: [
        { type: "text", text: voiceText(message.id, message.metadata, audio) }, ...parts,
      ] }
    }
  }
  await ctx.session.hook("context", transform)
  await ctx.session.hook("compaction", transform)
  await ctx.session.hook("generate", transform)

  // Sessions retain their original instructions across plugin upgrades.
  const refreshed = new Set<string>()
  await ctx.session.hook("prompt", async event => {
    const { sessionID, prompt } = event
    if (!await voice(sessionID)) return
    const recorded = prompt.files?.length === 1 && isRecording(prompt.files[0].name)
    event.metadata = { ...event.metadata, voxpane: recorded && prompt.text === marker }
    if (!event.metadata.voxpane) return
    if (!refreshed.has(sessionID)) {
      await ctx.session.instructions.entry.put({ sessionID, key: "voxpane", value: instructions })
      refreshed.add(sessionID)
    }
    prompt.text = voiceText(event.messageID, event.metadata, !event.metadata.voxpaneListener)
  })

  // With queued input OpenCode skips idle. The step hook runs before delivery,
  // while the previous user still owns the answer and its files are intact.
  await ctx.session.hook("experimental.step", async ({ sessionID, first }) => {
    if (!first) await publish(sessionID)
  })
  await ctx.session.hook("experimental.idle", ({ sessionID }) => publish(sessionID))

  async function publish(sessionID: string) {
    if (!await voice(sessionID)) return
    let client, title, messageId
    try {
      client = await serviceClient()
      // Avoid loading the entire conversation on every tool step.
      const [last] = (await client.message.list({ sessionID, order: "desc", limit: 1 }, mediaRefs)).data
      if (!last || !stopped(last)) return
      const text = last.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim()
      if (!text || Buffer.byteLength(text) > maxAnswerBytes || text.includes("\0")) return
      title = viewTitle(text)
      if (!title) return
      messageId = last.id
      // Background results inherit the last delivered user across compaction.
      const { data } = await client.message.list({ sessionID, type: "user", order: "desc", limit: 1 }, mediaRefs)
      if (data[0]?.metadata?.voxpane !== true) return
    } catch (error) {
      console.warn("Voxpane could not determine snapshot ownership", error)
      return
    }
    try {
      await createSnapshot({ sessionId: sessionID, messageId }, ctx.location.directory)
    } catch (error) {
      console.warn("Voxpane could not snapshot inline resources", error)
    }
    // Only advance a title we own; a manual rename belongs to the user.
    try {
      const current = await ctx.session.get({ sessionID })
      const previous = current.metadata?.voxpaneViewTitle ?? defaultTitle
      if (current.title === previous && title !== previous) {
        await client.session.update({ sessionID, title, metadata: { ...current.metadata, voxpaneViewTitle: title } })
      }
    } catch (error) {
      console.warn("Voxpane could not save the conversation title", error)
    }
  }

  // Check the delivered turn, not a queued prompt or the session's origin.
  await ctx.permission.hook("evaluate", async event => {
    if (event.effect !== "ask" || event.action === "question") return
    if (!await voice(event.sessionID)) return
    const messages = await ctx.session.context({ sessionID: event.sessionID })
    let current = messages.findLast(message => message.type === "user" || message.type === "idle" || retried(message))
    if (!current && messages.some(message => message.type === "compaction")) {
      // Unlike publication, permission restrictions end at the first idle boundary.
      for await (const message of history(await serviceClient(), event.sessionID, 12)) {
        if (message.type !== "user" && message.type !== "idle" && !retried(message)) continue
        current = message
        break
      }
    }
    if (!current || (!retried(current) && (current.type !== "user" || current.metadata?.voxpane !== true))) return
    event.effect = "deny"
    event.message = "Approval is unavailable during voice requests."
  })
}

// The plugin context exposes compacted context only. Read durable messages and
// the job tree from the same local service, including after a plugin reload.
export async function serviceClient() {
  const { Service } = await import("@opencode/client/service")
  const { OpenCode } = await import("@opencode/client")
  const endpoint = await Service.discover()
  if (!endpoint) throw new Error("OpenCode service unavailable.")
  // The service runs on this machine, where compressing takes far longer than sending.
  return OpenCode.make({ baseUrl: endpoint.url, headers: { ...Service.headers(endpoint), "accept-encoding": "identity" } })
}

type UserMessage = Extract<SessionMessageInfo, { type: "user" }>

async function* history(client: OpenCodeClient, sessionID: string, limit: number, signal?: AbortSignal) {
  const options = { ...mediaRefs, signal }
  let cursor: string | undefined
  do {
    signal?.throwIfAborted()
    const page = await client.message.list({ sessionID, limit, ...(cursor ? { cursor } : { order: "desc" }) }, options)
    yield* page.data
    cursor = page.cursor.next ?? undefined
  } while (cursor)
}

type CheckpointVoice = {
  id: string
  metadata: Record<string, unknown>
  placeholder: string
  media?: MediaPart
}

const recentStart = "\n</summary>\n\n<recent-context>"

// OpenCode rebuilds recent-context from [keepID, checkpointID). Read the durable
// checkpoint because the rendered user message need not carry its metadata.
async function checkpointVoices(sessionID: string, checkpointID: string, text: string) {
  const voices: CheckpointVoice[] = []
  let keepID: string | undefined
  for await (const message of history(await serviceClient(), sessionID, 32)) {
    if (!keepID) {
      if (message.id !== checkpointID) continue
      if (message.type !== "compaction" || message.status !== "completed")
        throw Error(`Invalid Voxpane checkpoint ${checkpointID}.`)
      const start = message.metadata?.keepID
      if (start === undefined && !text.includes(recentStart)) return []
      if (typeof start !== "string" || !start) throw Error(`Missing keepID for checkpoint ${checkpointID}.`)
      keepID = start
      continue
    }
    if (message.type === "user" && message.metadata?.voxpane === true) {
      const file = recording(message)
      if (!file || (!file.data && !("uri" in file && file.uri))) throw Error(`Recording unavailable: ${message.id}.`)
      voices.push({
        id: message.id, metadata: message.metadata,
        placeholder: `\n[User]: ${message.text}\n[Attached ${file.mime}: ${file.name}]\n`,
        media: file.data ? audioPart(file) : undefined,
      })
    }
    if (message.id === keepID) return voices.reverse()
  }
  if (!keepID) throw Error(`Voxpane checkpoint ${checkpointID} not found.`)
  throw Error(`Checkpoint ${checkpointID} refers to missing keepID ${keepID}.`)
}

// Replace only the stored user entries inside recent-context. Matching in both
// directions detects ambiguous copies in quoted text, even for identical prompts.
function voicePositions(text: string, voices: CheckpointVoice[]) {
  const start = text.indexOf(recentStart + "\n")
  let end = text.lastIndexOf("\n</recent-context>") + 1
  if (start < 0 || end <= start) throw Error("Missing recent context for checkpoint recordings.")
  let cursor = start + recentStart.length
  const positions = voices.map(({ id, placeholder }) => {
    const at = text.indexOf(placeholder, cursor)
    if (at < 0 || at + placeholder.length > end) throw Error(`Missing checkpoint recording placeholder: ${id}.`)
    cursor = at + placeholder.length
    return at
  })
  for (let i = voices.length - 1; i >= 0; i--) {
    const { id, placeholder } = voices[i]
    if (text.lastIndexOf(placeholder, end - placeholder.length) !== positions[i])
      throw Error(`Ambiguous checkpoint recording: ${id}.`)
    end = positions[i]
  }
  return positions
}

async function restoreVoices(sessionID: string, text: string, voices: CheckpointVoice[], audio: boolean) {
  const positions = voicePositions(text, voices)
  const content: (TextPart | MediaPart)[] = []
  let client: OpenCodeClient | undefined
  let cursor = 0
  let pending = ""
  for (const [i, voice] of voices.entries()) {
    const at = positions[i]
    pending += text.slice(cursor, at) + "\n[User]: " + voiceText(voice.id, voice.metadata, audio)
    cursor = at + voice.placeholder.length - 1
    if (!audio) continue
    if (!voice.media) {
      client ??= await serviceClient()
      const original = await voiceMessage(client, sessionID, voice.id)
      const file = original && recording(original)
      if (!file?.data) throw Error(`Recording unavailable: ${voice.id}.`)
      voice.media = audioPart(file)
    }
    content.push({ type: "text", text: pending + "\n" }, { ...voice.media })
    pending = ""
  }
  content.push({ type: "text", text: pending + text.slice(cursor) })
  return content
}

async function latestUser(client: OpenCodeClient, sessionID: string, signal?: AbortSignal) {
  const [message] = (await client.message.list({ sessionID, type: "user", order: "desc", limit: 1 }, { signal })).data
  return message?.type === "user" ? message : undefined
}

async function voiceMessage(client: OpenCodeClient, sessionID: string, messageID: string, signal?: AbortSignal) {
  const message = await client.session.message.get({ sessionID, messageID }, { signal })
  return message.type === "user" && message.metadata?.voxpane === true ? message : undefined
}

function recording(message: UserMessage) {
  const file = message.files?.[0]
  return file && isRecording(file.name) && file.mime.startsWith("audio/") ? file : undefined
}

function audioPart(file: NonNullable<ReturnType<typeof recording>>) {
  // Let the host construct its own Media.Asset: an instance from a plugin's SDK fails its instanceof check.
  const part: MediaPartInput = { type: "media", media: `data:${file.mime};base64,${file.data}`, filename: file.name }
  return part as MediaPart
}

export async function readUpdate(client: OpenCodeClient, sessionID: string, after: string | undefined, signal: AbortSignal) {
  let info = await client.session.get({ sessionID }, { signal })
  if (!isVoice(info)) throw new Error("Expected a Voxpane conversation.")
  // An execution can finish during pagination. Never pair its old busy flag
  // with the new answer, or the new idle flag with the previous page.
  for (;;) {
    signal.throwIfAborted()
    const { publishing, request, ...result } = await completed(client, sessionID, after, signal)
    const jobs = await client.experimental.job.list({ sessionID, descendants: true, status: "running" }, { signal })
    const owners = [...new Set(jobs.filter(j => j.kind !== "shell" || !j.persistent).map(j => j.sessionID))]
    // Interrupt leaves pending input in the inbox. Only the live service knows
    // which executions are still running, especially after a restart.
    const running = (await client.session.active({ signal }))[sessionID]?.type === "running"
    let busy = running || publishing || owners.length > 0
    let since = request?.start
    if (!busy || request?.answered) {
      // Keep a newly sent recording's popup open while OpenCode starts the turn.
      const inbox = await client.session.inbox.list({ sessionID }, { ...mediaRefs, signal })
      const recent = Math.max(info.time.idle ?? 0, Date.now() - startTimeout)
      const sent = inbox.filter(item => (item.type === "user" || retried({ type: item.type, ...item.payload })) && item.delivery === "steer" && item.time.created > recent)
      if (sent.length) {
        busy = true
        since = Math.min(...sent.map(item => item.time.created))
      }
    }
    const current = await client.session.get({ sessionID }, { signal })
    if (info.time.idle === current.time.idle && info.time.busy === current.time.busy) {
      const model = current.model ? modelChoice(current.model) : ""
      const question = busy ? await pendingQuestion(client, sessionID, signal) : null
      if ("progress" in result && (!running || question)) Object.assign(result, { progress: [], progressText: null })
      return { ...result, ...(request && { since: busy ? since ?? null : null }),
        title: current.title ?? "", model, busy, owners, question }
    }
    info = current
  }
}

/** Clients get a duration, because their clock can differ from ours. */
export function withElapsed<T extends { since?: number | null }>({ since, ...update }: T) {
  return { ...update, ...(since !== undefined && { elapsed: since === null ? null : Math.max(0, Date.now() - since) }) }
}

async function pendingQuestion(client: OpenCodeClient, sessionID: string, signal: AbortSignal) {
  const forms = await client.session.form.list({ sessionID }, { signal })
  const form = forms.find(f => f.metadata?.kind === "question")
  if (!form) return null
  const fields = form.fields.flatMap(f => f.type !== "string" && f.type !== "multiselect" ? [] : [{
    key: f.key, title: f.title ?? "", text: f.description ?? "", multiple: f.type === "multiselect",
    options: (f.options ?? []).map(o => ({ value: o.value, text: o.description ?? "" })),
  }])
  return { id: form.id, fields }
}

// A step can spend most of its time waiting for a tool, before finish is set.
// Never treat an unfinished final response as progress messages.
function commentary(message: Extract<SessionMessageInfo, { type: "assistant" }>) {
  if (message.error || (message.finish && message.finish !== "tool-calls")) return []
  const toolStep = message.finish === "tool-calls" || message.content.some(p => p.type === "tool")
  return message.content.flatMap(part => {
    if (part.type !== "text") return []
    const phase = part.native?.phase
    if (phase === "final_answer" || (!toolStep && phase !== "commentary")) return []
    const text = part.text.trim()
    return text && !/^<(view|resume)\b/i.test(text) ? [text] : []
  })
}

// A request begins with the first message after the previous turn. Messages sent before
// its answer don't restart the clock, and neither do the results of its background jobs.
function begins(message: SessionMessageInfo) {
  return message.type === "user" || retried(message) || (message.type === "synthetic" && message.metadata?.source === "automation")
}

function ends(message: SessionMessageInfo) {
  return message.type === "idle" || stopped(message)
}

async function completed(client: OpenCodeClient, sessionID: string, after: string | undefined, signal: AbortSignal) {
  const messages: SessionMessageInfo[] = []
  let collecting = after !== undefined
  let candidate = ""
  let lastAnswerId = ""
  let newest = true
  let publishing = false
  // Messages up to the checkpoint only tell when the current request began.
  let known = 0
  let opened = false
  let begun = after === undefined
  // Scan newest first. Even a status-only read needs the user marker behind
  // the latest successful answer, which may follow several synthetic turns.
  for await (const message of history(client, sessionID, 12, signal)) {
    // OpenCode adds the next message only after the hooks have archived the files of
    // an answer. Hold it back until then, but not forever if the server was stopped.
    if (newest && message.id !== after && stopped(message) && Date.now() - message.time.completed < publishTimeout) {
      publishing = true
      newest = false
      continue
    }
    newest = false
    if (message.id === after) collecting = false
    if (after !== undefined) messages.push(message)
    if (!collecting) {
      known++
      if (begins(message)) opened = true
      else if (opened && ends(message)) begun = true
    }
    if (!candidate && stopped(message)
      && message.content.some(p => p.type === "text" && p.text.trim())) {
      candidate = message.id
    }
    if (message.type === "user") {
      if (message.metadata?.voxpane === true && candidate && !lastAnswerId) lastAnswerId = candidate
      candidate = ""
    }
    if (!collecting && lastAnswerId && begun) break
  }
  if (after && collecting) throw new Error("Conversation checkpoint missing.")
  if (after === undefined) return { publishing, request: undefined, lastAnswerId }

  const answers: { id: string, text: string, model: string, seconds: number, error?: string }[] = []
  let voice = false
  let start: number | undefined
  let answered = true
  // The messages of the current request, until its answer. Clients rely on this list only growing.
  let progress: { text: string, at: number }[] = []
  for (const [i, m] of messages.reverse().entries()) {
    if (answered && begins(m)) {
      start = m.time.created
      answered = false
    }
    start ??= m.time.created
    if (m.type === "user") {
      voice = m.metadata?.voxpane === true
      if (!voice) progress = []
    } else if (stopped(m)) {
      progress = []
      after = m.id
      answered = true
      if (!voice || i < known) continue
      const seconds = Math.max(0, m.time.completed - start) / 1000
      const text = m.content.filter(p => p.type === "text").map(p => p.text).join("\n").trim()
      if (text) answers.push({ id: m.id, text, seconds, model: modelChoice(m.model) })
    } else if (m.type === "assistant" && voice) {
      const at = Math.max(0, m.time.created - start)
      progress.push(...commentary(m).map(text => ({ text, at })))
    } else if (m.type === "idle") {
      progress = []
      after = m.id
      answered = true
      if (voice && i >= known && m.outcome === "failed") {
        const error = m.error?.message.trim().slice(0, 500)
        answers.push({ id: m.id, text: "", model: "", seconds: 0, ...(error && { error }) })
      }
    }
  }
  // Only returned answers need manifests. Bound file reads when opening a long history.
  const published = []
  for (let i = 0; i < answers.length; i += 8) {
    signal.throwIfAborted()
    published.push(...await Promise.all(answers.slice(i, i + 8).map(async answer => {
      let manifest = null
      if (answer.text) {
        try {
          manifest = await answerManifest({ sessionId: sessionID, messageId: answer.id })
        } catch (error) {
          // A damaged snapshot must not prevent reading the rest of the conversation.
          console.warn("Voxpane could not read the answer manifest", answer.id, error)
        }
      }
      return { ...answer, manifest }
    })))
  }
  return { publishing, request: { start, answered }, after, answers: published, lastAnswerId,
    progress, progressText: progress.at(-1)?.text ?? null }
}

const modelPattern = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/

// OpenCode reports "default" when no reasoning level is selected. It is not one of the model's variants.
function modelChoice({ providerID, id, variant }: { providerID: string, id: string, variant?: string }) {
  return `${providerID}/${id}${variant && variant !== "default" ? "#" + variant : ""}`
}

function voiceText(id: string | undefined, metadata: Record<string, unknown>, audio: boolean) {
  const text = audio ? marker : id ? `${marker} Listen to ${id}.` : `${marker} Earlier recording unavailable.`
  return text + answered(metadata.voxpaneQuestion) + attachments(metadata.voxpanePaths, metadata.voxpaneRegions)
}

function selection(models: ModelInfo[], value: unknown) {
  const match = typeof value === "string" && modelPattern.exec(value)
  if (!match) throw new Error("Invalid model selection.")
  const [, providerID, id, variant] = match
  const available = models.find(m => m.id === `${providerID}/${id}`)
  if (!available || (variant && !available.variants.includes(variant))) throw new Error("Unavailable model or variant.")
  return { providerID, id, variant }
}

function audioChoice(models: ModelInfo[], choice: unknown) {
  try { return selection(models.filter(m => m.audio), choice) } catch { return }
}

// Ask for our own location. OpenCode 2.7 returns an empty list for one it has only just loaded.
async function listModels(ctx: Plugin.Context, signal?: AbortSignal) {
  const { data } = await ctx.model.list({ location: ctx.location, types: ["chat"] }, { signal })
  const models: ModelInfo[] = []
  for (const m of data) {
    const { input, output, tools } = m.capabilities
    const audio = input.includes("audio")
    if (!m.enabled || m.status === "deprecated" || (m.type && m.type !== "chat")
      || !tools || !output.includes("text") || !(audio || input.includes("text"))) continue
    models.push({ id: `${m.providerID}/${m.id}`, name: m.name, variants: m.variants.map(v => v.id), audio })
  }
  return models
}

// Recent models come in the order voice conversations last used them, each with its latest reasoning level.
// The latest one with audio input listens for text models until the user chooses another one.
export async function modelCatalog(ctx: Plugin.Context, signal: AbortSignal): Promise<Omit<Catalog, "uploads">> {
  const models = await listModels(ctx, signal)
  const unseen = new Map(models.map(m => [m.id, m]))
  const recent: string[] = []
  let audio = false
  let cursor: string | undefined
  // Do not read an endless history for someone who uses fewer models.
  for (let page = 0; page < 5; page++) {
    const result = await ctx.session.list({ limit: 200, ...(cursor ? { cursor } : { order: "desc" }) }, { signal })
    for (const session of result.data) {
      if (!session.model || !isVoice(session)) continue
      const { providerID, id, variant } = session.model
      const model = unseen.get(`${providerID}/${id}`)
      if (!model) continue
      unseen.delete(model.id)
      recent.push(variant && model.variants.includes(variant) ? `${model.id}#${variant}` : model.id)
      audio ||= model.audio
      if (recent.length >= 4 && audio) return { models, recent }
    }
    cursor = result.cursor.next ?? undefined
    if (!cursor) break
  }
  return { models, recent }
}

function isScratch(directory: string) {
  const name = basename(directory)
  return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(name) && directory === join(scratch, name)
}

export async function createSession(ctx: Plugin.Context, signal: AbortSignal, { location, model }: CreateSession) {
  const { session } = ctx
  // OpenCode keeps sessions in its scratch folders out of the project list.
  const directory = location?.directory ?? join(scratch, crypto.randomUUID())
  if (location && (!isScratch(directory)
      || !(await lstat(directory)).isDirectory() || (await readdir(directory)).length)) {
    throw new Error("Expected an empty OpenCode scratch directory.")
  }
  const models = await listModels(ctx, signal)
  const selected = selection(models.some(m => m.audio) ? models : [], model)
  const sessionID = `ses_${crypto.randomUUID()}`
  signal.throwIfAborted()
  if (!location) await mkdir(directory, { recursive: true, mode: 0o700 })
  await session.create({
    id: sessionID,
    // OpenCode's automatic title sees only the marker.
    title: defaultTitle,
    location: { directory },
    metadata: { voxpane: { voiceSessionID: sessionID } },
    model: selected,
  }, { signal })
  await session.instructions.entry.put({ sessionID, key: "voxpane", value: instructions }, { signal })
  // Archived sessions keep working, but stay out of OpenCode's session lists.
  await session.update({ sessionID, archived: true }, { signal })
  return { sessionId: sessionID }
}
