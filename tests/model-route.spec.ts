/** A model requirement is evidence from the Session, not a claim in a report: the ticket records the route that ran. */
import { afterEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const FLASH = { provider: 'raccoon', model: 'sn-deepseek-v4-1-flash-1017' }
const KIMI = { provider: 'magpie', model: 'raccoon/sn-kimi-k3-1-pro', reasoningEffort: 'max' }

/** Give the Session of `sessionId` the route a real one reports in its request header. */
function ran(sessionId: string, route: { provider: string; model: string; reasoningEffort?: string }) {
  const session = (h!.agents.get(sessionId) as unknown as { session: Record<string, unknown> }).session
  session.requestHeader = () => ({ config: route })
}

/** Pin a route on the ticket, as a trigger or a routing decision does at acceptance. */
function pin(ticketId: string, route: { provider: string; model: string; reasoningEffort?: string }) {
  const tickets = h!.runtime.store.tickets
  const ticket = tickets.get(ticketId)!
  ticket.model = route
  tickets.save(ticket)
}

const covered = (item: string) => ({ item, status: 'done' as const, evidence: 'pnpm check' })

it('records the route the worker Session ran on, and shows it on the ticket card next to the required one', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归'), ['修好回归'])
  pin(ticket.id, KIMI)
  ran(sessionId, { ...KIMI })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Halfway.', completion: [covered('修好回归')] })
  const stored = h.runtime.store.tickets.get(ticket.id)!
  expect(stored.ranOn).toMatchObject({ provider: 'magpie', model: 'raccoon/sn-kimi-k3-1-pro', reasoningEffort: 'max' })
  expect(stored.ranOn!.at).toEqual(expect.any(String))
  const card = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}` }) as Record<string, unknown>
  expect(card).toMatchObject({ ran_on: { model: 'raccoon/sn-kimi-k3-1-pro' }, model: { model: 'raccoon/sn-kimi-k3-1-pro' } })
})

it('does not let a ticket that requires one route report ready from another, and says both routes', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归'), ['修好回归'])
  pin(ticket.id, KIMI)
  ran(sessionId, FLASH)
  const result = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.',
    completion: [covered('修好回归')] })
  expect(result).toMatchObject({ state: 'blocked' })
  const stored = h.runtime.store.tickets.get(ticket.id)!
  expect(stored.ended).toBeUndefined()
  expect(stored.verifiedAt).toBeUndefined()
  expect(stored.assignments.at(-1)!.report!.summary).toContain('raccoon/sn-deepseek-v4-1-flash-1017')
  expect(stored.assignments.at(-1)!.report!.summary).toContain('raccoon/sn-kimi-k3-1-pro')
  expect(stored.ranOn).toMatchObject({ model: 'sn-deepseek-v4-1-flash-1017' })
})

it('ends the ticket as completed when the required route is the one that ran', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归'), ['修好回归'])
  pin(ticket.id, KIMI)
  ran(sessionId, { ...KIMI })
  const result = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.', completion: [covered('修好回归')] })
  expect(result).toMatchObject({ state: 'ready' })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
})

it('keeps enforcing the done list when the ticket pins no route, so a fixed model is not required to use the gate', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归'), ['修好回归'])
  ran(sessionId, FLASH)
  const result = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.',
    completion: [{ item: '修好回归', status: 'done' }] })
  expect(result).toMatchObject({ state: 'progress', uncovered: ['修好回归'] })
  expect(h.runtime.store.tickets.get(ticket.id)!.ranOn).toMatchObject({ model: 'sn-deepseek-v4-1-flash-1017' })
})

it('moves an existing worker Session onto a changed executor model at its next launch, so a change reaches in-flight work', async () => {
  h = await startRuntime()
  const save = async (model: { provider: string; model: string; reasoningEffort?: string }) => {
    const executor = h!.runtime.store.settings().executor
    await h!.runtime.settings.save('executor', { ...executor, model }, h!.runtime.store.blockRevision('executor'), 'panel')
  }
  await save(KIMI)
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归'), ['修好回归'])
  // A Session that already ran: it holds the route it took, which is what a real one keeps across a launch.
  const events: { type: string; data: unknown }[] = [{ type: 'model/selection', data: KIMI }]
  const agent = h.agents.get(sessionId) as unknown as { session: Record<string, unknown>; model: Record<string, unknown> }
  agent.session = { id: sessionId, snapshotEvents: () => [...events],
    requestHeader: () => ({ config: events.filter(event => event.type === 'model/selection').at(-1)!.data }),
    append: (type: string, data: unknown) => { events.push({ type, data }) } }
  agent.model = { current: () => events.filter(event => event.type === 'model/selection').at(-1)?.data,
    select: (selection: unknown) => { events.push({ type: 'model/selection', data: selection }) } }
  const held = () => events.filter(event => event.type === 'model/selection').at(-1)!.data as { provider: string; model: string }
  expect(held()).toMatchObject({ model: 'raccoon/sn-kimi-k3-1-pro' })
  // The ticket stops on a question, so a person can retry it: that retry launches the same worker Session again.
  await h.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Need a decision.', human_action: 'Which branch?' })
  // The setting moves while the ticket is in flight; the launch of its next assignment is what has to pick it up.
  await save(FLASH)
  h.runtime.engine.retryTicket(ticket.id)
  await h.runtime.idle()
  expect(held()).toMatchObject({ provider: 'raccoon', model: 'sn-deepseek-v4-1-flash-1017' })
})

it('pins, changes and clears the route of an open ticket through orchestrator_ticket_model, and shows it on its card', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修回归'), ['修好回归'])
  const ticketId = ticket.id
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_ticket_model', { ticket_id: ticketId, model: KIMI }))
    .toMatchObject({ model: KIMI, session_moved: true })
  expect(h.runtime.store.tickets.get(ticketId)!.model).toEqual(KIMI)
  // The route the ticket requires shows on its card before its worker has reported one.
  const card = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticketId}` }) as Record<string, unknown>
  expect(card).toMatchObject({ model: KIMI })
  // A route the host cannot resolve is refused, and the ticket keeps the route it had.
  vi.mocked(h.ctx.llm.resolveCallConfig).mockRejectedValueOnce(new Error('no such model'))
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_ticket_model', { ticket_id: ticketId, model: FLASH }))
    .rejects.toThrow(/model is not available: no such model/)
  expect(h.runtime.store.tickets.get(ticketId)!.model).toEqual(KIMI)
  // It changes and clears; its loaded worker Session moves with it.
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_ticket_model', { ticket_id: ticketId, model: FLASH }))
    .toMatchObject({ model: FLASH, session_moved: true })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_ticket_model', { ticket_id: ticketId, model: null }))
    .toMatchObject({ model: null, session_moved: true })
  expect(h.runtime.store.tickets.get(ticketId)!.model).toBeUndefined()
  // A ticket that has ended takes no new route.
  const ended = h.runtime.store.tickets.get(ticketId)!
  ended.ended = { at: new Date().toISOString(), by: 'human', outcome: 'stopped' }
  h.runtime.store.tickets.save(ended)
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_ticket_model', { ticket_id: ticketId, model: KIMI })).rejects.toThrow('Ticket has ended')
})
