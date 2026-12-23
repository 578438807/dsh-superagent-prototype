import { execFileSync } from 'node:child_process'

export function commitEvidence(cwd: string, ticket: string) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true })
  git('init', '-q')
  git('add', `outputs/four-questions/${ticket}.json`, 'catalog/tool-search-ledger.json')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'Record evidence')
}
