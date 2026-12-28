import { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { download, type Artifact } from "./artifacts.ts"
import { createSession, modelCatalog, recentModels, registerVoice, sendVoice, voiceUpdate, type UpdateRequest, type VoiceSend } from "./voice.ts"

const object = (properties: Record<string, object>) => ({
  type: "object" as const, properties, required: Object.keys(properties), additionalProperties: false,
})
const text = { type: "string", minLength: 1 } as const
const string = { type: "string" } as const
const snapshot = { sessionId: text, messageId: text }
const file = object({ path: text, hash: text, size: { type: "number", minimum: 0 } })
const manifest = object({ directory: text, encoding: { type: "string", enum: ["zstd"] },
  files: { type: "array", items: file } })
const modelInfo = object({ id: text, name: text, variants: { type: "array", items: text } })
const question = object({ id: text, fields: { type: "array", items: object({
  key: text, title: string, text: string, multiple: { type: "boolean" },
  options: { type: "array", items: object({ value: string, text: string }) },
}) } })
const status = { id: text, title: string, model: string, lastAnswerId: string,
  busy: { type: "boolean" }, owners: { type: "array", items: text },
  question: { anyOf: [question, { type: "null" }] } }
const update = object({
  ...status, after: string,
  progressText: { anyOf: [text, { type: "null" }] },
  answers: { type: "array", items: object({ id: text, text: string, model: string, seconds: { type: "number" },
    manifest: { anyOf: [manifest, { type: "null" }] } }) },
})
const rpc = Rpc.define({
  id: "voxpane",
  methods: {
    voice_send: {
      input: { ...object({ sessionId: text, id: text, wav: text, ogg: text, listener: string, fallbackListener: text, questions: { type: "boolean" }, question: string,
        files: { type: "array", maxItems: 16, items: {
          ...object({ name: text, data: string, region: { type: "boolean" } }), required: ["name", "data"],
        } } }),
        required: ["sessionId", "listener", "files"] },
      output: object({ messageId: text, attachments: { type: "array", items: file } }),
    },
    voice_update: {
      input: object({ sessions: { type: "array", minItems: 1, maxItems: 64,
        items: { ...object({ id: text, after: string }), required: ["id"] } } }),
      // OpenCode projects onto the first matching branch. Match full updates
      // before status summaries so answers and the checkpoint survive.
      output: object({ sessions: { type: "array",
        items: { anyOf: [update, object(status), object({ id: text, error: text })] } } }),
    },
    artifact_download: {
      input: object({ ...snapshot, path: text }),
      output: object({ directory: text, hash: text, size: { type: "number", minimum: 0 },
        encoding: { type: "string", enum: ["zstd"] } }),
    },
    list_models: { input: object({}), output: object({
      models: { type: "array", items: modelInfo },
      externalModels: { type: "array", items: modelInfo },
      lastAudioModel: string,
      liveModelSwitch: { type: "boolean" },
    }) },
    recent_models: { input: object({}), output: object({ models: { type: "array", items: text } }) },
    create_session: {
      input: object({ location: object({ directory: text }), model: { ...text, maxLength: 512 } }),
      output: object({ sessionId: text }),
    },
    // Older desktop releases wait for this heartbeat before enabling voice input.
    presence: {
      input: object({ client: { type: "string", format: "uuid" }, capabilities: { type: "array", items: text } }),
      output: object({ ok: { type: "boolean" } }),
    },
  },
  events: {
    pulse: { schema: object({}) },
  },
})

export default Plugin.define({
  id: "voxpane",
  async setup(ctx) {
    await registerVoice(ctx)
    const registration = await ctx.rpc.register(rpc, {
      async voice_send(input, { signal }) {
        return sendVoice(ctx, signal, input as VoiceSend)
      },
      async voice_update(input, { signal }) {
        return voiceUpdate((input as { sessions: UpdateRequest[] }).sessions, signal)
      },
      async artifact_download(input) {
        return download(input as Artifact)
      },
      async list_models(_, { signal }) {
        return modelCatalog(ctx, signal)
      },
      async recent_models(_, { signal }) {
        return recentModels(ctx, signal)
      },
      async create_session(input, { signal }) {
        const { location, model } = input as { location: { directory: string }, model: string }
        return createSession(ctx, signal, location, model)
      },
      async presence() {
        await registration.events.emit("pulse", {})
        return { ok: true }
      },
    })
  },
})
