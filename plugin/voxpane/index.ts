import { Plugin } from "@opencode/plugin"
import { download } from "./artifacts.ts"
import { rpc } from "./rpc.ts"
import { createSession, modelCatalog, recentModels, registerVoice, sendVoice, voiceUpdate } from "./voice.ts"

export default Plugin.define({
  id: rpc.id,
  async setup(ctx) {
    await registerVoice(ctx)
    await ctx.rpc.register(rpc, {
      voice_send: (input, { signal }) => sendVoice(ctx, signal, input),
      voice_update: ({ sessions }, { signal }) => voiceUpdate(sessions, signal),
      artifact_download: download,
      list_models: (_, { signal }) => modelCatalog(ctx, signal),
      recent_models: (_, { signal }) => recentModels(ctx, signal),
      create_session: (input, { signal }) => createSession(ctx, signal, input),
    })
  },
})
