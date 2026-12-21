import { Plugin, Skill } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { manifest, resource, type Snapshot } from "./artifacts.ts"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { cardDesign, createSession, listModels, maxCardBytes, registerVoice, voiceHistory, voiceUpdate } from "./voice.ts"

const path = fileURLToPath(new URL("./SKILL.md", import.meta.url))
const helper = fileURLToPath(new URL("./show-card.mjs", import.meta.url))
const content = readFileSync(path, "utf8")
  .replace("{{design}}", cardDesign)
  .replace("{{helper}}", () => helper.replaceAll("'", "'\\''"))
const id = { type: "string", format: "uuid" } as const
const title = { type: "string", minLength: 1, maxLength: 100 } as const
const html = { type: "string", minLength: 1, maxLength: maxCardBytes } as const
const object = (properties: Record<string, object>) => ({
  type: "object" as const, properties, required: Object.keys(properties), additionalProperties: false,
})
const success = object({ ok: { type: "boolean" } })
const text = { type: "string", minLength: 1 } as const
const string = { type: "string" } as const
const snapshot = { sessionId: text, messageId: text }
const modelInfo = object({ id: text, name: text, variants: { type: "array", items: text } })
const rpc = Rpc.define({
  id: "voxpane",
  methods: {
    voice_update: {
      input: object({ sessionID: text, after: string }),
      output: object({
        after: string, busy: { type: "boolean" }, owners: { type: "array", items: text },
        answers: { type: "array", items: object({ id: text, text: string, model: string, seconds: { type: "number" } }) },
      }),
    },
    artifact_manifest: { input: object(snapshot), output: object({ files: { type: "array", items: object({ path: text, oid: text }) } }) },
    artifact_file: { input: object({ ...snapshot, path: text }), output: object({ data: { type: "string" } }) },
    list_models: { input: object({}), output: object({
      models: { type: "array", items: modelInfo },
      externalModels: { type: "array", items: modelInfo },
    }) },
    history: { input: object({}), output: object({ sessions: { type: "array", items: object({ id: text, title: text, updated: text }) } }) },
    create_session: {
      input: object({ location: object({ directory: text }), model: { ...text, maxLength: 512 } }),
      output: object({ sessionId: text }),
    },
    presence: { input: object({ client: id, capabilities: { type: "array", items: { enum: ["show_card"] } } }), output: success },
    show_card: { input: object({ title, html }), output: success },
    acknowledge: { input: object({ client: id, request: id, accepted: { type: "boolean" } }), output: success },
  },
  events: {
    card: { schema: object({ request: id, title, html }) },
    pulse: { schema: object({}) },
  },
})

// Each location loads its own module in the same server process. A restart starts offline.
interface State {
  client?: string
  timer?: ReturnType<typeof setTimeout>
  refresh: Set<() => Promise<void>>
  pending?: { request: string; finish: (accepted: boolean) => void }
}
const host = globalThis as typeof globalThis & { voxpaneV1?: State }
const state: State = host.voxpaneV1 ??= { refresh: new Set() }

async function setClient(client?: string) {
  clearTimeout(state.timer)
  if (client) state.timer = setTimeout(() => void setClient(), 15_000)
  if (state.client === client) return
  state.client = client
  state.pending?.finish(false)
  await Promise.allSettled([...state.refresh].map(reload => reload()))
}

export default Plugin.define({
  id: "voxpane",
  async setup(ctx) {
    await registerVoice(ctx)
    await ctx.skill.transform(editor => {
      if (!state.client) return
      editor.add({
        id: Skill.ID.make("voxpane"),
        name: Skill.Name.make("Voxpane"),
        description: "Show an HTML card on the user's Windows desktop when explicitly requested.",
        path: Skill.Info.fields.path.make(path),
        content,
      })
    })
    const registration = await ctx.rpc.register(rpc, {
      async voice_update(input, { signal }) {
        const { sessionID, after } = input as { sessionID: string, after: string }
        return voiceUpdate(sessionID, after, signal)
      },
      async artifact_manifest(input) {
        return { files: await manifest(input as Snapshot) }
      },
      async artifact_file(input) {
        return resource(input as Snapshot & { path: string })
      },
      async list_models(_, { signal }) {
        return listModels(ctx, signal)
      },
      async history(_, { signal }) {
        return voiceHistory(ctx, signal)
      },
      async create_session(input, { signal }) {
        const { location, model } = input as { location: { directory: string }, model: string }
        return createSession(ctx, signal, location, model)
      },
      async presence(input) {
        const { client, capabilities } = input as { client: string; capabilities: string[] }
        if (state.client && state.client !== client) return { ok: false }
        const connected = capabilities.includes("show_card")
        await setClient(connected ? client : undefined)
        if (connected) await registration.events.emit("pulse", {})
        return { ok: true }
      },
      async show_card(input) {
        const card = input as { title: string; html: string }
        if (!state.client || state.pending || !/^\s*<[a-z][a-z0-9]*(?:\s|\/?>)/i.test(card.html)
          || card.html.includes("\0") || Buffer.byteLength(card.html, "utf8") > maxCardBytes) return { ok: false }
        const request = crypto.randomUUID()
        const result = Promise.withResolvers<boolean>()
        const timer = setTimeout(() => result.resolve(false), 5000)
        state.pending = { request, finish: result.resolve }
        try {
          await registration.events.emit("card", { request, ...card })
          return { ok: await result.promise }
        } finally {
          clearTimeout(timer)
          state.pending = undefined
        }
      },
      async acknowledge(input) {
        const { client, request, accepted } = input as { client: string; request: string; accepted: boolean }
        if (client !== state.client || request !== state.pending?.request) return { ok: false }
        state.pending.finish(accepted)
        return { ok: true }
      },
    })
    const reload = () => ctx.skill.reload()
    state.refresh.add(reload)
    return () => { state.refresh.delete(reload) }
  },
})
