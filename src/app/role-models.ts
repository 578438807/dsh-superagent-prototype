/** Resolves a role's configured model for each Session as it starts, leaving a route the Session already took as is. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'
import type { WorkerRoute } from '../core/index.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Whether `left` and `right` call the same provider and model; effort alone does not change the route. */
const sameRoute = (left: { provider: string; model: string }, right: { provider: string; model: string }): boolean =>
  left.provider === right.provider && left.model === right.model
/**
 * Whether the configured model may replace the selection a Session holds: it is the plugin's own seed for an Assignment that
 * has not started yet, not a pick a person made in the Session's own turn, nor a selection the Session carried into it.
 */
const supersedesRoute = (events: readonly { type: string; data: unknown }[]): boolean => {
  if (events.some(event => event.type === 'user/message' && (event.data as { source?: { kind?: string } }).source?.kind === 'user')) return false
  if (events.some(event => event.type === 'request/header')) return true
  // Nothing ran yet: the seed is the first selection, which some other Session's log may have carried along.
  const selection = events.find(event => event.type === 'model/selection')
  const header = events.find(event => event.type === 'session/header')?.data as { parentSession?: string; fork?: string } | undefined
  return !header?.parentSession && !header?.fork && selection === events[0]
}
/**
 * Keeps the effort of the route a step prepared when another listener rewrote it. Step preparation captures one selection
 * object and hands it to prompt assembly and to `agent/pre-step`; a scheduler such as `dsh-thinking-levels` writes that
 * captured object in `agent/pre-step`, which is how a configured `max` silently became `high`. This answer runs after every
 * earlier listener, so it restores the effort the step was prepared with; it touches nothing when the step carries no effort.
 */
function guardStepEffort(agent: Agent): () => void {
  // Copied at assembly: the loop hands the same selection object to assembly and to `agent/pre-step`, so a scheduler
  // rewriting it in pre-step would otherwise rewrite what this compares against.
  let prepared: ModelSelection | undefined
  const disposers = [
    // Assembly runs before the step's listeners, so this reads the selection the step was prepared with, whoever prepends.
    agent.ctx.on('system-prompt/assemble', (_assembly, context, next) => {
      const selection = context.modelSelection
      prepared = selection && { provider: selection.provider, model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }) }
      return next()
    }, { prepend: true }),
    agent.ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (prepared?.reasoningEffort === undefined) return decision
      // `modelSelection` is the object step preparation captured; the published payload type keeps it read-only.
      const selection = (payload as { modelSelection?: ModelSelection }).modelSelection
      if (selection === undefined || !sameRoute(selection, prepared)
        || selection.reasoningEffort === prepared.reasoningEffort) return decision
      selection.reasoningEffort = prepared.reasoningEffort
      return decision
    }, { prepend: true }),
  ]
  return () => disposers.forEach(dispose => dispose())
}

/**
 * Apply a role's configured model to a Session: seed it on a brand-new one before its first request, and on an existing one
 * record a new selection when `changed` says the configuration moved since the Session ran. A DSH Session keeps the selection
 * it holds, so a changed `executor.model` would otherwise never reach a worker that starts again. A pick a person made in the
 * Session's own turn, and a selection the Session carried into this one, are kept.
 *
 * The route is recorded through `agent.model.select()`, the host's own per-Session selection: the loop reads it when it
 * prepares each step, and it refuses an `agent/request` that leaves the route a step was prepared with. Nothing here writes
 * the global DSH default.
 */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null, changed = false): Promise<void> {
  const events = agent.session.snapshotEvents()
  const held = events.some(event => event.type === 'model/selection') || agent.session.requestHeader() !== undefined
  const moves = model !== null && (!held || (changed && supersedesRoute(events)))
  if (moves) {
    const current = await resolveRoleModel(ctx, model)
    // The host appends nothing when the Session already holds this exact route, effort included.
    agent.model.select(current)
    if (agent.session.snapshotEvents().length !== events.length) await ctx.sessionPersistence.flush()
  }
  // A Session that keeps its route, or one this call just moved, still has to survive a scheduler rewriting a step's effort.
  if (held || moves) agent.ctx.effect(() => guardStepEffort(agent))
}

/**
 * The route a Session is really running on: the last `model/selection` it took, else the route its request header records,
 * and `undefined` when neither is readable. The host records this on the ticket (`ranOn`), so a model requirement is
 * evidence read from the Session rather than a claim in a report.
 */
export function runningRoute(agent: Agent | undefined): WorkerRoute | undefined {
  if (!agent) return undefined
  try {
    const events = agent.session.snapshotEvents() as readonly { type: string; data: unknown }[]
    const selection = events.filter(event => event.type === 'model/selection').at(-1)?.data as ModelSelection | undefined
    const route = selection ?? agent.session.requestHeader()?.config
    if (!route) return undefined
    const effort = route.reasoningEffort
    return { provider: route.provider, model: route.model, ...(effort ? { reasoningEffort: String(effort) } : {}) }
  } catch {
    // A Session the host cannot read, such as one already disposed, says nothing about a route.
    return undefined
  }
}
