export * as KiroQueryOptions from "./query-options.js"

// Adapted from claude-agent's claude/query-options.ts (opencode 2.6.6, b7df6670).
// Claude Agent SDK takes its isolation as query options (`tools: []`, `allowedTools`, env flags). Kiro takes the same
// isolation from a custom agent config and from ACP `initialize` metadata, both described in docs/DESIGN.md
// section 3.

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ToolNames } from "../tools/names.js"
import { ToolPages } from "../tools/pages.js"
import type { PendingTools } from "../tools/pending.js"
import { ToolServer } from "../tools/server.js"
import type { KiroIO } from "./io.js"
import type { KiroMessages } from "./messages.js"

/** The Kiro agent every OpenCode session runs: OpenCode's tools and nothing else. */
export const AGENT = "opencode-kiro-agent"

const AGENT_CONFIG = {
  name: AGENT,
  description: "Used by OpenCode's kiro-agent provider. Kiro supplies the model; OpenCode supplies every tool.",
  prompt:
    "You are the model behind OpenCode. Use only the tools you are given. OpenCode runs them and enforces its own permissions.",
  // Only the MCP server OpenCode hosts for this process
  tools: [`@${ToolServer.NAME}`],
  // Kiro adds its own Tool Search loader to every session unless excluded. Without it, OpenCode's tools stay direct.
  excludedTools: ["load_resource", "tool_load", "tool_call"],
  // The user's own Kiro MCP servers would bypass OpenCode's permissions.
  includeMcpJson: false,
}

export function connectionEnv(connection: {
  readonly settings?: Readonly<Record<string, unknown>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, unknown>>
}): Record<string, string> {
  const env: Record<string, string> = {}
  const settings = connection.settings ?? {}
  // Optional. Without an API key, kiro-cli uses its own `kiro-cli login`.
  if (typeof settings.apiKey === "string" && settings.apiKey) env.KIRO_API_KEY = settings.apiKey
  return env
}

export interface Launch {
  readonly executable: string
  readonly io: KiroIO.Interface
  readonly env: Record<string, string | undefined>
}

export function base(input: {
  executable: string
  io: KiroIO.Interface
  connection?: Readonly<Record<string, string>>
}): Launch {
  return {
    executable: input.executable,
    io: input.io,
    env: { ...input.io.env(), ...input.connection },
  }
}

/**
 * `kiro-cli acp` arguments. V3 is the engine that supports the isolation above. Kiro trusts a workspace by default, and
 * then a project's own `.kiro/agents` file with this agent's name replaces it, with Kiro's built-in tools and no
 * permission request to OpenCode. Untrusted, Kiro loads no agents, hooks or MCP servers from the project.
 */
export const ARGS = ["acp", "--agent-engine", "v3", "--workspace-trust", "untrusted"] as const

/** ACP `initialize` client capabilities: no client file system or terminal, and every OpenCode tool kept direct. */
export function clientCapabilities(tools: readonly LanguageModelV3FunctionTool[]) {
  return {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    _meta: {
      kiro: {
        settings: {
          toolSearch: {
            enabled: false,
            neverDefer: [...tools.map((tool) => ToolNames.short(tool.name)), ToolPages.TOOL.name].map((name) => `${ToolServer.NAME}::${name}`),
          },
        },
      },
    },
  }
}

export interface Options extends Launch {
  readonly directory: string
  readonly model: string
  readonly effort?: KiroMessages.EffortLevel
  readonly system: string
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly pending: PendingTools.Interface
  // Side calls are deleted when their request ends
  readonly persist: boolean
  // A Kiro session to load instead of starting one (claude-agent's `resume`)
  readonly resume?: string
  // The OpenCode instructions the loaded Kiro session holds (instructionsHash), so unchanged ones are not sent again
  readonly instructions?: string
  // The model's context window, to turn Kiro's context percentage into tokens
  readonly contextWindow?: number
  // Kiro refused a prompt: the session record must go at once, even if no request is reading (sessions.ts)
  readonly onRejected?: (kiroSessionID: string | undefined) => void
}

export async function session(input: Omit<Options, keyof Launch> & Parameters<typeof base>[0]): Promise<Options> {
  await ensureAgent()
  const { connection: _, ...rest } = input
  return { ...rest, ...base(input) }
}

// Kiro reads agents from ~/.kiro/agents. The file is ours, so it is rewritten when it differs.
export async function ensureAgent(home = os.homedir()) {
  const file = path.join(home, ".kiro", "agents", `${AGENT}.json`)
  const content = JSON.stringify(AGENT_CONFIG, null, 2) + "\n"
  const current = await readFile(file, "utf8").catch(() => undefined)
  if (current === content) return
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}

// Names a version of OpenCode's instructions, so a loaded Kiro session gets them again only when they changed.
export function instructionsHash(system: string) {
  return createHash("sha256").update(system).digest("hex").slice(0, 16)
}
