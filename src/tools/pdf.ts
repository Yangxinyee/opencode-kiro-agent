export * as ToolPDF from "./pdf.js"

// New for kiro-agent (no claude-agent counterpart). claude-agent hands documents to Claude through a PostToolUse hook
// that swaps in Anthropic document blocks, and Claude then sees every page as its text plus an image. Kiro has no such
// hook, and its MCP client drops PDF resources from tool results (docs/DESIGN.md section 4), while it does read
// images there. So a PDF becomes the same thing built here: each page's text, plus page images up to Kiro's image
// limit.

import type { CallToolResult } from "@modelcontextprotocol/server"

type Content = CallToolResult["content"]
type Block = Content[number]

// Claude's own limit for one request (1M context), so a PDF Claude could read is never cut short here
const MAX_PAGES = 600
// Kiro keeps at most this many images in one request and drops the oldest beyond it (docs/DESIGN.md section 4).
export const MAX_IMAGES = 100
const LONG_EDGE = 1024
// A page with less text than this is treated as scanned, so it gets an image before pages whose text says it all
const SCANNED_CHARS = 20

// Page images for a model with this context window: Kiro's limit at 1M tokens, fewer for smaller windows (each image is
// about 1,100 tokens), never fewer than 20.
export function imageBudget(contextWindow: number | undefined) {
  if (!contextWindow) return 20
  return Math.min(MAX_IMAGES, Math.max(20, Math.floor(contextWindow / 10_000)))
}

export async function expand(content: Content, images = MAX_IMAGES): Promise<Content> {
  if (!content.some(isPDF)) return content
  const blocks: Content = []
  for (const block of content) blocks.push(...(isPDF(block) ? await convert(block, images) : [block]))
  return blocks
}

function isPDF(block: Block): block is Extract<Block, { type: "resource" }> {
  return block.type === "resource" && block.resource.mimeType === "application/pdf" && "blob" in block.resource
}

async function convert(block: Extract<Block, { type: "resource" }>, images: number): Promise<Content> {
  const name = decodeURIComponent(block.resource.uri.split("/").pop() || "document.pdf")
  const blob = "blob" in block.resource ? block.resource.blob : ""
  const { getDocumentProxy, extractText, renderPageAsImage } = await import("unpdf")
  const opened = await getDocumentProxy(new Uint8Array(Buffer.from(blob, "base64"))).then(
    (document) => ({ document }),
    (error: unknown) => ({ error }),
  )
  // Kiro still gets the original resource, which it may or may not read.
  if ("error" in opened) return [{ type: "text", text: `[PDF ${name} could not be opened: ${reason(opened.error)}]` }, block]
  const pdf = opened.document
  try {
    const total = pdf.numPages
    const pages = Array.from({ length: Math.min(total, MAX_PAGES) }, (_, index) => index + 1)
    // Each page on its own, so one bad page does not lose the others.
    const texts = new Map<number, string>()
    for (const number of pages)
      texts.set(
        number,
        await extractText(pdf, { pages: [number], mergePages: true }).then(
          (result) => result.text,
          (error: unknown) => `[text could not be extracted: ${reason(error)}]`,
        ),
      )
    // Scanned pages first: their image is all there is. The rest in page order.
    const scanned = new Set(pages.filter((number) => texts.get(number)!.trim().length < SCANNED_CHARS))
    const pictured = new Set([...scanned, ...pages.filter((number) => !scanned.has(number))].slice(0, images))
    const textOnly = pages.filter((number) => !pictured.has(number))
    // Pages with almost no text (most likely scans) past the image budget: nothing useful of them reaches the model.
    const unread = textOnly.filter((number) => scanned.has(number))
    const notes = [
      `${total} page${total === 1 ? "" : "s"}, shown as each page's extracted text`,
      textOnly.length === 0
        ? "and an image of every page"
        : `and page images except for pages ${ranges(textOnly)} (at most ${images} page images per PDF; those pages are text only)`,
      ...(unread.length > 0
        ? [
            `pages ${ranges(unread)} have little or no text (probably scanned) and no image, so their content is NOT available; tell the user and suggest splitting the PDF into parts of at most ${images} pages`,
          ]
        : []),
      ...(total > pages.length ? [`pages after ${pages.length} are left out`] : []),
    ]
    const blocks: Content = [{ type: "text", text: `[PDF ${name}: ${notes.join(", ")}]` }]
    for (const number of pages) {
      blocks.push({ type: "text", text: `--- Page ${number} ---\n${texts.get(number)}` })
      if (!pictured.has(number)) continue
      const png = await pdf
        .getPage(number)
        .then((page) => {
          const viewport = page.getViewport({ scale: 1 })
          return renderPageAsImage(pdf, number, {
            canvasImport: () => import("@napi-rs/canvas"),
            scale: LONG_EDGE / Math.max(viewport.width, viewport.height),
          })
        })
        .catch((error: unknown) => reason(error))
      blocks.push(
        typeof png === "string"
          ? { type: "text", text: `[page ${number} could not be rendered: ${png}]` }
          : { type: "image", mimeType: "image/png", data: Buffer.from(png).toString("base64") },
      )
    }
    return blocks
  } finally {
    // unpdf leaves a caller-made document to the caller; destroying its loading task frees the worker and buffers.
    await pdf.loadingTask.destroy().catch(() => {})
  }
}

// 3, 4, 5, 9 -> "3-5, 9"
function ranges(numbers: readonly number[]) {
  const parts: string[] = []
  for (let i = 0; i < numbers.length; i++) {
    const start = numbers[i]!
    while (i + 1 < numbers.length && numbers[i + 1] === numbers[i]! + 1) i++
    parts.push(start === numbers[i] ? `${start}` : `${start}-${numbers[i]}`)
  }
  return parts.join(", ")
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
