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
const artifact = S.Struct({ ...snapshot.fields, path: text })
const size = S.Finite.check(S.isGreaterThanOrEqualTo(0))
const file = S.Struct({ path: text, hash: text, size })
const archive = { directory: text, encoding: S.Literal("zstd") }
const manifest = S.Struct({ ...archive, files: S.Array(file) })
const modelInfo = S.Struct({ id: text, name: text, variants: S.Array(text) })

const upload = S.Struct({ name: text, data: S.String, region: S.optionalKey(S.Boolean) })
const voiceSend = S.Struct({
  sessionId: text, id: text, ogg: text, listener: S.String, fallbackListener: S.optionalKey(text),
  // Desktop and Android still send questions: true alongside the optional reply.
  questions: S.optionalKey(S.Boolean), question: S.optionalKey(S.String),
  files: S.Array(upload).check(S.isMaxLength(16)),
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
const createSession = S.Struct({ location: S.Struct({ directory: text }), model: text.check(S.isMaxLength(512)) })

export type Snapshot = typeof snapshot.Type
export type Artifact = typeof artifact.Type
export type FileInfo = typeof file.Type
export type ModelInfo = typeof modelInfo.Type
export type Upload = typeof upload.Type
export type VoiceSend = typeof voiceSend.Type
export type UpdateRequest = typeof updateRequest.Type
export type CreateSession = typeof createSession.Type

export const rpc = Rpc.define({
  id: "voxpane",
  methods: {
    voice_send: {
      input: strict(voiceSend),
      output: strict(S.Struct({ messageId: text, attachments: S.Array(file) })),
    },
    voice_update: {
      input: strict(S.Struct({ sessions: S.Array(updateRequest).check(S.isBetweenLength(1, 64)) })),
      output: strict(S.Struct({ sessions: S.Array(S.Union([update, status, S.Struct({ id: text, error: text })])) })),
    },
    artifact_download: {
      input: strict(artifact),
      output: strict(S.Struct({ ...archive, hash: text, size })),
    },
    list_models: {
      input: empty,
      output: strict(S.Struct({
        models: S.Array(modelInfo), externalModels: S.Array(modelInfo), lastAudioModel: S.String, liveModelSwitch: S.Boolean,
      })),
    },
    recent_models: { input: empty, output: strict(S.Struct({ models: S.Array(text) })) },
    create_session: { input: strict(createSession), output: strict(S.Struct({ sessionId: text })) },
  },
  events: {},
})
