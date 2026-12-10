import { describe, expect, it } from 'vitest'
import { SimEngine } from '../src/sim/engine'
import { presetById } from '../src/sim/presets'
import { cloneConfig } from '../src/sim/types'
import type { ScenarioConfig } from '../src/sim/types'

function engineFor(id: string): SimEngine {
  return new SimEngine(cloneConfig(presetById(id)))
}

function withConfig(id: string, mutate: (cfg: ScenarioConfig) => void): SimEngine {
  const cfg = cloneConfig(presetById(id))
  mutate(cfg)
  return new SimEngine(cfg)
}

describe('SimEngine: docs reproduction', () => {
  it('admits one request, queues one, and overflows the third', () => {
    const engine = engineFor('docs')
    engine.runFor(60)

    expect(engine.outcomes.ok).toBe(0)
    expect(engine.outcomes.overflow).toBe(1)
    expect(engine.stats.cluster.rqActive).toBe(1)
    expect(engine.stats.cluster.pendingActive).toBe(1)
    expect(engine.stats.cluster.cxActive).toBe(1)
    expect(engine.stats.cluster.pendingOverflow).toBe(1)
  })

  it('keeps serving traffic, so overflow is a share of requests rather than a total failure', () => {
    const engine = engineFor('docs')
    engine.runFor(3000)

    expect(engine.completed).toBeGreaterThan(10)
    expect(engine.outcomes.ok).toBeGreaterThan(0)
    expect(engine.outcomes.overflow).toBeGreaterThan(0)
    expect(engine.outcomes.overflow / engine.completed).toBeLessThan(1)
  })

  it('multiplexes over one connection for HTTP/2 without cx_overflow', () => {
    const engine = withConfig('docs', (cfg) => {
      cfg.serviceEntry.protocol = 'HTTP2'
      cfg.destinationRule.connectionPool.http2MaxRequests = 1
    })
    engine.runFor(60)

    expect(engine.outcomes.overflow).toBe(1)
    expect(engine.stats.cluster.cxTotal).toBe(1)
    expect(engine.stats.cluster.cxOverflow).toBe(0)
  })
})

describe('SimEngine: no waypoint', () => {
  it('bypasses the DestinationRule entirely', () => {
    const engine = engineFor('bypass')
    engine.runFor(800)

    expect(engine.outcomes.overflow).toBe(0)
    expect(engine.outcomes.noHealthy).toBe(0)
    expect(engine.stats.bypass.total).toBeGreaterThan(0)
    expect(engine.stats.bypass.error).toBeGreaterThan(0)
    expect(engine.stats.cluster.cxOverflow).toBe(0)
  })

  it('is also inert when the waypoint does not handle service traffic', () => {
    const engine = withConfig('docs', (cfg) => {
      cfg.waypointFor = 'workload'
    })
    engine.runFor(800)

    expect(engine.outcomes.overflow).toBe(0)
    expect(engine.stats.bypass.total).toBeGreaterThan(0)
  })
})

describe('SimEngine: HTTPRoute', () => {
  it('rejects unmatched paths before the breaker and lets the rest through', () => {
    const engine = engineFor('httproute')
    engine.runFor(2000)

    expect(engine.outcomes.routeReject).toBeGreaterThan(0)
    expect(engine.outcomes.ok).toBeGreaterThan(0)
    expect(engine.outcomes.overflow).toBe(0)
    expect(engine.statuses['404']).toBe(engine.outcomes.routeReject)
  })

  it('routes unmatched paths to the backend when a catch-all is enabled', () => {
    const engine = withConfig('httproute', (cfg) => {
      cfg.httpRoute.catchAll = true
    })
    engine.runFor(1200)

    expect(engine.outcomes.routeReject).toBe(0)
    expect(engine.outcomes.ok).toBeGreaterThan(0)
  })
})

describe('SimEngine: outlier detection', () => {
  it('ejects a failing host and keeps serving from the healthy ones', () => {
    const engine = engineFor('outlier')
    engine.runFor(5000)

    expect(engine.stats.cluster.ejectionsTotal).toBeGreaterThan(0)
    expect(engine.stats.cluster.healthy).toBeLessThan(3)
    expect(engine.statuses['200']).toBeGreaterThan(0)
  })

  it('returns 503 UH when every host is ejected and panic is disabled', () => {
    const engine = withConfig('single', (cfg) => {
      cfg.destinationRule.outlier.maxEjectionPercent = 100
      cfg.destinationRule.outlier.intervalMs = 100
      cfg.destinationRule.outlier.baseEjectionTimeMs = 30000
    })
    engine.runFor(1500)

    expect(engine.stats.cluster.ejectionsActive).toBe(1)
    expect(engine.outcomes.noHealthy).toBeGreaterThan(0)
    expect(engine.statuses['503']).toBeGreaterThan(0)
  })

  it('fails open when the healthy share drops below minHealthPercent', () => {
    const engine = engineFor('panic')
    engine.runFor(4000)

    expect(engine.stats.cluster.panic).toBe(true)
    expect(engine.outcomes.noHealthy).toBe(0)
    expect(engine.stats.cluster.ejectionsActive).toBe(2)
  })

  it('caps ejections with maxEjectionPercent and records the overflow', () => {
    const engine = withConfig('outlier', (cfg) => {
      cfg.destinationRule.outlier.maxEjectionPercent = 33
    })
    engine.runFor(3000)

    expect(engine.stats.cluster.ejectionsActive).toBeLessThanOrEqual(1)
    expect(engine.stats.cluster.ejectionsOverflow).toBeGreaterThan(0)
  })
})

describe('SimEngine: configuration', () => {
  it('restarts on structural changes but not on policy-only changes', () => {
    const engine = engineFor('docs')
    engine.runFor(500)
    const before = engine.completed
    expect(before).toBeGreaterThan(0)
    const version = engine.structuralVersion

    const policyOnly = cloneConfig(engine.cfg)
    policyOnly.destinationRule.connectionPool.maxConnections = 4
    engine.setConfig(policyOnly)
    expect(engine.structuralVersion).toBe(version)
    expect(engine.completed).toBe(before)

    const structural = cloneConfig(engine.cfg)
    structural.serviceEntry.endpoints.push({
      id: 'ep-9',
      address: '203.0.113.99',
      fault: 'ok',
    })
    engine.setConfig(structural)
    expect(engine.structuralVersion).toBe(version + 1)
    expect(engine.completed).toBe(0)
  })
})
