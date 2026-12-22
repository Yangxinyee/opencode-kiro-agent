export * as ToolNames from "./names.js"

// Adapted from claude-agent's tools/names.ts (opencode 2.6.6, b7df6670): comment only.

import { createHash } from "node:crypto"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"

export const PREFIX = "mcp__opencode__"

export function short(name: string) {
  const limit = 64 - PREFIX.length
  if (name.length <= limit && /^[a-zA-Z0-9_-]+$/.test(name)) return name
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 10)
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, limit - 11) + "_" + hash
}

// Undefined for a tool we did not offer. The Kiro agent config offers only OpenCode's tools, so none is expected.
export function original(name: string, tools: readonly LanguageModelV3FunctionTool[]) {
  return tools.find((tool) => PREFIX + short(tool.name) === name)?.name
}
