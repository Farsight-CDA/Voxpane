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
const legacyModel = S.Struct({ id: text, name: text, variants: S.Array(text) })
const modelInfo = S.Struct({ ...legacyModel.fields, audio: S.Boolean })
// Newest first, until the list holds four models including one with audio input.
const catalog = S.Struct({
  models: S.Array(modelInfo), recent: S.Array(text),
  // Where to upload parts. Without it, clients send everything along in Base64.
  uploads: S.optionalKey(text),
})

// Base64, or the SHA-256 of each part uploaded before.
const content = S.Union([S.String, S.Array(S.String.check(S.isPattern(/^[0-9a-f]{64}$/)))])
const upload = S.Struct({ name: text, data: content, region: S.optionalKey(S.Boolean) })
const voiceSend = S.Struct({
  sessionId: text, id: text, ogg: content.check(S.isMinLength(1)), listener: S.String, question: S.optionalKey(S.String),
  files: S.Array(upload).check(S.isMaxLength(16)),
  // Sent by clients up to 0.9.1.
  fallbackListener: S.optionalKey(text), questions: S.optionalKey(S.Boolean),
})
const updateRequest = S.Struct({ id: text, after: S.optionalKey(S.String) })
const question = S.Struct({
  id: text,
  fields: S.Array(S.Struct({
    key: text, title: S.String, text: S.String, multiple: S.Boolean,
    options: S.Array(S.Struct({ value: S.String, text: S.String })),
  })),
})
const status = S.Struct({
  id: text, title: S.String, model: S.String, lastAnswerId: S.String,
  busy: S.Boolean, owners: S.Array(text), question: S.NullOr(question),
})
const update = S.Struct({
  ...status.fields, after: S.String, progressText: S.NullOr(text),
  answers: S.Array(S.Struct({
    id: text, text: S.String, model: S.String, seconds: S.Finite, manifest: S.NullOr(manifest),
  })),
})
const failure = S.Struct({ id: text, error: text, deleted: S.optionalKey(S.Boolean) })
const createSession = S.Struct({ location: S.Struct({ directory: text }), model: text.check(S.isMaxLength(512)) })

export type Snapshot = typeof snapshot.Type
export type FileInfo = typeof file.Type
export type ModelInfo = typeof modelInfo.Type
export type Catalog = typeof catalog.Type
export type Content = typeof content.Type
export type VoiceSend = typeof voiceSend.Type
export type UpdateRequest = typeof updateRequest.Type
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
    voice_update: {
      input: strict(S.Struct({ sessions: S.Array(updateRequest).check(S.isBetweenLength(1, 64)) })),
      output: strict(S.Struct({ sessions: S.Array(S.Union([update, status, failure])) })),
    },
    models: { input: empty, output: strict(catalog) },
    // Clients up to 0.9.1 call list_models and recent_models.
    list_models: {
      input: empty,
      output: strict(S.Struct({
        models: S.Array(legacyModel), externalModels: S.Array(legacyModel), lastAudioModel: S.String, liveModelSwitch: S.Boolean,
      })),
    },
    recent_models: { input: empty, output: strict(S.Struct({ models: S.Array(text) })) },
    create_session: { input: strict(createSession), output: strict(S.Struct({ sessionId: text })) },
  },
  events: {},
})
