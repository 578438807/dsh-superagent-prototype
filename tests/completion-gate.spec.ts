/** The completion gate: a ready report must account for the ticket's frozen done list, and a PR merge alone ends nothing. */
import { afterEach, expect, it } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const items = ['修好回归', '补上测试']

it('refuses to accept a ticket that freezes no done list, so every ticket says what finishing means', async () => {
  h = await startRuntime()
  const request = feishu('1', '@bot 修一下回归')
  h.runtime.receive(request); await h.runtime.idle()
  await expect(h.route({ kind: 'accept', trigger_id: request.id, title: 'Fix', worktree_name: 'fix-regression',
    acknowledgement: '收到。' })).rejects.toThrow('accept needs done_when')
  await expect(h.route({ kind: 'accept', trigger_id: request.id, title: 'Fix', worktree_name: 'fix-regression',
    acknowledgement: '收到。', done_when: [] })).rejects.toThrow(/Too small|accept needs done_when/)
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('keeps a ticket open when a ready report leaves one frozen item open, recording it as progress', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  expect(ticket.mandate.done_when).toEqual(items)
  const result = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready',
    summary: 'The regression is fixed; the test is still missing.',
    completion: [{ item: '修好回归', status: 'done', evidence: 'pnpm check' }, { item: '补上测试', status: 'open' }] })
  expect(result).toMatchObject({ reported: true, state: 'progress', uncovered: ['补上测试'] })
  const stored = h.runtime.store.tickets.get(ticket.id)!
  expect(stored.ended).toBeUndefined()
  expect(stored.assignments.at(-1)!.report).toMatchObject({ state: 'progress', completion: expect.any(Array) })
  expect(stored.assignments.at(-1)!.report!.summary).toContain('done items are not covered')
})

it('refuses a ready report that omits completion, rather than silently recording it as progress', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Fixed it.' }))
    .rejects.toThrow('ready report needs completion')
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
})

it('keeps a frozen item uncovered when its claim carries no evidence, since a bare done proves nothing', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  const result = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Both parts are done.',
    completion: [{ item: '修好回归', status: 'done', evidence: 'pnpm check' }, { item: '补上测试', status: 'done' }] })
  expect(result).toMatchObject({ state: 'progress', uncovered: ['补上测试'] })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report!.summary).toContain('补上测试')
})

it('ends the ticket once the ready report covers every frozen item', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  const result = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Both parts are delivered.',
    completion: [{ item: '修好回归', status: 'done', evidence: 'pnpm check' }, { item: '补上测试', status: 'done', evidence: 'tests/completion-gate.spec.ts' }] })
  expect(result).toMatchObject({ state: 'ready' })
  expect(result).not.toHaveProperty('uncovered')
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
})

it('counts a waived item as covered, since the report says why it is deliberately not delivered', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Fixed; the test is impossible here.',
    completion: [{ item: '修好回归', status: 'done', evidence: 'pnpm check' }, { item: '补上测试', status: 'waived', evidence: 'no runner for it' }] })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
})

it('does not end the ticket at a PR merge while its last report was progress, and wakes the worker instead', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '77' }, true)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'The regression is fixed; the test is still missing.',
    completion: [{ item: '修好回归', status: 'done', evidence: 'pnpm check' }, { item: '补上测试', status: 'open' }] })
  h.runtime.engine.threadClosed({ source: 'github', id: '77' }, 'merged', new Date().toISOString())
  const merged = h.runtime.store.tickets.get(ticket.id)!
  expect(merged.ended).toBeUndefined()
  expect(merged.follows).toEqual([{ thread: 'github:77', own: true, closed: { at: expect.any(String), outcome: 'merged' } }])
  const note = merged.inputs.find(input => input.kind === 'text') as { text: string } | undefined
  expect(note?.text).toContain('milestone, not this ticket\'s goal met')
  expect(note?.text).toContain('补上测试')
})

it('ends the ticket as merged when its last report already covered the frozen list', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '78' }, true)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Both parts delivered.',
    completion: items.map(item => ({ item, status: 'done', evidence: 'pnpm check' })) })
  h.runtime.engine.threadClosed({ source: 'github', id: '78' }, 'merged', new Date().toISOString())
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'merged' })
})

it('ends as merged when an earlier ready report covered the list even if a later blocked report withdrew verifiedAt', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '79' }, true)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Both parts delivered.',
    completion: items.map(item => ({ item, status: 'done', evidence: 'pnpm check' })) })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Waiting for a person on an unrelated follow-up.' })
  expect(h.runtime.store.tickets.get(ticket.id)!.verifiedAt).toBeUndefined()
  h.runtime.engine.threadClosed({ source: 'github', id: '79' }, 'merged', new Date().toISOString())
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'merged' })
})

it('leaves a no-new-work ready round to the rule\'s acceptance, which freezes no deliverable to cover', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 跑一轮检查'), ['检查一轮'])
  const result = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', no_new_work: true,
    summary: 'No new work; outputs/audit_last.json is unchanged.' })
  expect(result).toMatchObject({ state: 'ready' })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
})

it('shows the frozen list to the worker in its assignment and on the ticket card', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  const card = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}` }) as { done_when?: string[] }
  expect(card.done_when).toEqual(items)
})

it('keeps the frozen list on the ticket across a follow-up assignment, so a resumed worker reports against the same list', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Halfway.', completion: [{ item: '修好回归', status: 'done' }] })
  h.runtime.receive(feishu('2', '顺便把标题也改了', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
  const after = h.runtime.store.tickets.get(ticket.id)!
  expect(after.ended).toBeUndefined()
  expect(after.mandate.done_when).toEqual(items)
  expect(after.inputs.filter(input => input.kind === 'trigger')).toHaveLength(1)
})
it('shows the unfinished items on the ticket page and the orchestrator card until they are covered', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: '回归修好了。',
    completion: [{ item: items[0], status: 'done', evidence: 'pnpm vitest run tests/regression.spec.ts 通过' }] })
  const card = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}` }) as
    { done_when?: string[]; unfinished?: string[] }
  expect(card.done_when).toEqual(items)
  expect(card.unfinished).toEqual([items[1]])
  const page = await h.api('GET', `tickets/${ticket.id}`)
  expect(page.status).toBe(200)
  const view = page.body as { done_when?: string[]; unfinished?: string[] }
  expect(view.done_when).toEqual(items)
  expect(view.unfinished).toEqual([items[1]])
})

it('keeps a waived item visible with its reason and clears the unfinished list once every item is covered', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归并补测试'), items)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: '回归修好，测试补不了。',
    completion: [{ item: items[0], status: 'done', evidence: 'pnpm vitest run 通过' },
      { item: items[1], status: 'waived', evidence: '仓库没有测试运行器' }] })
  const card = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}` }) as
    { unfinished?: string[]; waived?: { item: string; why: string }[] }
  expect(card.unfinished).toEqual([])
  expect(card.waived).toEqual([{ item: items[1], why: '仓库没有测试运行器' }])
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeDefined()
})
