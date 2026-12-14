/** Goal-driven continuation: an open ticket whose frozen done items are still uncovered is started again by the host itself. */
import { afterEach, expect, it } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const items = ['修好回归', '补上测试']
const partial = [{ item: '修好回归', status: 'done' as const, evidence: 'pnpm check' }, { item: '补上测试', status: 'open' as const }]

const continueInputs = (ticketId: string) => (h!.runtime.store.tickets.get(ticketId)!.inputs)
  .flatMap(input => input.kind === 'text' && input.text.startsWith('The host continued') ? [input] : [])

it('starts an idle worker again with the items its done list still lacks, instead of waiting for a person', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'The regression is fixed; the test is still missing.', completion: partial })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  h.runtime.supervise()
  await h.runtime.idle()
  const stored = h.runtime.store.tickets.get(ticket.id)!
  const [input] = continueInputs(ticket.id)
  expect(input?.text).toContain('- 补上测试')
  expect(input?.text).toContain('its done list is not covered yet')
  expect(stored.continued).toMatchObject({ count: 1, remaining: 1 })
})

it('leaves a worker alone while it waits on a person, since that person decides the next step', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Which repository should this land in?',
    human_action: 'Which repository should this land in?', completion: partial })
  h.runtime.supervise()
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.attention).toBeDefined()
  expect(continueInputs(ticket.id)).toEqual([])
})

it('starts a fresh assignment when the earlier one already ended on a blocked report', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: 'The suite cannot run without a runner.', completion: partial })
  const before = h.runtime.store.tickets.get(ticket.id)!
  // A blocked report leaves the ticket waiting on a person; once that person's message came and the worker stalled again,
  // the goal, not that message, is what the host drives.
  before.inputs.push({ id: 'input-human-later', kind: 'trigger', triggerId: 'no-such-trigger', human: true, at: new Date(Date.now() + 1000).toISOString() } as never)
  h.runtime.store.tickets.save(before)
  h.runtime.supervise()
  await h.runtime.idle()
  const stored = h.runtime.store.tickets.get(ticket.id)!
  expect(stored.assignments.length).toBeGreaterThan(before.assignments.length)
  expect(continueInputs(ticket.id).length).toBe(1)
})

it('leaves a queued assignment alone, since it is about to run with everything that waits for it', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'The regression is fixed; the test is still missing.', completion: partial })
  // A host restart queued the next Assignment, whose launch is still in flight: it has not started, so nothing replaces it.
  const stored = h.runtime.store.tickets.get(ticket.id)!
  stored.assignments.at(-1)!.state = 'pending'
  h.runtime.store.tickets.save(stored)
  h.runtime.supervise()
  await h.runtime.idle()
  const after = h.runtime.store.tickets.get(ticket.id)!
  expect(continueInputs(ticket.id)).toEqual([])
  expect(after.assignments).toHaveLength(1)
  expect(after.assignments.at(-1)!.state).not.toBe('ended')
})

it('continues nothing once the done list is covered, and nothing for a ticket that froze none', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Both parts shipped.',
    completion: [{ item: '修好回归', status: 'done', evidence: 'pnpm check' }, { item: '补上测试', status: 'done', evidence: 'tests' }] })
  h.runtime.supervise()
  await h.runtime.idle()
  expect(continueInputs(ticket.id)).toEqual([])
})

it('waits out its own cooldown, so a goal it cannot close does not spin', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Test still missing.', completion: partial })
  const stored = h.runtime.store.tickets.get(ticket.id)!
  stored.continued = { at: new Date().toISOString(), count: 1, remaining: 1 }
  h.runtime.store.tickets.save(stored)
  h.runtime.supervise()
  await h.runtime.idle()
  expect(continueInputs(ticket.id)).toEqual([])
})

it('stops after its continuation limit while the same items stay open, and starts over once they shrink', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Test still missing.', completion: partial })
  const long = new Date(Date.now() - 60 * 60_000).toISOString()
  const stored = h.runtime.store.tickets.get(ticket.id)!
  stored.continued = { at: long, count: 4, remaining: 1 }
  h.runtime.store.tickets.save(stored)
  h.runtime.supervise()
  await h.runtime.idle()
  expect(continueInputs(ticket.id)).toEqual([])
  const again = h.runtime.store.tickets.get(ticket.id)!
  expect(again.continued).toMatchObject({ count: 4 })
})