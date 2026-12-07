/** What the Executor and its workers report about the Assignments that run tickets. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveTicket, reportEnded, routeDiffers, routeText, runningAssignment, uncoveredDone } from './model.ts'
import type { Completion, ReportState, Ticket, WorkerRoute } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { automatic, type Tickets } from './tickets.ts'

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
  state: ReportState
  summary: string
  /** Open question for a person: a string asks it, `null` clears an open one, and `undefined` keeps the current one. */
  question?: string | null
  /** The person's message whose request raised the question; routes the question to the channel where it was written. */
  askedBy?: string
  /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
  answers?: string
  /** A progress report asking the host for one more assignment; the host grants it only within the rule's extension budget. */
  need_more?: boolean
  /** A ready report whose round found nothing new to do, so a cron loop window stops asking until the next one. */
  no_new_work?: boolean
  /**
   * What the report delivers against the ticket's done list: one entry per frozen item (`mandate.done_when`) or per part of
   * the request the worker claims, each `done` with its evidence, `waived`, or `open` while work is left. A `ready` report
   * that leaves a frozen item out, or marks one `open`, is recorded as `progress`: a pull request ready for review is not
   * the original goal met.
   */
  completion?: Completion[]
  /**
   * The route the worker's Session ran on when it reported, read from the Session by the host. It is recorded on the ticket
   * as `ranOn`, and a ticket that pins its own `model` does not count as ready from another: a requirement that must hold in
   * the real Session is not satisfied by a report saying it does.
   */
  route?: WorkerRoute
}
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.'
const EXTENSION_NOTE = 'The host granted this ticket one more assignment because your last progress report asked for it. Continue from where you stopped, do not repeat finished steps, and report the result again when done.'

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

  /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
  started(ticketId: string, assignmentId: string): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    assignment.state = 'running'; assignment.startedAt ??= this.now()
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
    this.emit('assignment.started', { ticketId, assignmentId })
  }
  /**
   * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
   * longer running. Its worker reads each once its Session takes it into a step (see `read`).
   */
  delivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id)); ticket.updatedAt = this.now()
    runningAssignment(ticket)!.deliveredAt = ticket.updatedAt
    for (const input of ticket.inputs) {
      if (input.kind === 'trigger' && inputIds.includes(input.id)) { input.readAt ??= null; input.deliveredTo = assignmentId }
    }
    delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
  read(ticketId: string, inputIds: string[]): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    for (const input of ticket.inputs) if (input.kind === 'trigger' && inputIds.includes(input.id)) input.readAt ||= this.now()
    this.repo.tickets.save(ticket)
  }
  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    runningAssignment(ticket)!.idleAt = this.now()
    this.repo.tickets.save(ticket)
  }
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.delivery = { error: error.slice(0, 300), at: this.now() }
    this.repo.tickets.save(ticket)
  }
  /**
   * Handles a running assignment interrupted by a host restart: restarts it with a recovery note unless its latest report is
   * `waiting`, `ready`, `blocked`, or `failed` and no input was delivered after that report, in which case it keeps its
   * session and flushes any waiting undelivered inputs.
   */
  interrupted(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    const running = ticket && runningAssignment(ticket)
    if (!ticket || !running) return
    const report = running.report
    const busy = !!running.deliveredAt && !!report && running.deliveredAt >= report.at
    const settled = !!report && ['waiting', 'ready', 'blocked', 'failed'].includes(report.state) && !busy
    if (!settled) this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE)
    else if (ticket.undelivered.length) this.options.executor.deliver(ticket, running)
  }
  /**
   * Records a worker status report on an open ticket's current assignment, updating `attention`, `answers`, held automated
   * inputs, and ending the ticket when `dropped` or when `ready` and not waiting on followed threads (`followsDone`). A
   * `ready` report must also account for the ticket's done list: one that leaves a frozen item (`mandate.done_when`) out, or
   * marks an item `open`, is recorded as `progress` and keeps the ticket open.
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
   * or a question/answer referencing a non-human or unreached trigger.
   */
  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (report.question && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
    if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
    const person = (id: string, channel: boolean) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger?.human && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false)
    }
    if (report.askedBy && !person(report.askedBy, true)) throw new UserError('notAsker')
    if (report.answers && !person(report.answers, false)) throw new UserError('notAnswerable')
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (!assignment) throw new UserError('unknownAssignment')
    // A later report on the Assignment a blocked or failed report ended revives it, since its ticket still waits for it.
    if (reportEnded(assignment)) { assignment.state = 'running'; delete assignment.endedAt; delete assignment.endedReason }
    else if (assignment.state === 'ended') throw new UserError('assignmentEnded')
    const at = this.now()
    // The route the Session really ran on, recorded on the ticket: what the assignment required has to hold in the Session,
    // so the ticket carries the model that did the work rather than the one the report claims.
    if (report.route) ticket.ranOn = { ...report.route, at }
    // A ticket pinned to a route its Session did not take cannot deliver its goal from another model: the report is stored
    // as blocked with both routes, which is a state a person acts on, instead of a ready the required route never produced.
    const offRoute = report.state === 'ready' && routeDiffers(ticket.model, report.route)
      ? `The ticket requires ${routeText(ticket.model!)} but this Session ran on ${routeText(report.route!)}. The host recorded this as blocked, not ready: either switch the Session to the required route and report again, or report blocked naming the route that could not be used.`
      : undefined
    // A ready report whose done list is not covered is progress: the goal is not met because a milestone was.
    const uncovered = !offRoute && report.state === 'ready' && !report.no_new_work ? uncoveredDone(ticket.mandate.done_when, report.completion) : []
    const state: ReportState = offRoute ? 'blocked' : uncovered.length ? 'progress' : report.state
    // The stored summary says why the host read the report as it did, so the relay and the ticket card carry the same reason.
    const summary = offRoute ? `${report.summary}\n\n${offRoute}`
      : uncovered.length ? `${report.summary}\n\nThe host recorded this as progress, not ready: the ticket's done items are not covered (${uncovered.join('; ')}). Report ready only once every frozen item is done or waived with its evidence.` : report.summary
    const previous = ticket.attention
    const ask = (question: string) => ({ id: key('attention', ticketId, question, at), question, ...(report.askedBy ? { triggerId: report.askedBy } : {}) })
    const asked = report.question && report.question !== previous?.question ? ask(report.question) : previous
    const attention = report.question === null || state === 'ready' ? undefined : asked
    if (attention) ticket.attention = attention
    else delete ticket.attention
    // A replaced or cleared attention question withdraws any pending unsent reply for the previous question from the outbox.
    if (previous && previous.id !== attention?.id) this.replies.withdrawAttention(previous.id)
    assignment.report = { state, summary, at, ...(report.no_new_work ? { no_new_work: true as const } : {}),
      ...(report.completion?.length ? { completion: report.completion } : {}) }
    // The ticket carries the ready report a close ends on: a report that leaves work withdraws it, and a host note about an
    // idle turn does not, or a person's thanks arriving after the report would erase the verification a merge ends on.
    if (state === 'ready') ticket.verifiedAt = at
    else if (state === 'progress' || state === 'blocked' || state === 'failed') delete ticket.verifiedAt
    // A close can still rely on an earlier ready report that covered the whole done list: a later blocked or failed report
    // withdraws `verifiedAt` for scheduling, not the evidence a merged PR may end on.
    if (state === 'ready' && !report.no_new_work) ticket.coveredAt = at
    ticket.updatedAt = at
    // A worker that reports progress with need_more asks for another assignment; the Executor tool already checked the rule budget.
    if (state === 'progress' && report.need_more) {
      this.tickets.restart(ticket, assignment, 'extended', EXTENSION_NOTE)
      return this.require(ticketId)
    }
    if (report.answers && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
    if (report.answers) this.takeUp(ticketId, report.answers)
    if (state === 'blocked' || state === 'failed') ticket.undelivered = ticket.undelivered.filter(id => !automatic(ticket.inputs.find(input => input.id === id)))
    // A worker that reported blocked or failed stops there: its Assignment ends, so it holds no worker slot, while the ticket
    // stays open and waits for a person (see `waitsForPerson`), and a new Assignment takes what reaches it after the report.
    if (state === 'blocked' || state === 'failed') this.tickets.endReported(ticket, assignment)
    this.repo.tickets.save(ticket)
    // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
    const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome
    // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
    const outcome = state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : state === 'ready' ? ready : undefined
    if (outcome) this.tickets.end(ticketId, 'executor', outcome, at)
    return this.require(ticketId)
  }
  /** The ticket, while it is open and `assignmentId` runs it. */
  private running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.require(ticketId)
    return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
}
