export * as KiroAgentError from "./kiro-agent-error.js"

// Adapted from claude-agent's language-model/claude-agent-error.ts (opencode 2.6.6, b7df6670). Kiro reports failures as ACP
// errors with no rate-limit events, so a spent allowance is recognized from the error text.

import type { KiroMessages } from "../kiro/messages.js"

export class Failure extends Error {
  constructor(
    message: string,
    readonly limited: boolean,
    /** How long until the refused usage window resets. Kiro does not report it. */
    readonly retryAfterMs?: number,
    /** The rejected usage window as JSON. Kiro does not report it. */
    readonly body?: string,
  ) {
    super(message)
  }
}

const LIMITED = /\b(credits?|quota|usage limit|limit reached|overage)\b/i

// Only a turn's final result counts as a failure. kiro-cli owns any retries before it.
export function make() {
  return (message: KiroMessages.Message): Failure | undefined => {
    if (message.type !== "result") return
    if (message.subtype === "success" && !message.is_error) return
    const text = (message.subtype === "success" ? message.result : message.errors.join("\n")).replaceAll(
      "run `kiro-cli login` first",
      "run `kiro-cli login` in a terminal",
    )
    if (text) return new Failure(text, LIMITED.test(text))
    return new Failure("Kiro could not finish its reply", false)
  }
}
