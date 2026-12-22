# Rules for contributors and coding agents

## Reuse first, do not rewrite

1. Most of `src/` is adapted from OpenCode's built-in Claude Agent provider (`packages/core/src/plugin/provider/claude-agent/` in https://github.com/anomalyco/opencode). Reuse its structure, module layout, names and style. Do not build a new "equivalent" design.
2. To add something the template already has: copy the template file, then change only what Kiro needs. Claude Agent SDK calls become ACP (`kiro-cli acp`) calls; features Kiro does not have (account rotation, transcript fork) are removed.
3. Use the official libraries for protocols and infrastructure:
   - ACP client: `@agentclientprotocol/sdk`
   - MCP server: `@modelcontextprotocol/server` (the same package the template uses)
   - Plugin API: `@opencode/plugin`
   - Model interface: `@ai-sdk/provider` (`LanguageModelV3`)
4. Code with no counterpart in the template (glue that only Kiro needs) is explained in `docs/DESIGN.md` first, and kept in its own file where possible, so it is easy to compare with the template.
5. Every file copied from the template names its source and the OpenCode version in its header (currently OpenCode v2.6.6; the copies come from dev commit b7df6670, where the claude-agent files match the release), so it can follow upstream changes.

## Testing

- Type check: `npm run typecheck`.
- Real-Kiro regressions run with your `kiro-cli login`: `test/e2e/run-e2e.sh` and `test/e2e/run-api-tests.sh`. They use project-level config and private OpenCode servers (`--standalone`, or a private `opencode serve`), so your OpenCode configuration and service are not changed. They share your OpenCode data directory and kiro-cli sign-in, and delete all OpenCode and Kiro sessions in the test folders when they finish, including ones that were there before.
