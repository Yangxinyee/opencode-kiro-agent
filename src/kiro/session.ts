export * as KiroSession from "./session.js"

// Adapted from claude-agent's claude/session.ts (opencode 2.6.6, b7df6670): same interface, same single reader and turn queue.
// Claude Agent SDK's `query()` is replaced by `kiro-cli acp` through the official ACP SDK, and ACP `session/update`
// notifications are turned into the Claude-shaped messages (./messages.ts) the rest of the provider reads.

import type * as ACP from "@agentclientprotocol/sdk"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { spawn } from "node:child_process"
import { Readable, Writable } from "node:stream"
import type { ConvertToKiroMessage } from "../language-model/convert-to-kiro-message.js"
import { ToolNames } from "../tools/names.js"
import { ToolPages } from "../tools/pages.js"
import { ToolServer } from "../tools/server.js"
import type { KiroMessages } from "./messages.js"
import type { KiroProbe } from "./probe.js"
import { KiroQueryOptions } from "./query-options.js"
import { KiroTokens } from "./tokens.js"

interface Turn {
  readonly drained: PromiseWithResolvers<void>
  readonly messages: KiroMessages.Message[]
  wake?: () => void
  finished: boolean
  // User input OpenCode sent while this turn waited for tools; it goes out with this turn's next tool result.
  steering: CallToolResult["content"]
  // Kiro's latest credit total for this turn
  credits?: number
  // Set once OpenCode cancels the turn; nothing more from it may reach OpenCode
  cancelling?: boolean
  // A step of this turn has reported usage
  reported?: boolean
}

// The assistant message being streamed. It gets a local ID, and a new one starts after each tool call.
interface Reply {
  readonly id: string
  readonly content: KiroMessages.AssistantBlock[]
  open?: { readonly index: number; readonly kind: "text" | "thinking" }
}

// A tool call Kiro was allowed to make. It becomes an OpenCode tool call when its MCP request arrives.
interface Reservation {
  readonly id: string
  readonly name: string
  // With the name, the only thing that ties an MCP request to the ACP call it was granted for (no shared ID exists)
  readonly input: unknown
  readonly turn: Turn
  readonly release: () => void
}

const TOOL_TITLE = `@${ToolServer.NAME}/`
const STDERR_LINES = 20
// How long a notice to Kiro may take before the process is stopped anyway.
const NOTICE_MS = 1_000
// Kiro ends a cancelled turn at once (docs/DESIGN.md section 4); this bounds a stuck one.
const CANCEL_MS = 10_000
const DELETE_MS = 3_000
const EXIT_MS = 5_000
// Kiro finishes setting up a session's model after it answers session/new or session/load. Until then it can undo an
// effort level, or list fewer levels than the model has.
const EFFORT_TRIES = 10
const EFFORT_RETRY_MS = 200
// Consecutive reader errors with no turn to fail before the process is treated as broken.
const READER_ERRORS = 3

export type Interface = Awaited<ReturnType<typeof start>>

export async function start(options: KiroQueryOptions.Options) {
  const sdk = await import("@agentclientprotocol/sdk")
  // Loaded before the process starts, so a failure here leaves nothing running.
  let count = await KiroTokens.counter(options.model)
  const child = (options.io.spawn ?? spawn)(options.executable, [...KiroQueryOptions.ARGS], {
    cwd: options.directory,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  const stderr: string[] = []
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr.push(...chunk.split("\n").filter(Boolean))
    stderr.splice(0, Math.max(0, stderr.length - STDERR_LINES))
  })

  let turn: Turn | undefined
  let reply: Reply | undefined
  let initialized = false
  let ended = false
  let exitedFlag = false
  let failure: unknown
  let stopping: Promise<void> | undefined
  let persisted = false
  let introduced = false
  let model = options.model
  let canDelete = false
  // Permission requests are answered one at a time, so the tool server takes each call's ID from the one before it.
  let queue = Promise.resolve()
  let reserved: Reservation | undefined
  // Calls Kiro failed or cancelled while their permission request waited in the queue
  const abandoned = new Set<string>()
  const calls = new Map<string, { title?: string | null; server?: string; input?: unknown }>()
  let active: ACP.ActiveSession | undefined
  let models: KiroProbe.Model[] = []
  // Context estimate: Kiro's latest measured context plus local counts of everything sent or produced since.
  let measured: number | undefined
  let added = 0
  // Output of the open reply already inside a measurement that arrived before the reply closed
  let measuredReply = 0
  let window = options.contextWindow
  // The OpenCode instructions this Kiro session holds, by hash (sessions.ts keeps it in the record)
  let instructions: string | undefined
  // Kiro refused a prompt; sessions.ts must not resume this Kiro session (its history lacks that input)
  let rejected = false
  // A Kiro session to load no longer existed, so this process started a new one
  let resumeFailed = false
  // A prompt has been sent; replayed measurements arriving later would erase what it added
  let prompting = false
  // Kiro measured this process's own model call; replayed measurements are older than that from here on
  let live = false
  // Updates the session being loaded replayed before session/load answered
  let replays = 0
  // session/load brought back a Kiro session that holds the conversation
  let restored = false
  let stopReader: (() => void) | undefined

  const exited = Promise.withResolvers<void>()
  // Spawn failures emit `error` and may never emit `exit`, so both end the process.
  const onExit = (error?: Error) => {
    if (exitedFlag) return
    exitedFlag = true
    if (!stopping) failure ??= error ?? new Error(exitMessage(child.exitCode, child.signalCode, stderr))
    end()
    exited.resolve()
  }
  child.once("exit", () => onExit())
  child.once("error", (error) => onExit(error))

  let tools: ToolServer.Handle | undefined
  let agent: ACP.ClientContext
  try {
    tools =
      options.tools.length > 0
        ? await ToolServer.make(options.tools, options.pending, {
            called: (name, input) => called(name, input),
            sent: (content) => {
              added += mcpTokens(content)
            },
            contextWindow: () => window,
            // What Kiro writes next is a new block, not the end of the sentence before the call.
            paged: () => closeBlock(),
            steer: () => {
              const current = turn
              if (!current || current.steering.length === 0) return undefined
              const content = current.steering
              current.steering = []
              return content
            },
          })
        : undefined
    const app = sdk.client({ name: "opencode-kiro-agent" }).onRequest("session/request_permission", (context) =>
      permission(context.params, context.signal),
    ).onNotification("session/update", (context) => {
      if (!active && context.params.sessionId === options.resume && replayed(context.params.update)) replays++
      measure(context.params)
    })
    const connection = app.connect(
      sdk.ndJsonStream(
        Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
      ),
    )
    agent = connection.agent
  } catch (error) {
    // Nothing else holds these yet, so a failed start must not leave them running.
    child.kill("SIGKILL")
    await tools?.close().catch(() => {})
    throw error
  }

  const startup = async (): Promise<KiroProbe.Result> => {
    const init: ACP.InitializeResponse = await agent.request("initialize", {
      protocolVersion: sdk.PROTOCOL_VERSION,
      clientCapabilities: KiroQueryOptions.clientCapabilities(options.tools),
      clientInfo: { name: "opencode-kiro-agent", version: "0.1.1" },
    })
    const capabilities = init.agentCapabilities as
      | { mcpCapabilities?: { http?: boolean }; sessionCapabilities?: { delete?: unknown } }
      | undefined
    if (tools && !capabilities?.mcpCapabilities?.http)
      throw new Error("This kiro-cli cannot reach OpenCode's tools over HTTP MCP. Run `kiro-cli update`.")
    canDelete = capabilities?.sessionCapabilities?.delete !== undefined
    const kiro: Record<string, unknown> = { modeId: KiroQueryOptions.AGENT, modelId: options.model }
    const params = {
      cwd: options.directory,
      // Client MCP servers are not saved with a Kiro session, so a load sends them again.
      mcpServers: tools
        ? [{ type: "http" as const, name: ToolServer.NAME, url: tools.url, headers: [...tools.headers] }]
        : [],
      _meta: { kiro },
    }
    added = options.tools.reduce((total, tool) => total + count(JSON.stringify(tool)), 0)
    if (tools) added += count(JSON.stringify(ToolPages.TOOL))
    if (options.resume) {
      // claude-agent resumes Claude Code's transcript; Kiro restores its own session the same way.
      // Without requireExisting, Kiro answers a load of a session it does not have with a new, empty one.
      const loaded = await agent.request("session/load", {
        ...params,
        sessionId: options.resume,
        _meta: { kiro: { ...kiro, requireExisting: true } },
      }).catch((error) => {
        // A session Kiro no longer has gets a new one, and sessions.ts replays the history into it. Other errors
        // (sign-in, network) are reported as they are, so the record survives for the next try.
        if (!missing(error, options.resume!)) throw error
        resumeFailed = true
        return undefined
      })
      if (!resumeFailed) {
        // The SDK builds its update router only around session/new; attachSession is that step for a loaded one.
        active = (agent as unknown as { attachSession(response: ACP.NewSessionResponse): ACP.ActiveSession }).attachSession(
          { ...(loaded ?? {}), sessionId: options.resume },
        )
        // A session with content replays its history before the answer. Nothing replayed means it is empty, or that
        // this kiro-cli ignored requireExisting: it is used as a new session and sessions.ts sends it the whole history.
        if (replays === 0) resumeFailed = true
        restored = !resumeFailed
        instructions = resumeFailed ? undefined : options.instructions
        introduced = instructions === KiroQueryOptions.instructionsHash(options.system)
        readConfig(active.newSessionResponse.configOptions)
        await applyConfig(active.newSessionResponse.configOptions)
      }
    }
    if (!active) {
      active = await agent.buildSession(params).start()
      readConfig(active.newSessionResponse.configOptions)
      await applyConfig(active.newSessionResponse.configOptions)
    }
    initialized = true
    void read(active)
    return { version: undefined, account: { loggedIn: true }, models }
  }
  const ready = Promise.race([
    startup(),
    exited.promise.then((): never => {
      throw failure ?? new Error("kiro-cli exited during startup")
    }),
  ])
  // A cancel during startup can stop the session before anything awaits ready.
  ready.catch(() => {})

  function readConfig(config: ACP.SessionConfigOption[] | null | undefined) {
    for (const option of config ?? []) {
      if (option.id === "model")
        models = choices(option).map((item) => ({ value: item.value, displayName: item.name, description: item.description ?? "" }))
    }
  }

  function push(message: KiroMessages.Message) {
    if (!turn) return
    if (message.type === "assistant" || message.type === "result") persisted = true
    turn.messages.push(message)
    turn.wake?.()
  }

  function release(id?: string) {
    const current = reserved
    if (!current || (id !== undefined && current.id !== id)) return
    reserved = undefined
    current.release()
  }

  function finishTurn() {
    release()
    calls.clear()
    abandoned.clear()
    if (!turn) return
    turn.finished = true
    turn.steering = []
    turn.drained.resolve()
    turn.wake?.()
  }

  // The process can no longer serve turns.
  function end() {
    ended = true
    finishTurn()
    stopReader?.()
  }

  // Set once the process is being retired; shutdown() waits for it so the deletion is not cut short.
  let terminating: Promise<void> | undefined

  function terminate(error: unknown) {
    failure ??= error
    if (terminating) return
    const deleting = !ended && !exitedFlag && active && canDelete && !options.persist
    end()
    const kill = () => {
      if (!exitedFlag) child.kill("SIGKILL")
    }
    // A side call's Kiro session is deleted first while the process still answers (see shutdown).
    terminating = deleting
      ? within(agent.request("session/delete", { sessionId: active!.sessionId }), DELETE_MS).then(kill)
      : Promise.resolve(kill())
  }

  // Per step: the context Kiro sent the model (measured plus counted since), and the tokens the model wrote.
  // OpenCode shows the last step's input as the context in use and derives tok/s from the output.
  function usage(reply?: Reply, tool?: KiroMessages.AssistantBlock): KiroMessages.Usage {
    const input = (measured ?? 0) + added
    const written = [...(reply?.content ?? []), ...(tool ? [tool] : [])]
    const output = tokens(written)
    // Output a measurement already covers is not counted into the context twice.
    added += Math.max(0, output - measuredReply)
    measuredReply = 0
    // A tool call ends the step; the next step reports its own usage.
    if (turn) turn.reported = !tool
    return { input_tokens: input, output_tokens: output }
  }

  function tokens(blocks: readonly KiroMessages.AssistantBlock[]) {
    return blocks.reduce(
      (total, block) =>
        total +
        count(block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : JSON.stringify(block.input)),
      0,
    )
  }

  // Context measurements, read where the client app sees every update: a loaded session replays its last measurement
  // before session/load answers, which the SDK's per-session router does not deliver.
  function measure(params: ACP.SessionNotification) {
    if (active && params.sessionId !== active.sessionId) return
    if (params.update.sessionUpdate !== "session_info_update") return
    const report = params.update._meta?.kiro as { kind?: unknown; usagePercentage?: unknown; breakdown?: unknown } | undefined
    const percent = report?.usagePercentage
    // Kiro reports context twice: an estimate with a breakdown before a model call (whole percents, or the previous
    // value), and the measured use after it. Only the measured one is kept.
    if (report?.kind !== "context_usage" || report.breakdown !== undefined || typeof percent !== "number" || !window) return
    const replay = replayed(params.update)
    if (replay && live) return
    measured = Math.round((percent / 100) * window)
    // A replayed measurement covers only the restored history, not what this process has sent since.
    if (replay && prompting) return
    live = !replay
    added = 0
    measuredReply = reply ? tokens(reply.content) : 0
  }

  // Sets the requested model and effort where the session has others. A loaded session keeps the ones it was saved with,
  // and session/new takes a model but no effort. Kiro ignores a level the model does not support.
  async function applyConfig(config: ACP.SessionConfigOption[] | null | undefined) {
    const current = (id: string) => config?.find((option) => option.id === id)?.currentValue
    if (current("model") !== undefined && current("model") !== options.model) await setOption("model", options.model)
    if (options.effort && current("effortLevel") !== options.effort) await applyEffort(options.effort)
  }

  // Repeats the effort until Kiro reports it. A level the model does not have is given up on after the last try.
  async function applyEffort(effort: KiroMessages.EffortLevel) {
    for (let attempt = 0; attempt < EFFORT_TRIES; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, EFFORT_RETRY_MS))
      const config = await setOption("effortLevel", effort)
      const level = config.find((option) => option.id === "effortLevel")
      if (level?.currentValue === effort) return
      const chosen = choices(config.find((option) => option.id === "model")).find((item) => item.value === model)
      if (!level && (chosen?._meta?.kiro as { hasEffort?: unknown } | undefined)?.hasEffort === false) return
    }
  }

  function acpTokens(block: ACP.ContentBlock) {
    if (block.type === "text") return count(block.text)
    if (block.type === "image") return KiroTokens.image(block.data)
    if (block.type === "resource_link") return count(block.uri)
    if (block.type === "resource") return "text" in block.resource ? count(block.resource.text) : 0
    return 0
  }

  function mcpTokens(content: CallToolResult["content"]) {
    return content.reduce((total, block) => {
      if (block.type === "text") return total + count(block.text)
      if (block.type === "image") return total + KiroTokens.image(block.data)
      if (block.type === "resource_link") return total + count(block.uri)
      if (block.type === "resource") return total + ("text" in block.resource ? count(block.resource.text) : 0)
      return total
    }, 0)
  }

  function stream(event: KiroMessages.StreamEvent) {
    push({ type: "stream_event", parent_tool_use_id: null, event })
  }

  function openReply() {
    if (reply) return reply
    reply = { id: crypto.randomUUID(), content: [] }
    stream({ type: "message_start", message: { id: reply.id, model, usage: {} } })
    return reply
  }

  function write(kind: "text" | "thinking", text: string) {
    const current = openReply()
    if (current.open?.kind !== kind) {
      closeBlock()
      const index = current.content.length
      current.content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" })
      current.open = { index, kind }
      stream({
        type: "content_block_start",
        index,
        content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" },
      })
    }
    const index = current.open!.index
    const block = current.content[index]!
    if (block.type === "text") current.content[index] = { ...block, text: block.text + text }
    if (block.type === "thinking") current.content[index] = { ...block, thinking: block.thinking + text }
    stream({
      type: "content_block_delta",
      index,
      delta: kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text },
    })
  }

  function closeBlock() {
    if (!reply?.open) return
    stream({ type: "content_block_stop", index: reply.open.index })
    reply.open = undefined
  }

  // Ends the assistant message, optionally with a tool call, the way Claude's messages end before their tools run.
  function closeReply(tool?: KiroMessages.AssistantBlock) {
    if (!reply && !tool) return
    const current = openReply()
    closeBlock()
    const spent = usage(current, tool)
    if (tool) current.content.push(tool)
    push({
      type: "assistant",
      uuid: current.id,
      session_id: active?.sessionId ?? "",
      parent_tool_use_id: null,
      message: { id: current.id, content: current.content, usage: spent },
    })
    stream({ type: "message_stop" })
    reply = undefined
  }

  function update(value: ACP.SessionUpdate) {
    switch (value.sessionUpdate) {
      case "agent_message_chunk":
        if (value.content.type === "text") write("text", value.content.text)
        return
      case "agent_thought_chunk":
        if (value.content.type === "text") write("thinking", value.content.text)
        return
      case "tool_call":
        calls.set(value.toolCallId, { title: value.title, server: serverName(value._meta), input: value.rawInput })
        return
      case "tool_call_update":
        if (value.status === "completed" || value.status === "failed") {
          calls.delete(value.toolCallId)
          // A granted call Kiro gave up on. Its MCP request may still arrive, and would match a later identical grant,
          // so this process is retired; the next turn loads the Kiro session in a new one.
          if (reserved?.id === value.toolCallId) terminate(new Error("Kiro abandoned a tool call it was allowed to make"))
          // A call still waiting in the permission queue must not be granted later.
          else abandoned.add(value.toolCallId)
        }
        return
      case "config_option_update":
        readConfig(value.configOptions)
        return
      case "session_info_update": {
        const total = turnCredits(value._meta)
        if (total !== undefined && turn) turn.credits = total
        return
      }
    }
  }

  function finish(response: ACP.PromptResponse) {
    closeReply()
    push({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      stop_reason: response.stopReason,
      num_turns: 1,
      usage: turn?.reported ? {} : usage(),
      credits: turn?.credits,
    })
    const outstanding = reserved !== undefined
    finishTurn()
    // A grant whose MCP request never came could match a later identical grant, so the process is retired.
    if (outstanding) terminate(new Error("Kiro ended its turn with a granted tool call still outstanding"))
  }

  function fail(error: unknown) {
    if (!turn || turn.finished) return
    closeReply()
    push({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [errorText(error, stderr)],
      stop_reason: null,
      num_turns: 1,
      usage: {},
    })
    finishTurn()
    // The rejected input may count as delivered in OpenCode's checkpoint, so neither this process nor this Kiro
    // session can take the next turn; sessions.ts starts over (it reads `rejected` even when no step is reading).
    rejected = true
    // Recorded now, before anything can retire this process and lose the flag (a parked turn has no reader).
    options.onRejected?.(active?.sessionId)
    terminate(error)
  }

  // The only reader of the session's updates, including while a turn is being cancelled.
  async function read(session: ACP.ActiveSession) {
    let errors = 0
    while (!ended) {
      const stop = Promise.withResolvers<undefined>()
      stopReader = () => stop.resolve(undefined)
      let message: ACP.ActiveSessionMessage | undefined
      try {
        message = await Promise.race([session.nextUpdate(), stop.promise])
      } catch (error) {
        // The SDK reports a rejected prompt here. fail() ends the turn with that error and retires the process.
        if (turn && !turn.finished) {
          errors = 0
          fail(error)
          continue
        }
        if (++errors < READER_ERRORS) continue
        terminate(error)
        break
      }
      if (!message) break
      errors = 0
      if (message.kind === "stop") finish(message.response)
      // A loaded session replays its history first; measure() already took its context measurement.
      else if (!replayed(message.update)) update(message.update)
    }
    // A reader that stops while the process runs would leave every later turn waiting.
    if (!ended) terminate(new Error("Kiro session reader stopped"))
  }

  async function permission(
    request: ACP.RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<ACP.RequestPermissionResponse> {
    const reject = (): ACP.RequestPermissionResponse => {
      const option = request.options.find((item) => item.kind === "reject_once")
      return option
        ? { outcome: { outcome: "selected", optionId: option.optionId } }
        : { outcome: { outcome: "cancelled" } }
    }
    const current = turn
    if (!active || request.sessionId !== active.sessionId || !current || current.finished || current.cancelling)
      return reject()
    const id = request.toolCall.toolCallId
    const call = calls.get(id)
    // The agent config offers only OpenCode's tools. Anything else would run outside OpenCode's permissions.
    if (call?.server !== undefined && call.server !== ToolServer.NAME) return reject()
    const identity = permissionServer(request._meta)
    if (identity !== undefined && identity !== ToolServer.NAME) return reject()
    const title = request.toolCall.title ?? call?.title ?? ""
    const name = title.startsWith(TOOL_TITLE) ? ToolNames.PREFIX + title.slice(TOOL_TITLE.length) : undefined
    // Always a one-time grant: every call must come back here so the tool server can match it.
    const allow = request.options.find((item) => item.kind === "allow_once")
    if (!allow) return reject()
    // Not an OpenCode tool: it only shows more of a result OpenCode already gave (pages.ts), so nothing is reserved.
    if (name === ToolNames.PREFIX + ToolPages.TOOL.name)
      return { outcome: { outcome: "selected", optionId: allow.optionId } }
    if (!name || !ToolNames.original(name, options.tools)) return reject()
    // Name and arguments are the only link to the MCP request (no shared ID), so a call without arguments is refused.
    const input = request.toolCall.rawInput ?? call?.input
    if (input === undefined) return reject()
    const previous = queue
    const gate = Promise.withResolvers<void>()
    queue = gate.promise
    await previous
    if (turn !== current || current.finished || current.cancelling || ended || signal?.aborted || abandoned.has(id)) {
      gate.resolve()
      return reject()
    }
    reserved = { id, name, input, turn: current, release: gate.resolve }
    options.pending.before(id, name)
    // OpenCode asks the user itself when it runs the tool.
    return { outcome: { outcome: "selected", optionId: allow.optionId } }
  }

  // The tool server calls this before parking a call. The arguments Kiro actually sent become OpenCode's tool call.
  function called(name: string, input: unknown) {
    const current = reserved
    if (!current || current.name !== name || current.turn !== turn || current.turn.finished || current.turn.cancelling)
      throw new Error(`Kiro called ${name} without permission for it`)
    if (canonical(current.input) !== canonical(input ?? {}))
      throw new Error(`Kiro called ${name} with arguments other than the ones it was allowed to use`)
    reserved = undefined
    closeReply({ type: "tool_use", id: current.id, name, input: input ?? {} })
    current.release()
  }

  // As in claude-agent: cancel, wait for the turn to drain, keep the process. Nothing from the cancelled turn reaches
  // OpenCode meanwhile, and a late MCP request finds no grant. A turn that does not drain retires the process.
  async function interrupt() {
    const current = turn
    if (!current || current.finished || ended || !active) return
    current.cancelling = true
    // A grant whose MCP request has not arrived could match a later identical grant, so its process cannot be kept.
    const outstanding = reserved !== undefined
    await within(agent.notify("session/cancel", { sessionId: active.sessionId }), NOTICE_MS)
    release()
    if (outstanding) return terminate(new Error("Kiro turn was cancelled with a granted tool call outstanding"))
    const drained = await Promise.race([
      current.drained.promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), CANCEL_MS)),
    ])
    if (!drained) terminate(new Error("Kiro did not stop its turn within 10 seconds"))
  }

  async function shutdown() {
    try {
      if (initialized && !ended && active) {
        if (turn && !turn.finished) turn.cancelling = true
        if (turn && !turn.finished) await within(agent.notify("session/cancel", { sessionId: active.sessionId }), NOTICE_MS)
        // A side call's Kiro session is never resumed, so it is deleted rather than left in Kiro's session list.
        if (canDelete && !options.persist) await within(agent.request("session/delete", { sessionId: active.sessionId }), DELETE_MS)
      }
    } finally {
      end()
      await terminating
      active?.dispose()
      child.kill()
      await Promise.race([exited.promise, new Promise((resolve) => setTimeout(resolve, EXIT_MS))])
      if (!exitedFlag) child.kill("SIGKILL")
      await tools?.close().catch(() => {})
    }
  }

  function stop() {
    if (!stopping) stopping = shutdown()
    return stopping
  }

  function begin(content: ConvertToKiroMessage.ContentBlock[], _uuid = crypto.randomUUID()) {
    if (ended || stopping) throw failure ?? new Error("Kiro session has stopped")
    if (turn && !turn.finished) throw new Error("Kiro is still finishing the previous turn")
    if (!active) throw new Error("Kiro session is not ready")
    turn = { drained: Promise.withResolvers<void>(), messages: [], finished: false, steering: [] }
    reply = undefined
    const blocks = toACP(content)
    // ACP has no system prompt, so the first prompt of each Kiro session carries OpenCode's.
    if (!introduced) {
      blocks.unshift({ type: "text", text: `<system-instructions>\n${options.system}\n</system-instructions>` })
      instructions = KiroQueryOptions.instructionsHash(options.system)
    }
    introduced = true
    prompting = true
    added += blocks.reduce((total, block) => total + acpTokens(block), 0)
    // The reader receives the same rejection and ends the turn with it.
    active.prompt(blocks).catch(() => {})
  }

  async function readStep(
    emit: (message: KiroMessages.Message) => void,
    tools: readonly LanguageModelV3FunctionTool[],
  ): Promise<Extract<KiroMessages.Message, { type: "result" }> | "tools"> {
    const current = turn
    if (!current) throw new Error("No Kiro turn to read")
    let calledTools = false
    while (true) {
      const message = current.messages.shift()
      if (!message) {
        if (ended) throw failure ?? new Error("Kiro stopped before finishing its reply")
        if (current.finished) throw new Error("Kiro ended its turn without a result")
        await new Promise<void>((resolve) => {
          current.wake = resolve
        })
        continue
      }
      if (message.type === "assistant") {
        for (const part of message.message.content) {
          if (part.type === "tool_use" && ToolNames.original(part.name, tools)) calledTools = true
        }
      }
      emit(message)
      const replyEnded = message.type === "stream_event" && message.event.type === "message_stop"
      if (calledTools && replyEnded) return "tools"
      if (message.type === "result") return message
    }
  }

  async function setOption(configId: string, value: string) {
    if (!active) throw new Error("Kiro session is not ready")
    const response = await agent.request("session/set_config_option", { sessionId: active.sessionId, configId, value })
    return response.configOptions ?? []
  }

  return {
    get id() {
      return active?.sessionId ?? ""
    },
    ready,
    get ended() {
      return ended
    },
    get instructions() {
      return instructions
    },
    get rejected() {
      return rejected
    },
    // A Kiro session that holds none of the conversation yet (new, or an empty load) and has been sent nothing: the
    // next prompt must carry the whole history, even when the turn that started it was cancelled before sending
    get unseeded() {
      return !restored && !prompting
    },
    get persisted() {
      return persisted
    },
    get running() {
      return !!turn && !turn.finished
    },
    begin,
    readStep,
    // Input sent while tools run goes out with this turn's next tool result.
    addUser(content: ConvertToKiroMessage.ContentBlock[], _uuid: string) {
      if (!turn || turn.finished) return
      const blocks = toMCP(content)
      if (blocks.length === 0) return
      turn.steering.push({ type: "text", text: "<user-message>" }, ...blocks, { type: "text", text: "</user-message>" })
    },
    interrupt,
    stop,
    setModel: async (next: string, contextWindow?: number) => {
      await setOption("model", next)
      model = next
      count = await KiroTokens.counter(next)
      window = contextWindow ?? window
    },
    contextWindow: async (): Promise<number> => {
      throw new Error("Kiro does not report context windows over ACP")
    },
    setEffort: async (effort: KiroMessages.EffortLevel | undefined) => {
      // Dropping the variant starts a new process instead (sessions.ts), since Kiro cannot return to its default.
      if (effort) await applyEffort(effort)
    },
  }
}

function choices(option: ACP.SessionConfigOption | undefined) {
  if (option?.type !== "select") return []
  return option.options.flatMap((item) => ("options" in item ? item.options : [item]))
}

// Settles when the promise does or after `ms`, whichever is first, and never rejects.
async function within(promise: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([promise.catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, ms)))])
  clearTimeout(timer)
}

// The MCP server a permission request names in its structured identity, when it has one.
function permissionServer(meta: Record<string, unknown> | null | undefined) {
  const identity = (meta?.kiro as { mcpTool?: { identity?: { serverName?: unknown } } } | undefined)?.mcpTool?.identity
  return typeof identity?.serverName === "string" ? identity.serverName : undefined
}

function serverName(meta: Record<string, unknown> | null | undefined) {
  const kiro = meta?.kiro as { serverName?: unknown } | undefined
  return typeof kiro?.serverName === "string" ? kiro.serverName : undefined
}

// Kiro reports a turn's whole cost as credit summaries, so a later report replaces an earlier one.
function turnCredits(meta: Record<string, unknown> | null | undefined) {
  const summaries = (meta?.kiro as { promptTurnSummaries?: unknown } | undefined)?.promptTurnSummaries
  if (!Array.isArray(summaries)) return
  let total: number | undefined
  for (const summary of summaries) {
    const { unit, usage } = (summary ?? {}) as { unit?: unknown; usage?: unknown }
    if (unit !== "credit" || typeof usage !== "number" || !Number.isFinite(usage)) continue
    total = (total ?? 0) + usage
  }
  return total
}

// kiro-cli 3.13 answers -32000 with this message; ACP's own sessionNotFound is -32002 with data.sessionId. Anything else
// is a real error (-32000 has other uses too): treating it as missing would start a new Kiro session, and the old one is
// then deleted (sessions.ts).
function missing(error: unknown, sessionID: string) {
  const { code, data, message } = (error ?? {}) as { code?: unknown; data?: unknown; message?: unknown }
  if (code === -32000 && message === `Session '${sessionID}' not found`) return true
  return code === -32002 && (data as { sessionId?: unknown } | undefined)?.sessionId === sessionID
}

// Kiro marks updates that replay a loaded session's history (`replayMarking` in its capabilities).
function replayed(update: ACP.SessionUpdate) {
  return (update._meta?.kiro as { replay?: unknown } | undefined)?.replay === true
}

// Arguments compared by value, whatever order their keys came in.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`
  return JSON.stringify(value) ?? "null"
}

// Claude-shaped blocks from convert-to-kiro-message.ts, as ACP prompt content.
function toACP(content: readonly ConvertToKiroMessage.ContentBlock[]): ACP.ContentBlock[] {
  const blocks: ACP.ContentBlock[] = []
  for (const block of content) {
    if (block.type === "text") {
      blocks.push({ type: "text", text: block.text })
      continue
    }
    if (block.source.type === "content") {
      blocks.push(...toACP(block.source.content))
      continue
    }
    if (block.source.type === "url") {
      blocks.push({ type: "resource_link", uri: block.source.url, name: block.type === "document" ? (block.title ?? "document") : "image" })
      continue
    }
    if (block.type === "image") {
      blocks.push({ type: "image", mimeType: block.source.media_type, data: block.source.data })
      continue
    }
    const name = block.title ?? "document.pdf"
    blocks.push({
      type: "resource",
      resource: { uri: `attachment:///${encodeURIComponent(name)}`, mimeType: block.source.media_type, blob: block.source.data },
    })
  }
  return blocks
}

// The same blocks as MCP tool-result content, for input that rides on a tool result.
export function toMCP(content: readonly ConvertToKiroMessage.ContentBlock[]): CallToolResult["content"] {
  const blocks: CallToolResult["content"] = []
  for (const block of content) {
    if (block.type === "text") {
      blocks.push({ type: "text", text: block.text })
      continue
    }
    if (block.source.type === "content") {
      blocks.push(...toMCP(block.source.content))
      continue
    }
    const name = block.type === "document" ? (block.title ?? "document") : "image"
    if (block.source.type === "url") {
      blocks.push({ type: "resource_link", uri: block.source.url, name })
      continue
    }
    if (block.type === "image") {
      blocks.push({ type: "image", mimeType: block.source.media_type, data: block.source.data })
      continue
    }
    blocks.push({
      type: "resource",
      resource: { uri: `attachment:///${encodeURIComponent(name)}`, mimeType: block.source.media_type, blob: block.source.data },
    })
  }
  return blocks
}

function errorText(error: unknown, stderr: readonly string[]) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error && "message" in error
        ? String(error.message)
        : String(error)
  const detail = (error as { data?: unknown } | undefined)?.data
  const extra = typeof detail === "string" ? detail : detail ? JSON.stringify(detail) : ""
  return [message, extra].filter(Boolean).join(": ") || stderr.at(-1) || "Kiro could not finish its reply"
}

function exitMessage(code: number | null, signal: NodeJS.Signals | null, stderr: readonly string[]) {
  const reason = signal ? `was stopped by ${signal}` : `exited with code ${code}`
  const last = stderr.at(-1)
  return `kiro-cli ${reason}${last ? `: ${last}` : ""}`
}
