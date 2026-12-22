export * as KiroStatus from "./status.js"

// Adapted from claude-agent's claude/status.ts (opencode 2.6.6, b7df6670); config-folder handling removed.

import { Effect, Queue, Semaphore, Stream, SubscriptionRef } from "effect"
import type { KiroIO } from "./io.js"
import { KiroProbe } from "./probe.js"
import { KiroQueryOptions } from "./query-options.js"

type ContextWindow = { readonly id: string; readonly window: number }
type Switch = { readonly type: "context"; readonly configDir?: string; readonly context: ContextWindow }
type Ready = {
  readonly type: "ready"
  readonly probe: KiroProbe.Result
  readonly configDir?: string
  readonly fromChat?: boolean
  readonly context?: ContextWindow
}

export type State =
  | { readonly type: "checking" }
  | { readonly type: "missing" }
  | { readonly type: "failed"; readonly message: string }
  | Ready

export interface Interface {
  readonly state: SubscriptionRef.SubscriptionRef<State>
  readonly updates: Stream.Stream<Ready | Switch>
  readonly refresh: () => Effect.Effect<void>
  // What a chat's own process found on startup or a model switch
  readonly report: (next: State | Switch) => Effect.Effect<void>
}

export const make = Effect.fn("KiroStatus.make")(function* (
  io: KiroIO.Interface,
  connection: () => Effect.Effect<Record<string, string>>,
) {
  const state = yield* SubscriptionRef.make<State>({ type: "checking" })
  const lock = yield* Semaphore.make(1)
  // Login has a current state, but the catalog needs every measurement in order.
  const updates = yield* Queue.unbounded<Ready | Switch>()
  const publish = Effect.fn(function* (next: State | Switch) {
    if (next.type !== "context") yield* SubscriptionRef.set(state, next)
    if (next.type === "ready" || next.type === "context") yield* Queue.offer(updates, next)
  })

  // Serialized so a reconnect checks again after startup, rather than racing it with an older account snapshot.
  const refresh = Effect.fn("KiroStatus.refresh")(function* () {
    const executable = io.which()
    if (!executable) return yield* SubscriptionRef.set(state, { type: "missing" })
    const env = yield* connection()
    const next = yield* KiroProbe.run(KiroQueryOptions.base({ executable, io, connection: env })).pipe(
      Effect.timeoutOrElse({
        duration: "45 seconds",
        orElse: () => Effect.fail(new KiroProbe.ProbeError({ cause: new Error("kiro-cli did not answer within 45 seconds") })),
      }),
      Effect.map((probe): State => {
        // claude-agent checks the version when a chat starts; kiro-cli reports it only on the command line.
        const tooOld = KiroProbe.versionError(probe.version)
        return tooOld ? { type: "failed", message: tooOld.message } : { type: "ready", probe }
      }),
      Effect.catch((error) =>
        Effect.logWarning("Kiro login check failed", { cause: error.cause }).pipe(
          Effect.as<State>({
            type: "failed",
            message: error.cause instanceof Error ? error.cause.message : String(error.cause),
          }),
        ),
      ),
    )
    yield* publish(next)
  }, lock.withPermit)

  // kiro-agent has one account, so every chat reports for the provider (claude-agent filters by config folder here).
  const report = Effect.fn("KiroStatus.report")(function* (next: State | Switch) {
    yield* publish(next)
  })

  return { state, updates: Stream.fromQueue(updates), refresh, report } satisfies Interface
})
