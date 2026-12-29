import { Plugin } from "@opencode/plugin"
import { rpc, type ModelInfo } from "./rpc.ts"
import { uploadDirectory } from "./uploads.ts"
import { createSession, modelCatalog, registerVoice, sendVoice, voiceUpdate } from "./voice.ts"

export default Plugin.define({
  id: rpc.id,
  async setup(ctx) {
    await registerVoice(ctx)
    await ctx.rpc.register(rpc, {
      voice_send: (input, { signal }) => sendVoice(ctx, signal, input),
      voice_update: ({ sessions }, { signal }) => voiceUpdate(sessions, signal),
      models: async (_, { signal }) => {
        const [catalog, uploads] = await Promise.all([
          modelCatalog(ctx, signal), uploadDirectory().catch(() => undefined),
        ])
        return { ...catalog, ...(uploads && { uploads }) }
      },
      list_models: async (_, { signal }) => {
        const { models, recent } = await modelCatalog(ctx, signal)
        const strip = ({ audio, ...model }: ModelInfo) => model
        const used = recent.map(choice => models.find(m => m.id === choice.split("#")[0]))
        return {
          models: models.filter(m => m.audio).map(strip), externalModels: models.filter(m => !m.audio).map(strip),
          lastAudioModel: used.find(m => m?.audio)?.id ?? "", liveModelSwitch: true,
        }
      },
      recent_models: async (_, { signal }) => ({ models: (await modelCatalog(ctx, signal)).recent.slice(0, 4) }),
      create_session: (input, { signal }) => createSession(ctx, signal, input),
    })
  },
})
