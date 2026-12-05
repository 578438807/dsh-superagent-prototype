/** A ticket whose work ended without its goal met is listed store-wide, and stops being listed once a person's message resumes it. */
import { afterEach, expect, it } from 'vitest'
import { succession } from '../src/core/index.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const state = () => succession(h!.runtime.store.tickets.list())

it('names a blocked ticket no worker can continue as needing a successor, across the whole store', async () => {
  h = await startRuntime()
  // A ticket accepted earlier is unrelated: the scan must not depend on the thread a person remembers.
  const other = await h.acceptedTicket(feishu('9', '@bot 别的活'), ['别的活'])
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归'), ['修好回归'])
  await h.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: 'No credentials; cannot reach the report.' })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  const { orphans, replaced } = state()
  expect(replaced).toEqual([])
  expect(orphans.map(item => [item.ticket, item.state])).toEqual([[ticket.id, 'blocked']])
  expect(h.runtime.store.tickets.get(other.ticket.id)!.supersededBy).toBeUndefined()
})

it('lists a handed-back ticket until the work continues, and keeps the done list it froze', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归'), ['修好回归'])
  await h.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Handing the work back.' })
  const handed = h.runtime.store.tickets.get(ticket.id)!
  expect(handed.ended).toMatchObject({ outcome: 'dropped' })
  // The cleanup reads the store, not a report: the handed-back ticket is listed with the work it still owes.
  expect(state().orphans).toMatchObject([{ ticket: ticket.id, state: 'dropped' }])
  expect(handed.mandate.done_when).toEqual(['修好回归'])
})

it('never lists a ticket whose goal was met, whatever else the store holds', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修回归'), ['修好回归'])
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.',
    completion: [{ item: '修好回归', status: 'done', evidence: 'pnpm check' }] })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'completed' })
  expect(state().orphans).toEqual([])
  expect(state().replaced).toEqual([])
})
