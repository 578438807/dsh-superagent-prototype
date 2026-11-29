import { describe, expect, it } from 'vitest'
import { routeOf } from '../src/sources/local.ts'

describe('local task worker route', () => {
  it('pins a model without touching other local tasks', () => {
    expect(routeOf('# quiz\nworker-model: magpie/aws-quick/smart/high\n')).toEqual({ provider: 'magpie', model: 'aws-quick/smart', reasoningEffort: 'high' })
    expect(routeOf('# ordinary task\n')).toBeUndefined()
    expect(routeOf('worker-model: magpie//high\n')).toBeUndefined()
  })
})
