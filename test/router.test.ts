import { describe, expect, it } from 'vitest'
import { resolveRoute } from '../src/sim/router'
import type { HttpRouteConfig } from '../src/sim/types'

const route = (overrides: Partial<HttpRouteConfig> = {}): HttpRouteConfig => ({
  enabled: true,
  catchAll: false,
  rules: [{ pathPrefix: '/get', backendHost: 'httpbin.org' }],
  ...overrides,
})

describe('resolveRoute', () => {
  it('uses the default self-route when no HTTPRoute is attached', () => {
    const decision = resolveRoute(route({ enabled: false }), '/anything', 'httpbin.org')
    expect(decision).toMatchObject({
      matched: true,
      ruleIndex: null,
      backendHost: 'httpbin.org',
    })
  })

  it('matches by path prefix in rule order', () => {
    const decision = resolveRoute(
      route({
        rules: [
          { pathPrefix: '/get', backendHost: 'httpbin.org' },
          { pathPrefix: '/', backendHost: 'other.example.com' },
        ],
      }),
      '/get/status/200',
      'httpbin.org',
    )
    expect(decision.matched).toBe(true)
    expect(decision.ruleIndex).toBe(0)
    expect(decision.backendHost).toBe('httpbin.org')
  })

  it('rejects unmatched paths when there is no catch-all', () => {
    const decision = resolveRoute(route(), '/other', 'httpbin.org')
    expect(decision.matched).toBe(false)
    expect(decision.backendHost).toBeNull()
  })

  it('sends unmatched paths to the backend when a catch-all exists', () => {
    const decision = resolveRoute(route({ catchAll: true }), '/other', 'httpbin.org')
    expect(decision.matched).toBe(true)
    expect(decision.ruleIndex).toBe(1)
    expect(decision.backendHost).toBe('httpbin.org')
  })
})
