export * as KiroTokens from "./tokens.js"

// New for kiro-agent (no claude-agent counterpart). Claude Agent SDK reports exact token counts; Kiro reports only its
// context use as a percentage, after each model call, and no output tokens. Local counts fill the gaps and are estimates.
// Claude's current tokenizer is unpublished. cl100k_base scaled by 1.611 is a published offline fit (LLM Tokens
// Atlas, 2026: cl100k_base vs Anthropic's count_tokens on claude-opus-4-7, R² = 0.9956). Every other model uses
// o200k_base as an approximation.

import { imageSize } from "image-size"
import type { Tiktoken } from "js-tiktoken/lite"

const CLAUDE_SCALE = 1.611
// Approximates Claude's image cost: pixels after scaling the long edge to at most 1568, divided by 750.
const IMAGE_LONG_EDGE = 1568
const IMAGE_PIXELS_PER_TOKEN = 750
const IMAGE_FALLBACK = 1_600

type Encoding = "cl100k_base" | "o200k_base"
const encoders = new Map<Encoding, Promise<Tiktoken>>()

export type Counter = (text: string) => number

// BPE merging slows down sharply inside one long pre-token: a run without whitespace (base64, minified code) or a run
// of whitespace (padding). 8,192 such characters take seconds on OpenCode's event loop, so those runs are estimated
// from their length instead.
const LONG_RUN = /\S{512,}|\s{512,}/g
const CHARS_PER_TOKEN_IN_RUNS = 3
const CHARS_PER_TOKEN_IN_SPACE = 8

export async function counter(model: string): Promise<Counter> {
  const claude = model.startsWith("claude")
  const encoder = await load(claude ? "cl100k_base" : "o200k_base")
  return (text) => {
    if (!text) return 0
    let runs = 0
    const rest = text.replace(LONG_RUN, (run) => {
      runs += Math.ceil(run.length / (/\s/.test(run[0]!) ? CHARS_PER_TOKEN_IN_SPACE : CHARS_PER_TOKEN_IN_RUNS))
      return " "
    })
    // Special-token text such as "<|endoftext|>" is counted as plain text instead of throwing.
    return Math.ceil(encoder.encode(rest, [], []).length * (claude ? CLAUDE_SCALE : 1)) + runs
  }
}

export function image(base64: string) {
  const size = (() => {
    try {
      return imageSize(Buffer.from(base64, "base64"))
    } catch {
      return undefined
    }
  })()
  if (!size?.width || !size.height) return IMAGE_FALLBACK
  const scale = Math.min(1, IMAGE_LONG_EDGE / Math.max(size.width, size.height))
  return Math.ceil((size.width * scale * size.height * scale) / IMAGE_PIXELS_PER_TOKEN)
}

// Loaded on first use; each rank table is a few MB.
function load(encoding: Encoding): Promise<Tiktoken> {
  const cached = encoders.get(encoding)
  if (cached) return cached
  const encoder = (async () => {
    const lite = await import("js-tiktoken/lite")
    const ranks =
      encoding === "cl100k_base"
        ? await import("js-tiktoken/ranks/cl100k_base")
        : await import("js-tiktoken/ranks/o200k_base")
    return new lite.Tiktoken(ranks.default)
  })()
  encoders.set(encoding, encoder)
  return encoder
}
