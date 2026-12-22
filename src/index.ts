// Adapted from claude-agent's index.ts (opencode 2.6.6, b7df6670). Loaded as an external plugin, so it uses the public
// `@opencode/plugin` API: the remote-environment check and account storage are removed, and web search is not offered.

import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Stream } from "effect"
import { KiroIO } from "./kiro/io.js"
import { KiroSessions } from "./kiro/sessions.js"
import { KiroStatus } from "./kiro/status.js"
import { KiroAISDK } from "./aisdk.js"
import { KiroInstructions } from "./instructions.js"
import { KiroIntegration } from "./integration.js"
import { KiroProvider } from "./provider.js"
import { KiroSessionHooks } from "./session.js"

export const ID = "opencode.provider.kiro-agent"

// Takes its KiroIO as a parameter so a fake can be passed. The registry lives outside setup's scope, so a reload can
// adopt its processes.
export const make = (io: KiroIO.Interface, registry = KiroSessions.registry()) =>
  define({
    id: ID,
    effect: Effect.fn("KiroAgent.Plugin")(function* (ctx) {
      const status = yield* KiroStatus.make(io, () => KiroProvider.connection(ctx))
      const sessions = yield* registry.attach({
        io,
        status,
        storage: ctx.storage,
        directory: ctx.location.directory,
        connection: () => KiroProvider.connection(ctx),
      })
      yield* ctx.event
        .subscribe({
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
          ],
        })
        .pipe(
          Stream.runForEach((event) => {
            if (event.type !== "session.deleted") return sessions.idle(event.data.sessionID)
            return sessions.remove(event.data.sessionID)
          }),
          Effect.forkScoped({ startImmediately: true }),
        )
      // A finished subagent is rarely messaged again, so its process stops without waiting for IDLE_MS.
      // Background work, its own or a descendant's, wakes it again, so its process stays until none is left.
      yield* ctx.session.hook("experimental.idle", (event) =>
        Effect.gen(function* () {
          if (event.background.length > 0) return
          const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
          if (Option.isSome(session) && session.value.parentID) yield* sessions.retire(event.sessionID)
        }),
      )
      yield* KiroProvider.register(ctx, status, io)
      yield* KiroIntegration.register(ctx, status)
      yield* KiroAISDK.register(ctx, sessions)
      yield* KiroSessionHooks.register(ctx)
      yield* KiroInstructions.register(ctx)
    }),
  })

export default make(KiroIO.real)
