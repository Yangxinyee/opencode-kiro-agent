export * as KiroSystemPrompt from "./system-prompt.js"

// Adapted from claude-agent's language-model/system-prompt.ts (opencode 2.6.6, b7df6670). Claude Code takes a preset plus an
// append; ACP has no system prompt, so KiroSession sends this text at the start of each Kiro session.

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"

export const AGENT_OPTION = "kiroAgentRole"
export const INSTRUCTIONS_OPTION = "kiroAgentInstructions"

const RUNTIME_INFO =
  "<runtime_info>You are running in OpenCode through the Kiro harness. Mention this only when asked.</runtime_info>"

export function make(role?: string, instructions?: string) {
  const blocks = [RUNTIME_INFO]
  if (role) blocks.push("# Agent role (from OpenCode)\n" + role)
  if (instructions) blocks.push(instructions)
  return blocks.join("\n\n")
}

export function utility(prompt: LanguageModelV3Prompt) {
  const blocks = prompt.filter((message) => message.role === "system").map((message) => message.content)
  return blocks.join("\n\n") || "You are a text generation helper. Return only the requested output."
}
