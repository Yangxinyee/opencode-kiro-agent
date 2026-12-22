# 设计：kiro-agent provider

[English](DESIGN.md)

## 1. 这是什么

`kiro-agent` 是一个 OpenCode 插件，让你在 `/models` 里选你的 Kiro 套餐提供的模型（例如 claude-sonnet-5.5）。模型由 Kiro 通过官方的 `kiro-cli acp`（Agent Client Protocol）提供；工具、权限、subagent、会话仍由 OpenCode 负责。插件就是 OpenCode 内置的 Claude Agent provider，把 Claude Agent SDK 换成了 ACP。

没有采用的方案：

- **Kiro Crew 的 `/v1/chat/completions` 或 `/v1/responses`**：`model` 是 Crew 的 agent 名，且不支持客户端自己定义的工具（https://github.com/kirodotdev/KiroCrew），OpenCode 的工具无法使用。
- **从 Kiro Crew 的代码里调模型**：Crew 本身不调用模型，调用模型的是闭源的 `@kiro/agent` 引擎（KAS），见 `src/kiro_crew/acp/kas_bundle.py`。
- **Crew 的 OpenCode harness（`ACP_BACKEND_OPENCODE`）**：方向相反，是 Crew 驱动 OpenCode，用的是 OpenCode 自己的模型。
- **Kiro 未公开的 API**：没有官方支持，随时可能变化。`kiro-cli acp` 是官方接口。
- **把 `kiro-cli chat --no-interactive` 当工具调用**：可用，但 Kiro 只是子 agent，不是主模型。

## 2. 架构

每个 OpenCode 会话有自己的 `kiro-cli acp --agent-engine v3` 进程；标题生成等辅助调用用临时进程。会话的进程空闲 5 分钟后停止。

每个进程运行 Kiro agent `opencode-kiro-agent`，插件把它写入 `~/.kiro/agents/`。这个 agent 只能用 `@opencode`：插件为该进程开的 localhost streamable-HTTP MCP server，带随机 token。Kiro 的内置工具、Tool Search 和用户自己的 Kiro MCP server 都被排除；工作区按不信任处理，项目里的 `.kiro` 目录改不了这一点。

Kiro 的一轮对应 OpenCode 的多步：

1. OpenCode 调用 `doStream`。插件发 `session/prompt`，把 Kiro 的文字和思考 chunk 转成流。
2. Kiro 通过 ACP 请求工具权限。插件只放行 `opencode` 的工具，且只放行一次。
3. Kiro 通过 MCP 调用工具。插件把这次调用挂起，以 `tool-call` 加 `finish{tool-calls}` 结束 OpenCode 的这一步。Kiro 的这一轮保持打开。
4. OpenCode 按自己的权限执行工具，再次调用 `doStream`。插件把结果交给挂起的 MCP 调用，Kiro 在同一轮里继续。
5. `end_turn` 时以 `finish{stop}` 结束这一步。

会话在新进程里继续时（空闲停止、崩溃或 OpenCode 重启之后），插件用记录里的 Kiro 会话 ID 调用 `session/load`。Kiro 恢复自己的历史，不需要重发。只有没有可用会话时，插件才重放历史（见第 3 节）。

代码结构（`src/`）：

| 路径 | 职责 |
|---|---|
| `index.ts`、`provider.ts`、`integration.ts`、`aisdk.ts`、`session.ts`、`instructions.ts` | 插件入口、模型目录、登录状态、AI SDK hook、session hook |
| `kiro/sessions.ts` | OpenCode 会话 ↔ Kiro 会话表：锁、挂起的回合、恢复或重放、空闲停止、删除 |
| `kiro/session.ts` | 一个 `kiro-cli acp` 进程：ACP 客户端、权限策略、取消、ACP 更新 → 消息 |
| `kiro/query-options.ts`、`kiro/probe.ts`、`kiro/status.ts`、`kiro/io.ts` | agent 配置和启动参数、`whoami` / `--list-models` 探测和状态、其他 `kiro-cli` 命令 |
| `kiro/tokens.ts`、`kiro/messages.ts` | token 估算；模板代码读取的消息形状 |
| `tools/server.ts`、`tools/pending.ts`、`tools/pdf.ts`、`tools/pages.ts` | MCP 工具服务器、挂起的工具调用、PDF 转换、长结果分页 |
| `language-model/*`、`sync/*` | `doStream` 和流转换；历史同步和 checkpoint（来自模板） |

## 3. 设计决定

| 决定 | 原因 |
|---|---|
| 用 `--agent-engine v3` 运行 `kiro-cli acp` | 下面的工具隔离在 V3 引擎上有效 |
| 加上 `--workspace-trust untrusted` | Kiro 默认信任工作区。这时项目里 `.kiro/agents` 下的同名文件会替换插件的 agent，让 Kiro 用上自己的内置工具，而且不会发出任何权限请求 |
| 自定义 agent：`tools: ["@opencode"]`、`excludedTools: ["load_resource", "tool_load", "tool_call"]`、`includeMcpJson: false` | Kiro 没有自己的 shell 和文件工具，用户的 Kiro MCP server 也绕不过 OpenCode 的权限 |
| 在 `initialize` 里关掉 Tool Search（`_meta.kiro.settings.toolSearch: {enabled: false, neverDefer: [全部 opencode 工具]}`） | 否则 Kiro 会把工具藏在加载器后面，而 agent 已经排除了加载器 |
| 用"工具名 + 参数"（按值比较，忽略键的顺序）把 MCP 调用对上它的权限请求 | ACP 权限请求和 MCP 调用没有共同 ID；`rawInput` 和 `arguments` 完全相同 |
| 工具调用一次只执行一个 | 权限请求逐个放行，与模板一致（`readOnlyHint: false`），交接没有歧义 |
| 取消：发 `session/cancel`，最多等 10 秒让这一轮结束，保留进程 | 与模板一致。超时没结束的回合，或还有已授权调用在路上的回合，结束进程 |
| 用 `session/load` 恢复。这个会话不能继续时改为重放历史：历史变了、去掉了 effort variant、Kiro 拒绝了 prompt 或提前结束了回合、会话不存在或为空 | 恢复比重放省。Kiro 的 `session/fork` 要用 Kiro 自己的消息 ID，所以历史变化时走模板的"重放"路径 |
| effort variant 映射到 Kiro 的 `effortLevel` 选项，在 `session/new` 或 `session/load` 之后以及换模型之后用 `session/set_config_option` 设置。插件会重复设置，直到 Kiro 报告的档位一致，因为在 Kiro 完成会话初始化之前，档位可能被覆盖，列出的可选档位也可能不全。两个 variant 之间在线切换；加上 variant 时重启进程并 load 同一个会话；去掉 variant 时开新 Kiro 会话并重放历史 | Kiro 会话回不到默认 effort。`--list-models` 不说明哪些模型支持 effort，所以每个模型都列出 variant；不支持的模型上 Kiro 会接受但忽略 |
| 登录用 `kiro-cli login`。provider 设置里的 Kiro API key 可选，作为 `KIRO_API_KEY` 传入 | 插件使用 kiro-cli 自己的凭据 |
| 照 OpenCode 的 litellm provider，在 `config.updated` 和 `provider.updated` 时重新检查登录和模型列表 | OpenCode 在插件启动之后才应用 provider 设置（包括 `apiKey`），所以只用 API key 时，第一次启动可能还列不出模型 |
| 本地估算 token：Kiro 最新的上下文实测值加上之后本地计数的内容。Claude 模型用 `cl100k_base × 1.611`，其他用 `o200k_base`；图片按近似的像素规则 | Kiro 只报告上下文用量和 credits，不报 token |
| 转换工具结果里的 PDF：每页提取文字（最多 600 页），页面图片（长边 1024 px）名额为上下文窗口 / 10,000（20–100），扫描页优先 | Kiro 的 MCP 客户端会丢掉 PDF resource。在 Kiro 的图片上限内尽量接近 Claude API 的"文字加图片"处理 |
| 工具结果超过 Kiro 的 30,000 字符上限时，拆成每页约 26,000 字符。Kiro 先收到第一页和一条说明，再用插件自己的 `read_result_page` 工具读其余页，这个调用不经过 OpenCode。每个进程在内存里保留最近 8 个长结果；重启后会让模型重新运行原来的工具 | 否则 Kiro 只留开头和结尾各 500 字符。原来的工具已经由 OpenCode 允许并执行，读同一结果的其余部分不需要新的权限 |
| 删除不再需要的 Kiro 会话：辅助会话、OpenCode 删除的会话、历史变化后被替换的会话。已删除聊天的会话删除失败时进 `orphans` 队列，在启动时和每次正常回合后重试；被替换的会话留在该聊天的记录里，直到删掉；辅助会话只尝试一次 | Kiro 会一直保留会话直到被删除；离线或未登录时删除可能失败 |
| OpenCode 指令放在 Kiro 会话首条 prompt 前的 `<system-instructions>` 里，只在变化时重发 | Kiro 的系统提示不能替换，agent 文件又是所有会话共用的 |

## 4. 重要的 kiro-cli 3.13 行为

- 默认情况下，对未知 ID 执行 `session/load` 不会失败，Kiro 会用这个 ID 新建一个空会话。插件会带上 `_meta.kiro.requireExisting: true`，让 Kiro 改为返回"not found"错误。作为后备，插件还会统计重放条数：有内容的会话在 load 响应之前会重放历史，空会话一条都不重放。
- 重放的更新在 load 响应之前到达，带 `_meta.kiro.replay: true`。SDK 的路由器会丢掉它们，所以插件在客户端级的 `session/update` 处理函数里读取其中的上下文实测值。
- Kiro 的 MCP 客户端几乎总是丢掉工具结果里的 PDF resource。prompt 里的 PDF 能原生读取（约 2.3k token/页，扫描页也能读）。
- 工具结果的文字达到 30,000 字符（所有 block 合计）时，模型只能看到开头和结尾各 500 字符，全文由 Kiro 存到 `~/.kiro/sessions/` 下。拆成多个 block、作为 resource 嵌入，或在 `_meta` 里声明大小，都不能改变这一点。
- Kiro 每个请求最多保留 100 张图片，整段对话都算在内，超出时丢掉最早的，不报错。
- Kiro 大约每 400 毫秒成批发送一次文字。
- `kiro-cli chat --delete-session` 删除不存在的会话时输出 `chat session <id> not found` 并以非 0 退出；未登录时输出的是 "Not logged in"。
- `session/cancel` 立即结束这一轮，并把挂起的工具调用标为 failed。
- 不带 `breakdown` 的 `context_usage` 是模型调用后的实测值；带 `breakdown` 的是调用前的估计。
- 工具调用至少可以挂起 5 分钟；更长时间没有测过。

## 5. 边界情况

| 问题 | 处理 |
|---|---|
| 权限请求针对非 `opencode` 工具、来自别的 server 或会话、或没有参数 | 拒绝 |
| 权限选项里没有 `allow_once` | 拒绝；从不选 `allow_always` |
| MCP 调用对不上本回合的授权 | 报错，不交给 OpenCode |
| Kiro 放弃了一个 MCP 请求还没到的已授权调用，或回合结束时还有未使用的授权 | 结束进程，下一轮在新进程里 load 这个会话。否则迟到的请求可能对上之后同参数的授权 |
| 排队中的权限请求对应的调用已被放弃或取消 | 排队结束后拒绝 |
| 回合进行中取消 | 之后的权限请求和 MCP 调用一律拒绝；被取消回合之后的内容不再发给 OpenCode |
| OpenCode 中止了一个工具 | 取消 Kiro 的这一轮；如果启动参数也变了，由新进程接手（effort 的规则见第 3 节） |
| Kiro 在工具结果还没交回时结束了这一轮 | 停止进程，下一次请求重放历史 |
| Kiro 拒绝 prompt | 立即清空记录里的历史（在锁内），下一轮把历史重放进新会话，之后删除被拒的会话 |
| `session/load` 因其他原因失败（登录、网络） | 报出错误，保留记录供下次重试 |
| 新会话建好后、首条 prompt 发出前被取消 | 会话记住自己仍需要完整历史 |
| 工具等待期间用户追加消息 | 附在下一个工具结果后面，用 `<user-message>` 标签 |
| 首次启动没有模型列表缓存 | 启动时最多等 30 秒完成第一次探测；kiro-cli 返回的空列表不会覆盖缓存 |
| kiro-cli 版本过旧或未登录 | 启动对话进程前拒绝 / 报错并提示运行 `kiro-cli login` |
| 删除 Kiro 已经没有的会话 | "not found" 算删除成功 |

## 6. 实测准确度

在一个 4 轮的 claude-haiku-5.5 会话里（短回复、600 词故事、用工具读文本文件和 PDF），每次实测前的本地估算比 Kiro 的上下文实测值低 0–4%。其他内容和模型的偏差可能更大。标题生成这类很小的调用会明显偏低，因为插件看不到 Kiro 自己的提示（约 2.7k token）。每次模型调用后都用 Kiro 的实测值校正。

## 7. 限制

- token 是估算值（见第 6 节），输出 token 只来自本地计数。
- 短回复的 tok/s 偏高，因为 OpenCode 从回复的第一次输出开始计时，而 Kiro 第一批文字里的 token 在那之前就已生成。
- OpenCode 的上下文面板会显示“未归类”：实测总量减去 OpenCode 自己的逐项估算（约 4 个字符算 1 个 token，对 Claude 偏低，中文更明显），再加上 Kiro 自己的提示。
- 扫描页超过 100 页的 PDF：超出图片名额的扫描页读不到，会告诉模型是哪些页。一份 PDF 也可能把请求里更早的图片挤掉。
- 恢复检测依赖 Kiro 在 load 响应之前重放历史（见第 4 节）。如果以后的 kiro-cli 不再这样做，每次恢复都会重放完整历史：内容重复，也更费 token。
- Kiro 的 `thinking` 开关没有开放，只开放了 `effortLevel`（作为 variant）。Kiro 的思考内容会正常传给 OpenCode。Kiro 的系统提示不能替换。
- 面向用户的限制见 README。

## 8. 测试

`test/e2e/run-e2e.sh` 用 `opencode run --standalone` 在真实 Kiro 上运行，覆盖纯文本回复、读写工具、一轮多个工具、在新进程里继续、被 OpenCode 权限规则禁止的工具、effort variant、试图替换插件 Kiro agent 的项目，以及进程清理。`test/e2e/run-api-tests.sh` 通过 HTTP 驱动私有的 `opencode serve`，覆盖回复中途取消和权限确认时取消、延迟批准、图片和 PDF 工具结果、120 页 PDF 分别作为工具结果和附件、工具等待时追加消息、并行会话、崩溃后恢复、token 和 tok/s 元数据、删除会话、超过 Kiro 上限的工具结果。两套测试结束时都会删除测试目录里的全部 OpenCode 会话和 Kiro 会话。

## 9. 来源

`src/` 的大部分复制自 OpenCode v2.6.6 的 Claude Agent provider（https://github.com/anomalyco/opencode 中的 `packages/core/src/plugin/provider/claude-agent/`；文件复制自 dev 分支 commit b7df6670，这些文件与发布版一致）。每个复制的文件在文件头注明来源；不同之处见第 3 节。只有 Kiro 需要的胶水放在单独的文件里：`kiro/messages.ts`（模板期望的消息形状）、`kiro/session.ts` 中的 ACP 处理、`kiro/tokens.ts`、`tools/pdf.ts` 和 `tools/pages.ts`。
