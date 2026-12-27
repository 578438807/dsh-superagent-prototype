/** A ticket's model pin is verified at launch, before the assignment prompt runs a single model call. */
import { afterEach, expect, it } from 'vitest'
import { latestAssignment } from '../src/core/index.ts'
import { deferred, waitUntil } from './fixtures/async.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const PREPARE_SHELL = process.platform === 'win32' ? 'cmd.exe' : 'sh'
const PIN = { provider: 'magpie-responses', model: 'codex/gpt-6.3-astra', reasoningEffort: 'max' }
const DEFAULT_ROUTE = { provider: 'magpie', model: 'group/dsh-default', reasoningEffort: 'high' }

async function holdLaunchInPrepare() {
  h = await startRuntime()
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'git worktree add' } })
  const prepare = deferred()
  h.hooks.prepare = prepare.promise
  const trigger = feishu('1', '@bot 修回归')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: 'fix-pin', acknowledgement: '收到。', done_when: ['修复问题'] })
  await waitUntil(() => h!.subprocess.spawn.mock.calls.some(([spec]) => spec.argv[0] === PREPARE_SHELL))
  return prepare
}

it('applies a model pinned while prepareDirectory is still running when the launch resumes', async () => {
  const prepare = await holdLaunchInPrepare()
  const [accepted] = h!.runtime.store.tickets.list()
  const pinned = await h!.runTool(h!.runtime.masterId, 'orchestrator_ticket_model', { ticket_id: accepted!.id, model: PIN }) as Record<string, unknown>
  expect(pinned.session_moved).toBe(false)
  prepare.resolve()
  await h!.runtime.idle()
  const ticket = h!.runtime.store.tickets.get(accepted!.id)!
  expect(latestAssignment(ticket)).toMatchObject({ state: 'running' })
  const agent = h!.agents.get(`worker-${ticket.id}`)!
  expect((agent as unknown as { model: { current: () => unknown } }).model.current()).toMatchObject(PIN)
})

it('fails the launch at dispatch time before any assignment prompt when the Session cannot take the pinned route', async () => {
  h = await startRuntime()
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'git worktree add' } })
  const prepare = deferred()
  h.hooks.prepare = prepare.promise
  const create = h.controller.create.getMockImplementation()!
  h.controller.create.mockImplementationOnce(async args => {
    await create(args)
    const agent = h!.agents.get(args.sessionId)!
    ;(agent as unknown as { model: unknown }).model = { current: () => DEFAULT_ROUTE, select: () => {} }
  })
  const trigger = feishu('1', '@bot 修回归')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: 'fix-pin', acknowledgement: '收到。', done_when: ['修复问题'] })
  await waitUntil(() => h!.subprocess.spawn.mock.calls.some(([spec]) => spec.argv[0] === PREPARE_SHELL))
  const [accepted] = h!.runtime.store.tickets.list()
  await h!.runTool(h!.runtime.masterId, 'orchestrator_ticket_model', { ticket_id: accepted!.id, model: PIN })
  prepare.resolve()
  await h!.runtime.idle()
  const ticket = h!.runtime.store.tickets.get(accepted!.id)!
  const assignment = latestAssignment(ticket)!
  expect(assignment.state).not.toBe('pending')
  expect(assignment.startedAt).toBeUndefined()
  expect(assignment.report?.state).toBe('failed')
  expect(assignment.report?.summary).toContain('gpt-6.3-astra')
  expect(assignment.report?.summary).toContain('group/dsh-default')
  const prompts = h!.deliveries.mock.calls.filter(([call]) => call.sessionId === `worker-${ticket.id}` && call.text.includes(ticket.id))
  expect(prompts).toHaveLength(0)
})
