# Design: the kiro-agent provider

[中文版](DESIGN.zh-CN.md)

## 1. What it is

`kiro-agent` is an OpenCode plugin that lets you pick the Kiro models your plan offers (for example claude-sonnet-5.5) in `/models`. Kiro supplies the model through the official `kiro-cli acp` (Agent Client Protocol). OpenCode keeps everything else: tools, permissions, subagents, sessions. The plugin is OpenCode's built-in Claude Agent provider with the Claude Agent SDK replaced by ACP.

Rejected alternatives:

- **Kiro Crew's `/v1/chat/completions` or `/v1/responses`**: `model` is a Crew agent name, and tools defined by the client are not served (https://github.com/kirodotdev/KiroCrew), so OpenCode's tools would not work.
- **Calling the model from Kiro Crew's code**: Crew does not call models; the closed-source `@kiro/agent` engine (KAS) does (`src/kiro_crew/acp/kas_bundle.py`).
- **Crew's OpenCode harness (`ACP_BACKEND_OPENCODE`)**: wrong direction. Crew drives OpenCode with OpenCode's own models.
- **Undocumented Kiro APIs**: unsupported and may change at any time. `kiro-cli acp` is the official interface.
- **`kiro-cli chat --no-interactive` as a tool**: works, but Kiro is then a subagent, not the main model.

## 2. Architecture

Each OpenCode chat gets its own `kiro-cli acp --agent-engine v3` process. Helper calls such as title generation get a temporary one. A chat's process stops after 5 minutes idle.

Each process runs the Kiro agent `opencode-kiro-agent`, which the plugin writes to `~/.kiro/agents/`. That agent may use only `@opencode`, a localhost streamable-HTTP MCP server that the plugin hosts for the process, with a random token. Kiro's built-in tools, Tool Search and the user's own Kiro MCP servers are excluded, and the workspace is untrusted, so nothing in the project's `.kiro` folder can change that.

One Kiro turn spans several OpenCode steps:

1. OpenCode calls `doStream`. The plugin sends `session/prompt` and streams Kiro's text and reasoning chunks.
2. Kiro asks permission for a tool over ACP. The plugin approves only `opencode` tools, once.
3. Kiro calls the tool over MCP. The plugin parks that call and ends the OpenCode step with `tool-call` and `finish{tool-calls}`. Kiro's turn stays open.
4. OpenCode runs the tool under its own permissions and calls `doStream` again. The plugin returns the result to the parked MCP call, and Kiro continues the same turn.
5. `end_turn` ends the step with `finish{stop}`.

When a chat continues in a new process (after idle stop, a crash or an OpenCode restart), the plugin calls `session/load` with the stored Kiro session ID. Kiro restores its own history, so nothing is resent. The plugin replays the history only when no usable session exists (section 3).

Code map (`src/`):

| Path | Role |
|---|---|
| `index.ts`, `provider.ts`, `integration.ts`, `aisdk.ts`, `session.ts`, `instructions.ts` | Plugin entry, model catalog, sign-in status, AI SDK hook, session hooks |
| `kiro/sessions.ts` | OpenCode chat ↔ Kiro session table: locks, parked turns, resume or replay, idle stop, deletion |
| `kiro/session.ts` | One `kiro-cli acp` process: ACP client, permission policy, cancel, ACP updates → messages |
| `kiro/query-options.ts`, `kiro/probe.ts`, `kiro/status.ts`, `kiro/io.ts` | Agent config and launch options, `whoami` / `--list-models` probes and status, other `kiro-cli` commands |
| `kiro/tokens.ts`, `kiro/messages.ts` | Token estimates; the message shapes the template's code reads |
| `tools/server.ts`, `tools/pending.ts`, `tools/pdf.ts`, `tools/pages.ts` | MCP tool server, parked tool calls, PDF conversion, paging of long results |
| `language-model/*`, `sync/*` | `doStream` and stream conversion; history sync and checkpoints (from the template) |

## 3. Design decisions

| Decision | Reason |
|---|---|
| Run `kiro-cli acp` with `--agent-engine v3` | The tool isolation below works on the V3 engine |
| Run it with `--workspace-trust untrusted` | Kiro trusts a workspace by default. A project's `.kiro/agents` file with the same name would then replace the plugin's agent and give Kiro its built-in tools, without any permission request |
| A custom agent with `tools: ["@opencode"]`, `excludedTools: ["load_resource", "tool_load", "tool_call"]`, `includeMcpJson: false` | Kiro then has no shell or file tools of its own, and the user's Kiro MCP servers cannot bypass OpenCode's permissions |
| Tool Search off in `initialize` (`_meta.kiro.settings.toolSearch: {enabled: false, neverDefer: [every opencode tool]}`) | Otherwise Kiro defers tools behind a loader step, and the agent has excluded that loader |
| Match the MCP call to its permission by tool name + arguments (compared by value, key order ignored) | ACP permission requests and MCP calls share no ID; `rawInput` and `arguments` are identical |
| Tool calls run one at a time | Permission requests are approved one by one, as in the template (`readOnlyHint: false`), so the handoff is unambiguous |
| Cancel: send `session/cancel`, wait up to 10 s for the turn to end, keep the process | Same as the template. A turn that does not end in time, or has an approved call still on its way, retires the process |
| Resume with `session/load`. Replay the history instead when that session cannot continue: the history changed, the effort variant was dropped, Kiro refused a prompt or ended a turn early, or the session is missing or empty | Resuming is cheaper than replaying. Kiro's `session/fork` needs Kiro's own message IDs, so a changed history takes the template's "replay" path |
| Effort variants map to Kiro's `effortLevel` option, set with `session/set_config_option` after `session/new` or `session/load` and again after a model change. The plugin repeats it until Kiro reports the level, because Kiro can overwrite it, or list only some of the model's levels, while it finishes setting up the session. Switching between two variants is live. Adding a variant restarts the process and loads the same session. Dropping a variant starts a new Kiro session with the history replayed | A Kiro session cannot go back to its default effort. `--list-models` does not say which models support effort, so every model lists the variants; Kiro accepts and ignores them on the others |
| Sign-in is `kiro-cli login`. A Kiro API key in the provider settings is optional and is passed as `KIRO_API_KEY` | The plugin uses kiro-cli's own credentials |
| Re-check sign-in and the model list on `config.updated` and `provider.updated`, as OpenCode's litellm provider does | OpenCode applies provider settings (including `apiKey`) only after plugins start, so with only an API key the first start may not list models yet |
| Estimate tokens locally: Kiro's latest measured context plus what was counted since. Claude models use `cl100k_base × 1.611` and others `o200k_base`. Images use an approximate pixel rule | Kiro reports a context measure and credits, not tokens |
| Convert PDFs in tool results: text for every page (up to 600), page images (1024 px long edge) for a budget of context window / 10,000 (20–100), scanned pages first | Kiro's MCP client drops PDF resources. This matches the Claude API's text-plus-image handling as closely as Kiro's image limit allows |
| Split a tool result over Kiro's 30,000-character limit into pages of about 26,000. Kiro gets the first with a note, and reads the others with the plugin's own `read_result_page` tool, which never reaches OpenCode. The last 8 long results of a process are kept in memory; after a restart the model is told to run the original tool again | Kiro would cut the result to its first and last 500 characters. OpenCode already allowed and ran the original tool, so more of the same result needs no new permission |
| Delete Kiro sessions that are no longer needed: helper sessions, sessions OpenCode deletes, sessions replaced after a history change. A failed deletion of a deleted chat's sessions goes to an `orphans` queue, retried at start and after each normal turn. Replaced sessions stay in the chat's record until deleted. Helper sessions are tried once | Kiro keeps sessions until they are deleted; deletion can fail when offline or signed out |
| OpenCode instructions go in `<system-instructions>` before a Kiro session's first prompt, and are resent only when they change | Kiro's system prompt cannot be replaced, and the agent file is shared by all chats |

## 4. kiro-cli 3.13 behavior that matters

- By default, `session/load` of an unknown ID does not fail: Kiro creates an empty session with that ID. The plugin sends `_meta.kiro.requireExisting: true`, which makes Kiro return a "not found" error instead. As a fallback it also counts replayed updates, since a session with content replays its history before the load response and an empty one replays nothing.
- Replayed updates arrive before the load response and carry `_meta.kiro.replay: true`. The SDK's router drops them, so the plugin reads the context measure from them in its client-level `session/update` handler.
- Kiro's MCP client almost always drops PDF resources in tool results. PDFs sent in the prompt are read natively (about 2.3k tokens per page, scanned pages included).
- A tool result with 30,000 or more characters of text, all blocks together, reaches the model as its first and last 500 characters. Kiro saves the full text under `~/.kiro/sessions/`. Splitting it into blocks, embedding it as a resource or sending size hints in `_meta` does not change this.
- Kiro keeps at most 100 images per request, across the whole conversation. Beyond that it drops the oldest, without an error.
- Kiro sends text in batches about every 400 ms.
- `kiro-cli chat --delete-session` on a missing session prints `chat session <id> not found` and exits non-zero. A signed-out kiro-cli prints "Not logged in" instead.
- `session/cancel` ends the turn at once and marks a held tool call as failed.
- `context_usage` without `breakdown` is the measured context after a model call. With `breakdown`, it is an estimate taken before the call.
- A tool call can stay parked for at least 5 minutes. Longer waits are untested.

## 5. Edge cases

| Case | Handling |
|---|---|
| Permission request for a non-`opencode` tool, from another server or session, or without arguments | Rejected |
| Permission offers no `allow_once` | Rejected; `allow_always` is never chosen |
| MCP call does not match an approval in the current turn | Fails; the call is not handed to OpenCode |
| Kiro abandons an approved call before its MCP request arrives, or a turn ends with an unused approval | The process is retired; the next turn loads the session in a new process. A late request could otherwise match a later identical approval |
| A queued permission request whose call was abandoned or cancelled | Rejected after the queue wait |
| Cancel while a turn runs | Later permission requests and MCP calls are rejected. Nothing more from the cancelled turn reaches OpenCode |
| OpenCode aborts a tool | The Kiro turn is cancelled. If the launch settings changed too, a new process takes over (effort rules in section 3) |
| Kiro ends the turn while a tool result is still owed | The process stops; the next request replays the history |
| Kiro rejects a prompt | The record's history is cleared at once (under a lock), so the next turn replays the history into a new session; the rejected session is then deleted |
| `session/load` fails for another reason (sign-in, network) | The error is reported and the record is kept for the next try |
| Cancel after a new session is set up but before its first prompt | The session remembers that it still needs the full history |
| User adds a message while a tool waits | It is attached after the next tool result in a `<user-message>` tag |
| No model list cached on first start | Startup waits up to 30 s for the first probe. An empty list from kiro-cli never replaces the cache |
| kiro-cli too old or not signed in | Rejected before a chat process starts / reported with a hint to run `kiro-cli login` |
| Deleting a session that Kiro no longer has | "not found" counts as deleted |

## 6. Measured accuracy

In a four-turn claude-haiku-5.5 chat (short replies, a 600-word story, a text file and a PDF read through tools), the local estimate before each measurement was 0–4% below Kiro's measured context. Other content and models can differ more. Very small calls such as title generation read far too low, because Kiro's own prompt (about 2.7k tokens) is not visible to the plugin. Each model call is corrected with Kiro's measured value.

## 7. Limits

- Token counts are estimates (section 6), and output tokens are counted locally only.
- tok/s reads high on short replies, because OpenCode times a reply from its first output, and the tokens in Kiro's first batch were generated before that.
- OpenCode's context view shows an uncategorized share: the measured total minus OpenCode's own per-item estimates (about 4 characters per token, too low for Claude and more so for Chinese), plus Kiro's own prompt.
- A PDF with more than 100 scanned pages: scanned pages past the image budget cannot be read, and the model is told which ones. One PDF can also push older images out of the request.
- Resume detection depends on Kiro replaying history before the load response (section 4). If a future kiro-cli stops doing that, every resume replays the full history: duplicated content and more tokens.
- Kiro's `thinking` on/off option is not exposed; only `effortLevel` is (as variants). Kiro's reasoning text does reach OpenCode. Kiro's system prompt cannot be replaced.
- See the README for user-facing limits.

## 8. Tests

`test/e2e/run-e2e.sh` runs `opencode run --standalone` against real Kiro. It covers plain replies, read and write tools, several tools in one turn, continuing in a new process, a tool denied by OpenCode's permission rules, an effort variant, a project that tries to replace the plugin's Kiro agent, and process cleanup. `test/e2e/run-api-tests.sh` drives a private `opencode serve` over HTTP. It covers cancelling mid-reply and during a permission prompt, late approval, image and PDF tool results, a 120-page PDF both as a tool result and as an attachment, messages added while a tool waits, parallel chats, resume after a crash, token and tok/s metadata, session deletion, and tool results over Kiro's size limit. Both delete all OpenCode and Kiro sessions in the test folders when they finish.

## 9. Provenance

Most of `src/` is copied from OpenCode v2.6.6's Claude Agent provider (`packages/core/src/plugin/provider/claude-agent/` in https://github.com/anomalyco/opencode; the files were copied from dev commit b7df6670, where they match the release). Each copied file names its source in its header; section 3 lists what differs. Kiro-only glue lives in its own files: `kiro/messages.ts` (message shapes the template expects), the ACP handling in `kiro/session.ts`, `kiro/tokens.ts`, `tools/pdf.ts` and `tools/pages.ts`.
