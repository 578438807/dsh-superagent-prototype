/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { declaredTools } from '../core/capabilities.ts'
import { mandateInstructions, ticketOfSession, workerSessionId } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; mainTurn?: MainTurn; subagent?: true }

type StatusPage = { text?: string; total_chars?: number; items?: unknown[]; next_offset?: number | null }

// Shrinking a page does not reveal new information. A changed length or a newly missing next page does.
function alreadyRead(previous: StatusPage | undefined, page: StatusPage): boolean {
  if (!previous) return false
  if (page.text !== undefined) return previous.total_chars === page.total_chars && !!previous.text?.startsWith(page.text)
  if (page.items && previous.items && page.items.length < previous.items.length && page.next_offset != null) {
    return isDeepStrictEqual(previous.items.slice(0, page.items.length), page.items)
  }
  return isDeepStrictEqual(previous, page)
}

/** Only successful, entirely unchanged status batches can end a main turn. Keep one opportunity to answer after the warning. */
class MainTurn {
  private readonly pages = new Map<string, StatusPage>()
  private remaining = 0
  private fresh = false
  private warned = false
  emptyFailure?: number
  recovered = false

  observe(event: SessionEvent): void {
    if (event.type === 'assistant/attempt') {
      const { step, stream } = event.data
      this.emptyFailure = stream.length && stream.every(record => record.type === 'chunk' &&
        (record.chunk.type === 'usage' || record.chunk.type === 'finish')) ? step : undefined
      return
    }
    if (event.type !== 'assistant/message' && event.type !== 'user/message') return
    if (event.type === 'user/message' && ['time-context', 'repeat-tool-reminder'].includes(event.data.source.kind)) return
    const calls = event.type === 'assistant/message' ? event.data.message.content.filter(block => block.type === 'tool-call') : []
    this.remaining = calls.every(call => call.name === 'orchestrator_read') ? calls.length : 0
    this.fresh = false
    if (event.type === 'user/message' || calls.some(call => call.name.startsWith('orchestrator_') && call.name !== 'orchestrator_read')) {
      this.pages.clear()
      this.warned = false
    }
  }

  read(args: unknown, value: unknown, conclude: () => void): unknown {
    if (!this.remaining) return value
    const { resource, offset } = args as { resource: string; offset: number }
    const name = resource.replace(/^task\//, 'ticket/')
    if (!/^(tickets|triggers|settings\/pause|ticket\/[^/]+(\/(result|transcript|assignments|inputs))?)$/.test(name)) {
      this.remaining = 0
      return value
    }
    const page = value as StatusPage
    const key = `${name}:${offset}`
    if (!alreadyRead(this.pages.get(key), page)) {
      this.pages.set(key, page)
      this.fresh = true
      this.warned = false
    }
    if (--this.remaining || this.fresh) return value
    if (this.warned) {
      conclude()
      return { ...page, unchanged: 'No new status. This turn ends here.' }
    }
    this.warned = true
    return { ...page, unchanged: `Answer any pending question now. Another unchanged poll will end this turn. ${NO_WAIT}` }
  }
}

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The context-management tools a context plugin registers globally. Both Sessions list them from here, so the lists cannot
 * drift apart: without them on the wire the plugin sees no compress surface and suppresses every nudge, and a Session grows
 * past the window and never folds.
 */
const CONTEXT_TOOLS = ['compress', 'decompress', 'search_context', 'acp_status', 'acp_cache', 'acp_read_original_image'] as const
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list,
 * subagents and its own context management. It gets no other tool the profile has, whenever it was registered: none that
 * asks or shows a person something, changes the profile, schedules work or starts goals outside the worker slots, the pause
 * and a person's hold, starts or messages other Sessions, or edits documents.
 */
const WORK_TOOLS: readonly string[] = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill',
  'web_search', 'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent',
  ...CONTEXT_TOOLS]
/**
 * The classes of tool a plugin registers globally under a prefix, which no list can name in advance: an MCP server's
 * `mcp__<server>__<tool>`, and the `mnemon_*` memory tools the profile's memory plugin registers. Both are work tools a
 * Session may use, so the class is named here and the members are read from the registry; naming them one by one would
 * hide every tool a plugin adds after this file was written.
 */
const PLUGIN_PREFIXES: readonly string[] = ['mcp__', 'mnemon_']
/**
 * Within one of those classes, the tools that are a forbidden class after all: the memory plugin writes and manages
 * documents in its own store, which is editing documents, so a Session reads, recalls and records memories but does not
 * create or manage a document. Searching them reads, so it stays.
 */
const PLUGIN_EXCLUDES: readonly string[] = ['mnemon_document_create', 'mnemon_document_manage']
/** The router reads recalled evidence but never runs implementation tools or changes project memory. */
const ROUTER_MEMORY_TOOLS: readonly string[] = ['mnemon_recall', 'mnemon_related', 'mnemon_view_route', 'mnemon_document_search']
/**
 * What replaces the AgentTeams captain protocol in an Executor Session's prompt. The profile's text is the captain's: it drives
 * a Web team through agent_teams_* tools that a worker Session does not have, and it names 14 of them. A worker leads its own
 * subagents through spawn_teammate and the team_task_* board, so it keeps the collaboration duties and the tools it holds.
 */
const WORKER_TEAM_PROTOCOL = '## Team collaboration\n'
  + 'Delegate a bounded piece of your own work with spawn_teammate, and the rest of this ticket yourself. Record what a member gets '
  + 'with team_task_create and its progress with team_task_update; read the board with team_task_list and team_task_get. Ask or '
  + 'answer a member with send_message, wait for it with wait_agent, stop it with interrupt_agent, and read list_agents before you '
  + 'assume who is running. You do not create, approve, resume or edit a Web team: those tools are the main Session\'s, and a '
  + 'request for one goes back to the main Session in your report. A member\'s report is input, not a result: check what it claims '
  + 'before you rely on it, and report to the main Session what you verified rather than what a member said.'
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      if (agent.id === this.host.masterId) {
        if (event.type === 'turn/start') binding.mainTurn = new MainTurn()
        if (event.type === 'turn/end') binding.mainTurn = undefined
        binding.mainTurn?.observe(event)
      }
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    // The gateway can report a remote abort with no model output. Retry the request inside its step, never the turn.
    ctx.on('agent/request-error', async ({ agent, provider, failure, step, signal, retryPolicy }, next) => {
      const turn = this.bindings.get(agent)?.mainTurn
      if (!turn || provider !== 'magpie' || failure.code !== 'PI_AI_ERROR' ||
        failure.message !== '商汤小浣熊: client has aborted request (HTTP 499, 999990)') return next()
      if (signal.aborted || turn.recovered || turn.emptyFailure !== step || retryPolicy?.mode === 'normal' && !retryPolicy.maxRetries) return
      turn.recovered = true
      const stop = AbortSignal.any([signal, this.host.lifetime])
      await delay(1500, undefined, { signal: stop }).catch(() => {})
      if (!stop.aborted && this.bindings.get(agent)?.mainTurn === turn) return { kind: 'retry' }
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** Resolves or creates a Session; a worker's pinned `own` route overrides the shared executor model for its ticket only. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', changed = false,
    own?: { provider: string; model: string; reasoningEffort?: string } | null): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    // An archived Session rejects every step the loop proposes (ArchivedSessionGate), so a cron wake-up, subagent settlement,
    // or queued follow-up would end as `blocked` with no model request. Unarchive here so every wake-up of this Session works.
    if (ctx.workspaceRegistry.archivedSessionIds.includes(id as SessionId)) await ctx.workspaceRegistry.unarchiveSession(id as SessionId)
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : own ?? settings.executor.model, changed || own !== undefined)
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /**
   * Moves a ticket's loaded worker Session onto the route the ticket pins now, so its next step runs on it; a Session that
   * does not exist yet takes the route at its next launch, so none is created here.
   * @returns whether a loaded Session was moved.
   */
  async applyRoute(ticket: Ticket): Promise<boolean> {
    const id = workerSessionId(ticket.id)
    if (!this.ctx.agents.get(id as SessionId)) return false
    await this.ensure(id, ticket.execution?.directory ?? '', ticket.title, 'worker', true, ticket.model ?? null)
    return true
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute, accept) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        // The model is shown `schema`; a tool that also takes what the contract does not declare parses with its `accept`.
        execute: async (args, execution) => {
          const parsed = (accept ?? schema).parse(args) as z.infer<typeof schema>
          const value = await execute(parsed, execution.signal)
          if (name !== 'orchestrator_read' || !binding.mainTurn || execution.signal.aborted) return value
          return binding.mainTurn.read(parsed, value, () => execution.concludeTurn())
        } }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      const ruleId = current?.mandate.basis.rules?.[0]
      const rule = ruleId ? host.store.settings().policy.rules.find(item => item.id === ruleId) : undefined
      // Declarations are not proof of registration: BrowserSkill registers its suite only after its skill is invoked, and
      // workOnly picks those tools up on the resulting tools/change. Never tell the worker an unseen tool is already callable.
      const granted = master || !current ? [] : declaredTools(current.tools)
      const lazy = current?.tools?.includes('browser-skill') ? ' BrowserSkill lazy-registers its tools: call skill({ name: "browser-skill" }) before using bsk_* tools.' : ''
      const declared = granted.length ? `\n\nThis ticket declares ${current!.tools!.join(', ')}: ${granted.join(', ')}. Use them for the work that needed them and report what they did.${lazy} A tool still unavailable after its required skill loads is a request in your report, not something you grant yourself.` : ''
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate, rule) : ''}${declared}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute, tool.accept)
    if (master) {
      // Web registers reads and job controls on the preset. Context tools may also come from the global layer.
      binding.disposers.push(this.restrictTools(agent, () => ['bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill', ...CONTEXT_TOOLS], true),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * Every plugin tool this DSH has under one of `PLUGIN_PREFIXES` (an MCP server's, the memory plugin's) except the ones
   * `PLUGIN_EXCLUDES` keeps out, which no list can name in advance: a plugin decides its own tools, registers them
   * globally, and re-registers them when it reconnects. Read from the global view, which no restriction filters, so the set
   * stays readable while it is restricted; each name is checked once more so a tool that went away between reading and
   * restricting is dropped rather than making `restrict` throw.
   */
  private pluginTools(agent: Agent, router = false): string[] {
    try {
      return agent.ctx.tools.getAll().map(tool => tool.name)
        .filter(name => PLUGIN_PREFIXES.some(prefix => name.startsWith(prefix)) && !PLUGIN_EXCLUDES.includes(name)
          && (!router || ROUTER_MEMORY_TOOLS.includes(name)) && agent.ctx.tools.get(name))
    } catch { return [] }
  }
  /**
   * Restrict `agent` to `allow()` and the plugin tools it has now, keeping that true across the registry changes a plugin
   * makes as it loads, reconnects and reloads: each `tools/change` re-applies the restriction when the plugin names differ.
   * The names are recorded before restricting, so the change that restriction itself announces re-enters and stops at once
   * instead of looping.
   */
  private restrictTools(agent: Agent, allow: () => string[], router = false): () => void {
    // Undefined, not empty: the first apply must register even an empty `allow`, which restricts every tool away.
    let names: string[] | undefined, dispose = () => {}
    const apply = () => {
      const parent = scopeParentOf(agent)
      const inherited = allow().filter(name => name !== 'run_code' && agent.ctx.tools.get(name, parent))
      const before = names, next = [...new Set([...inherited, ...this.pluginTools(agent, router)])]
      if (before !== undefined && next.length === before.length && next.every((name, at) => name === before[at])) return
      // Recorded before restricting: registering a restriction announces the change that calls this again.
      names = next
      try {
        // The new restriction goes on before the older one comes off, so no call in between runs unmasked.
        const fresh = agent.ctx.tools.restrict({ allow: next })
        dispose()
        dispose = fresh
      } catch (error) {
        // A tool that went away between reading it and restricting to it: keep the older restriction and try on the next change.
        names = before
        this.ctx.logger.warn('dsh-superagent could not restrict a Session to its plugin tools: %s', String(error))
      }
    }
    apply()
    const off = this.ctx.on('tools/change', apply)
    return () => { off(); dispose() }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    // Re-read declarations on every change so a newly granted capability reaches the live Session.
    return [this.restrictTools(agent, () => [...WORK_TOOLS, ...declaredTools(store.tickets.get(ticketId)?.tools)]), agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}