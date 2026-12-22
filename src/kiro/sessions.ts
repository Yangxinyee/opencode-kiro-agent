export * as KiroSessions from "./sessions.js"

// Adapted from claude-agent's claude/sessions.ts (opencode 2.6.6, b7df6670). The session registry, tool parking and
// history sync are the template's; resume, effort changes and session deletion follow Kiro's rules. Claude-only parts
// (config folders, transcript fork, the init message) are removed.

import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3TextPart,
  LanguageModelV3ToolCallPart,
} from "@ai-sdk/provider"
import { Effect, Fiber, Semaphore } from "effect"
import { KiroIO } from "./io.js"
import type { KiroMessages } from "./messages.js"
import { KiroProbe } from "./probe.js"
import type { KiroStatus } from "./status.js"
import { KiroQueryOptions } from "./query-options.js"
import { KiroSession } from "./session.js"
import { SessionRecord } from "../sync/record.js"
import { Checkpoints } from "../sync/checkpoints.js"
import { SyncDecision } from "../sync/decide.js"
import { CatchUp } from "../sync/catch-up.js"
import { ConvertToKiroMessage } from "../language-model/convert-to-kiro-message.js"
import { PendingTools } from "../tools/pending.js"
import { ToolNames } from "../tools/names.js"
import { ToolResult } from "../tools/result.js"

export const HANDOVER_MS = 10_000
export const IDLE_MS = 5 * 60_000

export interface Request {
  // Only primary calls have one. Side calls run in a throwaway process.
  readonly sessionID?: string
  // Native OpenCode fork lineage, or the session supplying a compaction/generate snapshot.
  readonly sourceID?: string
  readonly model: string
  readonly effort?: KiroMessages.EffortLevel
  readonly maxOutputTokens?: number
  readonly connection?: Readonly<Record<string, string>>
  readonly system: string
  // The model's context window, for turning Kiro's context percentage into tokens
  readonly contextWindow?: number
  readonly prompt: LanguageModelV3Prompt
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly emit: (message: KiroMessages.Message) => void
}

interface LiveProcess {
  readonly session: KiroSession.Interface
  readonly pending: PendingTools.Interface
  model: string
  effort?: KiroMessages.EffortLevel
  // Settings that need a new process to change. The model, and one effort variant to another, change on the running one.
  readonly launch: string
  waiting?: string[]
}

interface ToolContinuation {
  readonly end: number
  readonly results: Array<{ id: string; result: ToolResult.Result }>
}

interface Entry {
  readonly lock: Semaphore.Semaphore
  process?: LiveProcess
  record?: SessionRecord.Record
  // The next turn must start a new Kiro session even though a record is stored (kiro-agent: a refused prompt, or an
  // effort variant dropped). The stored record stays until then, so its Kiro session can still be deleted.
  fresh?: boolean
  configDir?: string
  idle?: Fiber.Fiber<void, never>
  active?: Fiber.Fiber<unknown, unknown>
}

export interface Interface {
  readonly run: (request: Request) => Effect.Effect<void, Error>
  // OpenCode stopped running the session, so a turn still waiting for tool results will not get them.
  readonly idle: (sessionID: string) => Effect.Effect<void>
  // Stops the session's process in the background. The next request loads the Kiro session in a new one.
  readonly retire: (sessionID: string) => Effect.Effect<void>
  // OpenCode deleted the session, so nothing can resume it.
  readonly remove: (sessionID: string) => Effect.Effect<void>
}

// Kiro has no way back to its own default effort once one is set, so moving between a variant and none needs a new
// process (claude-agent changes effort on the running one).
const launch = (request: Request) =>
  JSON.stringify([request.maxOutputTokens, request.connection, request.system, request.tools, request.effort === undefined])

const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: toError })
const attemptSync = <A>(run: () => A) => Effect.try({ try: run, catch: toError })

export function registry() {
  const entries = new Map<string, Entry>()
  // Side calls share startup/draining with chat, but are tracked only until their request ends.
  const temporary = new Set<Entry>()
  let owners = 0
  let handover: Fiber.Fiber<void, never> | undefined
  // Session records are written by a turn's end and, for a refused prompt, by a callback that no request awaits. One
  // writer at a time, so a check and the write that depends on it cannot interleave with the other writer.
  const writing = Semaphore.makeUnsafe(1)
  // Rejection marks still being written; read and shut down only after them
  const marking = new Set<Promise<void>>()
  const marked = Effect.promise(() => Promise.all(marking))

  const interrupt = Effect.fn("KiroSessions.interrupt")(function* (entry: Entry) {
    const process = entry.process
    if (!process) return
    yield* attempt(() => process.session.interrupt())
    process.pending.clear()
    process.waiting = undefined
  }, Effect.uninterruptible)

  const stop = Effect.fn("KiroSessions.stop")(function* (entry: Entry) {
    const process = entry.process
    if (!process) return
    yield* attempt(() => process.session.stop()).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.pending.clear()
          entry.process = undefined
        }),
      ),
    )
  }, Effect.uninterruptible)

  const armIdle = Effect.fn("KiroSessions.armIdle")(function* (entry: Entry, delay: number = IDLE_MS) {
    if (entry.idle) yield* Fiber.interrupt(entry.idle)
    entry.idle = yield* Effect.sleep(delay).pipe(
      Effect.andThen(entry.lock.withPermit(stop(entry))),
      Effect.catch((error) => Effect.logWarning(error)),
      Effect.forkDetach,
    )
  })

  const closeEntry = Effect.fn("KiroSessions.closeEntry")(function* (entry: Entry) {
    if (entry.active) yield* Fiber.interrupt(entry.active)
    // The active turn's finalizer can install a new idle timer.
    if (entry.idle) yield* Fiber.interrupt(entry.idle)
    yield* entry.lock.withPermit(stop(entry)).pipe(Effect.catch((error) => Effect.logWarning(error)))
  })

  const closeEntries = Effect.fn("KiroSessions.closeEntries")(function* () {
    for (const entry of [...entries.values(), ...temporary]) yield* closeEntry(entry)
    entries.clear()
  })

  const cancelHandover = Effect.fn("KiroSessions.cancelHandover")(function* () {
    if (!handover) return
    yield* Fiber.interrupt(handover)
    handover = undefined
  })

  const close = Effect.fn("KiroSessions.close")(function* () {
    yield* cancelHandover()
    yield* closeEntries()
    yield* marked
  })

  const attach = Effect.fn("KiroSessions.attach")(function* (input: {
    readonly io: KiroIO.Interface
    readonly status: KiroStatus.Interface
    readonly storage: SessionRecord.Storage
    readonly directory: string
    // The provider's sign-in settings, for kiro-cli commands run outside a chat (deleting a Kiro session)
    readonly connection: () => Effect.Effect<Record<string, string>>
  }) {
    const scope = yield* Effect.scope
    const records = SessionRecord.make(input.storage)
    const removeKiro = Effect.fn("KiroSessions.removeKiro")(function* (kiroSessionID: string) {
      const executable = input.io.which()
      // Kept for later rather than counted as deleted
      if (!executable) return yield* Effect.fail(new Error("kiro-cli is not installed, so the Kiro session was kept"))
      const connection = yield* input.connection()
      const env = KiroQueryOptions.base({ executable, io: input.io, connection }).env
      yield* attempt(() => input.io.remove(kiroSessionID, { executable, env }))
    })
    // Marks the chat's record for a fresh start after Kiro refused a prompt in `kiroSessionID`: no history (SyncDecision
    // treats that as fresh) but the session ID, so the refused session is deleted once a new one replaces it. A record
    // that already names a newer Kiro session is left alone, with the refused one queued for deletion.
    const invalidate = Effect.fn("KiroSessions.invalidate")(function* (sessionID: string, kiroSessionID: string | undefined) {
      const stored = yield* records.get(sessionID, undefined)
      const id = kiroSessionID ?? stored?.kiroSessionID
      if (!id) return
      if (stored && stored.kiroSessionID !== id) {
        const superseded = [...new Set([...(stored.superseded ?? []), id])]
        return yield* records.set(sessionID, { ...stored, superseded }, undefined)
      }
      yield* records.set(sessionID, { kiroSessionID: id, history: [], ...(stored?.superseded && { superseded: stored.superseded }) }, undefined)
    })
    // Deletes Kiro sessions and returns the ones that could not be deleted, to try again later.
    const retireKiro = Effect.fn("KiroSessions.retireKiro")(function* (ids: readonly string[]) {
      const left: string[] = []
      for (const id of ids) {
        const removed = yield* removeKiro(id).pipe(
          Effect.as(true),
          Effect.catch((error) => Effect.logWarning(error).pipe(Effect.as(false))),
        )
        if (!removed) left.push(id)
      }
      return left
    })
    // Kiro sessions whose deletion failed before (offline, signed out, kiro-cli missing). Tried at start and after each
    // saved turn: at start the config may not have applied the API key yet, and a finished turn shows it works.
    let retrying = false
    const retryOrphans = Effect.gen(function* () {
      if (retrying) return
      retrying = true
      yield* Effect.gen(function* () {
        const orphans = yield* records.orphans()
        if (orphans.length === 0) return
        const left = yield* retireKiro(orphans)
        const latest = yield* records.orphans()
        yield* records.setOrphans([...new Set([...left, ...latest.filter((id) => !orphans.includes(id))])])
      }).pipe(
        Effect.catch((error) => Effect.logWarning(error)),
        Effect.ensuring(Effect.sync(() => (retrying = false))),
      )
    })
    yield* retryOrphans.pipe(Effect.forkIn(scope))
    owners++
    yield* cancelHandover()
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        owners--
        if (owners !== 0) return
        if (entries.size === 0 && temporary.size === 0) return
        handover = yield* Effect.sleep(HANDOVER_MS).pipe(Effect.andThen(closeEntries()), Effect.forkDetach)
      }),
    )

    const open = Effect.fn("KiroSessions.open")(function* (entry: Entry, request: Request) {
      const starting = !entry.process
      // A cancel can only land while waiting for ready, so a started process is always recorded and stopped.
      const opened = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!entry.process) {
            const executable = input.io.which()
            if (!executable) {
              yield* input.status.report({ type: "missing" })
              return yield* Effect.fail(new Error("Install kiro-cli (https://kiro.dev/docs/cli) and sign in first"))
            }
            // A chat can start before the background check has seen the CLI, so its version is checked here too.
            yield* attempt(() => KiroProbe.checkVersion(executable))
            const pending = PendingTools.make()
            const session = yield* attempt(async () =>
              KiroSession.start(
                await KiroQueryOptions.session({
                  executable,
                  io: input.io,
                  connection: request.connection,
                  directory: input.directory,
                  model: request.model,
                  effort: request.effort,
                  system: request.system,
                  tools: request.tools,
                  pending,
                  persist: request.sessionID !== undefined,
                  resume: entry.record?.kiroSessionID,
                  instructions: entry.record?.systemHash,
                  contextWindow: request.contextWindow,
                  onRejected: (kiroSessionID) => {
                    entry.record = undefined
                    entry.fresh = true
                    // Kept across restarts too: an empty history makes the next turn start a new Kiro session.
                    if (!request.sessionID) return
                    const write = Effect.runPromise(
                      writing.withPermit(invalidate(request.sessionID, kiroSessionID)).pipe(
                        Effect.catchCause((cause) => Effect.logWarning(cause)),
                      ),
                    )
                    marking.add(write)
                    void write.finally(() => marking.delete(write))
                  },
                }),
              ),
            )
            entry.process = { session, pending, model: request.model, effort: request.effort, launch: launch(request) }
          }
          const process = entry.process
          const probe = yield* restore(
            attempt(() => process.session.ready).pipe(
              Effect.timeoutOrElse({
                duration: "60 seconds",
                orElse: () => Effect.fail(new Error("kiro-cli did not start within 60 seconds")),
              }),
            ),
          ).pipe(Effect.onError(() => stop(entry).pipe(Effect.ignore)))
          return { process, probe }
        }),
      )
      const process = opened.process
      // Apply controls before sending input or releasing parked tool results.
      const switching = process.model !== request.model
      if (switching) {
        yield* attempt(() => process.session.setModel(request.model, request.contextWindow))
        process.model = request.model
        // Kiro can fall back to the new model's default effort, so the variant is set again below.
        process.effort = undefined
      }
      if (starting || switching) {
        const configDir = undefined
        const loggedIn = KiroProbe.isLoggedIn(opened.probe.account)
        const report = (window?: number) => {
          const context = window ? { id: request.model, window } : undefined
          if (starting)
            return input.status.report({ type: "ready", probe: opened.probe, configDir, fromChat: true, context })
          if (context) return input.status.report({ type: "context", configDir, context })
          return Effect.void
        }
        if (request.sessionID && loggedIn && KiroProbe.supportsContext(opened.probe.version)) {
          // Start the control on the selected model, but don't hold the prompt for its reply.
          yield* attempt(process.session.contextWindow).pipe(
            Effect.timeout("1 second"),
            Effect.orElseSucceed(() => undefined),
            Effect.flatMap(report),
            Effect.forkIn(scope, { startImmediately: true }),
          )
        } else {
          yield* report()
        }
        // Fail before sending the prompt with a message that says how to sign in.
        if (!loggedIn) {
          yield* stop(entry)
          return yield* Effect.fail(new Error(KiroProbe.loginMessage(configDir)))
        }
      }
      if (process.effort !== request.effort) {
        yield* attempt(() => process.session.setEffort(request.effort))
        process.effort = request.effort
      }
      return process
    })

    const turn = Effect.fn("KiroSessions.turn")(function* (
      entry: Entry,
      request: Request,
      start: number,
      continuation?: ToolContinuation,
    ) {
      // Validate before opening a process: a rejected rebuild must not pair an empty process with the old record.
      let content = yield* attemptSync(() => {
        if (request.sessionID || entry.record) return CatchUp.content(request.prompt, continuation?.end ?? start)
        return ConvertToKiroMessage.content(request.prompt)
      })
      // Kiro can end a parked turn while open() changes the model or effort, and the change itself may then fail.
      // The tool results have nowhere to go, so a new process gets the whole history.
      const parkedEnded = () => continuation !== undefined && entry.process !== undefined && !entry.process.session.running
      const live = yield* open(entry, request).pipe(
        Effect.catch((error) => (parkedEnded() ? Effect.succeed(undefined) : Effect.fail(error))),
      )
      if (!live || parkedEnded()) {
        yield* stop(entry)
        entry.record = undefined
        return "rebuild" as const
      }
      // A chat's Kiro session that holds nothing yet (new, or Kiro no longer had the one to load) gets the whole
      // history. Asked of the session, not of this turn's start: a cancelled turn leaves the process running without
      // having sent anything, and the next turn may have read the old record back.
      if (request.sessionID && live.session.unseeded) {
        entry.record = undefined
        content = yield* attemptSync(() => CatchUp.content(request.prompt, 0))
      }
      const session = live.session

      const addsUserMessage = !continuation || content.length > 0
      const userID = addsUserMessage ? crypto.randomUUID() : undefined

      const reply: Array<LanguageModelV3TextPart | LanguageModelV3ToolCallPart> = []
      const toolMessages = new Map<string, string>()
      const seen = new Set<string>()
      let messageID: string | undefined
      const waiting: string[] = []

      let rejected = false
      const emit = (message: KiroMessages.Message) => {
        if (message.type === "result" && message.subtype === "error_during_execution") rejected = true
        if (
          message.type === "assistant" &&
          message.parent_tool_use_id === null &&
          !message.error &&
          !seen.has(message.uuid)
        ) {
          seen.add(message.uuid)
          messageID = message.uuid
          for (const part of message.message.content) {
            if (part.type === "text") {
              reply.push({ type: "text", text: part.text })
              continue
            }
            if (part.type !== "tool_use") continue
            const name = ToolNames.original(part.name, request.tools)
            if (!name && part.name.startsWith(ToolNames.PREFIX)) {
              // A tool removed after this process started is still on its tool server; answer here so the turn goes on.
              live.pending.expect(part.id, part.name)
              live.pending.resolve(part.id, {
                mcp: { isError: true, content: [{ type: "text", text: "This tool is no longer available." }] },
                replacement: undefined,
              })
            }
            if (!name) continue
            live.pending.expect(part.id, part.name)
            waiting.push(part.id)
            reply.push({ type: "tool-call", toolCallId: part.id, toolName: name, input: part.input })
          }
        }
        request.emit(message)
      }

      let completed = false
      let interrupted = false
      let started = false
      let parked = false
      const step = Effect.gen(function* () {
        if (!continuation) session.begin(content, userID)
        if (continuation) {
          if (userID !== undefined) session.addUser(content, userID)
          for (const item of continuation.results) {
            live.pending.resolve(item.id, item.result)
          }
        }
        started = true
        const outcome = yield* attempt(() => session.readStep(emit, request.tools))
        parked = outcome === "tools"
        completed = true
        live.waiting = parked ? waiting : undefined
      })

      // A tool boundary ends only the OpenCode step; the Kiro turn waits for the results. Anything else interrupts and drains it.
      const interruptUnlessParked = Effect.gen(function* () {
        if (parked) return
        yield* interrupt(entry).pipe(Effect.orDie)
      })

      const saveRecord = Effect.gen(function* () {
        if (!request.sessionID || !session.persisted || !started) return
        const history =
          completed || interrupted
            ? Checkpoints.build({
                prompt: request.prompt,
                previous: entry.record,
                userID,
                reply: completed ? reply : [],
                messageID: completed ? messageID : undefined,
                toolMessages,
              })
            : undefined
        const sessionID = request.sessionID
        // Kiro refused the prompt, so its session lacks input the history would count as delivered. Start over.
        const refuse = Effect.gen(function* () {
          entry.record = undefined
          entry.fresh = true
          yield* invalidate(sessionID, session.id)
        })
        if (rejected) return yield* writing.withPermit(refuse)
        // A chat moved to a new Kiro session (changed history, refused prompt, effort reset): the old one is deleted,
        // outside the write lock since kiro-cli takes a while.
        const before = yield* records.get(sessionID, undefined)
        const old = [...(before?.superseded ?? []), ...(before && before.kiroSessionID !== session.id ? [before.kiroSessionID] : [])]
        const left = yield* retireKiro(old)
        yield* writing.withPermit(
          Effect.gen(function* () {
            // Checked under the lock: a refusal's mark is either already written, or waits for this write and replaces it.
            if (session.rejected) return yield* refuse
            const stored = yield* records.get(sessionID, undefined)
            const superseded = [...new Set([...left, ...(stored?.superseded ?? []).filter((id) => !old.includes(id))])]
            entry.record = {
              kiroSessionID: session.id,
              history,
              interrupted: interrupted && !completed,
              // What the Kiro session holds, which lags the request while a parked turn continues under old instructions
              systemHash: session.instructions,
              ...(request.effort !== undefined && { effort: request.effort }),
              ...(superseded.length > 0 && { superseded }),
            }
            yield* records.set(sessionID, entry.record, undefined)
          }),
        )
        if (completed) yield* retryOrphans.pipe(Effect.forkIn(scope))
      })

      yield* step.pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true
          }),
        ),
        Effect.ensuring(interruptUnlessParked),
        Effect.ensuring(saveRecord),
      )
    })

    const release = Effect.fn("KiroSessions.release")(function* (entry: Entry, request: Request) {
      entry.active = undefined
      if (!request.sessionID) {
        yield* stop(entry).pipe(Effect.catch((error) => Effect.logWarning(error)))
        const sessionID = entry.record?.kiroSessionID
        if (sessionID)
          yield* removeKiro(sessionID).pipe(
            Effect.catch((error) => Effect.logWarning(error)),
          )
        temporary.delete(entry)
        return
      }
      // A turn waiting for tool results is still busy. Subagents, permission prompts and questions can take longer
      // than IDLE_MS, so idle() starts the timer once OpenCode stops running the session.
      if (entry.process?.waiting) return
      yield* armIdle(entry)
    })

    const branch = Effect.fn("KiroSessions.branch")(function* (
      entry: Entry,
      request: Request,
      source?: SessionRecord.Record,
    ) {
      const boundary = SyncDecision.boundary(request.prompt, source)
      if (!source || !boundary) return 0
      const fork = yield* attempt(() =>
        input.io.fork(source.kiroSessionID, boundary.messageID, undefined),
      )
      if (!fork) return 0
      const history = boundary.history.map((checkpoint) => ({
        hash: checkpoint.hash,
        kiroMessageID: checkpoint.kiroMessageID ? fork.messages.get(checkpoint.kiroMessageID) : undefined,
      }))
      entry.record = { kiroSessionID: fork.sessionID, history }
      return boundary.start
    }, Effect.uninterruptible)

    const snapshot = Effect.fn("KiroSessions.snapshot")(function* (entry: Entry, request: Request) {
      const sourceID = request.sourceID
      if (!sourceID) return 0
      const source = entries.get(sourceID)
      const copy = Effect.gen(function* () {
        const configDir = undefined
        const record =
          source?.record && source.configDir === configDir ? source.record : yield* records.get(sourceID, configDir)
        return yield* branch(entry, request, record)
      })
      // Hold the source only while copying its settled prefix, never during side-call inference.
      if (!source) return yield* copy
      return yield* source.lock.withPermit(copy)
    })

    const prepare = Effect.fn("KiroSessions.prepare")(function* (entry: Entry, request: Request) {
      // Retire an exited or incompatible process first: once we continue its parked turn, open() must not replace it.
      // A launch change waits for a parked turn to end: stopping it would end the waiting tool calls as
      // refused by the user. A step without tools (the step limit) still stops it, since the old process offers them.
      // Kiro refused a prompt, which the history may count as delivered: neither the process nor its Kiro session can
      // continue, even when no step was reading at the time (a parked turn).
      if (entry.process?.session.rejected) {
        yield* stop(entry)
        entry.record = undefined
        entry.fresh = true
      }
      if (entry.process) {
        const parked = entry.process.waiting && entry.process.session.running && request.tools.length > 0
        // Moving between an effort variant and none restarts even a parked turn: Kiro cannot return to its default.
        const effortShift = (entry.process.effort === undefined) !== (request.effort === undefined)
        const needsRestart =
          entry.process.session.ended || effortShift || (entry.process.launch !== launch(request) && !parked)
        if (needsRestart) yield* stop(entry)
        // A loaded Kiro session keeps its effort, and Kiro has no way back to its default, so dropping the variant
        // starts a new Kiro session with the history replayed.
        if (effortShift && request.effort === undefined) entry.fresh = true
      }

      if (!request.sessionID) {
        const start = yield* snapshot(entry, request)
        return { start, continuation: undefined }
      }

      const configDir = undefined
      if (entry.configDir !== configDir) entry.record = undefined
      entry.configDir = configDir
      // A refusal's mark may still be on its way to storage.
      yield* marked
      if (!entry.record && !entry.fresh) entry.record = yield* records.get(request.sessionID, configDir)
      // The same reset across a restart: the stored Kiro session was set to a variant this request drops.
      if (!entry.process && entry.record?.effort !== undefined && request.effort === undefined) entry.fresh = true
      if (entry.fresh) entry.record = undefined
      entry.fresh = false
      const decision = SyncDecision.decide(request.prompt, entry.record)
      const start = yield* Effect.gen(function* () {
        if (decision.kind === "fresh" || decision.kind === "changed") {
          yield* stop(entry)
          const previous = entry.record
          entry.record = undefined
          if (decision.kind === "changed") return yield* branch(entry, request, previous)
          if (!previous) return yield* snapshot(entry, request)
          return decision.start
        }
        // claude-agent checks the transcript file here. Kiro's store is private, so session/load decides: a session
        // Kiro no longer has makes turn() replay the history into a new one.
        return decision.start
      })

      const live = entry.process
      // Kiro ended or failed the turn while OpenCode ran its tools, so it can no longer take their results. Its new
      // Kiro session gets the whole history (claude-agent could resume its transcript instead).
      if (live?.waiting && !live.session.running) {
        yield* stop(entry)
        entry.record = undefined
        return { start: 0, continuation: undefined }
      }
      if (!live || !live.session.running || !live.waiting) return { start, continuation: undefined }
      const collected = yield* attemptSync(() => ToolResult.collect(request.prompt, start))
      const continuation: ToolContinuation = { end: collected.end, results: [] }
      for (const id of live.waiting) {
        const result = collected.results.get(id)
        if (!result) {
          yield* stop(entry)
          entry.record = undefined
          return { start: 0, continuation: undefined }
        }
        continuation.results.push({ id, result })
      }
      if (collected.aborted) {
        // A stopped OpenCode turn needs a fresh Kiro turn; addUser would only steer the old one.
        // After a launch change it also needs a new process, which loads the same Kiro session.
        yield* live.launch === launch(request) ? interrupt(entry) : stop(entry)
        // A turn that did not drain retired its process; the next one loads the Kiro session again.
        if (entry.process?.session.ended) yield* stop(entry)
        return { start, continuation: undefined }
      }
      return { start, continuation }
    })

    const entryFor = (request: Request) => {
      if (request.sessionID) {
        const existing = entries.get(request.sessionID)
        if (existing) return existing
        const entry: Entry = { lock: Semaphore.makeUnsafe(1) }
        entries.set(request.sessionID, entry)
        return entry
      }
      const entry: Entry = { lock: Semaphore.makeUnsafe(1) }
      temporary.add(entry)
      return entry
    }

    const run = Effect.fn("KiroSessions.run")(function* (asked: Request) {
      const request = asked
      const entry = entryFor(request)
      yield* entry.lock.withPermit(
        Effect.gen(function* () {
          if (entry.idle) {
            yield* Fiber.interrupt(entry.idle)
            entry.idle = undefined
          }
          entry.active = yield* Effect.withFiber(Effect.succeed)
          const prepared = yield* prepare(entry, request)
          const outcome = yield* turn(entry, request, prepared.start, prepared.continuation)
          if (outcome === "rebuild") yield* turn(entry, request, 0)
        }).pipe(Effect.ensuring(release(entry, request))),
      )
    })

    const idle = Effect.fn("KiroSessions.idle")(function* (sessionID: string) {
      const entry = entries.get(sessionID)
      // Other processes already have a timer, and a running request starts one when it ends.
      if (!entry?.process?.waiting || entry.active) return
      yield* armIdle(entry)
    })

    const retire = Effect.fn("KiroSessions.retire")(function* (sessionID: string) {
      const entry = entries.get(sessionID)
      if (!entry || entry.active) return
      // Runs as the idle timer, so the caller does not wait for the process to exit and a new request cancels it.
      yield* armIdle(entry, 0)
    })

    const remove = Effect.fn("KiroSessions.remove")(function* (sessionID: string) {
      const entry = entries.get(sessionID)
      entries.delete(sessionID)
      if (entry) yield* closeEntry(entry)
      // OpenCode deleted the chat, so its Kiro session goes too (claude-agent leaves Claude Code's transcript).
      yield* marked
      const record = yield* records.get(sessionID, undefined)
      const ids = [...new Set([...(record ? [record.kiroSessionID, ...(record.superseded ?? [])] : []), ...(entry?.record ? [entry.record.kiroSessionID] : [])])]
      const left = yield* retireKiro(ids)
      // Retried later (retryOrphans); the chat's record goes either way.
      if (left.length > 0) yield* records.setOrphans([...new Set([...(yield* records.orphans()), ...left])])
      yield* records.remove(sessionID)
    })

    return { run, idle, retire, remove } satisfies Interface
  })

  return { attach, close }
}
