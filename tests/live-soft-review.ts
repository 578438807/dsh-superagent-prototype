/**
 * Runs the soft reviewer against the deployment's real model route, on a real report. This is the check to reach for
 * when a ticket keeps failing acceptance with "soft reviewer unavailable": it uses the shipped `reviewSoft` and the
 * same gateway the host uses, so its failure text is the failure the ticket would have got.
 *
 *   MAGPIE_GATEWAY_KEY=… node tests/live-soft-review.ts <report-file> <criteria.json> [log-file]
 *
 * `<criteria.json>` is the rule's `acceptance.soft` array, as the settings API returns it. Everything the model sends
 * and answers is appended to the log file, so a bad run can be read instead of guessed at. Exit code 0 means the
 * reviewer produced a verdict; 1 means it did not (the verdict or the transport failure is printed either way).
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { reviewSoft, type ReviewRoute, type Reviewer, type ReviewerChunk } from '../src/app/acceptance.ts'

/** Writes the raw exchange to `path`, or nothing when no path is given. */
function loggerOf(path: string | undefined): (line: string) => void {
  if (!path) return () => {}
  writeFileSync(path, '')
  return line => appendFileSync(path, `${line}\n`)
}

/** The llm service as the host drives it: an OpenAI-style stream over the local gateway. */
function gatewayReviewer(gateway: string, key: string, maxTokens: number, log: (line: string) => void): Reviewer {
  return {
    async *stream(options): AsyncIterable<ReviewerChunk> {
      const body = {
        model: options.model,
        stream: true,
        max_tokens: maxTokens,
        ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
        messages: [
          ...(options.system ? [{ role: 'system', content: options.system }] : []),
          ...options.messages.map(message => ({
            role: message.role,
            content: message.content.map(part => part.text).join(''),
          })),
        ],
      }
      log(
        `# POST ${gateway}/v1/chat/completions ${JSON.stringify({
          ...body,
          messages: body.messages.map(message => ({ role: message.role, chars: String(message.content).length })),
        })}`,
      )
      const response = await fetch(`${gateway}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (!response.ok || !response.body) {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: `HTTP_${response.status}`, message: (await response.text()).slice(0, 400) } },
        }
        return
      }
      let ending = 'stop'
      let pending = ''
      for await (const bytes of response.body) {
        pending += new TextDecoder().decode(bytes, { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          log(line)
          if (!line.startsWith('data: ')) continue
          const payload = line.slice(6).trim()
          if (!payload || payload === '[DONE]') continue
          const event = JSON.parse(payload) as { choices?: { delta?: { content?: string }; finish_reason?: string }[] }
          for (const choice of event.choices ?? []) {
            if (choice.delta?.content) yield { type: 'text-delta', text: choice.delta.content }
            if (choice.finish_reason) ending = choice.finish_reason === 'length' ? 'length' : 'stop'
          }
        }
      }
      yield { type: 'finish', reason: { kind: ending } }
    },
  }
}

/** Reviews `reportFile` with `criteria` and prints the verdict; returns whether the reviewer produced one. */
async function main(argv: string[]): Promise<number> {
  const [reportFile, criteriaFile, logFile] = argv
  if (!reportFile || !criteriaFile) {
    console.error('usage: MAGPIE_GATEWAY_KEY=… node tests/live-soft-review.ts <report-file> <criteria.json> [log-file]')
    return 2
  }
  const key = process.env.MAGPIE_GATEWAY_KEY ?? ''
  if (!key) {
    console.error('MAGPIE_GATEWAY_KEY is not set')
    return 2
  }
  const criteria = JSON.parse(readFileSync(criteriaFile, 'utf8')) as string[]
  const route: ReviewRoute = {
    provider: 'magpie',
    model: process.env.SOFT_REVIEW_LIVE_MODEL ?? 'raccoon/sn-kimi-k3-1-pro',
    reasoningEffort: process.env.SOFT_REVIEW_LIVE_EFFORT ?? 'max',
  }
  const log = loggerOf(logFile)
  const reviewer = gatewayReviewer(
    process.env.MAGPIE_GATEWAY ?? 'http://127.0.0.1:3425',
    key,
    Number(process.env.SOFT_REVIEW_LIVE_MAX_TOKENS ?? 8000),
    log,
  )
  const rule = { id: 'live', name: 'Live check', acceptance: { soft: criteria } } as unknown as Parameters<typeof reviewSoft>[2]
  const started = Date.now()
  const abort = new AbortController()
  const deadline = setTimeout(() => abort.abort(), 300_000)
  const verdict = await reviewSoft(reviewer, route, rule, readFileSync(reportFile, 'utf8'), abort.signal).finally(() => clearTimeout(deadline))
  const seconds = ((Date.now() - started) / 1000).toFixed(1)

  log(`# verdict ${JSON.stringify(verdict)}`)
  const reasons = (verdict?.reasons ?? []).join(' | ')
  console.log(`${route.provider}/${route.model} @${route.reasoningEffort} in ${seconds}s`)
  console.log(`verdict: passed=${verdict?.passed} reasons=${reasons}`)
  const unusable = /soft reviewer (unavailable|answered without JSON)/.test(reasons)
  if (unusable || !verdict) {
    console.error('FAIL: the reviewer produced no verdict')
    return 1
  }
  return 0
}

process.exitCode = await main(process.argv.slice(2))
