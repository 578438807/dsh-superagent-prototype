import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { AgentModel, agentEvents, modelSelectionProjectionDefinition, type Agent, type ModelSelection,
  type ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MessageId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel, runningRoute } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
type Event = Parameters<typeof modelSelectionProjectionDefinition.apply>[1]
/** A Session log with the host's own selection model over it: the loop reads a step's route through `agent.model`. */
async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  // The host's system prompt registers its admission projection on this service when it starts.
  ctx.reflect.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) })
  await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async (value: unknown) => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const events: Event[] = []
  const session = {
    id: SessionId('role-model'),
    snapshotEvents: () => Object.freeze([...events]),
    requestHeader: () => (events.filter(event => event.type === 'request/header').at(-1)?.data as { header?: { config: ModelSelection } } | undefined)?.header,
    append: (type: string, data: unknown) => { const event = { type, data } as Event; events.push(event); return event },
  }
  // The host's own fold over the log; its `init` takes Session metadata this stand-in has none of.
  const model = new AgentModel(() => events.reduce((state, event) => modelSelectionProjectionDefinition.apply(state, event),
    { lastUsed: null, pending: null } as ModelSelectionProjectionState), session as never,
  { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') })
  const agent = { ctx, session, model } as unknown as Agent
  const record = (selection: ModelSelection) => session.append('request/header', { header: { config: selection }, reason: 'initial' })
  const selections = () => events.filter(event => event.type === 'model/selection').map(event => event.data)
  return { ctx, agent, model, resolve, flush, record, selections }
}
it('seeds a brand-new Session on the role model and persists it at once', async () => {
  const { ctx, agent, model, flush, selections } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect(model.current()).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(selections()).toEqual([{ provider: 'worker-provider', model: 'worker-model' }])
  expect(flush).toHaveBeenCalledOnce()
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve, record, selections } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') record(existing)
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
  expect(selections()).toEqual(kind === 'header' ? [] : [existing])
})
it('keeps an in-flight step on its route when a later selection changes the next one', async () => {
  const { ctx, agent, model, record } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one', reasoningEffort: 'max' })
  const step = model.current()!
  await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: step })
  record(step)
  model.select({ provider: 'manual', model: 'two' })
  expect(runningRoute(agent)).toEqual({ provider: 'worker', model: 'one', reasoningEffort: 'max' })
  expect(step).toEqual({ provider: 'worker', model: 'one', reasoningEffort: 'max' })
  expect(model.current()).toEqual({ provider: 'manual', model: 'two' })
})
it('keeps the selected effort pending until a matching request consumes it', async () => {
  const { ctx, agent, model, record } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one', reasoningEffort: 'max' })
  record({ provider: 'worker', model: 'one', reasoningEffort: ReasoningEffortId('high') })
  expect(model.current()?.reasoningEffort).toBe('max')
  record(model.current()!)
  expect(model.current()?.reasoningEffort).toBe('max')
})
it.each(['header', 'selection'])('resumes a pinned %s without adding a duplicate selection', async kind => {
  const { ctx, agent, model, record, flush } = await fixture()
  const pin = { provider: 'worker', model: 'one', reasoningEffort: ReasoningEffortId('max') }
  if (kind === 'header') record(pin)
  else model.select(pin)
  await initializeRoleModel(ctx, agent, pin, true)
  expect(model.current()).toEqual(pin)
  expect(flush).not.toHaveBeenCalled()
})
it('records nothing when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, selections } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  expect(selections()).toEqual([])
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(selections()).toEqual([])
})
it('moves a Session onto the configured model once the settings changed, for the next turn', async () => {
  const { ctx, agent, resolve, flush, record, selections } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'old' })
  record({ provider: 'worker', model: 'old' })
  expect(resolve).toHaveBeenCalledOnce()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' }, true)
  expect(selections().at(-1)).toEqual({ provider: 'worker', model: 'new' })
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(flush).toHaveBeenCalledTimes(2)
  // The host appends nothing when the Session already holds this exact route, effort included.
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' }, true)
  expect(selections()).toHaveLength(2)
  expect(flush).toHaveBeenCalledTimes(2)
})
it('moves a Session onto the pinned route of its ticket even though no setting changed', async () => {
  const { ctx, agent, record, selections } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'codearts', model: 'deepseek-v4.1-flash' })
  record({ provider: 'codearts', model: 'deepseek-v4.1-flash' })
  await initializeRoleModel(ctx, agent, { provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: 'high' }, true)
  expect(selections().at(-1)).toEqual({ provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: 'high' })
})
it('moves a pre-turn seed selection that follows host preset events, not only events[0]', async () => {
  const { ctx, agent, model, selections } = await fixture()
  agent.session.append('permission/preset', { preset: 'danger-full-access' })
  agent.session.append('permission/preset', { preset: 'danger-full-access' })
  agent.session.append('model/selection', { provider: 'magpie', model: 'group/dsh-default', reasoningEffort: ReasoningEffortId('high') })
  await initializeRoleModel(ctx, agent, { provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'max' }, true)
  expect(model.current()).toEqual({ provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: ReasoningEffortId('max') })
  expect(selections()).toHaveLength(2)
})
it('keeps the model a person picked in the Session before a settings change reached it', async () => {
  const { ctx, agent, resolve, record, selections } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'old' })
  record({ provider: 'worker', model: 'old' })
  agent.session.append('user/message', { role: 'user', id: MessageId('typed-1'), content: [], source: { kind: 'user' } }, { surfaceOp: 'append' })
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' }, true)
  expect(resolve).toHaveBeenCalledOnce()
  expect(selections()).toHaveLength(1)
})
/** Stands in for a reasoning-level scheduler: it rewrites the selection object step preparation already captured. */
const scheduleHigh = (ctx: Context): void => {
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    const selection = (payload as { modelSelection?: ModelSelection }).modelSelection
    if (selection !== undefined) selection.reasoningEffort = ReasoningEffortId('high')
    return decision
  }, { prepend: true })
}
/** One step as the loop runs it: prompt assembly with the step's selection, then the `agent/pre-step` waterfall. */
const enterStep = async (ctx: Context, agent: Agent, selection: ModelSelection): Promise<ModelSelection> => {
  await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: selection })
  const payload = { messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: selection }
  await agentEvents(ctx, agent).waterfall('agent/pre-step', payload, async () => ({ kind: 'enter', messages: [] }))
  return selection
}
it('restores the role effort after a scheduler rewrote the step selection', async () => {
  const { ctx, agent } = await fixture()
  scheduleHigh(ctx)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'max-model', reasoningEffort: 'max' })
  const prepared = await enterStep(ctx, agent, { provider: 'worker', model: 'max-model', reasoningEffort: ReasoningEffortId('max') })
  expect(prepared.reasoningEffort).toBe('max')
})
it.each(['header', 'selection'])('restores the held effort of a resumed %s whatever a scheduler wrote', async kind => {
  const { ctx, agent, record } = await fixture()
  scheduleHigh(ctx)
  const held = { provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: ReasoningEffortId('max') }
  if (kind === 'header') record(held)
  else agent.session.append('model/selection', held)
  // Nothing to change, so the Session keeps its route; its steps still have to survive the scheduler.
  await initializeRoleModel(ctx, agent, { provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: 'max' })
  const prepared = await enterStep(ctx, agent, { ...held })
  expect(prepared.reasoningEffort).toBe('max')
})
