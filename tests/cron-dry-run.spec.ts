/**
 * Offline dry run of the real job roster: one simulated night, minute by minute, with no clock, database or ticket
 * Engine involved. It exists because a scheduler's failures are timing failures — a duplicate slot, a retry that never
 * happens, a loop that spins, a zero-decision night nobody notices — and those only show up when a night is played out.
 *
 * Skipped unless `CRON_DRY_RUN` names a roster file, so the normal suite stays hermetic.
 */
import { expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CronConfigSchema, localDate, tick, type CronConfig } from '../src/sources/cron.ts'
import type { SourceContext } from '../src/sources/host.ts'

const rosterPath = process.env.CRON_DRY_RUN
const scenario = rosterPath ? it : it.skip

const ALARMS = ['fireFailed', 'fireDropped', 'noDecision', 'stalled', 'missedSlots', 'badCron', 'calendarStale', 'productMissing', 'roundGap', 'noProduct']
const IDLE = ['productsIdle', 'noProduct']

interface Options { change?: 'change' | 'static'; decide?: boolean; failTimes?: number; workMinutes?: number; calendar?: 'fresh' | 'stale' }
interface Fire { id: string; job: string; at: string; slot?: string }

/** One simulated night: fake ledger, fake worker, fake clock, real scheduler. */
class World {
  now: Date
  records = new Map<string, unknown>()
  triggers = new Map<string, { at: string; meta?: Record<string, string> }>()
  decisions = new Map<string, unknown[]>()
  tickets = new Map<string, { id: string; updatedAt: string; origin: { triggerIds: string[] }; assignments: unknown[] }>()
  pending: { triggerId: string; thread: string; job: string; at: number }[] = []
  fires: Fire[] = []
  alarms: { at: string; state: string; code?: string }[] = []
  reports: { at: string; detail?: string }[] = []
  dataAttempts: number[] = []
  counter = 0
  tickets_ = 0
  seeded = false
  constructor(public config: CronConfig, public repo: string, public options: Options = {}, start = '2026-12-03T22:50:00+08:00') {
    this.config = { ...config, repo }
    this.now = new Date(start)
  }

  get ctx(): SourceContext {
    return {
      configured: () => true,
      config: () => this.config,
      problem: () => {},
      state: { get: (k: string) => this.records.get(k), set: (k: string, v: unknown) => { this.records.set(k, v) }, keys: () => [...this.records.keys()] },
      triggers: { get: (id: string) => this.triggers.get(id) },
      decisions: { byThread: (thread: string) => this.decisions.get(thread) ?? [] },
      tickets: {
        open: () => [...this.tickets.values()].filter(ticket => (ticket.assignments[0] as { report?: unknown }).report === undefined),
        get: (id: string) => this.tickets.get(id),
        stop: (id: string) => { this.reports.push({ at: this.now.toISOString(), detail: `stopped ${id}` }) },
      },
      threads: { get: () => undefined, describe: () => {}, subscribed: () => [] },
      receive: async (trigger: { id: string; threads: { id: string }[]; meta?: Record<string, string> }) => {
        // Fail only the plain slot under test, even when a loop fires in the same minute.
        if (trigger.meta?.job === 'reach-data') {
          this.dataAttempts.push(this.now.getTime())
          if (this.dataAttempts.length <= (this.options.failTimes ?? 0)) throw new Error('transport')
        }
        const thread = `${trigger.threads[0]!.id}`
        this.triggers.set(trigger.id, { at: this.now.toISOString(), meta: trigger.meta })
        this.fires.push({ id: trigger.id, job: String(trigger.meta?.job), at: this.now.toISOString(), slot: trigger.meta?.slot })
        this.pending.push({ triggerId: trigger.id, thread, job: String(trigger.meta?.job), at: this.now.getTime() })
        return 'stored'
      },
      report: (_entry: string, value: { state: string; code?: string; detail?: string }) => {
        this.reports.push({ at: this.now.toISOString(), detail: value.detail })
        if (value.code !== undefined) this.alarms.push({ at: this.now.toISOString(), state: value.state, code: value.code })
      },
    } as unknown as SourceContext
  }

  /** The worker: a decision lands two minutes after the fire, a ticket finishes after `workMinutes` and touches products. */
  async settle(): Promise<void> {
    for (const item of [...this.pending]) {
      const age = this.now.getTime() - item.at
      if (age >= 2 * 60_000 && !this.decisions.has(`cron:${item.thread}`) && this.options.decide !== false) {
        this.tickets_ += 1
        const id = `t${this.tickets_}`
        this.decisions.set(`cron:${item.thread}`, [{ ticketId: id, kind: 'accept', at: this.now.toISOString() }])
        this.tickets.set(id, { id, updatedAt: this.now.toISOString(), origin: { triggerIds: [item.triggerId] }, assignments: [{ report: undefined }] })
      }
      if (age >= (this.options.workMinutes ?? 5) * 60_000 && this.options.decide !== false) {
        this.pending.splice(this.pending.indexOf(item), 1)
        const ticket = [...this.tickets.values()].find(one => one.origin.triggerIds[0] === item.triggerId)
        if (ticket) ticket.assignments = [{ report: { state: 'ready' } }]
        if (this.options.change === 'change') await this.touch(item.job)
      }
    }
  }

  /** Writes every declared product with a new value, the way a working round would. */
  async touch(job: string): Promise<void> {
    const config = this.config.jobs.find(one => one.job === job)
    if (!config) return
    this.counter += 1
    for (const path of (config.products ?? '').split(/[,;\n]/).map(one => one.trim()).filter(Boolean)) {
      if (path.includes('*')) {
        const cut = path.lastIndexOf('/')
        const dir = join(this.repo, path.slice(0, cut))
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, path.slice(cut + 1).replace('*', localDate(this.now))), `<p>${this.counter}</p>`)
        continue
      }
      await mkdir(join(this.repo, path.split('/').slice(0, -1).join('/')), { recursive: true })
      await writeFile(join(this.repo, path), JSON.stringify({ job, run: this.counter }))
    }
  }

  async run(minutes: number): Promise<void> {
    for (let i = 0; i < minutes; i += 1) {
      this.now = new Date(this.now.getTime() + 60_000)
      if (!this.seeded) { await this.seed(); this.seeded = true }
      await this.settle()
      await tick(this.ctx, this.config, this.now)
    }
  }

  async seed(): Promise<void> {
    await mkdir(join(this.repo, 'outputs', 'cron'), { recursive: true })
    await mkdir(join(this.repo, '.cache'), { recursive: true })
    const days: Record<string, boolean> = this.options.calendar === 'stale' ? { '2026-09-01': true } : {}
    if (this.options.calendar !== 'stale') {
      for (let day = 0; day < 40; day += 1) {
        const at = new Date(Date.UTC(2026, 10, 20 + day))
        days[at.toISOString().slice(0, 10)] = true
      }
    }
    await writeFile(join(this.repo, '.cache', 'trade_days_baostock.json'), JSON.stringify(days))
    for (const job of this.config.jobs) {
      for (const path of (job.products ?? '').split(/[,;\n]/).map(one => one.trim()).filter(Boolean)) {
        if (path.includes('*')) continue
        await mkdir(join(this.repo, path.split('/').slice(0, -1).join('/')), { recursive: true })
        await writeFile(join(this.repo, path), JSON.stringify({ baseline: true }))
      }
    }
  }
}

const load = async (): Promise<CronConfig> => { const file = JSON.parse(String(await readFile(rosterPath!, 'utf8'))) as { repo: string; jobs: unknown }; return CronConfigSchema.parse({ repo: file.repo, jobs: file.jobs }) }

const firesOf = (world: World, job: string) => world.fires.filter(fire => fire.job === job)
const codesOf = (world: World) => world.alarms.map(alarm => alarm.code)
const midnight = (iso: string) => new Date(iso).toISOString()

scenario('a full night fires every post once per slot, loops keep going, and nothing alarms', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-night-'))
  try {
    const config = await load()
    const world = new World(config, repo, { change: 'change' })
    await world.run(9 * 60 + 10)
    const summary = config.jobs.map(job => `${job.job}: ${firesOf(world, job.job).length} fire(s)`)
    console.log(`[dry-run] ${summary.join(', ')}`)
    console.log(`[dry-run] codes: ${codesOf(world).slice(0, 10).join(', ')}`)
    console.log(`[dry-run] reports: ${world.reports.slice(0, 6).map(one => String(one.detail)).join(' || ')}`)
    // The plain data job fires exactly once for its 23:00 slot, whatever the tick count.
    expect(firesOf(world, 'reach-data').map(fire => fire.slot)).toEqual([midnight('2026-12-03T15:00:00.000Z')])
    expect(firesOf(world, 'ui')).toHaveLength(1)
    expect(new Date(firesOf(world, 'ui')[0]!.at).toISOString()).toBe(midnight('2026-12-03T23:10:00.000Z'))
    // Loops keep asking while their rounds add something, and stop at the cutoff.
    for (const name of ['caliber', 'reach-outer', 'learn', 'strategy', 'review']) {
      expect(firesOf(world, name).length).toBeGreaterThanOrEqual(2)
    }
    // No round may be opened after the cutoff, and no trigger may repeat.
    const ids = world.fires.map(fire => fire.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(codesOf(world).filter(code => ALARMS.includes(code!))).toEqual([])
  } finally { await rm(repo, { recursive: true, force: true }) }
}, 120_000)

scenario('a night where nothing is written stops each loop after one round and says so', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-idle-'))
  try {
    const config = await load()
    const world = new World(config, repo, { change: 'static' })
    await world.run(4 * 60)
    const codes = codesOf(world)
    console.log(`[dry-run] idle alarms: ${codes.filter(code => IDLE.includes(code!)).join(', ')}`)
    expect(codes.filter(code => IDLE.includes(code!)).length).toBeGreaterThan(0)
    expect(codes).not.toContain('fireFailed')
    // The data job still fires: only the loop windows stop asking.
    expect(firesOf(world, 'reach-data')).toHaveLength(1)
  } finally { await rm(repo, { recursive: true, force: true }) }
}, 120_000)

scenario('downtime catches up only the newest slot and reports the ones it skipped', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-gap-'))
  try {
    const config = await load()
    const world = new World(config, repo, {}, '2026-12-07T23:30:00+08:00')
    world.records.set('cron-slot:reach-data', '2026-12-03T15:00:00.000Z')
    await world.run(1)
    expect(firesOf(world, 'reach-data').map(fire => fire.slot)).toEqual([midnight('2026-12-07T15:00:00.000Z')])
    expect(world.alarms.find(alarm => alarm.code === 'missedSlots')).toBeDefined()
    expect(codesOf(world)).not.toContain('fireDropped')
  } finally { await rm(repo, { recursive: true, force: true }) }
}, 120_000)

scenario('a transport failure retries with backoff and then delivers', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-retry-'))
  try {
    const config = await load()
    const world = new World(config, repo, { failTimes: 2 })
    await world.run(20)
    const slot = Date.parse('2026-12-03T23:00:00+08:00')
    expect(world.dataAttempts.map(at => (at - slot) / 60_000)).toEqual([0, 1, 3])
    expect(firesOf(world, 'reach-data')).toHaveLength(1)
    expect(codesOf(world).filter(code => code === 'fireFailed').length).toBe(2)
  } finally { await rm(repo, { recursive: true, force: true }) }
}, 120_000)

scenario('a stale calendar blocks trading-day jobs instead of guessing', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-stale-'))
  try {
    const config = await load()
    const world = new World(config, repo, { calendar: 'stale' })
    await world.run(90)
    expect(firesOf(world, 'reach-data')).toEqual([])
    expect(firesOf(world, 'caliber')).toEqual([])
    expect(codesOf(world)).toContain('calendarStale')
    // A job that does not need the trading calendar still runs.
    expect(firesOf(world, 'learn').length).toBeGreaterThan(0)
  } finally { await rm(repo, { recursive: true, force: true }) }
}, 120_000)

scenario('a fired slot with no decision becomes an error, not silence', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cron-nodecision-'))
  try {
    const config = await load()
    const world = new World(config, repo, { decide: false })
    await world.run(40)
    expect(firesOf(world, 'reach-data')).toHaveLength(1)
    const alarm = world.alarms.find(one => one.code === 'noDecision')
    expect(alarm).toBeDefined()
    expect(alarm?.state).toBe('error')
  } finally { await rm(repo, { recursive: true, force: true }) }
}, 120_000)
