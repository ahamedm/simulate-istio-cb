import type { OutlierConfig } from './types'

export interface OutlierEndpointState {
  id: string
  ejectedUntil: number | null
  ejectionCount: number
  consecutiveErrors: number
  intervalTotal: number
  intervalErrors: number
  lastStatus: number | null
  lastStatusAt: number
  /** Recovery was observed outside a sweep; the next sweep should log it. */
  pendingUneject: boolean
}

export type OutlierEventType = 'eject' | 'uneject' | 'overflow'

export interface OutlierEvent {
  type: OutlierEventType
  endpointId: string
  durationMs?: number
  until?: number
  ejectionCount?: number
}

export interface PoolSelection {
  ids: string[]
  panic: boolean
  healthy: number
  total: number
}

/**
 * Envoy-style outlier detection for one upstream cluster.
 *
 * Ejection happens on an analysis sweep (`interval`). Duration is
 * `baseEjectionTime * ejectionCount`, capped by `maxEjectionPercent`.
 *
 * Istio maps `minHealthPercent` onto Envoy's `healthy_panic_threshold` (0 means
 * panic mode is disabled). When the healthy share drops below that value Envoy
 * ignores the ejections and load balances across every host again.
 */
export class OutlierTracker {
  private readonly ids: string[]
  private readonly states = new Map<string, OutlierEndpointState>()

  ejectionsTotal = 0
  ejectionsOverflow = 0

  constructor(ids: string[]) {
    this.ids = [...ids]
    for (const id of ids) {
      this.states.set(id, {
        id,
        ejectedUntil: null,
        ejectionCount: 0,
        consecutiveErrors: 0,
        intervalTotal: 0,
        intervalErrors: 0,
        lastStatus: null,
        lastStatusAt: 0,
        pendingUneject: false,
      })
    }
  }

  get endpointIds(): string[] {
    return [...this.ids]
  }

  state(id: string): OutlierEndpointState | undefined {
    return this.states.get(id)
  }

  allStates(): OutlierEndpointState[] {
    return this.ids.map((id) => this.states.get(id)!)
  }

  record(id: string, status: number, now: number): void {
    const st = this.states.get(id)
    if (!st) return
    st.lastStatus = status
    st.lastStatusAt = now
    st.intervalTotal++
    if (status >= 500) {
      st.consecutiveErrors++
      st.intervalErrors++
    } else {
      st.consecutiveErrors = 0
    }
  }

  isEjected(id: string, now: number): boolean {
    const st = this.states.get(id)
    if (!st || st.ejectedUntil === null) return false
    if (now >= st.ejectedUntil) {
      st.ejectedUntil = null
      st.consecutiveErrors = 0
      st.pendingUneject = true
      return false
    }
    return true
  }

  activeIds(now: number): string[] {
    return this.ids.filter((id) => this.isEjected(id, now))
  }

  sweep(cfg: OutlierConfig, now: number): OutlierEvent[] {
    const events: OutlierEvent[] = []

    for (const id of this.ids) {
      const st = this.states.get(id)!
      if (st.pendingUneject) {
        st.pendingUneject = false
        events.push({ type: 'uneject', endpointId: id })
      }
      if (st.ejectedUntil !== null && now >= st.ejectedUntil) {
        st.ejectedUntil = null
        st.consecutiveErrors = 0
        events.push({ type: 'uneject', endpointId: id })
      }
    }

    const active = this.activeIds(now).length
    const pct = Math.max(0, Math.min(100, cfg.maxEjectionPercent))
    const maxEjectable = Math.floor((this.ids.length * pct) / 100)
    let ejectedThisSweep = 0

    for (const id of this.ids) {
      const st = this.states.get(id)!
      if (st.ejectedUntil !== null) continue

      const consecutiveHit =
        cfg.consecutive5xxErrors > 0 &&
        st.consecutiveErrors >= cfg.consecutive5xxErrors
      const percentageHit =
        cfg.failurePercentageThreshold > 0 &&
        st.intervalTotal >= 5 &&
        (st.intervalErrors / st.intervalTotal) * 100 >= cfg.failurePercentageThreshold

      if (!consecutiveHit && !percentageHit) continue

      if (active + ejectedThisSweep < maxEjectable) {
        st.ejectionCount++
        const durationMs = cfg.baseEjectionTimeMs * st.ejectionCount
        st.ejectedUntil = now + durationMs
        st.consecutiveErrors = 0
        st.pendingUneject = false
        this.ejectionsTotal++
        ejectedThisSweep++
        events.push({
          type: 'eject',
          endpointId: id,
          durationMs,
          until: st.ejectedUntil,
          ejectionCount: st.ejectionCount,
        })
      } else {
        this.ejectionsOverflow++
        events.push({ type: 'overflow', endpointId: id })
      }
    }

    for (const id of this.ids) {
      const st = this.states.get(id)!
      st.intervalTotal = 0
      st.intervalErrors = 0
    }

    return events
  }

  pool(cfg: OutlierConfig, now: number): PoolSelection {
    const ejected = new Set(this.activeIds(now))
    const healthyIds = this.ids.filter((id) => !ejected.has(id))
    const total = this.ids.length
    const panic =
      cfg.minHealthPercent > 0 &&
      total > 0 &&
      (healthyIds.length / total) * 100 < cfg.minHealthPercent
    return {
      ids: panic ? [...this.ids] : healthyIds,
      panic,
      healthy: healthyIds.length,
      total,
    }
  }
}
