import { describe, expect, it } from 'vitest'
import { OutlierTracker } from '../src/sim/outlier'
import type { OutlierConfig } from '../src/sim/types'

function outlier(overrides: Partial<OutlierConfig> = {}): OutlierConfig {
  return {
    consecutive5xxErrors: 1,
    intervalMs: 1000,
    baseEjectionTimeMs: 10000,
    maxEjectionPercent: 100,
    minHealthPercent: 0,
    failurePercentageThreshold: 0,
    ...overrides,
  }
}

describe('OutlierTracker', () => {
  it('ejects a host after the configured consecutive 5xx threshold on a sweep', () => {
    const tracker = new OutlierTracker(['a', 'b'])
    tracker.record('a', 500, 10)
    tracker.record('b', 200, 10)

    expect(tracker.activeIds(500)).toEqual([])
    const events = tracker.sweep(outlier({ consecutive5xxErrors: 1 }), 500)

    expect(events.filter((e) => e.type === 'eject').map((e) => e.endpointId)).toEqual(['a'])
    expect(tracker.isEjected('a', 500)).toBe(true)
    expect(tracker.isEjected('b', 500)).toBe(false)
    expect(tracker.ejectionsTotal).toBe(1)
  })

  it('requires the threshold to be met and resets the counter on success', () => {
    const tracker = new OutlierTracker(['a'])
    const cfg = outlier({ consecutive5xxErrors: 2 })

    tracker.record('a', 500, 0)
    tracker.record('a', 200, 1)
    tracker.record('a', 500, 2)
    expect(tracker.sweep(cfg, 1000)).toHaveLength(0)
    expect(tracker.isEjected('a', 1000)).toBe(false)

    tracker.record('a', 500, 1001)
    const events = tracker.sweep(cfg, 2000)
    expect(events[0]?.type).toBe('eject')
    expect(tracker.isEjected('a', 2000)).toBe(true)
  })

  it('scales the ejection duration by the ejection count', () => {
    const tracker = new OutlierTracker(['a'])
    const cfg = outlier({ consecutive5xxErrors: 1, baseEjectionTimeMs: 10000 })

    tracker.record('a', 500, 0)
    const first = tracker.sweep(cfg, 0)[0]
    expect(first.durationMs).toBe(10000)
    expect(tracker.state('a')?.ejectedUntil).toBe(10000)

    // Expiry is observed on the next sweep without new failures.
    tracker.sweep(cfg, 10000)
    expect(tracker.isEjected('a', 10000)).toBe(false)

    tracker.record('a', 500, 10001)
    const second = tracker.sweep(cfg, 20000)[0]
    expect(second.type).toBe('eject')
    expect(second.ejectionCount).toBe(2)
    expect(second.durationMs).toBe(20000)
    expect(tracker.state('a')?.ejectedUntil).toBe(40000)
  })

  it('cannot eject a single host when maxEjectionPercent rounds down to zero', () => {
    const tracker = new OutlierTracker(['only'])
    const cfg = outlier({ consecutive5xxErrors: 1, maxEjectionPercent: 10 })

    tracker.record('only', 500, 0)
    const events = tracker.sweep(cfg, 1000)

    expect(events.map((e) => e.type)).toEqual(['overflow'])
    expect(tracker.isEjected('only', 1000)).toBe(false)
    expect(tracker.ejectionsOverflow).toBe(1)
  })

  it('clamps ejections to floor(total * percent / 100)', () => {
    const tracker = new OutlierTracker(['a', 'b', 'c'])
    const cfg = outlier({ consecutive5xxErrors: 1, maxEjectionPercent: 67 })

    for (const id of ['a', 'b', 'c']) tracker.record(id, 500, 0)
    const events = tracker.sweep(cfg, 1000)

    expect(events.filter((e) => e.type === 'eject')).toHaveLength(2)
    expect(events.filter((e) => e.type === 'overflow')).toHaveLength(1)
    expect(tracker.activeIds(1000)).toHaveLength(2)
  })

  it('re-enters panic mode only when minHealthPercent is non-zero', () => {
    const tracker = new OutlierTracker(['a', 'b', 'c'])
    const cfg = outlier({ consecutive5xxErrors: 1 })
    for (const id of ['a', 'b', 'c']) tracker.record(id, 500, 0)
    tracker.sweep(cfg, 1000)
    expect(tracker.activeIds(1000)).toHaveLength(3)

    const closed = tracker.pool(outlier({ minHealthPercent: 0 }), 1000)
    expect(closed.panic).toBe(false)
    expect(closed.ids).toEqual([])

    const open = tracker.pool(outlier({ minHealthPercent: 50 }), 1000)
    expect(open.panic).toBe(true)
    expect(open.ids).toEqual(['a', 'b', 'c'])
  })

  it('returns ejected hosts to the pool when the ejection expires', () => {
    const tracker = new OutlierTracker(['a'])
    const cfg = outlier({ consecutive5xxErrors: 1, baseEjectionTimeMs: 5000 })
    tracker.record('a', 500, 0)
    tracker.sweep(cfg, 0)

    expect(tracker.pool(cfg, 4999).ids).toEqual([])
    expect(tracker.pool(cfg, 5000).ids).toEqual(['a'])
    expect(tracker.isEjected('a', 5000)).toBe(false)
  })

  it('reports recovery on the next sweep after a lazy expiry check', () => {
    const tracker = new OutlierTracker(['a'])
    const cfg = outlier({ consecutive5xxErrors: 1, baseEjectionTimeMs: 1000 })
    tracker.record('a', 500, 0)
    tracker.sweep(cfg, 0)

    // A load-balancing decision observes the expiry before the next sweep.
    expect(tracker.pool(cfg, 1000).ids).toEqual(['a'])
    const events = tracker.sweep(cfg, 1100)
    expect(events).toEqual([{ type: 'uneject', endpointId: 'a' }])
  })
})
