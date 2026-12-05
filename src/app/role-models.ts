/** Resolves a role's configured model for each Session as it starts, leaving a route the Session already took as is. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection, ModelSelectionRef } from '@deepseek-ai/dsh-agent'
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
 * Keeps the effort of the route the step prepared when another listener rewrote it. Step preparation captures one selection
 * object and the loop refuses a request that leaves its route — an effort included ("agent/request proposed reasoning effort
 * … after step preparation fixed …"). A scheduler such as `dsh-thinking-levels` writes that captured object in
 * `agent/pre-step`, which is how a configured `max` silently became `high`. This answer runs after every earlier listener,
 * so it restores the step's own effort; it touches nothing when the payload selection is not on the route given.
 */
function guardStepEffort(agent: Agent, route: () => ModelSelection | undefined): () => void {
  return agent.ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    const prepared = route()
    if (prepared?.reasoningEffort === undefined) return decision
    // `modelSelection` is the object step preparation captured; the published payload type does not name it yet.
    const selection = (payload as { modelSelection?: ModelSelection }).modelSelection
    if (selection === undefined || !sameRoute(selection, prepared)
      || selection.reasoningEffort === prepared.reasoningEffort) return decision
    selection.reasoningEffort = prepared.reasoningEffort
    return decision
  }, { prepend: true })
}
/** The route a Session holds, as a selection to guard: the last `model/selection` it took, else its request header. */
function heldRoute(agent: Agent): ModelSelection | undefined {
  const kept = runningRoute(agent)
  return kept === undefined ? undefined : { provider: kept.provider, model: kept.model,
    ...(kept.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(kept.reasoningEffort) }) }
}
/**
 * Routes a Session's steps onto the route the plugin selected for it. The host's selection hook answers for every Session
 * with one shared `current`, so a step of this Session may be handed a route it was not prepared with, which the loop
 * refuses ("use agent.model.select() before step preparation"). This hook runs after it and answers only for its own Agent,
 * with the route that step prepared; until the plugin's seed is retired, it answers that seed alone.
 */
function useRoleModel(agent: Agent, seed: ModelSelection, route: ModelSelectionRef & { seeded: boolean }): () => void {
  const own = (selection: ModelSelection | undefined): ModelSelection | undefined =>
    selection !== undefined && (route.seeded || selection === route.current) ? selection : undefined
  const disposers = [
    agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const selected = own(route.current)
      const assembled = await next()
      if (selected) {
        route.assembled = selected
        if (selected !== seed) route.seeded = false
      }
      return selected
        ? { ...assembled, variables: { ...assembled.variables, provider: selected.provider, model: selected.model } }
        : assembled
    }, { prepend: true }),
    agent.ctx.on('agent/request', async (_payload, next) => {
      const selected = own(route.assembled)
      if (!selected) return next()
      // Everything else comes from the request's own proposal, so `agent/request` still proposes controls such as maxTokens.
      const proposed = await next()
      const { reasoningEffort: _inherited, ...others } = proposed
      return { ...others, provider: selected.provider, model: selected.model,
        ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }) }
    }, { prepend: true }),
    guardStepEffort(agent, () => route.assembled),
  ]
  return () => disposers.forEach(dispose => dispose())
}

/**
 * Apply a role's configured model to a Session: seed it on a brand-new one before its first request, and on an existing one
 * append a new selection when `changed` says the configuration moved since the Session ran. A DSH Session keeps the selection
 * it holds, so a changed `executor.model` would otherwise never reach a worker that starts again. A pick a person made in the
 * Session's own turn, and a selection the Session carried into this one, are kept.
 */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null, changed = false): Promise<void> {
  const events = agent.session.snapshotEvents()
  const selection = events.find(event => event.type === 'model/selection')
  let selected: ModelSelection | undefined
  let appended = false
  if (model && changed && (selection || agent.session.requestHeader()) && supersedesRoute(events)) {
    const current = await resolveRoleModel(ctx, model)
    const running = events.filter(event => event.type === 'model/selection').at(-1)?.data as ModelSelection | undefined
      ?? agent.session.requestHeader()?.config
    // A changed effort alone moves the Session as well: max and high are different work, not the same route.
    if (!running || !sameRoute(running, current) || running.reasoningEffort !== current.reasoningEffort) {
      agent.session.append('model/selection', current)
      appended = true
    }
    selected = current
  }
  // A Session that already ran keeps its route, but a scheduler may still rewrite the effort of one of its steps.
  if (!selected && (agent.session.requestHeader() || selection)) {
    agent.ctx.effect(() => guardStepEffort(agent, () => heldRoute(agent)))
    return
  }
  if (!model) return
  if (!selected) {
    selected = await resolveRoleModel(ctx, model)
    // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
    agent.session.append('model/selection', selected)
    appended = true
  }
  const route: ModelSelectionRef & { seeded: boolean } = { current: selected, assembled: undefined, seeded: true }
  // A step keeps the route it captured at prompt assembly: a later selection moves the Session's next step, never the current
  // one, and the loop refuses a request that would leave its prepared route — an effort included.
  agent.ctx.effect(() => useRoleModel(agent, selected, route))
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const result = await next()
        return { ...result, variables: { ...result.variables, provider: selected.provider, model: selected.model } }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session !== agent.session || event.type !== 'model/selection') return
        const next = event.data as ModelSelection | undefined
        // The Session ran under the seed, so the Plugin no longer answers for its steps; a person's pick does.
        if (next === selected) route.seeded = false
        else if (next) { route.current = next; route.seeded = true }
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  if (appended) await ctx.sessionPersistence.flush()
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
