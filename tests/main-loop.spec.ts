import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let host: Host, agent: Agent
const concludeTurn = vi.fn()
function event(type: string, data: unknown) {
  host.ctx.emit('session/event', agent.session, { type, data } as never)
}
function batch(...names: string[]) {
  event('assistant/message', { message: { content: names.map(name => ({ type: 'tool-call', name })) } })
}
async function read(resource: string, limit = 100, offset = 0, id: string = agent.id) {
  const execution = { signal: new AbortController().signal, concludeTurn }
  return host.tools.get(id)!.get('orchestrator_read')!.execute({ resource, limit, offset }, execution)
}
function step(resource: string, limit?: number, offset?: number) {
  batch('orchestrator_read')
  return read(resource, limit, offset)
}
beforeEach(async () => {
  host = await startRuntime()
  agent = host.agents.get(host.runtime.masterId) as unknown as Agent
  concludeTurn.mockClear()
  event('turn/start', { turn: 1 })
})
afterEach(async () => { await host.stop() })

it('warns once, then concludes an unchanged poll across aliases, smaller limits and alternating status resources', async () => {
  const { ticket, sessionId } = await host.acceptedTicket(feishu('1', 'test'))
  const result = `ticket/${ticket.id}/result`
  await step(result, 300)
  await step('settings/pause', 200)
  const warning = await step(result.replace('ticket/', 'task/'), 100)
  expect(warning).toMatchObject({ text: '', unchanged: expect.stringContaining('Answer any pending question now') })
  expect(concludeTurn).not.toHaveBeenCalled()
  await step('settings/pause', 10)
  expect(concludeTurn).toHaveBeenCalledOnce()
  for (let i = 0; i < 3; i++) expect(await read(result, 100, 0, sessionId)).toMatchObject({ text: '' })
  expect(concludeTurn).toHaveBeenCalledOnce()
})

it('recognizes a shorter list page despite reminder messages, but detects a removed item', async () => {
  await host.acceptedTicket(feishu('3', 'one'))
  await host.acceptedTicket(feishu('4', 'two'))
  const list = host.runtime.store.tickets.list()
  await step('tickets', 2)
  event('user/message', { source: { kind: 'time-context' } })
  expect(await step('tickets', 1)).toHaveProperty('unchanged')
  event('user/message', { source: { kind: 'repeat-tool-reminder' } })
  vi.spyOn(host.runtime.store.tickets, 'list').mockReturnValueOnce(list.slice(0, 1))
  expect(await step('tickets', 1)).not.toHaveProperty('unchanged')
  await step('tickets', 1)
  await step('tickets', 2)
  await step('tickets', 1)
  expect(concludeTurn).not.toHaveBeenCalled()
  await step('tickets', 2)
  expect(concludeTurn).toHaveBeenCalledOnce()
})

it('keeps changes, pages, retries, new messages, writes, and mixed or partially fresh batches actionable', async () => {
  const { ticket } = await host.acceptedTicket(feishu('2', 'test'))
  const card = `ticket/${ticket.id}`
  await step(card)
  await step(card)
  host.runtime.store.tickets.save({ ...ticket, title: 'new title' })
  expect(await step(card)).toMatchObject({ title: 'new title' })
  await step(card)
  await step('tickets', 1, 1)
  await step('tickets', 1, 2)
  await step('settings/pause', 1)
  await step('settings/pause', 2)
  await step('settings/pause', 3)
  await step(card)
  batch('orchestrator_read', 'orchestrator_read')
  await Promise.all([read(card), read('tickets', 1, 0)])
  batch('orchestrator_read', 'orchestrator_route')
  await read(card)
  for (const kind of ['user', 'dsh-superagent', 'tool-jobs']) {
    await step(card)
    event('user/message', { source: { kind } })
    expect(await step(card)).not.toHaveProperty('unchanged')
  }
  await step(card)
  event('turn/end', { turn: 1 })
  event('turn/start', { turn: 2 })
  await expect(step('ticket/missing')).rejects.toThrow()
  await expect(step('ticket/missing')).rejects.toThrow()
  await step(card)
  expect(concludeTurn).not.toHaveBeenCalled()
})

it('recovers only a proven empty provider 499 once within the failed step, never after cancellation or partial output', async () => {
  const failure = { code: 'PI_AI_ERROR', message: '商汤小浣熊: client has aborted request (HTTP 499, 999990)' }
  const request = (signal = new AbortController().signal, message = failure.message) => agentEvents(host.ctx, agent).waterfall('agent/request-error', {
    turn: 1, step: 2, provider: 'magpie', failure: { ...failure, message }, signal, retryPolicy: undefined,
  }, async () => undefined)
  const finish = { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure } } }
  event('assistant/attempt', { turn: 1, step: 2, stream: [{ type: 'chunk', chunk: { type: 'block-start' } }, finish] })
  expect(await request()).toBeUndefined()
  const empty = () => event('assistant/attempt', { turn: 1, step: 2, stream: [finish] })
  empty()
  expect(await request(AbortSignal.abort())).toBeUndefined()
  expect(await request(undefined, 'HTTP 499')).toBeUndefined()
  expect(await request(undefined, 'user_model_rate_limited')).toBeUndefined()
  expect(await request()).toEqual({ kind: 'retry' })
  empty()
  expect(await request()).toBeUndefined()
})
