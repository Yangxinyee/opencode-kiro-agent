export * as KiroProbe from "./probe.js"

// Adapted from claude-agent's claude/probe.ts (opencode 2.6.6, b7df6670). Claude Agent SDK reports the account and models from a
// query that never sends a prompt; kiro-cli reports them with `whoami` and `chat --list-models`. No model call is made.

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { Effect, Schema } from "effect"
import type { KiroQueryOptions } from "./query-options.js"

const execFileAsync = promisify(execFile)

export interface Model {
  readonly value: string
  readonly displayName: string
  readonly description: string
  contextWindow?: number
  /** Credits per unit of work, relative to Kiro's Auto model. */
  rate?: number
}

export interface Account {
  readonly loggedIn: boolean
  readonly email?: string
  readonly accountType?: string
}

export interface Result {
  readonly version: string | undefined
  readonly account: Account
  readonly models: readonly Model[]
}

export class ProbeError extends Schema.TaggedError<ProbeError>()("KiroProbe.ProbeError", {
  cause: Schema.Defect(),
}) {}

// The ACP V3 engine, `_meta.kiro` session options and Tool Search settings this provider relies on were verified on it.
const MINIMUM_VERSION = "3.13.0"

export function versionError(version: string | undefined) {
  if (version && atLeast(version, MINIMUM_VERSION)) return
  const message = version
    ? `kiro-cli ${version} is too old; ${MINIMUM_VERSION} or later is required.`
    : "kiro-cli did not report its version, so compatibility could not be checked."
  return new Error(`${message} Run \`kiro-cli update\`.`)
}

// Compares release numbers like 3.13.0. A pre-release or build suffix is ignored.
function atLeast(version: string, minimum: string) {
  const parse = (value: string) => value.split(/[-+]/)[0].split(".").map(Number)
  const current = parse(version)
  const required = parse(minimum)
  const index = required.findIndex((part, position) => (current[position] ?? 0) !== part)
  return index === -1 || (current[index] ?? 0) > required[index]
}

// The installed CLI does not change while OpenCode runs, so each executable is checked once.
const checked = new Map<string, Promise<void>>()

export function checkVersion(executable: string) {
  let check = checked.get(executable)
  if (!check) {
    check = execFileAsync(executable, ["--version"], { timeout: 15_000 }).then((out) => {
      const error = versionError(/(\d+\.\d+\.\d+\S*)/.exec(out.stdout)?.[1])
      if (error) throw error
    })
    // A failed check runs again next time, for example after `kiro-cli update`.
    check.catch(() => checked.delete(executable))
    checked.set(executable, check)
  }
  return check
}

const ModelList = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      model_id: Schema.String,
      model_name: Schema.String,
      description: Schema.optional(Schema.String),
      context_window_tokens: Schema.optional(Schema.Number),
      rate_multiplier: Schema.optional(Schema.Number),
    }),
  ),
})

const Whoami = Schema.Struct({ accountType: Schema.optional(Schema.String), email: Schema.optional(Schema.String) })

export const run = Effect.fn("KiroProbe.run")(function* (launch: KiroQueryOptions.Launch) {
  const exec = (args: string[]) =>
    Effect.tryPromise({
      try: (signal) => execFileAsync(launch.executable, args, { env: launch.env, timeout: 15_000, signal }),
      catch: (cause) => new ProbeError({ cause }),
    })
  const version = yield* exec(["--version"]).pipe(
    Effect.map((out) => /(\d+\.\d+\.\d+\S*)/.exec(out.stdout)?.[1]),
    Effect.orElseSucceed(() => undefined),
  )
  // whoami exits non-zero when nobody is logged in.
  const account = yield* exec(["whoami", "--format", "json"]).pipe(
    Effect.map((out): Account => {
      const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Whoami))(out.stdout.trim())
      return parsed._tag === "Some" ? { loggedIn: true, ...parsed.value } : { loggedIn: true }
    }),
    Effect.orElseSucceed((): Account => ({ loggedIn: false })),
  )
  if (!account.loggedIn) return { version, account, models: [] } satisfies Result
  const listed = yield* exec(["chat", "--list-models", "--format", "json"])
  const decoded = yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Schema.fromJsonString(ModelList))(listed.stdout.trim()),
    catch: (cause) => new ProbeError({ cause }),
  })
  const models = decoded.models.map(
    (model): Model => ({
      value: model.model_id,
      displayName: model.model_name,
      description: model.description ?? "",
      contextWindow: model.context_window_tokens,
      rate: model.rate_multiplier,
    }),
  )
  return { version, account, models } satisfies Result
})

// Kiro reports context windows with the model list, so a chat never has to measure them.
export function supportsContext(_version: string | undefined) {
  return false
}

export function isLoggedIn(account: Account) {
  return account.loggedIn
}

export function loginMessage(_configDir?: string) {
  return "Kiro is not signed in. Run `kiro-cli login` in a terminal, then try again."
}
