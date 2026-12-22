export * as KiroProvider from "./provider.js"

// Adapted from claude-agent's provider.ts (opencode 2.6.6, b7df6670). The saved catalog, its refresh from status updates and the
// model conversion keep claude-agent's structure. Kiro bills in credits and keeps stable model IDs, so Anthropic price
// sources, alias tracking and family naming are removed.

import type { Context } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Fiber, Option, Schema, Stream, SubscriptionRef } from "effect"
import type { KiroIO } from "./kiro/io.js"
import type { KiroProbe } from "./kiro/probe.js"
import { KiroQueryOptions } from "./kiro/query-options.js"
import type { KiroStatus } from "./kiro/status.js"

export const ID = Provider.ID.make("kiro-agent")
export const PACKAGE = "opencode-kiro-agent"

// Kiro's effort levels (`effortLevel` session option), offered as variants on every model.
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const

// The model list we keep between starts, so opencode can list models without running `kiro-cli`
const CatalogModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  contextWindow: Schema.optionalKey(Schema.Number),
  rate: Schema.optionalKey(Schema.Number),
  hidden: Schema.optionalKey(Schema.Boolean),
})
type CatalogModel = typeof CatalogModel.Type
const Catalog = Schema.Struct({ models: Schema.Array(CatalogModel) })
type Catalog = typeof Catalog.Type
const CATALOG_KEY = "models"

export const register = Effect.fn("KiroProvider.register")(function* (
  ctx: Context,
  status: KiroStatus.Interface,
  _io: KiroIO.Interface,
) {
  const saved = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
  const current = { catalog: Option.getOrElse(saved, (): Catalog => ({ models: [] })) }

  yield* ctx.provider.transform((editor) => {
    editor.add({
      info: {
        id: ID,
        name: "Kiro Agent",
        activation: "auto",
        package: `aisdk:${PACKAGE}`,
      },
      models: current.catalog.models.map(toModel),
    })
  })

  yield* status.updates.pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        // Another project folder may have saved IDs since this one loaded
        const stored = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
        const previous = Option.getOrElse(stored, () => current.catalog)
        const next = { models: previous.models }
        // An empty list means Kiro did not report one, not that every model is gone.
        if (state.type === "ready" && state.probe.models.length > 0)
          next.models = fromKiro(state.probe.models, previous.models)
        if (JSON.stringify(next) === JSON.stringify(current.catalog)) return
        current.catalog = next
        yield* ctx.storage.set(CATALOG_KEY, current.catalog)
        yield* ctx.provider.reload()
      }),
    ),
    Effect.forkScoped,
  )

  // Every start checks the login and model list in the background, as claude-agent does when it has no list.
  // Without a saved list there is no model to pick, and a first `opencode run` would ask for a model before the list
  // exists, so that start waits for the check. Later starts use the saved list meanwhile.
  // The check itself is not interrupted when the wait ends; it publishes a result or a timeout either way.
  const check = yield* status.refresh().pipe(Effect.forkScoped)
  // kiro-agent, following OpenCode's litellm provider: config's own plugin applies the provider's settings (the API
  // key) after this one starts, and again after each config change. A check that ran without the key finds a
  // logged-out kiro-cli and no models, so a changed connection checks again.
  const watched = { connection: JSON.stringify(yield* connection(ctx)) }
  yield* ctx.event.subscribe({ types: ["config.updated", "provider.updated"] }).pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        const next = JSON.stringify(yield* connection(ctx))
        if (next === watched.connection) return
        watched.connection = next
        yield* status.refresh()
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
  if (current.catalog.models.length === 0) {
    yield* Fiber.join(check).pipe(Effect.timeout("30 seconds"), Effect.ignore)
    const state = yield* SubscriptionRef.get(status.state)
    if (state.type === "ready" && state.probe.models.length > 0) {
      current.catalog = { models: fromKiro(state.probe.models, []) }
      yield* ctx.storage.set(CATALOG_KEY, current.catalog)
      yield* ctx.provider.reload()
    }
  }
})

export const connection = Effect.fn("KiroProvider.connection")(function* (ctx: Context) {
  const provider = yield* ctx.provider.get({ providerID: ID }).pipe(Effect.option)
  if (Option.isNone(provider)) return {}
  const info = provider.value.data
  return KiroQueryOptions.connectionEnv({ settings: info.settings, headers: info.headers, body: info.body })
})

// A chat or the config may hold any ID that was ever listed, so no ID is dropped: unlisted ones are hidden.
// A chat's own session lists models without context windows or rates, so keep the saved ones.
function fromKiro(models: readonly KiroProbe.Model[], saved: readonly CatalogModel[]): CatalogModel[] {
  const result = new Map<string, CatalogModel>()
  for (const model of models) {
    const own = saved.find((item) => item.id === model.value)
    const contextWindow = model.contextWindow ?? own?.contextWindow
    const rate = model.rate ?? own?.rate
    result.set(model.value, {
      id: model.value,
      name: model.displayName,
      ...(contextWindow !== undefined && { contextWindow }),
      ...(rate !== undefined && { rate }),
    })
  }
  for (const model of saved) {
    if (!result.has(model.id)) result.set(model.id, { ...model, hidden: true })
  }
  return [...result.values()]
}

function toModel(model: CatalogModel): Model.Info {
  const defaults = Model.Info.default(ID, Model.ID.make(model.id))
  return {
    ...defaults,
    name: model.rate === undefined ? model.name : `${model.name} (${model.rate}x credits)`,
    // Kiro reports context windows but not output limits. 0 means unknown in OpenCode.
    limit: { context: model.contextWindow ?? 1_000_000, output: 0 },
    capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
    variants: EFFORTS.map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
    // Kiro bills in credits, which have no per-token price.
    cost: [],
    // opencode keeps a deprecated model out of its pickers and still runs chats on it
    status: model.hidden ? "deprecated" : defaults.status,
  }
}
