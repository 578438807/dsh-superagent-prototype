/** Application composition root and lifecycle manager for dsh-superagent. */
/** Ten minutes between wake-ups: often enough to notice a stall, rare enough not to nag. */
const HEARTBEAT_MS = 10 * 60_000
/** How often one Thread's request is queued again after its Eval ran out, per day: a broken assessor must not be asked forever. */
const RECOVER_TRIES = 3
/** The wake-up text: a check, not a job. */
export const HEARTBEAT_TEXT = 'Heartbeat: read outputs/failures for today, triage what is stuck, and update the state board. Reconcile terminal tickets first: a merged and evidence-complete close, a finished successor, or concrete proof that no work remains is retired without replay; a running ticket, pending person decision, or undelivered human message is never retired. Use orchestrator_ticket_retire only with that evidence. Retry only work that still needs completion. A ticket whose latest report is failed or blocked is waiting for a person, not a live worker stall: do not list it as stuck and do not restart it unless a new person message asks. Also run python scripts/loop_liveness.py --hours 6: a job reported did-not-run means it never started, not that nothing was stuck. Zero tickets at a trigger time is an alarm; failures/ and live-ticket counts cannot show it. Do not open a ticket for this message.'
/** Ten minutes before the window closes, ask for the daily summary even while tickets are still open. */
const DAILY_SUMMARY_TEXT = 'Daily summary: the window closes soon. Write outputs/daily-summary/<yyyyMMdd>.md for today: one-line conclusion, what each post did, what was found, at most three decisions each with an A/B option and a default action, and the system state. Do not open a ticket for this message.'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, latestReport, reasonText, succession, uncoveredDone, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { minutesUntilClosed, schedulePaused } from '../schedule.ts'
import { localDate } from '../sources/cron.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth, unjudged } from './views/overview.ts'
import { dayAgo } from './views/records.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()
export const STATE_LOCK_STALE = 30_000

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  /** Wakes the main Session while the window is open so it keeps triaging even when no report arrives. */
  private heartbeat?: ReturnType<typeof setInterval>
  /** The parked tickets the last heartbeat spoke about, so the same set is not repeated on every round. */
  private parkedRelayed?: string
  private readonly restartFn: () => void
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    this.restartFn = restart
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: STATE_LOCK_STALE, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link, stalled: id => this.executor.stalled(id) }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket, agent) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger),
        busy: ticketId => this.executor.busy(ticketId) }
      const llm = ctx.get('llm')
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        commands, stateDir: machine.stateDir,
        // The soft reviewer judges a rule's acceptance on the host's side. Its route is whatever the deployment configured for
        // background roles; with no route the soft criteria are skipped rather than silently passing.
        reviewRoute: () => {
          const model = store.settings().eval.model ?? store.settings().executor.model
          if (!model) return undefined
          return { provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) }
        },
        reviewer: llm ? { stream: options => llm.stream(options as never) } : undefined,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /**
   * Wakes the main Session only: a heartbeat never opens a ticket, it just asks the session to look again. With nothing open the
   * loop has gone quiet, which is the gap the plain heartbeat exists to fill. With tickets open it speaks only about what nothing
   * else surfaces: a worker that went silent, an Eval that ran out and left a person's request unassessed, or a ticket no worker
   * can pick up again because its last Assignment ended and its own done list gives `supervise()` nothing to push.
   */
  beat(): void {
    if (this.closing() || this.paused()) return
    this.summarize()
    // Read before `supervise()` re-queues them: these are the requests the loop had left without an assessment.
    const unassessed = unjudged(this.store, dayAgo())
    this.supervise()
    const open = this.store.tickets.open()
    const silent = open.filter(ticket => this.executor.stalled(ticket.id))
    for (const ticket of silent) this.engine.stallNudge(ticket.id)
    // A set that keeps failing to move is news once, not every ten minutes: an unchanged list stays quiet.
    const parked = this.parked()
    const quiet = parked.join(',')
    const news = parked.length > 0 && quiet !== this.parkedRelayed
    const slot = new Date().toISOString().slice(0, 16)
    if (open.length === 0) { this.sessions.relay(`heartbeat:${slot}`, HEARTBEAT_TEXT); return }
    if (!silent.length && !unassessed.length && !news) return
    const lines = [`Heartbeat: ${open.length} ticket(s) are open and the loop is not quiet:`]
    if (silent.length) lines.push(`- ${silent.length} worker(s) went silent and were asked for a status: ${silent.map(ticket => ticket.id).join(', ')}`)
    if (unassessed.length) lines.push(`- ${unassessed.length} request(s) had no assessment and were queued again: ${unassessed.map(item => item.thread.key).join(', ')}`)
    if (news) {
      lines.push(`- ${parked.length} ticket(s) have no worker and nothing starts them again: ${quiet}`)
      this.parkedRelayed = quiet
    }
    lines.push('Triage what is stuck; do not open a ticket for this message.')
    this.sessions.relay(`heartbeat:${slot}`, lines.join('\n'))
  }

  /**
   * Open tickets no worker can pick up again: the latest Assignment ended, nothing is queued behind it, and no person was asked
   * anything. `Tickets.continueGoal` only pushes a ticket whose done list still has uncovered items, so one accepted without a
   * frozen list — or one the host already continued as often as it allows — sits here until someone looks at it.
   */
  private parked(): string[] {
    return this.store.tickets.open()
      .filter(ticket => !ticket.attention && !ticket.delivery && ticket.assignments.at(-1)?.state === 'ended')
      .map(ticket => ticket.id)
  }
  /**
   * Drives open tickets whose own done list is still uncovered: an idle or waiting worker that stopped before its goal is
   * started again with the items it left, so no person has to prod it. A ticket waiting on a person, and one the host has
   * already continued as often as `Tickets.continueGoal` allows, is left alone there.
   */
  supervise(): void {
    if (this.closing() || this.paused()) return
    // Reconcile durable terminal facts before any retry: a merged/evidence-complete close, a finished successor, or an
    // explicitly retired ticket leaves the active queue here instead of waking a worker again.
    for (const ticket of this.store.tickets.open()) this.engine.reconcileTicket(ticket.id)
    for (const ticket of this.store.tickets.open()) {
      const items = uncoveredDone(ticket.mandate.done_when, latestReport(ticket)?.completion)
      if (items.length > 0) this.engine.continueGoal(ticket.id, items)
    }
    this.recoverEvals()
    // Work that ended failed, blocked or stopped has to be taken over by another ticket, and the list comes from the whole store
    // rather than from what someone remembers. Each day speaks about the set once, so a heartbeat loop does not repeat itself.
    const { orphans } = succession(this.store.tickets.list())
    if (!orphans.length) return
    const listed = orphans.slice(0, 20).map(item => `- ${item.ticket} (${item.state}) ${item.title}`).join('\n')
    this.sessions.relay(`succession:${localDate(new Date())}`,
      `These tickets ended failed, blocked or stopped, and no ticket has taken their work over:\n${listed}\n\nGive each a successor ticket by accepting its work explicitly, or say in that ticket's thread why the work is not continued.`)
  }
  /**
   * Queues a request whose Eval ran out of requeues once more, so a timeout cannot leave a person's request decided by nobody for
   * good. Bounded per Thread per day: an assessor that keeps timing out is reported by `evalsHealth`, not retried forever.
   */
  private recoverEvals(): void {
    const since = dayAgo()
    for (const { thread, decision } of unjudged(this.store, since)) {
      const ran = this.store.decisions.byThread(thread.key).filter(item => item.kind === 'unavailable' && item.at >= since).length
      if (ran > RECOVER_TRIES) continue
      const trigger = decision.triggerIds[0]
      if (trigger !== undefined) this.engine.reevaluate(trigger)
    }
  }
  /** Asks for today's summary once, in the last stretch of the window, whether or not tickets are open. */
  private summarize(): void {
    const at = new Date()
    const day = localDate(at)
    if (this.store.get(KV.runtime.dailySummary(day)) !== undefined) return
    const left = minutesUntilClosed(this.store.settings().schedule, at)
    if (left === null || left > HEARTBEAT_MS / 60_000) return
    this.store.set(KV.runtime.dailySummary(day), at.toISOString())
    this.sessions.relay(`daily-summary-${day}`, DAILY_SUMMARY_TEXT)
  }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    // A restart must pick up the tickets that stopped short, not wait a full heartbeat for the first pass.
    this.supervise()
    this.heartbeat = setInterval(() => { this.beat() }, HEARTBEAT_MS)
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.modelController.catalog(), restart: () => runtime.restartFn() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
    const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
