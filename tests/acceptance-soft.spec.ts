import { expect, it } from 'vitest'
import { reviewSoft } from '../src/app/acceptance.ts'
import type { Reviewer, ReviewerChunk } from '../src/app/acceptance.ts'
import type { Rule } from '../src/policy.ts'

const rule = (soft: string[]): Rule => ({ id: 'r', name: 'reviewed work', enabled: true, instruction: 'i', acceptance: { hard: [], soft } })
const route = { provider: 'p', model: 'm' }
const signal = new AbortController().signal

/** An answer scripted per call: a text, an error, or the raw chunks a stream would emit. */
type Answer = string | Error | ReviewerChunk[]

/** A reviewer that replays `answers` in order (the last one repeats) and records what it was asked. */
function reviewerOf(...answers: Answer[]) {
  const calls: { prompt: string; reasoningEffort?: string; system?: string }[] = []
  const reviewer: Reviewer = {
    async *stream(options) {
      const indexed = Math.min(calls.length, answers.length - 1)
      const answer = answers[indexed]
      calls.push({ prompt: options.messages[0]!.content[0]!.text, reasoningEffort: options.reasoningEffort, system: options.system })
      if (!answer) return
      if (answer instanceof Error) throw answer
      if (typeof answer === 'string') yield { type: 'text-delta', text: answer }
      else yield* answer
    },
  }
  return { calls, reviewer }
}

const text = (...parts: string[]): ReviewerChunk[] => parts.map(part => ({ type: 'text-delta', text: part }))
const failure = (code: string, message: string): ReviewerChunk[] => [
  { type: 'finish', reason: { kind: 'error', failure: { code, message } } },
]
/** A run the model's token limit cut short: the text stops mid-object. */
const cutOff = (): ReviewerChunk => ({ type: 'finish', reason: { kind: 'length' } })

it('skips the soft check when the rule has no soft criteria or no route', async () => {
  const { reviewer } = reviewerOf('{"pass":true}')
  expect(await reviewSoft(reviewer, route, rule([]), 'done', signal)).toBeUndefined()
  expect(await reviewSoft(reviewer, undefined, rule(['clear']), 'done', signal)).toBeUndefined()
})

it('passes when the reviewer answers a JSON object with pass true', async () => {
  const { reviewer } = reviewerOf('{"pass": true, "reasons": []}')
  expect(await reviewSoft(reviewer, route, rule(['clear']), 'done', signal)).toEqual({ passed: true, reasons: [], invalid: [] })
})

it('fails with the reviewer reasons when it rejects the report', async () => {
  const { reviewer } = reviewerOf('{"pass": false, "reasons": ["no evidence"]}')
  expect(await reviewSoft(reviewer, route, rule(['clear']), 'done', signal)).toEqual({ passed: false, reasons: ['no evidence'], invalid: [] })
})

it('finds the verdict inside a fence, prose or a string that contains braces', async () => {
  const fenced = reviewerOf('```json\n{"pass": true}\n```').reviewer
  expect(await reviewSoft(fenced, route, rule(['clear']), 'done', signal)).toMatchObject({ passed: true })
  const braced = reviewerOf('Here it is: {"pass": false, "reasons": ["saw {x} missing"]} — thanks').reviewer
  expect(await reviewSoft(braced, route, rule(['clear']), 'done', signal)).toMatchObject({ passed: false, reasons: ['saw {x} missing'] })
  const fencedAndBraced = reviewerOf('```\n{"note": "{not this one}", "pass": true, "reasons": []}\n```').reviewer
  expect(await reviewSoft(fencedAndBraced, route, rule(['clear']), 'done', signal)).toMatchObject({ passed: true })
})

it('passes the configured reasoning effort through to the reviewer', async () => {
  const { calls, reviewer } = reviewerOf('{"pass": true}')
  await reviewSoft(reviewer, { ...route, reasoningEffort: 'max' }, rule(['clear']), 'done', signal)
  expect(calls[0]!.reasoningEffort).toBe('max')
})

it('re-asks once when the run ended in a failure, and reports the failure when both runs fail', async () => {
  const retried = reviewerOf(failure('RATE_LIMIT', '429 too many requests'), text('{"pass": true}'))
  expect(await reviewSoft(retried.reviewer, route, rule(['clear']), 'done', signal)).toMatchObject({ passed: true })
  expect(retried.calls).toHaveLength(2)

  const broken = reviewerOf(failure('RATE_LIMIT', '429 too many requests'))
  expect(await reviewSoft(broken.reviewer, route, rule(['clear']), 'done', signal)).toMatchObject({
    passed: false,
    reasons: [expect.stringContaining('soft reviewer unavailable: 2 attempts: error: RATE_LIMIT: 429 too many requests')],
  })
  expect(broken.calls).toHaveLength(2)
})

it('keeps every attempt in the failure it reports, transport failure and empty answer alike', async () => {
  const { reviewer } = reviewerOf(failure('RATE_LIMIT', '429 too many requests'), text())
  expect(await reviewSoft(reviewer, route, rule(['clear']), 'done', signal)).toMatchObject({
    passed: false,
    reasons: [expect.stringContaining('soft reviewer unavailable: 2 attempts: error: RATE_LIMIT: 429 too many requests; answered with no text')],
  })
})

it('keeps the verdict a run streamed before it broke, instead of blaming the report', async () => {
  const { calls, reviewer } = reviewerOf([...text('{"pass": true, "reasons": []}'), ...failure('PI_AI_ERROR', 'the turn degenerated')])
  expect(await reviewSoft(reviewer, route, rule(['clear']), 'done', signal)).toEqual({ passed: true, reasons: [], invalid: [] })
  expect(calls).toHaveLength(1)
})

it('re-asks when the token limit cut the answer off, and names the truncation in the failure', async () => {
  const truncated = reviewerOf([...text('{"pass": fal'), cutOff()], '{"pass": true}')
  expect(await reviewSoft(truncated.reviewer, route, rule(['clear']), 'done', signal)).toMatchObject({ passed: true })
  expect(truncated.calls).toHaveLength(2)
  expect(truncated.calls[1]!.prompt).toContain('length')

  const stillCut = reviewerOf([...text('{"pass": fal'), cutOff()])
  expect(await reviewSoft(stillCut.reviewer, route, rule(['clear']), 'done', signal)).toMatchObject({
    passed: false,
    reasons: [expect.stringContaining('soft reviewer unavailable: 2 attempts: length')],
  })
})

it('tells the reviewer what role it answers in, so it answers a verdict instead of a plan', async () => {
  const { calls, reviewer } = reviewerOf('{"pass": true}')
  await reviewSoft(reviewer, route, rule(['clear']), 'done', signal)
  expect(calls[0]!.system).toContain('acceptance grader')
  expect(calls[0]!.system).toContain('exactly one JSON object')
})

it('asks again with the unusable answer named when the reviewer answers without JSON', async () => {
  const { calls, reviewer } = reviewerOf('looks fine to me', '{"pass": false, "reasons": ["no evidence"]}')
  expect(await reviewSoft(reviewer, route, rule(['clear']), 'done', signal)).toMatchObject({ passed: false, reasons: ['no evidence'] })
  expect(calls).toHaveLength(2)
  expect(calls[1]!.prompt).toContain('Your previous answer could not be used')
  expect(calls[1]!.prompt).toContain('looks fine to me')
})

it('fails loudly, with what actually happened, when no usable answer arrives', async () => {
  const silent = reviewerOf(text())
  expect(await reviewSoft(silent.reviewer, route, rule(['clear']), 'done', signal)).toMatchObject({
    passed: false,
    reasons: [expect.stringContaining('soft reviewer answered without JSON: 2 attempts: answered with no text')],
  })
  expect(silent.calls).toHaveLength(2)

  const prose = reviewerOf('looks fine to me')
  expect(await reviewSoft(prose.reviewer, route, rule(['clear']), 'done', signal)).toMatchObject({
    passed: false,
    reasons: [expect.stringContaining('soft reviewer answered without JSON: 2 attempts: answered without a JSON verdict: looks fine to me')],
  })

  const thrown = reviewerOf(new Error('timeout'))
  expect(await reviewSoft(thrown.reviewer, route, rule(['clear']), 'done', signal)).toMatchObject({
    passed: false,
    reasons: [expect.stringContaining('soft reviewer unavailable: 2 attempts: timeout; timeout')],
  })
})

it('does not retry once the caller aborted the report', async () => {
  const aborted = new AbortController()
  aborted.abort()
  const { calls, reviewer } = reviewerOf(failure('ABORTED', 'cancelled'))
  expect(await reviewSoft(reviewer, route, rule(['clear']), 'done', aborted.signal)).toMatchObject({
    passed: false,
    reasons: [expect.stringContaining('soft reviewer unavailable: aborted')],
  })
  expect(calls).toHaveLength(1)
})
