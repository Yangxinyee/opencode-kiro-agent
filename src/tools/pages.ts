export * as ToolPages from "./pages.js"

// New for kiro-agent (no claude-agent counterpart). Kiro cuts a tool result with more than 30,000 characters of text to
// its first and last 500 and saves the rest to a file this agent cannot open (docs/DESIGN.md section 4). A long result is
// kept here instead: Kiro gets the first page with OpenCode's result, and asks for the others with the tool below. That
// call never reaches OpenCode, which already allowed and ran the tool the pages come from.

import { randomBytes } from "node:crypto"
import type { CallToolResult, Tool } from "@modelcontextprotocol/server"

type Content = CallToolResult["content"]
type Block = Content[number]

/** Kiro's own limit, text of all blocks together. */
export const KIRO_LIMIT = 30_000
// Leaves room for the note at the end of a page
const PAGE = 26_000
const NOTE = 2_500
// Long results kept per process. An older one has to be produced again.
const KEEP = 8

export const TOOL: Tool = {
  name: "read_result_page",
  description:
    "Reads another page of a long tool result. Use it only when a tool result ends with a note that it continues, with the result ID from that note.",
  inputSchema: {
    type: "object",
    properties: {
      result: { type: "string", description: "The result ID from the note" },
      page: { type: "integer", minimum: 1, description: "The page to read" },
    },
    required: ["result", "page"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
}

export interface Interface {
  /** The content itself when Kiro takes it whole, else its first page. `extra` always goes along (user messages). */
  readonly first: (content: Content, extra?: Content) => Content
  readonly read: (input: unknown) => CallToolResult
}

export function make(): Interface {
  const results = new Map<string, Content[]>()

  function page(id: string, pages: readonly Content[], number: number): Content {
    const total = pages.length
    const next = number < total ? ` It continues: call ${TOOL.name} with {"result":"${id}","page":${number + 1}}.` : " This is the last page."
    return [
      ...pages[number - 1]!,
      { type: "text", text: `[Page ${number} of ${total} of a long tool result.${next}${number === 1 ? index(pages) : ""}]` },
    ]
  }

  return {
    first(content, extra = []) {
      if (length([...content, ...extra]) < KIRO_LIMIT) return [...content, ...extra]
      // Extra that would fill a page by itself is split like the rest, ahead of the result.
      const long = length(extra) > PAGE / 2
      const pages = split(long ? [...extra, ...content] : content, long ? PAGE : PAGE - length(extra))
      const id = randomBytes(3).toString("hex")
      results.set(id, pages)
      for (const old of [...results.keys()].slice(0, -KEEP)) results.delete(old)
      return [...page(id, pages, 1), ...(long ? [] : extra)]
    },
    read(input) {
      const { result, page: number } = (input ?? {}) as { result?: unknown; page?: unknown }
      const pages = typeof result === "string" ? results.get(result) : undefined
      if (!pages) return failure("This result is no longer available. Run the original tool again.")
      if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > pages.length)
        return failure(`This result has pages 1 to ${pages.length}.`)
      return { content: page(result as string, pages, number) }
    },
  }
}

// Blocks stay in order, and images stay with the text before them. Only text counts toward the limit.
function split(content: Content, first: number): Content[] {
  const pages: Content[] = [[]]
  let room = first
  const turn = () => {
    pages.push([])
    room = PAGE
  }
  for (const block of content) {
    if (block.type !== "text") {
      if (size(block) > room && pages.at(-1)!.length > 0) turn()
      pages.at(-1)!.push(block)
      room -= size(block)
      continue
    }
    let text = block.text
    // A block that fits on a page of its own is not cut.
    if (text.length + 1 > room && text.length < PAGE && pages.at(-1)!.length > 0) turn()
    while (text.length + 1 > room) {
      const end = cut(text, Math.max(1, room - 1))
      pages.at(-1)!.push({ type: "text", text: text.slice(0, end) })
      text = text.slice(end)
      turn()
    }
    if (!text) continue
    pages.at(-1)!.push({ type: "text", text })
    room -= text.length + 1
  }
  return pages.filter((blocks) => blocks.length > 0)
}

// The end of the last whole line within `limit`, unless that would waste much of the page.
function cut(text: string, limit: number) {
  const line = text.lastIndexOf("\n", limit - 1) + 1
  if (line > limit / 2) return line
  // Not between the halves of a surrogate pair
  const code = text.charCodeAt(limit - 1)
  return limit > 1 && code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit
}

// Where a PDF's pages are, so the model can go straight to one (pdf.ts writes the markers).
function index(pages: readonly Content[]) {
  const entries = pages.flatMap((blocks, i) => {
    const numbers = blocks.flatMap((block) => (block.type === "text" ? (/^--- Page (\d+) ---\n/.exec(block.text)?.[1] ?? []) : []))
    if (numbers.length === 0) return []
    return [`${i + 1}: ${numbers.length === 1 ? numbers[0] : `${numbers[0]}-${numbers.at(-1)}`}`]
  })
  if (entries.length === 0) return ""
  const text = ` PDF pages on each result page: ${entries.join(", ")}.`
  return text.length < NOTE ? text : ""
}

// Kiro joins text blocks with a line break.
function length(content: Content) {
  return content.reduce((total, block) => total + size(block), 0)
}

function size(block: Block) {
  if (block.type === "text") return block.text.length + 1
  if (block.type === "resource" && "text" in block.resource) return block.resource.text.length + 1
  return 0
}

function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] }
}
