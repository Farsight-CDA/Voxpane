import { Rpc } from "@opencode/plugin/rpc"
import * as S from "effect/Schema"

// Expose only Standard Schema: OpenCode otherwise uses Effect's default decoder,
// which silently drops unexpected fields, including those of a mismatched union member.
function strict<T extends S.ConstraintDecoder<unknown>>(schema: T) {
  const standard = S.toStandardSchemaV1(schema, { parseOptions: { onExcessProperty: "error" } })
  return { "~standard": standard["~standard"] }
}

const text = S.NonEmptyString
const empty = strict(S.Record(S.String, S.Never))
const snapshot = S.Struct({ sessionId: text, messageId: text })
const size = S.Finite.check(S.isGreaterThanOrEqualTo(0))
const file = S.Struct({ path: text, hash: text, size })
const manifest = S.Struct({ directory: text, encoding: S.Literal("zstd"), files: S.Array(file) })
const modelInfo = S.Struct({ id: text, name: text, variants: S.Array(text), audio: S.Boolean })
// Newest first, until the list holds four models including one with audio input.
const catalog = S.Struct({
  models: S.Array(modelInfo), recent: S.Array(text),
  // The folder for parts of an upload.
  uploads: text,
})

// The SHA-256 of each part, uploaded before.
const content = S.Array(S.String.check(S.isPattern(/^[0-9a-f]{64}$/)))
const upload = S.Struct({ name: text, data: content, region: S.optionalKey(S.Boolean) })
const voiceSend = S.Struct({
  sessionId: text, id: text, ogg: content.check(S.isMinLength(1)), listener: S.String, question: S.optionalKey(S.String),
  files: S.Array(upload).check(S.isMaxLength(16)),
})
// Without "after", only the status is read. "state" names the status that the client already knows.
const updateRequest = S.Struct({ id: text, after: S.optionalKey(S.String), state: S.optionalKey(S.String) })
const updateRequests = S.Struct({
  sessions: S.Array(updateRequest).check(S.isMaxLength(256)),
  // Hold the request until something is new, and return only the conversations concerned.
  wait: S.optionalKey(S.Boolean),
})
const question = S.Struct({
  id: text,
  fields: S.Array(S.Struct({
    key: text, title: S.String, text: S.String, multiple: S.Boolean,
    options: S.Array(S.Struct({ value: S.String, text: S.String })),
  })),
})
// Asks again after a failed request, or for an answer that could not be displayed.
const voiceRetry = S.Struct({ sessionId: text, id: text })
const status = S.Struct({
  id: text, state: text, title: S.String, model: S.String, lastAnswerId: S.String,
  busy: S.Boolean, question: S.NullOr(question),
})
const update = S.Struct({
  ...status.fields, after: S.String,
  // What the agent said about its work, oldest first, in milliseconds since the request began.
  progress: S.Array(S.Struct({ text, at: size })),
  // Only for Voxpane 0.14.0, which shows just the latest message.
  progressText: S.NullOr(text),
  // Milliseconds since the request began, while the conversation is busy.
  elapsed: S.NullOr(size),
  answers: S.Array(S.Struct({
    id: text, text: S.String, model: S.String, seconds: S.Finite, manifest: S.NullOr(manifest),
    // Why the request failed. Its text is empty.
    error: S.optionalKey(text),
  })),
})
const failure = S.Struct({ id: text, state: text, error: text, deleted: S.optionalKey(S.Boolean) })
const createSession = S.Struct({
  // Only for Voxpane 0.15.0, which lets OpenCode create the folder.
  location: S.optionalKey(S.Struct({ directory: text })),
  model: text.check(S.isMaxLength(512)),
})

export type Snapshot = typeof snapshot.Type
export type FileInfo = typeof file.Type
export type ModelInfo = typeof modelInfo.Type
export type Catalog = typeof catalog.Type
export type Content = typeof content.Type
export type VoiceSend = typeof voiceSend.Type
export type VoiceRetry = typeof voiceRetry.Type
export type UpdateRequest = typeof updateRequest.Type
export type UpdateRequests = typeof updateRequests.Type
export type CreateSession = typeof createSession.Type

export const rpc = Rpc.define({
  id: "voxpane",
  methods: {
    voice_send: {
      input: strict(voiceSend),
      output: strict(S.Union([
        S.Struct({ messageId: text, attachments: S.Array(file) }),
        // Nothing was sent. Upload these parts and try again.
        S.Struct({ missing: S.Array(text) }),
      ])),
    },
    voice_retry: { input: strict(voiceRetry), output: empty },
    voice_update: {
      input: strict(updateRequests),
      output: strict(S.Struct({ sessions: S.Array(S.Union([update, status, failure])) })),
    },
    // Clients check this before anything else. Keep it stable across all versions.
    version: { input: empty, output: strict(S.Struct({ version: text })) },
    models: { input: empty, output: strict(catalog) },
    create_session: { input: strict(createSession), output: strict(S.Struct({ sessionId: text })) },
  },
  events: {},
})
