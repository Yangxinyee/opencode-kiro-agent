export * as KiroAISDK from "./aisdk.js"

// Adapted from claude-agent's aisdk.ts (opencode 2.6.6, b7df6670); multi-account rotation removed.

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { KiroQueryOptions } from "./kiro/query-options.js"
import type { KiroSessions } from "./kiro/sessions.js"
import { KiroAgentLanguageModel } from "./language-model/kiro-agent-language-model.js"
import { KiroProvider } from "./provider.js"

export const register = Effect.fn("KiroAISDK.register")(function* (ctx: Context, sessions: KiroSessions.Interface) {
  const context = yield* Effect.context<never>()
  const run = Effect.runPromiseWith(context)
  yield* ctx.aisdk.hook(
    "sdk",
    (evt) =>
      Effect.sync(() => {
        if (evt.package !== KiroProvider.PACKAGE) return
        // opencode spreads the model's settings into options, next to the configured headers and body
        const connection = KiroQueryOptions.connectionEnv({
          settings: evt.options,
          headers: evt.options.headers,
          body: evt.options.body,
        })
        const dependencies: KiroAgentLanguageModel.Dependencies = {
          run: (request, signal) => run(sessions.run(request), { signal }),
        }
        evt.sdk = {
          languageModel: (modelID: string) => new KiroAgentLanguageModel.Model(modelID, dependencies, connection),
        }
      }),
    { providerID: KiroProvider.ID },
  )
  // The SDK is shared by every model, so each model's context window is attached where OpenCode builds its language
  // model (claude-agent has no use for it: Claude Code reports tokens).
  yield* ctx.aisdk.hook(
    "language",
    (evt) =>
      Effect.sync(() => {
        const base = evt.sdk.languageModel(evt.model.modelID ?? evt.model.id)
        if (!(base instanceof KiroAgentLanguageModel.Model)) return
        evt.language = new KiroAgentLanguageModel.Model(base.modelId, base.dependencies, base.connection, evt.model.limit.context)
      }),
    { providerID: KiroProvider.ID },
  )
})
