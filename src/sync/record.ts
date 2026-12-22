export * as SessionRecord from "./record.js"

// Adapted from claude-agent's sync/record.ts (opencode 2.6.6, b7df6670). Added for Kiro: systemHash, effort, superseded
// and the queue of failed deletions.

import { Effect, Option, Schema } from "effect"

const Checkpoint = Schema.Struct({ hash: Schema.String, kiroMessageID: Schema.optional(Schema.String) })
export type Checkpoint = typeof Checkpoint.Type
const Record = Schema.Struct({
  kiroSessionID: Schema.String,
  history: Schema.optional(Schema.Array(Checkpoint)),
  // After cancellation, Kiro owns the partial reply; history ends at the input it received.
  interrupted: Schema.optional(Schema.Boolean),
  // The OpenCode instructions the Kiro session holds (kiro-agent: ACP has no system prompt, so they ride in a prompt)
  systemHash: Schema.optional(Schema.String),
  // The effort variant the Kiro session was last set to; Kiro cannot go back to its default (kiro-agent)
  effort: Schema.optional(Schema.String),
  // Kiro sessions this chat used before and that could not be deleted yet (kiro-agent)
  superseded: Schema.optional(Schema.Array(Schema.String)),
})
export type Record = typeof Record.Type

export interface Storage {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: Record | readonly string[]) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<void>
  readonly scan: (options: { readonly prefix: string }) => Effect.Effect<{
    readonly entries: readonly { readonly key: string }[]
  }>
}

// Kiro sessions whose deletion failed, retried at start and after each finished turn (kiro-agent)
const ORPHANS = "orphans"
const Orphans = Schema.Array(Schema.String)

export function make(storage: Storage) {
  return {
    orphans: Effect.fn("SessionRecord.orphans")(function* () {
      return Option.getOrElse(Schema.decodeUnknownOption(Orphans)(yield* storage.get(ORPHANS)), (): readonly string[] => [])
    }),
    setOrphans: (ids: readonly string[]) => (ids.length > 0 ? storage.set(ORPHANS, ids) : storage.remove(ORPHANS)),
    get: Effect.fn("SessionRecord.get")(function* (sessionID: string, configDir?: string) {
      const saved = Schema.decodeUnknownOption(Record)(yield* storage.get(key(sessionID, configDir)))
      return Option.getOrUndefined(saved)
    }),
    set: (sessionID: string, record: Record, configDir?: string) => storage.set(key(sessionID, configDir), record),
    remove: Effect.fn("SessionRecord.remove")(function* (sessionID: string) {
      yield* storage.remove(key(sessionID))
      const folders = yield* storage.scan({ prefix: `${key(sessionID)}:` })
      for (const entry of folders.entries) yield* storage.remove(entry.key)
    }),
  }
}

// A chat keeps one record per folder (kept from claude-agent; kiro-agent always uses one).
function key(sessionID: string, configDir?: string) {
  return configDir ? `sessions/${sessionID}:${configDir}` : `sessions/${sessionID}`
}
