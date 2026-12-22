export * as KiroInstructions from "./instructions.js"

// Adapted from claude-agent's instructions.ts (opencode 2.6.6, b7df6670).

import type { SystemPart } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import { KiroSystemPrompt } from "./language-model/system-prompt.js"
import { KiroProvider } from "./provider.js"

const KINDS = ["context", "generate", "compaction"] as const

const InstructionsMetadata = Schema.Struct({
  experimental: Schema.Struct({
    instructions: Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String })),
  }),
})

// Sources the agent writes itself. Claude Code drops OpenCode's date and environment here; Kiro's own prompt is not
// documented, so kiro-agent keeps them all.
const SUPPLIED_BY_KIRO = new Set<string>()

export const register = Effect.fn("KiroInstructions.register")(function* (ctx: Context) {
  yield* Effect.forEach(
    KINDS,
    (kind) =>
      ctx.session.hook(
        kind,
        (event) =>
          Effect.gen(function* () {
            const agent = yield* ctx.agent.get({ agentID: event.agent }).pipe(Effect.orDie)
            // Read the role from the resolved agent, not by guessing which prompt text is a built-in.
            event.options[KiroSystemPrompt.AGENT_OPTION] = agent.data.system ?? ""
            event.options[KiroSystemPrompt.INSTRUCTIONS_OPTION] = instructions(event.system)
          }),
        { providerID: KiroProvider.ID },
      ),
    { discard: true },
  )
})

// The first part is OpenCode's own prompt, which Kiro's prompt replaces (as Claude Code's does in claude-agent).
function instructions(system: ReadonlyArray<SystemPart>) {
  const texts: string[] = []
  for (const part of system.slice(1)) {
    const metadata = Schema.decodeUnknownOption(InstructionsMetadata)(part.metadata)
    if (Option.isNone(metadata)) {
      texts.push(part.text)
      continue
    }
    for (const source of metadata.value.experimental.instructions) {
      if (SUPPLIED_BY_KIRO.has(source.key)) continue
      texts.push(source.text)
    }
  }
  return texts.join("\n\n")
}
