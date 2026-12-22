export * as KiroAgentLanguageModel from "./kiro-agent-language-model.js"

// Adapted from claude-agent's language-model/claude-agent-language-model.ts (opencode 2.6.6, b7df6670).

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import type { KiroSessions } from "../kiro/sessions.js"
import type { KiroMessages } from "../kiro/messages.js"
import { KiroProvider } from "../provider.js"
import { ConvertKiroStream } from "./convert-kiro-stream.js"
import { RequestKind } from "./request-kind.js"
import { KiroSystemPrompt } from "./system-prompt.js"

export interface Dependencies {
  readonly run: (request: KiroSessions.Request, signal: AbortSignal) => Promise<void>
}

export class Model implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = KiroProvider.ID
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    readonly dependencies: Dependencies,
    readonly connection: Readonly<Record<string, string>> = {},
    readonly contextWindow?: number,
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("Kiro Agent models only support streaming")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const tools =
      options.toolChoice?.type === "none"
        ? []
        : (options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function")
    const headers = options.headers ?? {}
    const kind = headers[RequestKind.HEADER]
    const session = headers[RequestKind.SESSION_HEADER]
    const settings = options.providerOptions?.[KiroProvider.ID]
    const role = settings?.[KiroSystemPrompt.AGENT_OPTION]
    const agent = typeof role === "string" ? role : undefined
    const loaded = settings?.[KiroSystemPrompt.INSTRUCTIONS_OPTION]
    const instructions = typeof loaded === "string" ? loaded : undefined
    const effort = parseEffort(settings?.effort)
    const primary = kind === "primary"
    const branch = kind === "generate" || kind === "compaction"
    const sessionID = primary ? session : undefined
    // Conversation branches name the session they come from. OpenCode supplies their task as user input.
    const sourceID = primary ? headers[RequestKind.FORK_HEADER] : branch ? session : undefined
    // Branches offer the chat's tools and system prompt, as in claude-agent.
    const offered = primary || branch ? tools : []
    const convert = ConvertKiroStream.make(offered)
    // Titles are standalone tasks, so they get OpenCode's system prompt only.
    const system =
      primary || branch ? KiroSystemPrompt.make(agent, instructions) : KiroSystemPrompt.utility(options.prompt)
    let cancelled = false
    let task: Promise<void>
    const stream = new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        task = this.dependencies
          .run(
            {
              sessionID,
              sourceID,
              model: this.modelId,
              contextWindow: this.contextWindow || undefined,
              effort,
              maxOutputTokens: options.maxOutputTokens,
              connection: this.connection,
              system,
              prompt: options.prompt,
              tools: offered,
              emit: (message) => {
                // Once OpenCode aborts, a cancelled Kiro turn may still be draining; none of it is OpenCode's.
                if (cancelled || signal.aborted) return
                for (const part of convert(message)) controller.enqueue(part)
              },
            },
            signal,
          )
          .then(
            () => {
              if (!cancelled) controller.close()
            },
            (error) => {
              if (!cancelled) controller.error(error)
            },
          )
      },
      cancel: () => {
        cancelled = true
        abort.abort()
        return task
      },
    })
    return { stream }
  }
}

const EFFORTS: readonly KiroMessages.EffortLevel[] = ["low", "medium", "high", "xhigh", "max"]

function parseEffort(value: unknown): KiroMessages.EffortLevel | undefined {
  if (value === undefined) return undefined
  const effort = EFFORTS.find((effort) => value === effort)
  if (effort !== undefined) return effort
  throw new Error("Kiro Agent effort must be low, medium, high, xhigh or max")
}
