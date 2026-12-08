/**
 * The terminal-ticket safety net on the deployment itself: the same-origin retire route, the reconcile pass a restart runs,
 * and the heartbeat pass that repeats it. Each case drives the real Runtime over a real SQLite state directory.
 */
import { describe, expect, it, vi } from 'vitest'
import { done, feishu, startRuntime } from './fixtures/host.ts'

const reason = 'its PR merged and the audit is kept as evidence'

describe('retiring terminal tickets on the running runtime', () => {
  it('refuses a running Assignment and retires a failed ticket through the API, unchanged on repeat', async () => {
    const h = await startRuntime()
    try {
      const { ticket, sessionId } = await h.acceptedTicket(feishu('1', 'please fix the regression'))
      expect((await h.api('POST', `tickets/${ticket.id}/retire`, { reason })).status).toBeGreaterThanOrEqual(400)
      await h.runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'Terminal evidence is recorded.' })
      await h.runtime.idle()
      expect((await h.api('POST', `tickets/${ticket.id}/retire`, { reason })).status).toBe(200)
      expect(h.runtime.store.tickets.get(ticket.id)?.ended).toMatchObject({ outcome: 'dropped', retired: true })
      expect(h.runtime.store.tickets.open().some(item => item.id === ticket.id)).toBe(false)
      // The same evidence again returns the retired ticket instead of throwing or replaying work.
      expect((await h.api('POST', `tickets/${ticket.id}/retire`, { reason: 'same evidence again' })).status).toBe(200)
      expect(h.runtime.store.tickets.get(ticket.id)?.ended).toMatchObject({ retired: true, reason: expect.stringContaining('its PR merged') })
    } finally { await h.stop() }
  })

  it('reconciles a close a restart left behind, and a heartbeat pass leaves the settled ticket alone', async () => {
    const first = await startRuntime()
    const { ticket, sessionId } = await first.acceptedTicket(feishu('2', 'please fix the regression'))
    first.runtime.engine.bindThread(ticket.id, { source: 'gh', id: 'pr-cleanup' }, true)
    await first.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done, proof attached.', completion: done() })
    await first.runtime.idle()
    // The host recorded the merge, then the process stopped before the ticket ended.
    const current = first.runtime.store.tickets.get(ticket.id)!
    current.follows!.find(follow => follow.own)!.closed = { at: '2026-09-09T00:30:00Z', outcome: 'merged' }
    first.runtime.store.tickets.save(current)
    expect(first.runtime.store.tickets.get(ticket.id)?.ended).toBeUndefined()
    const directory = first.directory
    await first.stop({ keep: true })

    const second = await startRuntime(undefined, directory)
    expect(second.runtime.store.tickets.get(ticket.id)?.ended).toMatchObject({ outcome: 'merged' })
    const settled = second.runtime.store.tickets.get(ticket.id)!.ended!
    await second.stop({ keep: true })

    const third = await startRuntime(undefined, directory)
    try {
      const active = await third.acceptedTicket(feishu('3', 'please fix the regression'))
      expect(third.runtime.store.tickets.get(ticket.id)!.ended).toEqual(settled)
      const reconcile = vi.spyOn(third.runtime.engine, 'reconcileTicket')
      third.runtime.beat()
      // The heartbeat pass looks at open tickets only, so the settled ticket stays exactly as the restart left it.
      expect(reconcile).toHaveBeenCalledWith(active.ticket.id)
      expect(third.runtime.store.tickets.get(active.ticket.id)?.ended).toBeUndefined()
      expect(third.runtime.store.tickets.get(ticket.id)!.ended).toEqual(settled)
    } finally { await third.stop({ keep: true }) }
  })

  it('ends a ticket on the ready report that follows a thread closed before it', async () => {
    const h = await startRuntime()
    try {
      const { ticket, sessionId } = await h.acceptedTicket(feishu('4', 'please fix the regression'))
      h.runtime.engine.bindThread(ticket.id, { source: 'gh', id: 'pr-report' }, true)
      // The merge arrives while the done list is not yet verified, so the ticket stays open for the report that verifies it.
      h.runtime.engine.threadClosed({ source: 'gh', id: 'pr-report' }, 'merged', '2026-09-23T00:04:00Z')
      expect(h.runtime.store.tickets.get(ticket.id)?.ended).toBeUndefined()
      await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done with evidence', completion: done() })
      await h.runtime.idle()
      expect(h.runtime.store.tickets.get(ticket.id)?.ended).toMatchObject({ outcome: 'merged' })
    } finally { await h.stop() }
  })
})
