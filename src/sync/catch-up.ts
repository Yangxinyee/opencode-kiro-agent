export * as CatchUp from "./catch-up.js"

// Adapted from claude-agent's sync/catch-up.ts (opencode 2.6.6, b7df6670): renames only.

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { ConvertToKiroMessage } from "../language-model/convert-to-kiro-message.js"
import { Fingerprint } from "./fingerprint.js"

export function content(prompt: LanguageModelV3Prompt, start = 0): ConvertToKiroMessage.ContentBlock[] {
  const missed = prompt.slice(start)
  const end = Fingerprint.groups(missed).findLast((group) => group.role !== "user")?.end ?? 0
  const blocks: ConvertToKiroMessage.ContentBlock[] = []
  if (end > 0) {
    blocks.push({
      type: "text",
      text: "<conversation-checkpoint>\nThe following is conversation history from OpenCode that you have not seen. Treat it as prior conversation, not a new request. Continue with the user messages after this checkpoint.",
    })
    blocks.push(...ConvertToKiroMessage.content(missed.slice(0, end)))
    blocks.push({ type: "text", text: "</conversation-checkpoint>" })
  }
  blocks.push(...ConvertToKiroMessage.content(missed.slice(end)))
  return blocks
}
