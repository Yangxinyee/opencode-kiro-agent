# opencode-kiro-agent

Use [Kiro](https://kiro.dev) models in [OpenCode](https://opencode.ai). The plugin drives the official `kiro-cli acp`: Kiro runs the model on your Kiro plan, and OpenCode keeps its own tools, permissions, subagents and compaction.

It is OpenCode's built-in Claude Agent provider (OpenCode v2.6.6) adapted to Kiro. Design notes: [docs/DESIGN.md](docs/DESIGN.md).

## Requirements

- OpenCode 2.6
- kiro-cli 3.13 or later (`curl -fsSL https://cli.kiro.dev/install | bash`)
- Node.js 22.19 or later

## Install

OpenCode loads plugins from `~/.config/opencode/plugins/`:

```bash
git clone https://github.com/Yangxinyee/opencode-kiro-agent.git ~/.config/opencode/plugins/kiro-agent
cd ~/.config/opencode/plugins/kiro-agent && npm install
```

Run `npm install` on each machine; `@napi-rs/canvas` has a native binary per platform.

## Sign in

```bash
kiro-cli login
```

The plugin uses kiro-cli's sign-in; nothing else to configure. If OpenCode was already running, restart it so it loads the model list. On a host without a browser (for example one the desktop app reaches over SSH), use `kiro-cli login --use-device-flow`.

A Kiro API key also works: `{ "providers": { "kiro-agent": { "settings": { "apiKey": "…" } } } }` in `opencode.jsonc`. kiro-cli uses it only when it is not signed in (`kiro-cli logout`).

## Use

Start OpenCode in your project and pick a model under **Kiro Agent** in `/models`, or:

```bash
opencode run -m kiro-agent/claude-sonnet-5.5 "…"
opencode run -m 'kiro-agent/claude-sonnet-5.5#high' "…"   # effort: low, medium, high, xhigh, max
```

The models depend on your Kiro plan (`kiro-cli chat --list-models`). Their names show Kiro's credit multiplier, for example "claude-sonnet-5.5 (1.3x credits)".

## How it works

Each chat runs its own `kiro-cli acp --agent-engine v3`. Kiro gets a custom agent (`~/.kiro/agents/opencode-kiro-agent.json`, managed by the plugin) that can only call OpenCode's tools, served from a localhost MCP server. Kiro runs with the workspace untrusted, so a project's own `.kiro` agents, hooks and MCP servers are not loaded. When Kiro calls a tool, the plugin hands the call to OpenCode, which applies its own permissions, runs it and returns the result to Kiro. Kiro sessions survive OpenCode restarts (`session/load`), and deleting a chat deletes its Kiro session.

## Limits

- Token counts are estimates, corrected with Kiro's measured context after each model call. OpenCode's context view shows the gap to its own rougher per-item estimates, plus Kiro's own prompt, as uncategorized. Credits come in `providerMetadata["kiro-agent"].credits` when Kiro reports them.
- tok/s reads high on short replies, because Kiro sends text in batches about every 400 ms.
- PDFs returned by tools become page text (up to 600 pages) plus page images, since Kiro drops PDFs in tool results. At most 100 pages get an image (Kiro's per-request limit), fewer on models with smaller context windows; scanned pages beyond that cannot be read. PDFs attached to a message go to Kiro as they are.
- Tool calls run one at a time.
- Every model lists all five effort variants. Kiro ignores levels a model does not support (claude-haiku-4.5, for example, has none); choosing one only delays the start of a chat by about 2 seconds.
- Going from an effort variant back to none starts a new Kiro session (history is replayed); Kiro cannot return to its default effort.
- Output token limits are not sent; ACP has no setting for them.

## Related project

[opencode-kiro](https://github.com/NachoFLizaur/opencode-kiro) also runs Kiro in OpenCode over ACP, with sign-in from OpenCode's connect dialog and credits in the TUI. It uses Kiro's v2 engine and targets OpenCode 2.0; this plugin uses the v3 engine and targets OpenCode 2.6.

## Testing

```bash
npm run typecheck
test/e2e/run-e2e.sh         # CLI cases on private OpenCode servers
test/e2e/run-api-tests.sh   # cancel, permissions, images and PDFs, steering, parallel chats, resume, deletion
```

The regressions use real Kiro and your kiro-cli sign-in, and cost credits. They need zsh, `timeout`, `pgrep`, the `opencode` CLI, Python 3 and PyMuPDF. They run on private OpenCode servers and do not change your config. When done they delete **all** OpenCode and Kiro sessions in the `test/` folders, so do not use those folders for your own chats.

## License

MIT. Most of `src/` is adapted from OpenCode (MIT); see [LICENSE](LICENSE).
