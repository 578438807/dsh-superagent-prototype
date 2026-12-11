/**
 * The four-questions gate's ledger reader. A repository writes its tool-search ledger as a document (`{ rows: [...] }`),
 * while the gate originally accepted only a bare array root, so every real ledger failed with `no valid tool-search
 * ledger` and the worker's own `scripts/four_questions_gate.py check` passed. These cases pin both shapes and the hint a
 * genuinely misplaced record gets.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { checkFourQuestions } from '../src/app/acceptance.ts'

const TICKET = '62f5d0e5edfca15c90f90b74b2fbe0fe'
const QUERY = { where: 'catalog/tools + plugin market', keywords: ['caliber', 'snapshot'], hits: 4, shortlist: ['scripts/four_questions_gate.py'] }
const ROW = { ticket: TICKET, at: '2026-12-11T17:13:19+08:00', problem: 'seed the gate ledger', queries: [QUERY] }
const ARTIFACT = {
  ticket: TICKET, at: '2026-12-11T17:13:19+08:00',
  q1_classic: { name: 'four questions', why_this_name: 'a named problem keeps the artifact honest' },
  q2_standard_fix: { what: 'read the ledger the repository writes', source: 'docs/four-questions-gate-contract.md' },
  q3_existing_tools: { searched: [QUERY], usable: ['scripts/four_questions_gate.py'] },
  q4_self_build: { needed: false },
}

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'four-questions-gate-')); writeArtifact() })
afterEach(() => rmSync(root, { recursive: true, force: true }))

function writeArtifact() {
  mkdirSync(join(root, 'outputs', 'four-questions'), { recursive: true })
  writeFileSync(join(root, 'outputs', 'four-questions', `${TICKET}.json`), JSON.stringify(ARTIFACT, null, 2))
}

function writeLedger(document: unknown) {
  mkdirSync(join(root, 'catalog'), { recursive: true })
  writeFileSync(join(root, 'catalog', 'tool-search-ledger.json'), JSON.stringify(document, null, 2))
}

it('passes the object document a repository writes, whose rows carry the ticket', () => {
  writeLedger({ note: 'the ledger the repository keeps', rows: [ROW], queries: [], notes: [] })
  expect(checkFourQuestions(root, TICKET)).toMatchObject({ passed: true, reasons: [] })
})

it('passes a bare array of rows, so an older ledger still counts', () => {
  writeLedger([ROW])
  expect(checkFourQuestions(root, TICKET).passed).toBe(true)
})

it('names the top-level queries[] when the ticket only left its searches there', () => {
  writeLedger({ note: 'legacy', rows: [], queries: [{ ...QUERY, ticket: TICKET }], notes: [] })
  const verdict = checkFourQuestions(root, TICKET)
  expect(verdict.passed).toBe(false)
  expect(verdict.reasons[0]).toContain('no valid tool-search ledger')
  expect(verdict.reasons[0]).toContain('top-level queries[]')
})

it('names a flat row when the ticket left one query per row instead of a queries[] array', () => {
  writeLedger({ note: 'legacy', rows: [{ ...ROW, queries: undefined, ...QUERY }], queries: [], notes: [] })
  const verdict = checkFourQuestions(root, TICKET)
  expect(verdict.passed).toBe(false)
  expect(verdict.reasons[0]).toContain('flat rows[]')
})

it('rejects a row whose search has no usable hit count, and adds no misplaced-shape hint', () => {
  writeLedger({ rows: [{ ...ROW, queries: [{ ...QUERY, hits: '4' }] }], queries: [], notes: [] })
  const verdict = checkFourQuestions(root, TICKET)
  expect(verdict.passed).toBe(false)
  expect(verdict.reasons[0]).toContain('no valid tool-search ledger')
  expect(verdict.reasons[0]).not.toContain('top-level queries[]')
  expect(verdict.reasons[0]).not.toContain('flat rows[]')
})

it('reports the artifact itself when it is missing, before reading any ledger', () => {
  writeLedger({ rows: [ROW] })
  rmSync(join(root, 'outputs', 'four-questions', `${TICKET}.json`), { force: true })
  expect(checkFourQuestions(root, TICKET).reasons[0]).toContain('missing or invalid')
})
