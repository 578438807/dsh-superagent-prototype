import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { agentEvents, installModelSelection, type Agent, type ModelSelection, type ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { MessageId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
async function fixture() {
  const ctx = new Context(); contexts.push(ctx); await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const session = Session.create(SessionId('role-model'))
  const agent = { ctx, session } as Agent
  const host: ModelSelectionRef = { get current() { return session.requestHeader()?.config ?? { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') } }, assembled: undefined }
  installModelSelection(ctx, host)
  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ provider: 'seed', model: 'seed' }))
  const record = (selection: ModelSelection) => { const event = session.append('request/header', { header: { config: selection }, reason: 'initial' }); ctx.emit('session/event', session, event) }
  return { ctx, agent, host, resolve, flush, request, record }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, host, request } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  Object.defineProperty(host, 'current', { value: manual, configurable: true })
  const event = agent.session.append('model/selection', manual); ctx.emit('session/event', agent.session, event)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
it('moves a Session onto the configured model once the settings changed, for the next turn', async () => {
  const { ctx, agent, resolve, flush, record } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'old' })
  record({ provider: 'worker', model: 'old' })
  expect(resolve).toHaveBeenCalledOnce()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' }, true)
  const selections = agent.session.snapshotEvents().filter(event => event.type === 'model/selection')
  expect(selections.at(-1)!.data).toEqual({ provider: 'worker', model: 'new' })
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(flush).toHaveBeenCalledTimes(2)
  // The same configuration twice appends nothing.
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' }, true)
  expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(2)
})
it('moves a Session onto the pinned route of its ticket even though no setting changed', async () => {
  const { ctx, agent, record } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'codearts', model: 'deepseek-v4.1-flash' })
  record({ provider: 'codearts', model: 'deepseek-v4.1-flash' })
  await initializeRoleModel(ctx, agent, { provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: 'high' }, true)
  expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection').at(-1)!.data)
    .toEqual({ provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: 'high' })
})
it('keeps the configured effort on every step of the Session, whatever effort the host carries', async () => {
  const { ctx, agent, host, request, record } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'max-model', reasoningEffort: 'max' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual({ provider: 'worker', model: 'max-model', reasoningEffort: 'max' })
  record({ provider: 'worker', model: 'max-model', reasoningEffort: ReasoningEffortId('high') })
  Object.defineProperty(host, 'current', { value: { provider: 'worker', model: 'max-model', reasoningEffort: ReasoningEffortId('high') }, configurable: true })
  await ctx.systemPrompt.assemble()
  expect(host.assembled?.reasoningEffort).toBe(ReasoningEffortId('high'))
  expect(await request()).toEqual({ provider: 'worker', model: 'max-model', reasoningEffort: 'max' })
})
it.each(['header', 'selection'])('reinstalls the pinned effort when resuming an existing %s', async kind => {
  const { ctx, agent, host, request, record } = await fixture()
  const selected = { provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: ReasoningEffortId('high') }
  if (kind === 'header') record(selected)
  else agent.session.append('model/selection', selected)
  Object.defineProperty(host, 'current', { value: { provider: 'host', model: 'default' }, configurable: true })
  await initializeRoleModel(ctx, agent, selected, true)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('keeps the model a person picked in the Session before a settings change reached it', async () => {
  const { ctx, agent, resolve, record } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'old' })
  record({ provider: 'worker', model: 'old' })
  const typed = agent.session.append('user/message', { role: 'user', id: MessageId('typed-1'), content: [], source: { kind: 'user' } }, { surfaceOp: 'append' })
  ctx.emit('session/event', agent.session, typed)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' }, true)
  expect(resolve).toHaveBeenCalledOnce()
  expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(1)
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
const enterStep = async (ctx: Context, agent: Agent, selection: ModelSelection): Promise<ModelSelection> => {
  const payload = { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: selection }
  await agentEvents(ctx, agent).waterfall('agent/pre-step', payload, async () => ({ kind: 'enter', messages: [] }))
  return payload.modelSelection
}
it('restores the role effort after a scheduler rewrote the step selection', async () => {
  const { ctx, agent, request } = await fixture()
  scheduleHigh(ctx)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'max-model', reasoningEffort: 'max' })
  await ctx.systemPrompt.assemble()
  const prepared = await enterStep(ctx, agent, { provider: 'worker', model: 'max-model', reasoningEffort: ReasoningEffortId('max') })
  expect(prepared.reasoningEffort).toBe('max')
  expect(await request()).toEqual({ provider: 'worker', model: 'max-model', reasoningEffort: 'max' })
})
it.each(['header', 'selection'])('restores the held effort of a resumed %s whatever a scheduler wrote', async kind => {
  const { ctx, agent, host, request, record } = await fixture()
  scheduleHigh(ctx)
  const held = { provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: ReasoningEffortId('max') }
  if (kind === 'header') record(held)
  else agent.session.append('model/selection', held)
  // The host's selection ref answers with the route the Session holds, as it does once a persisted Session is read.
  Object.defineProperty(host, 'current', { value: held, configurable: true })
  // Nothing to change, so the Session keeps its route; its steps still have to survive the scheduler.
  await initializeRoleModel(ctx, agent, { provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: 'max' })
  await ctx.systemPrompt.assemble()
  const prepared = await enterStep(ctx, agent, { ...held })
  expect(prepared.reasoningEffort).toBe('max')
  expect(await request()).toEqual(held)
})
