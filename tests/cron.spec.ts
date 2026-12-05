import { expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { calendarFor, fire, inspectSlot, localDate, nextDue, nextFire, productsFingerprint, productsIdle, reconcile, stampFree, tradeDay, loopStep, stalled, standing, tick, BEAT } from '../src/sources/cron.ts'
import type { CronJob } from '../src/sources/cron.ts'
import { key } from '../src/core/index.ts'
import type { SourceContext } from '../src/sources/host.ts'

const iso = (at: Date | null) => at?.toISOString()

it('computes the next fire for a weekday schedule', () => {
  // 2026-11-06 is a Friday; 20:00 is past the 19:30 slot, so the next fire is Monday.
  const from = new Date('2026-11-06T20:00:00+08:00')
  expect(iso(nextFire('30 19 * * 1-5', from))).toBe('2026-11-09T11:30:00.000Z')
})

it('handles step, list and range fields', () => {
  const from = new Date('2026-11-04T10:07:00+08:00')
  expect(iso(nextFire('*/15 * * * *', from))).toBe('2026-11-04T02:15:00.000Z')
  expect(iso(nextFire('0 9,18 * * *', from))).toBe('2026-11-04T10:00:00.000Z')
  expect(iso(nextFire('0 8-10 * * *', from))).toBe('2026-11-05T00:00:00.000Z')
})

it('rolls over to the next day at midnight', () => {
  const from = new Date('2026-11-04T23:30:00+08:00')
  expect(iso(nextFire('0 0 * * *', from))).toBe('2026-11-04T16:00:00.000Z')
  expect(localDate(new Date('2026-11-04T16:00:00.000Z'))).toBe('2026-11-05')
})

it('treats a restricted day-of-month and weekday as either-or', () => {
  // 2026-11-04 is a Wednesday; the next Monday (11-09) comes before the next 1st (12-01).
  expect(iso(nextFire('0 12 1 * 1', new Date('2026-11-04T00:00:00+08:00')))).toBe('2026-11-09T04:00:00.000Z')
})

it('returns null for impossible expressions', () => {
  expect(nextFire('0 25 * * *', new Date())).toBeNull()
  expect(nextFire('nope', new Date())).toBeNull()
  expect(nextFire('0 0 31 2 *', new Date())).toBeNull()
})

it('prefers the trading calendar and falls back to weekdays', () => {
  expect(tradeDay({ '2026-11-02': false }, '2026-11-02')).toBe(false)
  expect(tradeDay({ '2026-11-07': true }, '2026-11-07')).toBe(true)
  expect(tradeDay({}, '2026-11-02')).toBe(true)
  expect(tradeDay({}, '2026-11-07')).toBe(false)
})

it('picks the earliest due job across the configured jobs', () => {
  const config = {
    repo: '',
    jobs: [
      { job: 'daily-data', cron: '30 19 * * 1-5', title: '', onlyTradingDays: true, brief: '', stallMinutes: 45 },
      { job: 'daily-rest', cron: '0 20 * * 1-5', title: '', onlyTradingDays: true, brief: '', stallMinutes: 45 },
      { job: 'daily-weekly', cron: '0 10 * * 6', title: '', onlyTradingDays: false, brief: '', stallMinutes: 45 },
    ],
  }
  // 2026-11-05 is a Thursday: 19:30 comes before 20:00.
  const first = nextDue(config, new Date('2026-11-05T08:00:00+08:00'))
  expect(first?.jobs[0]?.job).toBe('daily-data')
  expect(iso(first?.at ?? null)).toBe('2026-11-05T11:30:00.000Z')
  // Right after 19:30 the rest batch is next.
  const second = nextDue(config, new Date('2026-11-05T19:31:00+08:00'))
  expect(second?.jobs[0]?.job).toBe('daily-rest')
  expect(iso(second?.at ?? null)).toBe('2026-11-05T12:00:00.000Z')
})

it('ignores jobs whose expression cannot fire', () => {
  const config = {
    repo: '',
    jobs: [
      { job: 'broken', cron: '0 25 * * *', title: '', onlyTradingDays: true, brief: '', stallMinutes: 45 },
      { job: 'ok', cron: '0 20 * * 1-5', title: '', onlyTradingDays: true, brief: '', stallMinutes: 45 },
    ],
  }
  expect(nextDue(config, new Date('2026-11-05T08:00:00+08:00'))?.jobs[0]?.job).toBe('ok')
  expect(nextDue({ repo: '', jobs: [config.jobs[0]!] }, new Date('2026-11-05T08:00:00+08:00'))).toBeNull()
})

// fire() must not settle the slot unless the Engine actually stored the Trigger; the slot identity is its ISO time.
const context = (result: 'stored' | 'duplicate' | 'filtered') => {
  const stores: [string, unknown][] = []
  const reports: { entry: string; health: { state: string; code?: string; detail?: string } }[] = []
  const describes: string[] = []
  const ctx = {
    receive: async () => result,
    threads: { describe: (key: string) => { describes.push(key) } },
    triggers: { get: () => undefined },
    state: { get: () => undefined, set: (key: string, value: unknown) => { stores.push([key, value]) } },
    report: (entry: string, health: { state: string; code?: string }) => { reports.push({ entry, health }) },
  } as unknown as SourceContext
  return { ctx, stores, reports, describes }
}
const job = { job: 'daily-data', cron: '30 19 * * 1-5', title: '数据底座', onlyTradingDays: false, brief: '', stallMinutes: 45 }

it('records the settled slot when the trigger is stored', async () => {
  const h = context('stored')
  await fire(h.ctx, '', job, new Date('2026-11-04T11:30:00.000Z'))
  expect(h.stores).toEqual([['cron-slot:daily-data', '2026-11-04T11:30:00.000Z']])
  expect(h.describes).toEqual(['cron:daily-data:2026-11-04T11:30:00.000Z'])
  expect(h.reports.at(-1)?.health).toMatchObject({ state: 'ready', detail: 'fired daily-data 2026-11-04 19:30' })
})

it('settles a duplicate, keeps the slot open on a filtered trigger', async () => {
  // `duplicate` means the Engine already holds this slot's trigger: the delivery happened, so the cursor advances.
  const dup = context('duplicate')
  await fire(dup.ctx, '', job, new Date('2026-11-04T11:30:00.000Z'))
  expect(dup.stores).toEqual([['cron-slot:daily-data', '2026-11-04T11:30:00.000Z']])
  expect(dup.describes).toEqual([])
  expect(dup.reports.at(-1)?.health).toMatchObject({ code: 'dup' })
  // `filtered` means admission refused it: the slot stays open for a retry with backoff.
  const refused = context('filtered')
  await expect(fire(refused.ctx, '', job, new Date('2026-11-04T11:30:00.000Z'))).rejects.toThrow('filtered')
  expect(refused.stores).toEqual([])
})

// The host must be able to see for itself that a completed round added nothing: a worker dropping `no_new_work` must not
// turn every round into another full pass over the same sources.
it('drops timestamp keys so a rebuild with the same findings hashes the same', () => {
  const before = { hypotheses: [{ id: 'LH-1', calmar: 1.2 }], generated_at: '2026-11-07T07:00:00+08:00', source_discovered_built_at: 'a' }
  const after = { hypotheses: [{ id: 'LH-1', calmar: 1.2 }], generated_at: '2026-11-07T15:00:00+08:00', source_discovered_built_at: 'b' }
  expect(stampFree(before)).toEqual(stampFree(after))
  expect(stampFree({ ...before, hypotheses: [{ id: 'LH-1', calmar: 1.9 }] })).not.toEqual(stampFree(before))
  // A key that merely ends in "at" stays a finding: only timestamp keys are dropped.
  expect(stampFree({ format: 'x', at: 1 })).toEqual({ format: 'x' })
})

const loopJob = (products: string) => ({ job: 'daily-learn', cron: '0 20 * * 1-5', title: '', onlyTradingDays: false, brief: '', stallMinutes: 45, products })

it('fingerprints the declared products, ignoring timestamps and retaining a missing one', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-products-'))
  try {
    const products = 'hypotheses.json,gone.json'
    await writeFile(join(repo, 'hypotheses.json'), JSON.stringify({ hypotheses: [{ id: 'LH-1' }], generated_at: 'r1' }))
    const first = await productsFingerprint(repo, loopJob(products))
    expect(first).toBeTypeOf('string')
    // Only the rebuild timestamp moved, so the round added nothing and the fingerprint must not move.
    await writeFile(join(repo, 'hypotheses.json'), JSON.stringify({ hypotheses: [{ id: 'LH-1' }], generated_at: 'r2' }))
    expect(await productsFingerprint(repo, loopJob(products))).toBe(first)
    // A real finding moves it, and so does a product that starts existing.
    await writeFile(join(repo, 'hypotheses.json'), JSON.stringify({ hypotheses: [{ id: 'LH-2' }], generated_at: 'r3' }))
    const found = await productsFingerprint(repo, loopJob(products))
    expect(found).not.toBe(first)
    await writeFile(join(repo, 'gone.json'), '{}')
    expect(await productsFingerprint(repo, loopJob(products))).not.toBe(found)
    expect(await productsFingerprint(repo, loopJob(''))).toBeUndefined()
  } finally { await rm(repo, { recursive: true, force: true }) }
})

it('judges a finished round idle only when its products are unchanged', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-idle-'))
  try {
    // One seam drives the verdict: the last decision on the round's thread, and the ticket it opened.
    const thread = (round: number) => `cron:daily-learn:2026-11-09:${round}`
    let opened = 1
    const records = new Map<string, unknown>()
    const ctx = {
      state: { get: (k: string) => records.get(k), set: (k: string, v: unknown) => { records.set(k, v) }, keys: () => [] },
      decisions: { byThread: (k: string) => k === thread(opened) ? [{ ticketId: 't1' }] : [] },
      tickets: { get: () => ({ ended: undefined, assignments: [{ report: { state: 'ready' } }] }) },
    } as unknown as SourceContext
    const job = loopJob('hypotheses.json')
    const open = async (round: number) => {
      opened = round
      records.set(`cron-product:daily-learn:2026-11-09:${round}`, { fingerprint: await productsFingerprint(repo, job) })
    }
    await writeFile(join(repo, 'hypotheses.json'), JSON.stringify({ hypotheses: [{ id: 'LH-1' }], generated_at: 'r1' }))
    await open(1)
    // Rebuilt with the same findings: the window stops asking even though the worker never said so.
    await writeFile(join(repo, 'hypotheses.json'), JSON.stringify({ hypotheses: [{ id: 'LH-1' }], generated_at: 'r2' }))
    expect(await productsIdle(ctx, repo, job, '2026-11-09', 1)).toBe(true)
    // A round that wrote a new finding is progress.
    await open(2)
    await writeFile(join(repo, 'hypotheses.json'), JSON.stringify({ hypotheses: [{ id: 'LH-2' }], generated_at: 'r3' }))
    expect(await productsIdle(ctx, repo, job, '2026-11-09', 2)).toBe(false)
    // A round with no recorded baseline, or a job with no products, is not judged here.
    expect(await productsIdle(ctx, repo, job, '2026-11-09', 9)).toBe(false)
    expect(await productsIdle(ctx, repo, loopJob(''), '2026-11-09', 2)).toBe(false)
  } finally { await rm(repo, { recursive: true, force: true }) }
})
// A product that records its own runtime must still hash by what it found: `runs/combo-zoo.json` carries `seconds`, so
// leaving durations in the fingerprint meant the strategy job could never be judged idle and ran until the hard stop.
it('drops duration keys so a rerun to the same numbers hashes the same', () => {
  const before = { combos: [{ cagr: 0.1 }], built_at: 'r1', seconds: 2836.5 }
  const after = { combos: [{ cagr: 0.1 }], built_at: 'r2', seconds: 1900.1 }
  expect(stampFree(before)).toEqual(stampFree(after))
  expect(stampFree({ combos: [{ cagr: 0.1 }], seconds: 1, elapsed_ms: 2, duration_ms: 3 }))
    .toEqual({ combos: [{ cagr: 0.1 }] })
  // A key that is only spelled like a duration stays a finding.
  expect(stampFree({ seconds_of_day: 1 })).toEqual({ seconds_of_day: 1 })
})

// A heavy job waits while another heavy job is open: two combo shards at ~9.2 GB each would swap the machine.
it('keeps a heavy job from starting while another heavy job holds an open ticket', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-heavy-'))
  try {
    const jobs = [
      { job: 'daily-strategy', cron: '10 0 * * *', title: '', onlyTradingDays: false, heavy: true, brief: '', stallMinutes: 45,
        loop: true, window: { start: '00:10', cutoff: '06:00', hardStop: '06:30' } },
      { job: 'daily-learn', cron: '50 23 * * *', title: '', onlyTradingDays: false, heavy: true, brief: '', stallMinutes: 45,
        loop: true, window: { start: '23:50', cutoff: '06:00', hardStop: '06:30' } },
    ]
    const tickets = [
      { id: 'a', ended: undefined, origin: { triggerIds: ['loop:daily-learn:2026-11-15:1'] }, assignments: [] },
    ]
    const received: string[] = []
    const ctx = {
      config: () => ({ repo, jobs }),
      state: { get: () => 0, set: () => {}, keys: () => [] },
      threads: { get: () => undefined, describe: () => {} },
      triggers: { get: (id: string) => id === 'loop:daily-learn:2026-11-15:1' ? { meta: { job: 'daily-learn' } } : undefined },
      tickets: { open: () => tickets, get: () => undefined },
      decisions: { byThread: () => [] },
      receive: async (t: { id: string }) => { received.push(t.id); return 'stored' },
      report: () => {},
    } as unknown as SourceContext
    // The other heavy job holds an open ticket, so this round must not open.
    await loopStep(ctx, repo, jobs[0] as never, new Date('2026-11-16T00:10:00+08:00'))
    expect(received).toEqual([])
    // Once that ticket ends, the round opens.
    tickets.length = 0
    await loopStep(ctx, repo, jobs[0] as never, new Date('2026-11-16T00:11:00+08:00'))
    expect(received).toHaveLength(1)
  } finally { await rm(repo, { recursive: true, force: true }) }
})

// A round fired a moment ago has no ticket yet: the evaluator may hold it for ten minutes. Counting only open tickets
// let both heavy jobs start in the same tick after a restart, which is how 2026-12-03 opened two 9 GB runs at once.
it('keeps a heavy job from starting while another heavy round is still being evaluated', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-heavy-pending-'))
  try {
    const jobs = [
      { job: 'daily-strategy', cron: '10 0 * * *', title: '', onlyTradingDays: false, heavy: true, brief: '', stallMinutes: 45,
        loop: true, window: { start: '00:10', cutoff: '06:00', hardStop: '06:30' } },
      { job: 'daily-learn', cron: '50 23 * * *', title: '', onlyTradingDays: false, heavy: true, brief: '', stallMinutes: 45,
        loop: true, window: { start: '23:50', cutoff: '06:00', hardStop: '06:30' } },
    ]
    const at = new Date('2026-11-16T00:10:00+08:00')
    const triggerId = key('loop', 'daily-learn', '2026-11-15', '1')
    const received: string[] = []
    let judged = false
    const ctx = {
      config: () => ({ repo, jobs }),
      state: { get: (k: string) => k === 'cron-round:daily-learn:2026-11-15' ? 1 : 0, set: () => {}, keys: () => [] },
      threads: { get: () => undefined, describe: () => {} },
      triggers: {
        get: (id: string) => id === triggerId
          ? { id: triggerId, at: new Date(at.getTime() - 60_000).toISOString(), meta: { job: 'daily-learn' } }
          : undefined,
      },
      tickets: { open: () => [], get: () => undefined },
      decisions: { byThread: () => judged ? [{ id: 'judged' }] : [] },
      receive: async (t: { id: string }) => { received.push(t.id); return 'stored' },
      report: () => {},
    } as unknown as SourceContext
    // The other heavy round is still with the evaluator, so this one waits.
    await loopStep(ctx, repo, jobs[0] as never, at)
    expect(received).toEqual([])
    // Once the round is judged and produced no ticket, the machine is free again.
    judged = true
    await loopStep(ctx, repo, jobs[0] as never, new Date('2026-11-16T00:11:00+08:00'))
    expect(received).toHaveLength(1)
  } finally { await rm(repo, { recursive: true, force: true }) }
})

// --- scheduling gates: catch-up, retries, silent-failure alarms, ledger agreement -------------------------------
interface HarnessOptions {
  result?: 'stored' | 'duplicate' | 'filtered'
  fail?: boolean
  state?: Record<string, unknown>
  triggers?: Record<string, unknown>
  decisions?: Record<string, unknown[]>
  tickets?: Record<string, unknown>
  open?: unknown[]
}
const harness = (options: HarnessOptions = {}) => {
  const records = new Map<string, unknown>(Object.entries(options.state ?? {}))
  const received: string[] = []
  const healths: { state: string; code?: string; detail?: string; values?: Record<string, string> }[] = []
  const triggers = options.triggers ?? {}
  const ctx = {
    state: { get: (k: string) => records.get(k), set: (k: string, v: unknown) => { records.set(k, v) }, keys: () => [...records.keys()] },
    triggers: { get: (id: string) => triggers[id] },
    decisions: { byThread: (t: string) => options.decisions?.[t] ?? [] },
    tickets: { open: () => options.open ?? [], get: (id: string) => options.tickets?.[id] },
    receive: async (t: { id: string }) => { if (options.fail) throw new Error('boom'); received.push(t.id); return options.result ?? 'stored' },
    threads: { describe: () => {}, get: () => undefined },
    report: (_entry: string, value: { state: string; code?: string }) => { healths.push(value) },
  } as unknown as SourceContext
  return { ctx, records, received, healths }
}
const plainJob = (over: Partial<CronJob> = {}): CronJob =>
  ({ job: 'reach-data', cron: '0 23 * * *', title: '', onlyTradingDays: false, brief: '', stallMinutes: 45, ...over })
const loop = (over: Partial<CronJob> = {}): CronJob => ({ job: 'daily-learn', cron: '20 23 * * *', title: '', onlyTradingDays: false,
  brief: '', stallMinutes: 45, loop: true, window: { start: '23:20', cutoff: '06:30', hardStop: '06:30' }, ...over })

// A machine that was off during its slot must catch up the newest missed slot, once: silence is the bug this replaces.
it('catches up the newest missed slot once, then stops', async () => {
  const h = harness()
  const job = plainJob()
  const at = new Date('2026-11-10T03:30:00+08:00')
  await reconcile(h.ctx, '', job, at)
  expect(h.received).toEqual([key('cron', 'reach-data', '2026-11-09T15:00:00.000Z')])
  expect(h.records.get('cron-slot:reach-data')).toBe('2026-11-09T15:00:00.000Z')
  await reconcile(h.ctx, '', job, new Date(at.getTime() + 30_000))
  expect(h.received).toHaveLength(1)
})

// Downtime skips slots loudly: only the newest is delivered, the older ones are reported rather than forgotten.
it('reports the slots it skipped while catching up', async () => {
  const h = harness({ state: { 'cron-slot:reach-data': '2026-11-08T15:00:00.000Z' } })
  await reconcile(h.ctx, '', plainJob(), new Date('2026-11-11T03:30:00+08:00'))
  expect(h.received).toEqual([key('cron', 'reach-data', '2026-11-10T15:00:00.000Z')])
  expect(h.healths.some(item => item.code === 'missedSlots' && item.values?.count === '1')).toBe(true)
})

// A delivery failure keeps the slot open and backs off 1, 2, 4, ... 15 minutes instead of burning the day.
it('retries a failed delivery with backoff instead of dropping the slot', async () => {
  const at = new Date('2026-11-10T03:30:00+08:00')
  const h = harness({ fail: true })
  await reconcile(h.ctx, '', plainJob(), at)
  expect(h.healths.at(-1)).toMatchObject({ state: 'error', code: 'fireFailed' })
  expect(h.records.get('cron-retry:reach-data:2026-11-09T15:00:00.000Z')).toMatchObject({ count: 1 })
  // Inside the first minute the retry waits.
  await reconcile(h.ctx, '', plainJob(), new Date(at.getTime() + 30_000))
  expect(h.records.get('cron-retry:reach-data:2026-11-09T15:00:00.000Z')).toMatchObject({ count: 1 })
  await reconcile(h.ctx, '', plainJob(), new Date(at.getTime() + 2 * 60_000))
  expect(h.records.get('cron-retry:reach-data:2026-11-09T15:00:00.000Z')).toMatchObject({ count: 2 })
})

// An assessor that never answers must be visible: a fired slot with no decision looks exactly like work in progress.
it('reports a fired slot that never got a decision', async () => {
  const slot = '2026-11-09T15:00:00.000Z'
  const h = harness({ state: { 'cron-slot:reach-data': slot },
    triggers: { [key('cron', 'reach-data', slot)]: { at: '2026-11-09T19:30:00.000Z', meta: { job: 'reach-data' } } } })
  await inspectSlot(h.ctx, '', plainJob(), new Date('2026-11-09T20:00:00.000Z'))
  expect(h.healths.at(-1)).toMatchObject({ state: 'error', code: 'noDecision' })
})

// A round the assessor refused leaves no ticket and no product: the window looks quiet while nothing runs at all.
it('names three refused rounds in a row as an error instead of idling', async () => {
  const day = '2026-11-15'
  const decisions: Record<string, unknown[]> = {}
  const triggers: Record<string, unknown> = {}
  for (const round of [1, 2, 3]) {
    const thread = `cron:daily-learn:${day}:${round}`
    decisions[thread] = [{ kind: 'ignore' }]
    triggers[key('loop', 'daily-learn', day, String(round))] = { at: '2026-11-16T00:00:00.000Z', meta: { job: 'daily-learn' } }
  }
  const h = harness({ decisions, triggers,
    state: { [`cron-round:daily-learn:${day}`]: 3, 'cron-ignored:daily-learn': { day, round: 2, rounds: 2 } } })
  await loopStep(h.ctx, '', loop(), new Date('2026-11-16T00:30:00+08:00'))
  expect(h.healths.at(-1)).toMatchObject({ state: 'error', code: 'roundIgnored' })
  // Reported once a day: the same round does not spam the panel on every tick.
  const before = h.healths.length
  await loopStep(h.ctx, '', loop(), new Date('2026-11-16T00:31:00+08:00'))
  expect(h.healths.length).toBe(before)
})

// A report job that runs but writes nothing new is an alarm, never a silent stop; two days of it is an error.
it('alarms when a finished slot left its products unchanged', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-slot-idle-'))
  try {
    await mkdir(join(repo, 'outputs'), { recursive: true })
    await writeFile(join(repo, 'outputs', 'daily.json'), JSON.stringify({ rows: 1, generated_at: 'r1' }))
    const job = plainJob({ products: 'outputs/daily.json' })
    const fingerprint = (await productsFingerprint(repo, job))!
    const slot = '2026-11-09T16:30:00.000Z'
    const state = { 'cron-slot:reach-data': slot, [`cron-slot-product:reach-data:${slot}`]: { fingerprint } }
    const decisions = { [`cron:reach-data:${slot}`]: [{ ticketId: 't1' }] }
    const tickets = { t1: { assignments: [{ report: { state: 'ready' } }] } }
    const h = harness({ state, decisions, tickets,
      triggers: { [key('cron', 'reach-data', slot)]: { at: '2026-11-09T16:40:00.000Z', meta: { job: 'reach-data' } } } })
    await inspectSlot(h.ctx, repo, job, new Date('2026-11-09T17:00:00.000Z'))
    expect(h.healths.at(-1)).toMatchObject({ code: 'productsIdle' })
    // The next day is still unchanged: the alarm escalates to an error instead of repeating a warning forever.
    const next = '2026-11-10T16:30:00.000Z'
    const h2 = harness({ state: { ...state, 'cron-slot:reach-data': next, [`cron-slot-product:reach-data:${next}`]: { fingerprint },
      'cron-idle:reach-data': { day: '2026-11-09', days: 1 } },
      decisions: { [`cron:reach-data:${next}`]: [{ ticketId: 't1' }] }, tickets,
      triggers: { [key('cron', 'reach-data', next)]: { at: '2026-11-10T16:40:00.000Z', meta: { job: 'reach-data' } } } })
    await inspectSlot(h2.ctx, repo, job, new Date('2026-11-10T17:00:00.000Z'))
    expect(h2.healths.at(-1)).toMatchObject({ state: 'error', code: 'noProduct' })
  } finally { await rm(repo, { recursive: true, force: true }) }
})

// The round cursor must agree with the trigger ledger: a round that never reached the ledger is opened, not skipped.
it('moves the round cursor back when the ledger has no such round', async () => {
  const h = harness({ state: { 'cron-round:daily-learn:2026-11-15': 3 } })
  await loopStep(h.ctx, '', loop(), new Date('2026-11-16T00:10:00+08:00'))
  expect(h.received).toHaveLength(1)
  expect(h.records.get('cron-round:daily-learn:2026-11-15')).toBe(3)
  expect(h.healths.some(item => item.code === 'roundGap')).toBe(true)
})

// A stale trading calendar must stop a trading-day job and say so, not quietly pretend it is a weekday schedule.
it('stops a trading-day job when the calendar is stale', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-calendar-'))
  try {
    await mkdir(join(repo, '.cache'), { recursive: true })
    await writeFile(join(repo, '.cache', 'trade_days_baostock.json'), JSON.stringify({ '2026-09-01': true }))
    const h = harness()
    await reconcile(h.ctx, repo, plainJob({ onlyTradingDays: true }), new Date('2026-11-10T23:30:00+08:00'))
    expect(h.received).toEqual([])
    expect(h.healths.at(-1)).toMatchObject({ state: 'error', code: 'calendarStale' })
  } finally { await rm(repo, { recursive: true, force: true }) }
})

// A dated report changes its fingerprint exactly when a new file appears, so a report job can be judged by its products.
it('fingerprints a dated product by the set of matching files', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-glob-'))
  try {
    await mkdir(join(repo, 'outputs', 'daily-report'), { recursive: true })
    const job = plainJob({ products: 'outputs/daily-report/*.html' })
    await writeFile(join(repo, 'outputs', 'daily-report', '2026-11-19.html'), '<p>one</p>')
    const first = await productsFingerprint(repo, job)
    await writeFile(join(repo, 'outputs', 'daily-report', '2026-11-20.html'), '<p>two</p>')
    expect(await productsFingerprint(repo, job)).not.toBe(first)
  } finally { await rm(repo, { recursive: true, force: true }) }
})


it('reads the trading calendar the business scripts write, not a private copy', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-cal-'))
  try {
    await mkdir(join(repo, '.cache', 'bars'), { recursive: true })
    const csv = 'date,close\n2026-12-01,1\n2026-12-02,1\n2026-12-03,1\n'
    await writeFile(join(repo, '.cache', 'bars', '_cal_trade.csv.gz'), gzipSync(csv))
    const calendar = await calendarFor(repo, new Date('2026-12-03T23:00:00+08:00'))
    expect(calendar.problem).toBeUndefined()
    expect(calendar.trading('2026-12-02')).toBe(true)
    // A known trading day that the table omits is not silently taken from the weekday rule: 2026-11-30 is a Monday but
    // older than the table's first row, so it stays unknown ... which the weekday rule answers for a future date only.
    expect(calendar.trading('2026-12-05')).toBe(false)
    // Past the calendar horizon the weekday rule answers, so a fresh day is not blocked by a not-yet-written bar.
    expect(calendar.trading('2026-12-07')).toBe(true)
  } finally { await rm(repo, { recursive: true, force: true }) }
})

// Between slots the schedule used to publish nothing at all, so "waiting for 23:40" and "stopped" looked identical.
it('says what it is waiting for on a tick that starts nothing', async () => {
  const reports: { entry: string; health: { state?: string; code?: string; values?: Record<string, string>; at?: string } }[] = []
  const ctx = {
    state: { get: () => undefined, set: () => {} },
    triggers: { get: () => undefined },
    tickets: { open: () => [], get: () => undefined, stop: () => {} },
    receive: async () => 'stored',
    threads: { describe: () => {} },
    report: (entry: string, health: unknown) => { reports.push({ entry, health: health as never }) },
  } as unknown as SourceContext
  const at = new Date('2026-11-16T10:00:00+08:00')
  await tick(ctx, { repo: '', jobs: [loop()] }, at)
  expect(reports.filter(item => item.entry === BEAT).at(-1)?.health).toMatchObject({ state: 'ready', code: 'standing',
    at: at.toISOString(), values: { next: 'daily-learn 2026-11-16 23:20' } })
})

// A window that is open and still held must say which and why: the clock explains a closed window, nothing explains this.
it('names the open window and what holds its next round', async () => {
  const window = new Date('2026-11-16T01:00:00+08:00')
  expect(standing({ repo: '', jobs: [loop()] }, window, ['daily-learn: round 3 is not judged yet'])).toMatchObject({ state: 'ready',
    code: 'standingHeld', at: window.toISOString(), values: { window: 'daily-learn', held: 'daily-learn: round 3 is not judged yet' } })
  const ctx = {
    state: { get: () => undefined, set: () => {} },
    triggers: { get: () => ({ at: '2026-11-16T00:30:00.000Z', meta: { job: 'daily-learn' } }) },
    tickets: { open: () => [{ id: 't1', origin: { triggerIds: ['x'] } }], get: () => undefined, stop: () => {} },
    receive: async () => 'stored',
    threads: { describe: () => {} },
    report: () => {},
  } as unknown as SourceContext
  expect(await loopStep(ctx, '', loop(), window)).toBe('1 ticket still running from the last round')
  expect(await loopStep(ctx, '', loop(), new Date('2026-11-16T10:00:00+08:00'))).toBeUndefined()
})

// A ticket whose worker went idle on live background work is not a stall: on 2026-12-05 the loop stopped round 1 three
// minutes into a 135-minute shard run, and the orphaned shards then refused every later round of that window.
it('stops a quiet ticket but never one whose worker is still busy', async () => {
  const waiting = { id: 't1', origin: { triggerIds: ['x'] }, updatedAt: '2026-12-04T18:31:50.178Z',
    assignments: [{ report: { state: 'waiting', at: '2026-12-04T18:31:50.178Z' } }] }
  const ctx = (busy?: boolean) => ({
    state: { get: () => undefined, set: () => {} },
    tickets: { open: () => [waiting], get: (id: string) => (id === 't1' ? waiting : undefined), stop: () => {},
      ...(busy === undefined ? {} : { busy: () => busy }) },
    triggers: { get: () => ({ at: '2026-12-04T17:26:29.956Z', meta: { job: 'daily-learn' } }) },
    report: () => {},
  }) as unknown as SourceContext
  // 90 minutes after its last word, exactly when the loop stopped round 1: its three background jobs were still running.
  const at = new Date('2026-12-04T20:02:09.199Z')
  expect(stalled(ctx(true), loop(), at)).toEqual([])
  expect(await loopStep(ctx(true), '', loop(), at)).toBe('1 ticket still running from the last round')
  // The same ticket with nothing left running is the stall the slot retries instead of hanging all night.
  expect(stalled(ctx(false), loop(), at)).toEqual(['t1'])
  // A Source with no Executor to ask keeps the wall-clock answer rather than reading silence as work.
  expect(stalled(ctx(undefined), loop(), at)).toEqual(['t1'])
})

it('refuses to guess trading days from a calendar that stopped being refreshed', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-cal-stale-'))
  try {
    await mkdir(join(repo, '.cache', 'bars'), { recursive: true })
    await writeFile(join(repo, '.cache', 'bars', '_cal_trade.csv.gz'), gzipSync('date\n2026-09-01\n'))
    const calendar = await calendarFor(repo, new Date('2026-12-03T23:00:00+08:00'))
    expect(calendar.problem).toContain('2026-09-01')
  } finally { await rm(repo, { recursive: true, force: true }) }
})
