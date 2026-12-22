export * as KiroIntegration from "./integration.js"

// Adapted from claude-agent's integration.ts (opencode 2.6.6, b7df6670). The connection-switch refresh (internal
// `ProviderRefresh.onSwitch`) is not part of the plugin API, so the login is checked at startup and
// when the provider's settings change, and a chat that starts reports it too.

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Stream, SubscriptionRef } from "effect"
import { KiroProbe } from "./kiro/probe.js"
import type { KiroStatus } from "./kiro/status.js"
import { KiroProvider } from "./provider.js"

export const METHOD_ID = "kiro-login"

type Problem = { status: "needs_auth"; message: string; url?: string } | undefined

export const register = Effect.fn("KiroIntegration.register")(function* (ctx: Context, status: KiroStatus.Interface) {
  yield* ctx.integration.transform((editor) => {
    editor.update(KiroProvider.ID, (integration) => {
      integration.name = "Kiro Agent"
    })
    editor.method.update({
      integrationID: KiroProvider.ID,
      method: { id: METHOD_ID, type: "external", label: "Kiro Agent" },
    })
  })

  yield* SubscriptionRef.changes(status.state).pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        if (state.type === "checking") return
        const connection = yield* ctx.integration.connection.active(KiroProvider.ID)
        if (!connection) return
        yield* ctx.integration.connection.status({
          integrationID: KiroProvider.ID,
          connection,
          status: problem(state),
        })
      }),
    ),
    Effect.forkScoped,
  )
})

function problem(state: KiroStatus.State): Problem {
  if (state.type === "missing")
    return {
      status: "needs_auth",
      message: "kiro-cli is not installed. Install it, then run `kiro-cli login`.",
      url: "https://kiro.dev/docs/cli",
    }
  // The message already says what went wrong with kiro-cli.
  if (state.type === "failed") return { status: "needs_auth", message: state.message }
  if (state.type === "ready" && !KiroProbe.isLoggedIn(state.probe.account))
    return { status: "needs_auth", message: KiroProbe.loginMessage() }
  return undefined
}
