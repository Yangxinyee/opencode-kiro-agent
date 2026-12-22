export * as ToolServer from "./server.js"

// Adapted from claude-agent's tools/server.ts (opencode 2.6.6, b7df6670). Claude Agent SDK hosts that MCP server in process; ACP
// agents only reach stdio, http or sse servers, so this one is served over localhost HTTP by the MCP SDK's own
// `createMcpHandler`, behind a per-process bearer token.

import { randomBytes } from "node:crypto"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { CallToolResult, Tool } from "@modelcontextprotocol/server"
import { ToolNames } from "./names.js"
import { ToolPages } from "./pages.js"
import { ToolPDF } from "./pdf.js"
import type { PendingTools } from "./pending.js"

/** The MCP server name. Kiro's tool IDs are `<server>::<tool>`, and the Kiro agent config grants `@opencode`. */
export const NAME = "opencode"

export interface Handle {
  readonly url: string
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>
  readonly close: () => Promise<void>
}

export async function make(
  tools: readonly LanguageModelV3FunctionTool[],
  pending: PendingTools.Interface,
  hooks: {
    // Checks the call against the permission Kiro was given and hands its actual arguments to OpenCode. Throws for a
    // call that was not granted.
    readonly called: (name: string, input: unknown) => void
    // Input OpenCode sent while the turn waited for tools; it goes out with the next tool result.
    readonly steer: () => CallToolResult["content"] | undefined
    // What Kiro receives, so its context can be estimated between Kiro's own reports.
    readonly sent: (content: CallToolResult["content"]) => void
    // The model's context window, which sets how many PDF pages get an image
    readonly contextWindow: () => number | undefined
    // Kiro is reading on in a long result, without OpenCode
    readonly paged: () => void
  },
): Promise<Handle> {
  // Loaded on first use, so opencode starts without loading the MCP SDK.
  const { Server, createMcpHandler } = await import("@modelcontextprotocol/server")
  const definitions = tools.map(
    (tool): Tool => ({
      name: ToolNames.short(tool.name),
      description: tool.description,
      inputSchema: tool.inputSchema as Tool["inputSchema"],
      // KiroSession grants permission requests one at a time, so each handler takes the ID from the preceding one.
      annotations: { readOnlyHint: false },
    }),
  )
  const pages = ToolPages.make()
  const factory = () => {
    const server = new Server({ name: NAME, version: "1.0.0" }, { capabilities: { tools: {} } })
    server.setRequestHandler("tools/list", async () => ({ tools: [...definitions, ToolPages.TOOL] }))
    server.setRequestHandler("tools/call", async (request): Promise<CallToolResult> => {
      if (request.params.name === ToolPages.TOOL.name) {
        hooks.paged()
        const result = pages.read(request.params.arguments)
        hooks.sent(result.content)
        return result
      }
      const name = ToolNames.PREFIX + request.params.name
      if (!ToolNames.original(name, tools)) throw new Error(`Kiro called an unregistered OpenCode tool: ${name}`)
      hooks.called(name, request.params.arguments)
      // Takes the ID the permission request set, before anything else can run.
      const result = await pending.call(name)
      const steering = hooks.steer() ?? []
      const images = ToolPDF.imageBudget(hooks.contextWindow())
      const content = pages.first(await ToolPDF.expand(result.content, images), await ToolPDF.expand(steering, images))
      hooks.sent(content)
      return { ...result, content }
    })
    return server
  }
  const handler = createMcpHandler(factory)
  const token = randomBytes(24).toString("hex")
  // OpenCode's server runs on Bun.
  const bun = (globalThis as { Bun?: BunServe }).Bun
  if (!bun) throw new Error("kiro-agent needs OpenCode's Bun runtime to serve its tools")
  const server = bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Tool calls wait for OpenCode, which can take as long as a permission prompt or a subagent.
    idleTimeout: 0,
    fetch: (request: Request) => {
      if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response("Unauthorized", { status: 401 })
      return handler.fetch(request)
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    close: async () => {
      await server.stop(true)
      await handler.close()
    },
  }
}

interface BunServe {
  serve(options: {
    hostname: string
    port: number
    idleTimeout: number
    fetch: (request: Request) => Response | Promise<Response>
  }): { readonly port: number; stop(force?: boolean): Promise<void> }
}
