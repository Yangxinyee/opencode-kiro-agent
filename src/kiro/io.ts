export * as KiroIO from "./io.js"

// Adapted from claude-agent's claude/io.ts (opencode 2.6.6, b7df6670).
// Kiro keeps its sessions in its own store and restores them with ACP `session/load`, as Claude Code resumes a
// transcript. Kiro asks clients not to read that store, so existence is left to session/load (see sessions.ts), and a
// session is deleted with `kiro-cli chat --delete-session`. Forking at a message is not used: a changed history gets a
// new Kiro session with the history replayed (sync/catch-up.ts), as claude-agent does when it cannot fork.

import { execFile, type ChildProcess, type SpawnOptions } from "node:child_process"
import { homedir } from "node:os"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

interface Launch {
  readonly executable: string
  readonly env: Record<string, string | undefined>
}

// How chats find, start and clean up `kiro-cli`, in one place so it can be replaced with a fake.
export interface Interface {
  // Undefined uses node's own spawn
  readonly spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  readonly which: () => string | undefined
  // Before our isolation settings
  readonly env: () => Record<string, string | undefined>
  readonly fork: (
    sessionID: string,
    messageID: string,
    configDir?: string,
  ) => Promise<{ readonly sessionID: string; readonly messages: ReadonlyMap<string, string> } | undefined>
  // Kiro's session commands need the same sign-in as a chat.
  readonly remove: (sessionID: string, launch: Launch) => Promise<void>
}

export const real: Interface = {
  which: () => process.env.OPENCODE_KIRO_PATH || which("kiro-cli") || undefined,
  env: () => process.env,
  fork: async () => undefined,
  remove: async (sessionID, launch) => {
    await execFileAsync(launch.executable, ["chat", "--delete-session", sessionID], {
      // Works from any folder; the project's own may be gone by now.
      cwd: homedir(),
      env: launch.env,
      timeout: 15_000,
    }).catch((error: { stderr?: unknown }) => {
      // Already gone counts as deleted, or a queued deletion would be retried forever. kiro-cli 3.13 says
      // "chat session <id> not found"; a missing login is a different message and stays an error.
      if (typeof error.stderr === "string" && error.stderr.includes(`chat session ${sessionID} not found`)) return
      throw error
    })
  },
}

// OpenCode's server runs on Bun, which ships `which`.
function which(command: string) {
  const bun = (globalThis as { Bun?: { which(command: string): string | null } }).Bun
  return bun?.which(command) ?? undefined
}
