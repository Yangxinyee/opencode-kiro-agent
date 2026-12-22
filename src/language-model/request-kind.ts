export * as RequestKind from "./request-kind.js"

// Adapted from claude-agent's language-model/request-kind.ts (opencode 2.6.6, b7df6670): header names only.

export const HEADER = "x-opencode-kiro-agent-kind"
export const SESSION_HEADER = "x-opencode-session-id"
export const FORK_HEADER = "x-opencode-kiro-agent-fork-source"
