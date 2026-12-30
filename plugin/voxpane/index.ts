import { Plugin } from "@opencode/plugin"
import { version } from "./package.json"
import { rpc } from "./rpc.ts"
import { uploadDirectory } from "./uploads.ts"
import { createSession, modelCatalog, registerVoice, retryVoice, sendVoice } from "./voice.ts"
import { voiceUpdate } from "./updates.ts"

export default Plugin.define({
  id: rpc.id,
  async setup(ctx) {
    await registerVoice(ctx)
    await ctx.rpc.register(rpc, {
      voice_send: (input, { signal }) => sendVoice(ctx, signal, input),
      voice_retry: (input, { signal }) => retryVoice(ctx, signal, input),
      voice_update: (input, { signal }) => voiceUpdate(input, signal),
      version: async () => ({ version }),
      models: async (_, { signal }) => {
        const [catalog, uploads] = await Promise.all([modelCatalog(ctx, signal), uploadDirectory()])
        return { ...catalog, uploads }
      },
      create_session: (input, { signal }) => createSession(ctx, signal, input),
    })
  },
})
