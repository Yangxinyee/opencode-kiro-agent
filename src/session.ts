export * as KiroSessionHooks from "./session.js"

// Adapted from claude-agent's session.ts (opencode 2.6.6, b7df6670). The output-limit hook is removed: Kiro takes no output
// limit over ACP, and it read OpenCode's internal config service.

import { AssistantMessage, ToolMessage } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { Effect, Schema } from "effect"
import { RequestKind } from "./language-model/request-kind.js"
import { KiroProvider } from "./provider.js"

// OpenCode records stopped tools (including a plain permission rejection) with this structured error.
const isAborted = Schema.is(Schema.Struct({ error: Schema.Struct({ type: Schema.Literal("aborted") }) }))

// Hooks see provider metadata as `providerMetadata`.
type ToolResultPart = Extract<SessionRequestMessage["content"][number], { readonly type: "tool-result" }>

const flagToolError = (part: ToolResultPart): ToolResultPart => {
  if (part.result.type !== "error") return part
  const flags = {
    ...part.providerMetadata?.[KiroProvider.ID],
    toolError: true,
    toolAborted: isAborted(part.result.value),
  }
  return { ...part, providerMetadata: { ...part.providerMetadata, [KiroProvider.ID]: flags } }
}

export const register = Effect.fn("KiroSessionHooks.register")(function* (ctx: Context) {
  yield* ctx.session.hook(
    "model.request",
    (event) =>
      Effect.gen(function* () {
        event.headers[RequestKind.HEADER] = event.kind
        if (event.kind !== "primary") return
        const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
        if (session.fork) event.headers[RequestKind.FORK_HEADER] = session.fork.sessionID
      }),
    { providerID: KiroProvider.ID },
  )

  yield* ctx.session.hook(
    "context",
    (event) =>
      Effect.sync(() => {
        // Preserve tool error status before the AI SDK bridge flattens error results to plain text.
        event.messages = event.messages.map((message) => {
          if (message.role === "tool")
            return new ToolMessage({ ...message, content: message.content.map(flagToolError) })
          if (message.role !== "assistant") return message
          const content = message.content.map((part) => (part.type === "tool-result" ? flagToolError(part) : part))
          return new AssistantMessage({ ...message, content })
        })
      }),
    { providerID: KiroProvider.ID },
  )
  // kiro-cli already retries API failures. Replaying the whole turn here also retries permanent billing errors.
  yield* ctx.session.hook(
    "retry",
    (event) =>
      Effect.sync(() => {
        event.decision = { retry: false }
      }),
    { providerID: KiroProvider.ID },
  )
})
