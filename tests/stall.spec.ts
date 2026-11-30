import { describe, expect, it } from 'vitest'
import { workerStall, type Assignment, type Ticket } from '../src/core/index.ts'

const at = '2026-11-30T02:19:22.911+08:00'
const later = (minutes: number) => new Date(Date.parse(at) + minutes * 60_000).toISOString()
const assignment = (overrides: Partial<Assignment> = {}): Assignment => ({ id: 'a', state: 'running', createdAt: at, startedAt: at, ...overrides })
const ticket = (overrides: Partial<Ticket> = {}): Ticket => ({ id: 't', title: 'x', decisionId: 'd',
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou' }, scope: '' },
  channels: [], assignments: [assignment()], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
  origin: { triggerId: 'x', triggerIds: ['x'] }, ...overrides })
const quiet = 300, deadline = 10, when = new Date(Date.parse(at) + quiet * 60_000)
const stalled = (overrides: Partial<Assignment> = {}, busy = false) => workerStall(ticket({ assignments: [assignment(overrides)] }), busy, deadline, when)

// The incident, ticket 706cbe4bfb922869790b6e5e174cb0f5: the worker session's seq371 turn/end (reason=completed) at
// 2026-11-30T02:19:22.911+08:00 ended a turn that wrote no orchestrator_report, and nothing followed it for five hours.
describe('workerStall', () => {
  it('catches a running Assignment whose turn ended with no report', () => {
    expect(stalled({ idleAt: at })).toEqual({ since: at, minutes: quiet })
  })
  it('waits for the deadline, and reports at it', () => {
    expect(workerStall(ticket({ assignments: [assignment({ idleAt: at })] }), false, deadline,
      new Date(Date.parse(at) + (deadline - 1) * 60_000))).toBeUndefined()
    expect(workerStall(ticket({ assignments: [assignment({ idleAt: at })] }), false, deadline,
      new Date(Date.parse(at) + deadline * 60_000))).toMatchObject({ minutes: deadline })
  })
  it('never calls a busy worker stalled: a turn that runs, background work still looked at, or jobs left with a person', () => {
    // DshExecutor.busy answers for all three, including a backtest that runs for hours; the predicate only reads its answer.
    expect(stalled({ idleAt: at }, true)).toBeUndefined()
  })
  it('measures a worker that never ended a turn from what it last did', () => {
    expect(workerStall(ticket({ assignments: [assignment({ startedAt: later(quiet - 20) })] }), false, deadline, when))
      .toMatchObject({ minutes: 20 })
    // Progress is not a handoff: the clock restarts at the report that said the work was still going.
    expect(stalled({ idleAt: at, report: { state: 'progress', summary: 'halfway', at: later(quiet - 20) } }))
      .toEqual({ since: later(quiet - 20), minutes: 20 })
  })
  it('leaves a handoff to a person alone until newer input reaches the worker', () => {
    for (const state of ['ready', 'waiting', 'blocked', 'failed'] as const) {
      expect(stalled({ idleAt: at, report: { state, summary: '', at } })).toBeUndefined()
    }
    // The same report does not shield a worker that took the person's answer and then fell quiet.
    expect(stalled({ idleAt: later(quiet - 15), deliveredAt: later(quiet - 20), report: { state: 'ready', summary: '', at } }))
      .toMatchObject({ minutes: 15 })
  })
  it('leaves a question or a failed delivery to its person, but catches a worker that took the answer and went quiet', () => {
    const question = { id: 'q', question: 'which one?' }
    const asked = { state: 'progress' as const, summary: 'need to know', at }
    expect(workerStall(ticket({ attention: question,
      assignments: [assignment({ idleAt: at, report: asked })] }), false, deadline, when)).toBeUndefined()
    // Attention left by an older Assignment must not hide a new running Assignment with no report (the incident).
    expect(workerStall(ticket({ attention: question,
      assignments: [assignment({ idleAt: at })] }), false, deadline, when)).toMatchObject({ minutes: quiet })
    expect(workerStall(ticket({ attention: question,
      assignments: [assignment({ idleAt: later(quiet - 15), deliveredAt: later(quiet - 20), report: asked })] }), false, deadline, when))
      .toMatchObject({ minutes: 15 })
    expect(workerStall(ticket({ delivery: { error: 'offline', at },
      assignments: [assignment({ idleAt: at })] }), false, deadline, when)).toBeUndefined()
  })
  it('leaves an ended ticket and an Assignment that is not running alone', () => {
    expect(workerStall(ticket({ assignments: [assignment({ idleAt: at })],
      ended: { at, by: 'executor', reason: 'closed', outcome: 'closed' } }), false, deadline, when)).toBeUndefined()
    expect(stalled({ state: 'ended', idleAt: at })).toBeUndefined()
    expect(stalled({ state: 'pending' })).toBeUndefined()
  })
  it('reads mixed timestamp offsets as instants, so a handoff answered later is not mistaken for an unanswered one', () => {
    // The report carries the incident's +08:00 offset while deliveredAt is a `Z` form of a LATER instant.
    expect(stalled({ idleAt: later(quiet - 15), deliveredAt: later(quiet - 20), report: { state: 'ready', summary: '', at } }))
      .toMatchObject({ minutes: 15 })
  })
})
