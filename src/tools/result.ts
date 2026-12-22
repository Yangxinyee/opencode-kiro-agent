export * as ToolResult from "./result.js"

// Adapted from claude-agent's tools/result.ts (opencode 2.6.6, b7df6670). Files go in the MCP result itself, and files
// given by URL are accepted.

import type {
  LanguageModelV3FilePart,
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3ToolResultPart,
} from "@ai-sdk/provider"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { KiroSession } from "../kiro/session.js"
import { KiroProvider } from "../provider.js"
import { ConvertToKiroMessage } from "../language-model/convert-to-kiro-message.js"
import { Fingerprint } from "../sync/fingerprint.js"

export interface Result {
  readonly mcp: CallToolResult
  readonly replacement: ConvertToKiroMessage.ContentBlock[] | undefined
}

export function convert(
  output: LanguageModelV3ToolResultOutput,
  files: readonly LanguageModelV3FilePart[] = [],
  failed = false,
): Result {
  const parts: Array<{ type: "text"; text: string } | LanguageModelV3FilePart> = []
  switch (output.type) {
    case "text":
    case "error-text":
      parts.push({ type: "text", text: output.value })
      break
    case "json":
    case "error-json":
      parts.push({ type: "text", text: JSON.stringify(output.value) })
      break
    case "execution-denied":
      parts.push({ type: "text", text: output.reason ?? "Tool execution was denied by the user." })
      break
    case "content":
      for (const part of output.value) {
        if (part.type === "text") {
          parts.push({ type: "text", text: part.text })
          continue
        }
        if (part.type === "image-data" || part.type === "file-data") {
          parts.push({ ...part, type: "file" })
          continue
        }
        if (part.type === "image-url") {
          // Only picks an image block. URL images are sent without a media type.
          parts.push({ type: "file", mediaType: "image/png", data: new URL(part.url) })
          continue
        }
        if (part.type === "file-url") {
          // Sent as an MCP resource link (claude-agent rejects these).
          parts.push({ type: "file", mediaType: part.mediaType ?? "application/pdf", data: new URL(part.url) })
          continue
        }
        throw new Error(`Kiro does not support ${part.type} tool output`)
      }
      break
  }
  parts.push(...files)
  const content = ConvertToKiroMessage.content([{ role: "user", content: parts }])
  const isError =
    failed || output.type === "error-text" || output.type === "error-json" || output.type === "execution-denied"
  // claude-agent sends documents through a PostToolUse hook. ACP has no hooks, so every block goes in the MCP result:
  // documents as embedded resources and URLs as resource links.
  const mcp: CallToolResult = { content: KiroSession.toMCP(content), isError }
  return { mcp, replacement: undefined }
}

export function collect(prompt: LanguageModelV3Prompt, start: number) {
  const results = new Map<string, Result>()
  let end = start
  let aborted = false
  for (const group of Fingerprint.groups(prompt.slice(start))) {
    if (group.role !== "tool") break
    const messages = prompt.slice(start + group.start, start + group.end)
    const tools: LanguageModelV3ToolResultPart[] = []
    const files: LanguageModelV3FilePart[] = []
    for (const message of messages) {
      if (message.role === "tool") {
        for (const part of message.content) {
          if (part.type === "tool-result") tools.push(part)
        }
      }
      if (message.role === "user") {
        for (const part of message.content) {
          if (part.type === "file") files.push(part)
        }
      }
    }
    // OpenCode puts the group's media in a following user message; attach it to the group's last result.
    for (let i = 0; i < tools.length; i++) {
      const tool = tools[i]!
      const flags = tool.providerOptions?.[KiroProvider.ID]
      if (flags?.toolAborted === true) aborted = true
      const isLast = i === tools.length - 1
      results.set(tool.toolCallId, convert(tool.output, isLast ? files : [], flags?.toolError === true))
    }
    end = start + group.end
  }
  return { results, end, aborted }
}
