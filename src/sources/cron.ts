/**
 * Cron Source: turns a five-field schedule into one Trigger per scheduled slot, so recurring work needs no external
 * scheduler.
 *
 * The schedule is a *ledger*, not a timer: every tick enumerates the slots that should have fired since the last settled
 * one and compares them with what the ticket ledger already holds. That gives at-least-once delivery (a crash between
 * receive and the ledger write re-delivers instead of dropping), bounded catch-up after downtime, and an explicit record
 * for every slot that was skipped, retried or dropped. A silent skip is the one outcome this module must never produce.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { join } from 'node:path'
import { key } from '../core/index.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { pause } from './poll.ts'
import type { SourceKind } from './kind.ts'
import { z } from 'zod'

const SOURCE = 'cron'
/** The health entry that states what the schedule is doing now: refreshed every tick, so a quiet schedule still proves itself alive. */
export const BEAT = 'beat'
/** Asia/Shanghai has no DST, so a fixed offset keeps the schedule independent of the machine's time zone. */
const OFFSET = 8 * 3600_000
/** Longest a schedule may wait for its next fire before it is reported as unusable. */
const HORIZON_DAYS = 366

/** How far back a missed slot is still worth firing. Older ones are recorded as missed and only the newest is caught up. */
const CATCHUP_MS = 12 * 3600_000
/** One reconciliation pass over every job. */
const TICK_MS = 30_000
/** Retry waits after a failed delivery: 1, 2, 4, 8, then 15 minutes. */
const RETRY_BASE_MS = 60_000
const RETRY_MAX_MS = 15 * 60_000
/** How long a fired slot may sit without a decision before it is reported: the assessor failing must not look like work. */
const DECISION_WAIT_MS = 20 * 60_000
/** Consecutive idle days before a job that writes nothing is an error rather than a warning. */
const IDLE_ESCALATE_DAYS = 2
/** A calendar older than this cannot decide today: weekends plus a long holiday still fit inside it. */
const CALENDAR_MAX_AGE_DAYS = 14

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const LoopWindowSchema = z.object({
  start: z.string().regex(HHMM).default('23:00'),
  cutoff: z.string().regex(HHMM).default('17:50'),
  hardStop: z.string().regex(HHMM).default('18:40'),
}).strict()
const integer = (min: number, max: number) => z.preprocess(
  value => typeof value === 'string' && value.trim() !== '' ? Number(value) : value,
  z.number().int().min(min).max(max),
)
const JobSchema = z.object({
  job: z.string().trim().min(1).max(40),
  cron: z.string().trim().min(1).max(80),
  title: z.string().trim().max(200).default(''),
  // The panel writes every row cell as a string, while hand-written JSON may use a boolean.
  onlyTradingDays: z.union([z.boolean(), z.enum(['true', 'false'])]).default(true).transform(value => value === true || value === 'true'),
  loop: z.boolean().optional(),
  window: LoopWindowSchema.optional(),
  /** Repo-relative product paths (`,`/`;`/newline separated, `*` allowed in the file name) whose content decides whether a slot added anything. */
  products: z.string().trim().max(2000).optional(),
  /** What this job is for, injected into the trigger text so the worker reads its own objective instead of guessing it. */
  brief: z.string().trim().max(600).default(''),
  /** A live ticket older than this is stalled: it is stopped and the slot retried instead of waiting forever. */
  stallMinutes: integer(10, 240).default(45),
  /**
   * A job whose rounds are memory-bound (the combo backtest peaks at ~9.2 GB per shard here). Two of them at once exhaust the
   * machine, so a heavy job waits while another heavy job holds an open ticket. This replaces the removed
   * `executor.heavyJobs` setting, which nothing read.
   */
  heavy: z.preprocess(value => value === true || value === 'true', z.boolean()).optional(),
}).strict()
export type CronJob = z.infer<typeof JobSchema>

export const CronConfigSchema = z.object({
  repo: z.string().trim().max(400).default(''),
  jobs: z.array(JobSchema).min(1).default(() => [{ job: 'daily', cron: '30 19 * * 1-5', title: '', onlyTradingDays: true, brief: '', stallMinutes: 45 }]),
}).strict()
export type CronConfig = z.infer<typeof CronConfigSchema>

export const cronKind: SourceKind<CronConfig> = {
  kind: SOURCE,
  title: { zh: '定时任务', en: 'Schedule' },
  description: { zh: '按 cron 表达式把每个应发生的槽位变成一次工作请求；补跑、重试、交易日判断、去重与空转告警都在这一处完成。', en: 'Turns every schedule slot that should have fired into one work request; catch-up, retries, trading-day checks, de-duplication and idle alarms all live here.' },
  schema: CronConfigSchema,
  fields: [
    { key: 'jobs', type: 'rows', label: { zh: '定时任务', en: 'Jobs' },
      hint: { zh: '每行一个任务：标识（必须等于 policy 的岗位 id）、五段 cron（分 时 日 月 周，支持 *、a-b、a,b、*/n）、显示名、是否只在交易日触发、产物路径（逗号分隔，支持 * 通配，留空则不按产物判空转）、岗位职责、内存重任务。每 30 秒对账一次：停机后按槽位补跑，失败按 1/2/4/8/15 分钟重试。', en: 'One job per row: name (must equal a policy rule id), five-field cron (minute hour day month weekday; supports *, a-b, a,b and */n), display title, trading-day check, product paths whose content decides whether a slot added anything, the job brief, and the memory-bound flag. Reconciled every 30s: missed slots catch up, failures retry after 1/2/4/8/15 minutes.' },
      columns: [
        { key: 'job', type: 'text', label: { zh: '任务标识', en: 'Job name' } },
        { key: 'cron', type: 'text', label: { zh: 'cron 表达式', en: 'Cron expression' } },
        { key: 'title', type: 'text', optional: true, label: { zh: '显示名', en: 'Display title' } },
        { key: 'onlyTradingDays', type: 'select', label: { zh: '只在交易日', en: 'Trading days only' },
          options: [{ value: 'true', label: { zh: '是', en: 'Yes' } }, { value: 'false', label: { zh: '否', en: 'No' } }] },
        { key: 'products', type: 'text', optional: true, label: { zh: '产物指纹', en: 'Product paths' } },
        { key: 'brief', type: 'text', optional: true, label: { zh: '岗位职责', en: 'Job brief' } },
        { key: 'heavy', type: 'select', label: { zh: '内存重任务', en: 'Memory-heavy' },
          options: [{ value: 'true', label: { zh: '是', en: 'Yes' } }, { value: 'false', label: { zh: '否', en: 'No' } }] },
        { key: 'stallMinutes', type: 'text', optional: true, label: { zh: '停滞分钟', en: 'Stall minutes' } },
      ] },
    { key: 'repo', type: 'text', advanced: true, label: { zh: '交易日历所在目录', en: 'Repository holding the trading calendar' },
      hint: { zh: '读取该目录下 .cache/bars/_cal_trade.csv.gz（业务回测用的同一份日历，缺失时退回 .cache/trade_days_baostock.json）。读不到或落后超过 14 天时，按交易日触发的任务会停下来并报 calendarStale（不再静默按周一至周五放行）；恢复动作：跑一次 make_calendar.py。', en: 'Reads .cache/bars/_cal_trade.csv.gz under this directory — the same calendar the backtests use — falling back to .cache/trade_days_baostock.json. When it is missing or more than 14 days stale, trading-day jobs stop and report calendarStale instead of silently assuming Monday-Friday; recovery: run make_calendar.py once.' } },
  ],
  // A cron fire is a machine request; `row` names the admission-table row that admits it.
  scope: () => ({ listened: true, observed: false, row: 'cron' }),
  // `cron` carries what fired or went wrong; `beat` carries what the schedule is doing right now, refreshed every tick.
  health: [SOURCE, BEAT],
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string() }).strict()).default([{ id: 'cron' }]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的来源', en: 'Sources that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '标识', en: 'ID' } }] }],
    explicit: { zh: '定时器到点是机器的明确请求，不是人的消息。', en: 'A schedule firing is an explicit request from the machine, not a message from a person.' },
  },
  facts: () => ({}),
}

export const name = 'dsh-superagent-cron'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(cronKind), 'cron: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, cronKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the scheduling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report(SOURCE, { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}

interface Field { values: Set<number>; wild: boolean }

/** Parses one cron field; returns undefined when any item is malformed or out of range. */
function parseField(text: string, min: number, max: number): Field | undefined {
  const values = new Set<number>()
  let wild = false
  for (const part of text.split(',')) {
    if (part === '*') {
      wild = true
      for (let i = min; i <= max; i++) values.add(i)
      continue
    }
    const step = /^\*\/(\d+)$/.exec(part)
    if (step) {
      const n = Number(step[1])
      if (n < 1) return undefined
      for (let i = min; i <= max; i += n) values.add(i)
      continue
    }
    const range = /^(\d+)-(\d+)$/.exec(part)
    if (range) {
      const a = Number(range[1])
      const b = Number(range[2])
      if (a < min || b > max || a > b) return undefined
      for (let i = a; i <= b; i++) values.add(i)
      continue
    }
    if (!/^\d+$/.test(part)) return undefined
    const one = Number(part)
    if (one < min || one > max) return undefined
    values.add(one)
  }
  return values.size ? { values, wild } : undefined
}

/** Next fire strictly after `from`, in Asia/Shanghai; null when the expression is invalid or never fires within a year. */
export function nextFire(expr: string, from: Date): Date | null {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const minute = parseField(parts[0]!, 0, 59)
  const hour = parseField(parts[1]!, 0, 23)
  const dom = parseField(parts[2]!, 1, 31)
  const month = parseField(parts[3]!, 1, 12)
  const dow = parseField(parts[4]!, 0, 6)
  if (!minute || !hour || !dom || !month || !dow) return null
  const hours = [...hour.values].sort((a, b) => a - b)
  const minutes = [...minute.values].sort((a, b) => a - b)
  // Work in "shifted" epoch space: the UTC fields of a shifted Date are the wall-clock fields in Shanghai.
  let day = Math.floor((from.getTime() + OFFSET) / 86_400_000) * 86_400_000
  const limit = day + HORIZON_DAYS * 86_400_000
  while (day < limit) {
    const d = new Date(day)
    const domOk = dom.values.has(d.getUTCDate())
    const dowOk = dow.values.has(d.getUTCDay())
    // Vixie semantics: when both day fields are restricted, either one matching is enough.
    const dayOk = dom.wild && dow.wild ? true : dom.wild ? dowOk : dow.wild ? domOk : domOk || dowOk
    if (month.values.has(d.getUTCMonth() + 1) && dayOk) {
      const floor = Math.floor((from.getTime() + OFFSET) / 60_000) * 60_000 + 60_000
      for (const hh of hours) {
        const hourStart = day + hh * 3600_000
        for (const mm of minutes) {
          const at = hourStart + mm * 60_000
          if (at >= floor) return new Date(at - OFFSET)
        }
      }
    }
    day += 86_400_000
  }
  return null
}

/** Every fire of `expr` in (`from`, `to`], oldest first; capped so a per-minute schedule cannot flood one pass. */
export function slotsBetween(expr: string, from: Date, to: Date): Date[] {
  const out: Date[] = []
  let cursor = from.getTime()
  for (let i = 0; i < 500; i += 1) {
    const next = nextFire(expr, new Date(cursor))
    if (!next || next.getTime() > to.getTime()) break
    out.push(next)
    cursor = next.getTime()
  }
  return out
}

/** Wall-clock date (YYYY-MM-DD) of an instant in Asia/Shanghai. */
export function localDate(at: Date): string {
  const d = new Date(at.getTime() + OFFSET)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
}

/** Wall-clock `YYYY-MM-DD HH:MM` of an instant in Asia/Shanghai, for messages. */
function localStamp(at: Date): string {
  const d = new Date(at.getTime() + OFFSET)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

/** True when `day` is a trading day: the calendar wins when it knows the date, otherwise Monday-Friday. */
export function tradeDay(calendar: Record<string, boolean>, day: string): boolean {
  const known = calendar[day]
  if (typeof known === 'boolean') return known
  const [y, m, d] = day.split('-').map(Number)
  const weekday = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).getUTCDay()
  return weekday >= 1 && weekday <= 5
}

interface Calendar { trading(day: string): boolean; problem?: string }

/**
 * The trading calendar, plus whether it can be trusted.
 *
 * An unreadable or stale calendar is a *problem*, not a fallback: the old code quietly assumed Monday-Friday, which filed
 * 17 trading days as holidays once. A trading-day job now reports `calendarStale` and waits instead.
 */
export async function calendarFor(repo: string, now = new Date()): Promise<Calendar> {
  if (!repo) return { trading: day => tradeDay({}, day), problem: 'config.repo 为空' }
  const table = await readCalendar(repo)
  const names = Object.keys(table).filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day)).sort()
  const newest = names.at(-1)
  const floor = localDate(new Date(now.getTime() - CALENDAR_MAX_AGE_DAYS * 86_400_000))
  if (newest === undefined || newest < floor) {
    return { trading: day => tradeDay(table, day), problem: `日历最新只到 ${newest ?? '（空）'}，落后超过 ${CALENDAR_MAX_AGE_DAYS} 天（恢复：跑一次 make_calendar.py）` }
  }
  // Inside the calendar the business data decides; past its horizon (today's bar arrives with tonight's job) the
  // weekday rule is the best available guess, and it never contradicts a known date.
  return { trading: day => (day > newest ? tradeDay({}, day) : table[day] === true) }
}

/**
 * The trading days the business itself uses: `.cache/bars/_cal_trade.csv.gz` (written by make_calendar.py, the input of
 * build_stock_panel.py) with the older `trade_days_baostock.json` table as a fallback. Reading the calendar the backtests
 * read is the point — a calendar nobody refreshes must not look authoritative just because it parses.
 */
async function readCalendar(repo: string): Promise<Record<string, boolean>> {
  try {
    const text = gunzipSync(await readFile(join(repo, '.cache', 'bars', '_cal_trade.csv.gz'))).toString('utf8')
    const table: Record<string, boolean> = {}
    for (const line of text.split(/\r?\n/).slice(1)) {
      const day = line.split(',')[0]?.trim().replace(/^\uFEFF/, '')
      if (day !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(day)) table[day] = true
    }
    if (Object.keys(table).length > 0) return table
  } catch { /* fall through to the json table */ }
  try {
    const parsed: unknown = JSON.parse(await readFile(join(repo, '.cache', 'trade_days_baostock.json'), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, boolean> : {}
  } catch { return {} }
}

function renderText(job: CronJob, day: string, slot: string): string {
  const brief = job.brief ? `\n岗位职责与产物：${job.brief}` : ''
  return `【${job.title || job.job}】${day} 定时任务到点，请处理。job=${job.job} slot=${slot}${brief}`
}

function renderLoopText(job: CronJob, day: string, round: number): string {
  const products = (job.products ?? '').trim()
  // The host only honours the flag when the summary names an artifact, so the instruction says what that summary must hold.
  const idle = products
    ? `本轮若没有让产物内容产生真实增量（${products} 去时间戳后与上轮相同），orchestrator_report 必须带 no_new_work:true，并在 summary 里写出具体的产物路径（如 ${products}）与比对结果，宿主据此结束本窗口；只写一句「无新工作」不带路径会被判失败。`
    : '本轮若没有产生真实增量，orchestrator_report 必须带 no_new_work:true，并在 summary 里写出具体的产物路径与比对结果，宿主据此结束本窗口；只写一句「无新工作」不带路径会被判失败。'
  const brief = job.brief ? `\n岗位职责与产物：${job.brief}` : ''
  return `【${job.title || job.job}】${day} 第 ${round} 轮，窗口内循环请处理。job=${job.job} round=${round}${brief}
动手前先把计划写到 outputs/plans/<ticketId>.json（ticket/round/why_now/plan[{step,class}]/expected_output/eta_minutes），class 取 read/own-output/data-refresh/script-edit/policy-edit/delete/external-write/caliber 之一；caliber 只指「切换生产主口径」这一件事，复核/校验/断言/对比口径一律算 read 或 own-output，标成 caliber 会让整票被宿主判失败；同时在 outputs/state/<ruleId>.json 维护状态板（standing objective / facts 带日期与证据 / open threads / ruled out / last round）。先写计划再动手，转向要在报告里说明理由。
${idle}`
}

const wallMinutes = (at: Date) => {
  const local = new Date(at.getTime() + OFFSET)
  return local.getUTCHours() * 60 + local.getUTCMinutes()
}

const minutesOf = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3))

/** True from the loop window start until its cutoff; a start later than the cutoff crosses midnight. */
export function loopActive(window: { start: string; cutoff: string }, at: Date): boolean {
  const now = wallMinutes(at)
  const start = minutesOf(window.start)
  const stop = minutesOf(window.cutoff)
  return start > stop ? now >= start || now < stop : now >= start && now < stop
}

/** Open tickets a cron job opened, so a loop can wait for the previous round to finish before starting the next. */
function openFor(ctx: SourceContext, job: string): string[] {
  return ctx.tickets
    .open()
    .filter(ticket => ticket.origin.triggerIds.some(id => (ctx.triggers.get(id)?.meta as { job?: string } | undefined)?.job === job))
    .map(ticket => ticket.id)
}

/**
 * Whether another memory-bound job holds an open ticket right now.
 *
 * The jobs come from the Source's own configuration, so a job renamed or removed stops counting immediately; a job with
 * no `heavy` flag never blocks anything. Rounds that already reported failed or blocked are concluded, not running, so
 * they do not hold the machine and do not block the next heavy job.
 */
function heavyBusy(ctx: SourceContext, at: Date, self: string): boolean {
  const config = ctx.config<CronConfig>(SOURCE)
  const heavy = (config?.jobs ?? []).filter(job => job.heavy === true && job.job !== self)
  if (heavy.length === 0) return false
  const holding = new Set<string>()
  for (const ticket of ctx.tickets.open()) {
    if (concluded(ctx, ticket.id)) continue
    for (const id of ticket.origin.triggerIds) {
      const job = (ctx.triggers.get(id)?.meta as { job?: string } | undefined)?.job
      if (job !== undefined) holding.add(job)
    }
  }
  for (const job of heavy) {
    if (holding.has(job.job)) return true
    // A round that was fired a moment ago has no ticket yet: the evaluator holds it for up to ten minutes. Counting its
    // trigger keeps two heavy jobs from starting in the same tick after an outage, when neither ticket exists to block
    // the other. A judged round without a ticket was filtered, and no longer holds the machine.
    if (job.window === undefined) continue
    const day = loopDay(job.window, at)
    const round = ctx.state.get(KV.cron.round(job.job, day)) ?? 0
    if (round === 0) continue
    const trigger = ctx.triggers.get(key('loop', job.job, day, String(round)))
    if (trigger === undefined) continue
    if (at.getTime() - Date.parse(trigger.at) > HEAVY_HOLD_MS) continue
    const claimed = ctx.tickets.open().some(ticket => ticket.origin.triggerIds.includes(trigger.id))
    if (claimed) continue
    if (ctx.decisions.byThread(`${SOURCE}:${job.job}:${day}:${round}`).length > 0) continue
    return true
  }
  return false
}

/**
 * Whether a ticket already reported failed or blocked: it is waiting for triage rather than for work, so it must not
 * hold the loop. A retried ticket starts a fresh assignment and is live again.
 */
function concluded(ctx: SourceContext, id: string): boolean {
  const ticket = ctx.tickets.get(id)
  const report = ticket?.assignments[ticket.assignments.length - 1]?.report
  return report?.state === 'failed' || report?.state === 'blocked'
}

/** Whether a round is still waiting for its verdict: the thread holds its trigger or its evaluation. */
function roundPending(ctx: SourceContext, job: string, day: string, round: number): boolean {
  const thread = ctx.threads.get(`${SOURCE}:${job}:${day}:${round}`)
  return thread !== undefined && (thread.evaluating !== undefined || thread.pending.length > 0)
}

/**
 * Whether the last round reported that it found nothing new: the window then stops asking this job rather than repeat
 * the same deliverable, and the next window starts fresh.
 */
function lastRoundIdle(ctx: SourceContext, job: string, day: string, last: number): boolean {
  const decisions = ctx.decisions.byThread(`${SOURCE}:${job}:${day}:${last}`)
  const ticketId = decisions[decisions.length - 1]?.ticketId
  if (ticketId === undefined) return false
  const ticket = ctx.tickets.get(ticketId)
  const report = ticket?.assignments[ticket.assignments.length - 1]?.report
  return report?.no_new_work === true
}

/**
 * The last round's own report state, or undefined when it produced no ticket: an ignored or unavailable round dispatched
 * no work, so its repeat is already governed by `ignoreBackoff` rather than by the products.
 */
function lastRoundState(ctx: SourceContext, job: string, day: string, last: number): string | undefined {
  const decisions = ctx.decisions.byThread(`${SOURCE}:${job}:${day}:${last}`)
  const ticketId = decisions[decisions.length - 1]?.ticketId
  if (ticketId === undefined) return undefined
  const ticket = ctx.tickets.get(ticketId)
  return ticket?.assignments[ticket.assignments.length - 1]?.report?.state
}

/** Whether a fired slot already has a decision: the assessor answered instead of silently dropping the request. */
function decided(ctx: SourceContext, thread: string): boolean {
  return ctx.decisions.byThread(thread).length > 0
}

/**
 * A key whose value changes on every run without saying anything about the work: timestamps (`built_at`, `generated_at`, `at`, `ts`)
 * and durations (`seconds`, `elapsed_ms`). A duration left in the fingerprint makes a product that reran to the same numbers look
 * different, so `productsIdle` could never stop that job: `runs/combo-zoo.json` carries `seconds` and reported nothing as idle.
 */
const VOLATILE_KEY = /^(?:.*_)?at$|^ts$|^(?:seconds|elapsed|elapsed_ms|duration|duration_ms|runtime_seconds)$/

/** A value with its timestamp keys removed, so two rounds that wrote the same findings hash the same. */
export function stampFree(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stampFree)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const name of Object.keys(value as Record<string, unknown>).sort()) {
      if (!VOLATILE_KEY.test(name)) out[name] = stampFree((value as Record<string, unknown>)[name])
    }
    return out
  }
  return value
}

const declared = (job: CronJob) => (job.products ?? '').split(/[,;\n]/).map(path => path.trim()).filter(path => path.length > 0)

/** One fingerprint plus the host's verdict on whether the slot that started from it added anything. */
type ProductRecord = { fingerprint: string; judged?: 'idle' | 'progress' }

/** Expands a declared product path: a literal path stays itself, a `*` in the file name lists the matching directory. */
async function expandProduct(repo: string, path: string): Promise<string[]> {
  if (!path.includes('*')) return [path]
  const cut = path.lastIndexOf('/')
  const dir = cut < 0 ? '' : path.slice(0, cut)
  const pattern = path.slice(cut + 1)
  const regex = new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  try {
    const names = await readdir(join(repo, dir))
    return names.filter(name => regex.test(name)).sort().map(name => (dir ? `${dir}/${name}` : name))
  } catch {
    return []
  }
}

/** Declared products that resolve to no file at all: a job built on a renamed output would otherwise look idle forever. */
export async function missingProducts(repo: string, job: CronJob): Promise<string[]> {
  const missing: string[] = []
  for (const path of declared(job)) {
    const found = await expandProduct(repo, path)
    if (!found.length) { missing.push(path); continue }
    for (const one of found) {
      try { await readFile(join(repo, one)) } catch { missing.push(path) }
    }
  }
  return missing
}

/**
 * Content fingerprint of a job's declared products, or undefined when none is declared. JSON products are compared with
 * their timestamp keys removed, so a rebuild that found nothing new keeps the same fingerprint; any other file is hashed
 * as bytes, and a missing one contributes a fixed marker rather than dropping out of the comparison. A `*` path hashes the
 * sorted list of matching file names, so a dated report changes the fingerprint exactly when a new file appears.
 */
// ponytail: products are read from the configured checkout, which is the main one; a worker writes its products in
// its own ticket worktree, so a round that lands nothing in the main checkout reads as idle until it is merged.
// That is deliberate — a ticket or a PR is not a product — but it is a ceiling: fingerprint the round's ticket
// directory instead when the gate must judge a single round rather than what landed.
export async function productsFingerprint(repo: string, job: CronJob): Promise<string | undefined> {
  const paths = declared(job)
  if (!paths.length) return undefined
  const hash = createHash('sha256')
  for (const path of paths) {
    if (path.includes('*')) {
      const found = await expandProduct(repo, path)
      hash.update(`${path}\u0000list\u0000${found.join('|')}\u0000`)
      continue
    }
    let text: string | undefined
    try { text = await readFile(join(repo, path), 'utf8') } catch { text = undefined }
    if (text === undefined) { hash.update(`${path}\u0000missing\u0000`); continue }
    let body = text
    if (path.endsWith('.json')) {
      try { body = JSON.stringify(stampFree(JSON.parse(text))) } catch { /* Unparseable JSON is compared as text. */ }
    }
    hash.update(`${path}\u0000${body}\u0000`)
  }
  return hash.digest('hex')
}

/**
 * Whether a finished slot added anything, read from the products rather than from what the worker chose to report: a
 * worker that finished cleanly but found nothing new must not keep the window asking for it. The baseline is recorded
 * before the slot opens, so the verdict is settled the first time the slot is seen finished.
 */
export async function productVerdict(ctx: SourceContext, repo: string, job: CronJob, baseline: ProductRecord | undefined, set: (record: ProductRecord) => void): Promise<'idle' | 'progress' | undefined> {
  if (!declared(job).length) return undefined
  const record = baseline
  if (record?.judged !== undefined) return record.judged
  if (record === undefined) return undefined
  if ((await missingProducts(repo, job)).length > 0) return undefined
  const current = await productsFingerprint(repo, job)
  if (current === undefined) return undefined
  const judged = current === record.fingerprint ? 'idle' : 'progress'
  set({ fingerprint: record.fingerprint, judged })
  return judged
}

/** Back-compat wrapper over `productVerdict` for the loop path. */
export async function productsIdle(ctx: SourceContext, repo: string, job: CronJob, day: string, last: number): Promise<boolean> {
  if (lastRoundState(ctx, job.job, day, last) !== 'ready') return false
  const family = KV.cron.product(job.job, day, last)
  return await productVerdict(ctx, repo, job, ctx.state.get(family), record => ctx.state.set(family, record)) === 'idle'
}

/**
 * How many reports in a row the last rounds of this window burned without a ready verdict: two in a row means the job
 * is not making progress and the window should stop asking until it closes and the next window starts fresh.
 */
function failureStreak(ctx: SourceContext, job: string, day: string, last: number): number {
  const states: string[] = []
  for (let round = last; round > 0 && round > last - 8; round -= 1) {
    const decisions = ctx.decisions.byThread(`${SOURCE}:${job}:${day}:${round}`)
    const ticketId = decisions[decisions.length - 1]?.ticketId
    if (ticketId === undefined) break
    const ticket = ctx.tickets.get(ticketId)
    const reports: string[] = []
    for (const assignment of ticket?.assignments ?? []) {
      const state = assignment.report?.state
      if (state !== undefined) reports.push(state)
    }
    states.unshift(...reports)
  }
  // Only `failed` counts. `blocked` means the worker reported what it was missing and is waiting for a person, which is
  // honest work, and two of those closed the window for the rest of the night — a non-trading day alone would do it.
  let streak = 0
  for (let index = states.length - 1; index >= 0; index -= 1) {
    if (states[index] !== 'failed') break
    streak += 1
  }
  return streak
}

/** Never open rounds faster than this, so a job that keeps producing nothing cannot spin. */
const ROUND_FLOOR_MS = 60_000

/** Wait this long after the assessor ignored a round before asking the job for work again. */
const IGNORE_BACKOFF_MS = 15 * 60_000

/** A job that keeps having nothing to do is woken at most this seldom, so an idle window costs a few assessments rather than one per quarter hour. */
const IGNORE_BACKOFF_MAX_MS = 4 * 60 * 60_000

/** A heavy round still being evaluated holds the machine for at most this long, so a lost verdict cannot block the night. */
const HEAVY_HOLD_MS = 2 * 60 * 60_000

/**
 * How long to wait before asking the job for another round.
 *
 * Two different verdicts share this wait. `ignore` means the assessor judged the round and found nothing worth opening,
 * so repeats double the interval: 15 min, 30, 60, 120, up to four hours. `unavailable` means the assessment timed out and
 * the round was never judged at all, so it only waits the base interval again — doubling it used to turn a run of 120s
 * timeouts into hours of silence in the middle of a busy night.
 */
function ignoreBackoff(ctx: SourceContext, job: string, day: string, last: number): { since: string; wait: number } | undefined {
  if (last <= 0) return undefined
  let ignored = 0
  let timedOut = false
  let since: string | undefined
  for (let round = last; round > 0 && round > last - 8; round -= 1) {
    const decisions = ctx.decisions.byThread(`${SOURCE}:${job}:${day}:${round}`)
    const decision = decisions[decisions.length - 1]
    if (decision === undefined) break
    if (decision.kind === 'unavailable') { timedOut = true; since ??= decision.at; continue }
    if (decision.kind !== 'ignore') break
    since ??= decision.at
    ignored += 1
  }
  if (since === undefined) return undefined
  if (timedOut && ignored === 0) return { since, wait: IGNORE_BACKOFF_MS }
  return { since, wait: Math.min(IGNORE_BACKOFF_MS * 2 ** Math.max(ignored - 1, 0), IGNORE_BACKOFF_MAX_MS) }
}

/** The session day a loop round belongs to: after midnight the window belongs to the evening it opened. */
export function loopDay(window: { start: string }, at: Date): string {
  const shifted = wallMinutes(at) < minutesOf(window.start) ? new Date(at.getTime() - 86_400_000) : at
  return localDate(shifted)
}

/** One alarm per (job, slot) or (job, day, round): a gate that keeps re-reporting the same condition hides the next one. */
function once(ctx: SourceContext, what: string, job: string, slot: string): boolean {
  const family = KV.cron.mark(what, job, slot)
  if (ctx.state.get(family) !== undefined) return false
  ctx.state.set(family, 'warned')
  return true
}

/** Counts consecutive idle days for a job; true when the silence has lasted long enough to be an error. */
function noteIdle(ctx: SourceContext, job: string, day: string): boolean {
  const family = KV.cron.idle(job)
  const previous = ctx.state.get(family)
  const days = previous === undefined ? 1 : previous.day === day ? Math.max(previous.days, 1) : previous.days + 1
  ctx.state.set(family, { day, days })
  return days >= IDLE_ESCALATE_DAYS
}

function noteProgress(ctx: SourceContext, job: string): void {
  const family = KV.cron.idle(job)
  const previous = ctx.state.get(family)
  if (previous !== undefined && previous.days !== 0) ctx.state.set(family, { day: '', days: 0 })
}

/** A live ticket whose owner stopped touching it: stopped so the slot can be retried instead of hanging all night. */
export function stalled(ctx: SourceContext, job: CronJob, at: Date): string[] {
  const limit = job.stallMinutes * 60_000
  return openFor(ctx, job.job).filter(id => {
    if (concluded(ctx, id)) return false
    const ticket = ctx.tickets.get(id)
    if (!ticket) return false
    // Its worker still runs (a turn in flight, or background work it went idle on) is work, not a stall: on 2026-12-05 this
    // stopped round 1 ninety minutes into a 135-minute shard run, and the orphaned shards then refused every later round.
    if (ctx.tickets.busy?.(id) === true) return false
    const touched = Date.parse(ticket.updatedAt)
    return Number.isFinite(touched) && at.getTime() - touched > limit
  })
}

/** One loop decision: stop stalled or overrunning tickets, then open the next round once the previous finished. */
/**
 * One tick of a loop job: opens the next round, or returns the reason it held this tick. An empty reason means the clock
 * explains it (the window is shut), and a reason means the window is open and something else stopped the round — the one
 * distinction a schedule must be able to state, because both look like "nothing is running".
 */
export async function loopStep(ctx: SourceContext, repo: string, job: CronJob, at: Date): Promise<string | undefined> {
  const window = job.window
  if (!window || !job.loop) return undefined
  const day = loopDay(window, at)
  const calendar = job.onlyTradingDays ? await calendarFor(repo, at) : undefined
  if (calendar?.problem) {
    if (once(ctx, 'calendar', job.job, day)) ctx.report(SOURCE, health('error', 'calendarStale', { job: job.job, day, detail: calendar.problem }))
    return
  }
  if (calendar && !calendar.trading(day)) return
  const now = wallMinutes(at)
  const open = openFor(ctx, job.job)
  // The hard stop sits after the window's end, so it is checked before the window gate: anything still running at
  // 18:40 is overrun and must be ended rather than silently left behind.
  if (now >= minutesOf(window.hardStop) && now < minutesOf(window.start)) {
    for (const id of open) ctx.tickets.stop(id, 'overrun')
    if (open.length > 0) ctx.report(SOURCE, { state: 'ready', detail: `hard stop ${job.job} ${day}: stopped ${open.length}` })
    return
  }
  if (!loopActive(window, at)) return
  // A ticket its worker stopped touching is not "still running": stopping it is what lets the window retry instead of
  // waiting for a session that is gone (the executor-side stall check lived in a setting nothing read).
  const dead = stalled(ctx, job, at)
  for (const id of dead) ctx.tickets.stop(id, 'stalled')
  if (dead.length > 0 && once(ctx, 'stalled', job.job, day)) {
    ctx.report(SOURCE, health('error', 'stalled', { job: job.job, day, count: String(dead.length), minutes: String(job.stallMinutes) }))
  }
  const live = open.filter(id => !concluded(ctx, id) && !dead.includes(id))
  if (live.length > 0) return `${live.length} ticket${live.length === 1 ? '' : 's'} still running from the last round`
  // A memory-bound job does not start while another one is still running: measured 9.0-9.1 GB per combo shard on this
  // machine, so two at once swap. The guard reads the other jobs' open tickets, so it needs no extra state.
  if (job.heavy === true && heavyBusy(ctx, at, job.job)) return 'waiting for another memory-bound job to finish'
  let last = ctx.state.get(KV.cron.round(job.job, day)) ?? 0
  // The round ledger must agree with the trigger ledger: a round the trigger ledger does not hold was never delivered
  // (a crash between receive and the ledger write), so the cursor goes back instead of silently skipping that round.
  if (last > 0 && ctx.triggers.get(key('loop', job.job, day, String(last))) === undefined) {
    ctx.state.set(KV.cron.round(job.job, day), last - 1)
    if (once(ctx, 'roundGap', job.job, `${day}#${last}`)) ctx.report(SOURCE, health('ready', 'roundGap', { job: job.job, day, round: String(last) }))
    last -= 1
  }
  lastRoundAlarm(ctx, job, day, last, at)
  // A round's trigger reaches a ticket about a minute later; without this the next round fires before that verdict exists.
  if (last > 0 && roundPending(ctx, job.job, day, last)) return `round ${last} is not judged yet`
  if (last > 0 && lastRoundIdle(ctx, job.job, day, last)) return `round ${last} asked for no new work`
  // The host's own verdict, from the products themselves: a round that finished cleanly but wrote nothing new ends the
  // window just as an explicit `no_new_work` does, so repetition does not depend on a worker remembering to say so.
  if (last > 0 && lastRoundState(ctx, job.job, day, last) === 'ready') {
    const family = KV.cron.product(job.job, day, last)
    const verdict = await productVerdict(ctx, repo, job, ctx.state.get(family), record => ctx.state.set(family, record))
    if (verdict === 'idle') {
      const escalate = noteIdle(ctx, job.job, day)
      const code = escalate ? 'noProduct' : 'productsIdle'
      if (once(ctx, 'idle', job.job, day)) ctx.report(SOURCE, health(escalate ? 'error' : 'ready', code, { job: job.job, day, detail: `${declared(job).join(', ')} 与上一轮相同` }))
      return `round ${last} changed no product, so this window stops asking`
    }
    if (verdict === 'progress') noteProgress(ctx, job.job)
  }
  const missing = await missingProducts(repo, job)
  if (missing.length > 0 && once(ctx, 'missing', job.job, day)) {
    ctx.report(SOURCE, health('error', 'productMissing', { job: job.job, day, detail: missing.join(', ') }))
  }
  const streak = last > 0 ? failureStreak(ctx, job.job, day, last) : 0
  if (streak >= 2) return `${streak} failed rounds in a row`
  const backoff = ignoreBackoff(ctx, job.job, day, last)
  if (backoff !== undefined) {
    const left = backoff.wait - (at.getTime() - new Date(backoff.since).getTime())
    if (left > 0) return `retry in ${Math.ceil(left / 60_000)} min after refused rounds`
  }
  const previous = last > 0 ? ctx.triggers.get(key('loop', job.job, day, String(last))) : undefined
  if (previous && at.getTime() - new Date(previous.at).getTime() < ROUND_FLOOR_MS) return 'the last round fired under a minute ago'
  const round = last + 1
  if (ctx.triggers.get(key('loop', job.job, day, String(round))) !== undefined) return `round ${round} is already delivered`
  // The baseline this round starts from, recorded before the round opens so a later tick can tell whether it changed any
  // of the job's products without racing the worker's own writes.
  const baseline = await productsFingerprint(repo, job)
  if (baseline !== undefined) ctx.state.set(KV.cron.product(job.job, day, round), { fingerprint: baseline })
  await fire(ctx, repo, job, at, round)
  return `round ${round} is starting`
}

/** Reports a round that fired but never got a decision: a silent assessor looks exactly like work in progress. */
function lastRoundAlarm(ctx: SourceContext, job: CronJob, day: string, last: number, at: Date): void {
  if (last <= 0) return
  const trigger = ctx.triggers.get(key('loop', job.job, day, String(last)))
  if (!trigger) return
  const decisions = ctx.decisions.byThread(`${SOURCE}:${job.job}:${day}:${last}`)
  if (decisions.length === 0) {
    if (at.getTime() - Date.parse(trigger.at) < DECISION_WAIT_MS) return
    if (!once(ctx, 'decision', job.job, `${day}#${last}`)) return
    ctx.report(SOURCE, health('error', 'noDecision', { job: job.job, day, slot: `${day} round ${last}` }))
    return
  }
  noteIgnored(ctx, job.job, day, last, decisions[decisions.length - 1])
}

/** Consecutive rounds the assessor refused with no ticket: nothing runs, and the window looks merely quiet. */
const IGNORED_ROUNDS_ALARM = 3

/**
 * A refused round leaves no ticket and no product, so the loop reads as busy while nothing happens. Three in a row is
 * an invisible wall: it is reported once a day, with the round that was refused, so the admission can be looked at.
 */
function noteIgnored(ctx: SourceContext, job: string, day: string, round: number, decision: unknown): void {
  const kind = (decision as { kind?: string } | undefined)?.kind
  const seen = ctx.state.get(KV.cron.ignored(job))
  if (kind !== 'ignore') {
    if (seen !== undefined && seen.rounds > 0) ctx.state.set(KV.cron.ignored(job), { day, round, rounds: 0 })
    return
  }
  if (seen !== undefined && seen.day === day && seen.round === round) return
  const rounds = seen !== undefined && seen.day === day ? seen.rounds + 1 : 1
  ctx.state.set(KV.cron.ignored(job), { day, round, rounds })
  if (rounds < IGNORED_ROUNDS_ALARM) return
  if (!once(ctx, 'ignored', job, day)) return
  ctx.report(SOURCE, health('error', 'roundIgnored', { job, day, round: String(round), rounds: String(rounds) }))
}

/**
 * Whether a plain job's slot is still deliverable: within the catch-up window, not a holiday, and backed by a calendar
 * that can be trusted. Undefined means the slot is settled in one way or another.
 */
async function slotReady(ctx: SourceContext, repo: string, job: CronJob, slot: Date): Promise<boolean> {
  const day = localDate(slot)
  if (!job.onlyTradingDays) return true
  const calendar = await calendarFor(repo, slot)
  if (calendar.problem) {
    if (once(ctx, 'calendar', job.job, day)) ctx.report(SOURCE, health('error', 'calendarStale', { job: job.job, day, detail: calendar.problem }))
    return false
  }
  if (calendar.trading(day)) return true
  ctx.report(SOURCE, health('ready', 'skipHoliday', { day }))
  return false
}

/**
 * One plain job's reconciliation: the slots since the settled cursor, of which only the newest is delivered and the older
 * ones are counted as missed. Bounded catch-up — a machine that was off for two days does not wake up to a thundering herd.
 */
export async function reconcile(ctx: SourceContext, repo: string, job: CronJob, at: Date): Promise<void> {
  if (job.loop) return
  if (nextFire(job.cron, at) === null && slotsBetween(job.cron, new Date(at.getTime() - CATCHUP_MS), at).length === 0) {
    ctx.report(SOURCE, health('error', 'badCron', { cron: job.cron }))
    return
  }
  const cursor = ctx.state.get(KV.cron.slot(job.job))
  const settled = cursor ? Date.parse(cursor) : at.getTime() - CATCHUP_MS
  const slots = slotsBetween(job.cron, new Date(settled), at)
  if (!slots.length) return
  const slot = slots[slots.length - 1]!
  const missed = slots.length - 1
  const iso = slot.toISOString()
  if (missed > 0 && once(ctx, 'missed', job.job, iso)) {
    ctx.report(SOURCE, health('ready', 'missedSlots', { job: job.job, count: String(missed), slot: localStamp(slot) }))
  }
  // The trigger ledger is the truth: a stored trigger whose cursor write was lost must not be delivered twice.
  if (ctx.triggers.get(key('cron', job.job, iso)) !== undefined) {
    ctx.state.set(KV.cron.slot(job.job), iso)
    ctx.report(SOURCE, health('ready', 'dup', { day: localDate(slot) }))
    await inspectSlot(ctx, repo, job, at)
    return
  }
  // A slot nobody can deliver any more is recorded rather than retried forever.
  if (at.getTime() - slot.getTime() > CATCHUP_MS) {
    ctx.state.set(KV.cron.slot(job.job), iso)
    ctx.report(SOURCE, health('error', 'fireDropped', { job: job.job, slot: iso }))
    return
  }
  if (!await slotReady(ctx, repo, job, slot)) return
  const retryFamily = KV.cron.retry(job.job, iso)
  const retry = ctx.state.get(retryFamily)
  if (retry !== undefined && Date.parse(retry.nextAt) > at.getTime()) return
  const baselineFamily = KV.cron.slotProduct(job.job, iso)
  if (ctx.state.get(baselineFamily) === undefined && declared(job).length > 0) {
    const baseline = await productsFingerprint(repo, job)
    if (baseline !== undefined) ctx.state.set(baselineFamily, { fingerprint: baseline })
  }
  try {
    await fire(ctx, repo, job, at, 0, slot)
  } catch (error) {
    // A transient failure keeps the slot open and backs off: 1, 2, 4, 8, then 15 minutes, never silently dropping it.
    const count = (retry?.count ?? 0) + 1
    const wait = Math.min(RETRY_BASE_MS * 2 ** (count - 1), RETRY_MAX_MS)
    ctx.state.set(retryFamily, { count, nextAt: new Date(at.getTime() + wait).toISOString() })
    ctx.report(SOURCE, health('error', 'fireFailed', { job: job.job, slot: localStamp(slot), count: String(count), detail: String(error) }))
    return
  }
  const stored = ctx.triggers.get(key('cron', job.job, iso)) !== undefined
  if (!stored) return
  ctx.state.set(KV.cron.slot(job.job), iso)
  await inspectSlot(ctx, repo, job, at)
}

/**
 * The host's own verdict on an already-settled plain slot: a fired slot with no decision is an assessor failure, and a
 * ticket that finished cleanly without changing its products is an idle slot. Both are reported, never silent.
 */
export async function inspectSlot(ctx: SourceContext, repo: string, job: CronJob, at: Date): Promise<void> {
  const cursor = ctx.state.get(KV.cron.slot(job.job))
  if (!cursor) return
  const iso = cursor
  const thread = `${SOURCE}:${job.job}:${iso}`
  const trigger = ctx.triggers.get(key('cron', job.job, iso))
  if (trigger === undefined) return
  if (!decided(ctx, thread)) {
    if (at.getTime() - Date.parse(trigger.at) >= DECISION_WAIT_MS && once(ctx, 'decision', job.job, iso)) {
      ctx.report(SOURCE, health('error', 'noDecision', { job: job.job, slot: localStamp(new Date(iso)), day: localDate(new Date(iso)) }))
    }
    return
  }
  const decisions = ctx.decisions.byThread(thread)
  const ticketId = decisions[decisions.length - 1]?.ticketId
  if (ticketId === undefined) return
  const ticket = ctx.tickets.get(ticketId)
  const report = ticket?.assignments[ticket.assignments.length - 1]?.report
  if (report?.state !== 'ready') return
  // A slot that finished without its declared products existing at all is an error, not "nothing to compare yet": the
  // path was renamed or the worker wrote somewhere else, and the next night would look exactly the same.
  const missing = await missingProducts(repo, job)
  if (missing.length > 0) {
    if (once(ctx, 'missing', job.job, iso)) ctx.report(SOURCE, health('error', 'productMissing', { job: job.job, day: localDate(new Date(iso)), detail: missing.join(', ') }))
    return
  }
  const family = KV.cron.slotProduct(job.job, iso)
  const verdict = await productVerdict(ctx, repo, job, ctx.state.get(family), record => ctx.state.set(family, record))
  if (verdict === 'progress') noteProgress(ctx, job.job)
  if (verdict !== 'idle') return
  const escalate = noteIdle(ctx, job.job, localDate(new Date(iso)))
  if (!once(ctx, 'idle', job.job, iso)) return
  ctx.report(SOURCE, health(escalate ? 'error' : 'ready', escalate ? 'noProduct' : 'productsIdle', { job: job.job, day: localDate(new Date(iso)), slot: localStamp(new Date(iso)), detail: declared(job).join(', ') }))
}

/** Earliest upcoming fire across the configured jobs; a job whose expression is unusable never becomes due. */
/** Every job due at the earliest upcoming instant; jobs sharing a slot are returned together so each one fires. */
export function nextDue(config: CronConfig, from: Date): { at: Date; jobs: CronJob[] } | null {
  let at: Date | null = null
  for (const job of config.jobs) {
    const one = nextFire(job.cron, from)
    if (one && (!at || one.getTime() < at.getTime())) at = one
  }
  if (!at) return null
  const jobs = config.jobs.filter(job => nextFire(job.cron, from)?.getTime() === at.getTime())
  return { at, jobs }
}

/**
 * Delivers one work request. The trigger id is the slot identity, so a re-delivery after a crash is refused by the Engine
 * (`duplicate`) instead of opening a second ticket; the cursor is written only after the Engine actually stored it.
 */
export async function fire(ctx: SourceContext, repo: string, job: CronJob, at: Date, round = 0, slot?: Date): Promise<void> {
  // A loop round opened before midnight keeps the evening's date as its key even when it fires after midnight.
  const loop = job.loop && job.window !== undefined
  const moment = slot ?? at
  const day = loop && job.window ? loopDay(job.window, at) : localDate(moment)
  if (job.onlyTradingDays) {
    const calendar = await calendarFor(repo, moment)
    if (calendar.problem) {
      ctx.report(SOURCE, health('error', 'calendarStale', { job: job.job, day, detail: calendar.problem }))
      throw new Error(`calendarStale: ${calendar.problem}`)
    }
    if (!calendar.trading(day)) {
      ctx.report(SOURCE, health('ready', 'skipHoliday', { day }))
      return
    }
  }
  const id = loop ? key('loop', job.job, day, String(round)) : key('cron', job.job, moment.toISOString())
  const thread = loop ? `${job.job}:${day}:${round}` : `${job.job}:${moment.toISOString()}`
  if (ctx.triggers.get(id) !== undefined) {
    ctx.report(SOURCE, health('ready', 'dup', { day }))
    return
  }
  // Write the cursor after receive so a crash mid-fire re-delivers rather than drops the work (at-least-once), and only when
  // the Engine actually stored the Trigger: a 'filtered' result must not burn the slot.
  const result = await ctx.receive({ id, source: SOURCE, threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: '' }, human: false, at: at.toISOString(),
    text: loop ? renderLoopText(job, day, round) : renderText(job, day, moment.toISOString()),
    addressed: 'direct',
    meta: loop ? { job: job.job, day, cron: job.cron, round } : { job: job.job, day, cron: job.cron, slot: moment.toISOString() } })
  if (result === 'duplicate') {
    ctx.report(SOURCE, health('ready', 'dup', { day }))
    if (!loop) ctx.state.set(KV.cron.slot(job.job), moment.toISOString())
    return
  }
  if (result !== 'stored') {
    ctx.report(SOURCE, { state: 'ready', detail: `filtered ${job.job} ${localStamp(moment)}` })
    throw new Error(`filtered: ${job.job} ${moment.toISOString()}`)
  }
  ctx.threads.describe(`${SOURCE}:${thread}`, { label: job.title || job.job })
  if (loop) ctx.state.set(KV.cron.round(job.job, day), round)
  else ctx.state.set(KV.cron.slot(job.job), moment.toISOString())
  ctx.report(SOURCE, { state: 'ready', detail: loop ? `fired ${job.job} ${day} round ${round}` : `fired ${job.job} ${localStamp(moment)}`, at: at.toISOString() })
}

/** One pass over every configured job: plain jobs reconcile their slots, loop jobs decide whether to open the next round. */
export async function tick(ctx: SourceContext, config: CronConfig, at: Date): Promise<void> {
  const held: string[] = []
  for (const job of config.jobs) {
    try {
      if (job.loop) {
        const reason = await loopStep(ctx, config.repo, job, at)
        if (reason !== undefined) held.push(`${job.job}: ${reason}`)
      } else { await reconcile(ctx, config.repo, job, at); await inspectSlot(ctx, config.repo, job, at) }
    } catch (error) {
      // One job's failure must not silence the rest of the schedule.
      ctx.report(SOURCE, { state: 'error', detail: `${job.job}: ${String(error)}` })
    }
  }
  const names = config.jobs.map(job => job.job).join(', ')
  const bad = config.jobs.filter(job => nextFire(job.cron, at) === null)
  if (bad.length > 0) ctx.report(SOURCE, health('error', 'badCron', { cron: bad.map(job => job.cron).join(', ') }))
  else if (ctx.state.get(KV.cron.plan) !== names) ctx.state.set(KV.cron.plan, names)
  // The schedule states itself every tick, not only when it fires: between slots it used to publish nothing at all, so a
  // schedule waiting for 23:40 and a schedule that had stopped looked the same in the panel and in any status check.
  ctx.report(BEAT, standing(config, at, held))
}

/** What the schedule is doing at `at`: the window that is open and what holds its next round, or the fire it waits for. */
export function standing(config: CronConfig, at: Date, held: string[]): Health {
  const window = config.jobs.filter(job => job.loop && job.window && loopActive(job.window, at)).map(job => job.job)
  if (window.length > 0) {
    return { ...health('ready', 'standingHeld', { window: window.join(', '), held: held.length > 0 ? held.join('; ') : 'a round is starting' }), at: at.toISOString() }
  }
  const due = nextDue(config, at)
  return { ...health('ready', 'standing', { next: due ? `${due.jobs.map(job => job.job).join(', ')} ${localStamp(due.at)}` : 'nothing' }), at: at.toISOString() }
}

export async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!ctx.configured()) { ctx.report(SOURCE, health('paused', 'setupPending')); return }
  const starting = ctx.config<CronConfig>(SOURCE)
  if (!starting) { ctx.report(SOURCE, health('paused', 'sourceOff')); await pause(TICK_MS, signal) }
  else {
    const due = nextDue(starting, new Date())
    ctx.report(SOURCE, { state: 'ready', detail: due ? `next ${due.jobs.map(job => job.job).join(', ')} ${due.at.toISOString()}` : 'no job scheduled', at: new Date().toISOString() })
  }
  while (!signal.aborted) {
    const config = ctx.config<CronConfig>(SOURCE)
    if (!config) ctx.report(SOURCE, health('paused', 'sourceOff'))
    else await tick(ctx, config, new Date())
    if (signal.aborted) return
    await pause(TICK_MS, signal)
  }
}
