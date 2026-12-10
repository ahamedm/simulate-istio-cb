import { ConnectionPoolBreaker } from './breaker'
import { OutlierTracker } from './outlier'
import { resolveRoute } from './router'
import { Rng } from './rng'
import { cloneConfig, emptyOutcomes } from './types'
import type {
  EndpointConfig,
  EndpointView,
  EngineStats,
  LogEntry,
  LogLevel,
  OutcomeKind,
  ScenarioConfig,
  SimRequest,
} from './types'

const CLIENT_LEG_MS = 2
const ZTUNNEL_LEG_MS = 3
const WAYPOINT_LEG_MS = 2
const TRAVEL_MS = 6
const DONE_LINGER_MS = 900

function fmtDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`
  return `${Math.round(ms)}ms`
}

/**
 * Discrete-time model of the ambient datapath:
 *
 *   client -> ztunnel (L4, HBONE) -> waypoint (L7) -> ServiceEntry endpoint
 *
 * Circuit breaking only exists at the waypoint. When there is no waypoint for
 * the destination, ztunnel forwards L4 traffic and the DestinationRule is never
 * consulted.
 */
export class SimEngine {
  cfg: ScenarioConfig
  now = 0
  requests: SimRequest[] = []
  logs: LogEntry[] = []
  spawned = 0
  completed = 0
  outcomes = emptyOutcomes()
  statuses: Record<string, number> = {}
  bypass = { total: 0, ok: 0, error: 0 }
  stats: EngineStats
  structuralVersion = 0
  running = false

  private byId = new Map<number, SimRequest>()
  private rng: Rng
  private slots: boolean[] = []
  private breakers: ConnectionPoolBreaker[] = []
  private outlier: OutlierTracker
  private endpointMap = new Map<string, EndpointConfig>()
  private rr = 0
  private nextId = 1
  private spawnAccumulator = 0
  private nextSweepAt = 0
  private logSeq = 1
  private cfgSig: string
  private bypassNoticeLogged = false

  constructor(cfg: ScenarioConfig) {
    this.cfg = cloneConfig(cfg)
    this.cfgSig = this.signature(this.cfg)
    this.rng = new Rng(this.cfg.seed)
    this.outlier = new OutlierTracker(this.cfg.serviceEntry.endpoints.map((e) => e.id))
    this.stats = this.emptyStats()
    this.reset()
  }

  private emptyStats(): EngineStats {
    const total = this.cfg.serviceEntry.endpoints.length
    return {
      now: 0,
      spawned: 0,
      completed: 0,
      inFlight: 0,
      outcomes: emptyOutcomes(),
      statuses: {},
      cluster: {
        cxActive: 0,
        cxTotal: 0,
        cxOverflow: 0,
        rqActive: 0,
        rqTotal: 0,
        pendingActive: 0,
        pendingTotal: 0,
        pendingOverflow: 0,
        ejectionsActive: 0,
        ejectionsTotal: 0,
        ejectionsOverflow: 0,
        healthy: total,
        total,
        panic: false,
        limits: {
          maxConnections: this.cfg.destinationRule.connectionPool.maxConnections,
          pendingLimit: this.cfg.destinationRule.connectionPool.http1MaxPendingRequests,
          http2MaxRequests: this.cfg.destinationRule.connectionPool.http2MaxRequests,
          workers: Math.max(1, this.cfg.workers),
        },
      },
      bypass: { total: 0, ok: 0, error: 0 },
      running: false,
    }
  }

  private signature(cfg: ScenarioConfig): string {
    return JSON.stringify({
      waypoint: cfg.waypoint,
      waypointFor: cfg.waypointFor,
      host: cfg.serviceEntry.host,
      port: cfg.serviceEntry.port,
      protocol: cfg.serviceEntry.protocol,
      resolution: cfg.serviceEntry.resolution,
      endpoints: cfg.serviceEntry.endpoints.map((e) => `${e.id}:${e.address}`),
      workers: cfg.workers,
    })
  }

  reset(): void {
    this.now = 0
    this.requests = []
    this.byId.clear()
    this.logs = []
    this.logSeq = 1
    this.spawned = 0
    this.completed = 0
    this.outcomes = emptyOutcomes()
    this.statuses = {}
    this.bypass = { total: 0, ok: 0, error: 0 }
    this.bypassNoticeLogged = false
    this.rr = 0
    this.nextId = 1
    this.spawnAccumulator = 0
    this.rng = new Rng(this.cfg.seed)
    this.endpointMap = new Map(this.cfg.serviceEntry.endpoints.map((e) => [e.id, e]))
    this.outlier = new OutlierTracker(this.cfg.serviceEntry.endpoints.map((e) => e.id))
    this.breakers = Array.from(
      { length: Math.max(1, this.cfg.workers) },
      (_, i) =>
        new ConnectionPoolBreaker(
          i,
          this.cfg.destinationRule.connectionPool,
          this.upstreamProtocol(),
        ),
    )
    this.slots = Array.from(
      { length: Math.max(1, this.cfg.traffic.concurrency) },
      () => false,
    )
    this.nextSweepAt = Math.max(1, this.cfg.destinationRule.outlier.intervalMs)
    this.structuralVersion++
    this.stats = this.computeStats()
  }

  /**
   * Applies a new configuration. Structural changes (waypoint, routes,
   * endpoints, worker count) restart the run; numeric policy changes apply
   * live so sliders do not wipe the current experiment.
   */
  setConfig(next: ScenarioConfig): void {
    const sig = this.signature(next)
    const structural = sig !== this.cfgSig
    this.cfg = cloneConfig(next)
    this.cfgSig = sig

    if (structural) {
      this.reset()
      return
    }

    for (const breaker of this.breakers) {
      breaker.updateConfig(
        this.cfg.destinationRule.connectionPool,
        this.upstreamProtocol(),
      )
    }
    const want = Math.max(1, this.cfg.traffic.concurrency)
    if (this.slots.length < want) {
      while (this.slots.length < want) this.slots.push(false)
    } else if (this.slots.length > want) {
      this.slots.length = want
    }
    this.endpointMap = new Map(this.cfg.serviceEntry.endpoints.map((e) => [e.id, e]))
    if (this.nextSweepAt < this.now) {
      this.nextSweepAt = this.now + Math.max(1, this.cfg.destinationRule.outlier.intervalMs)
    }
    this.stats = this.computeStats()
  }

  tick(dtMs: number): void {
    if (dtMs <= 0) return
    const dt = Math.min(dtMs, 100)
    this.now += dt
    this.spawn(dt)
    this.advance()
    this.sweep()
    this.cleanup()
    this.stats = this.computeStats()
  }

  /** Convenience for tests and headless runs. */
  runFor(ms: number, step = 10): void {
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      this.tick(step)
    }
  }

  endpointViews(): EndpointView[] {
    return this.cfg.serviceEntry.endpoints.map((ep) => {
      const st = this.outlier.state(ep.id)!
      const ejected = this.outlier.isEjected(ep.id, this.now)
      const until = st.ejectedUntil
      return {
        id: ep.id,
        address: ep.address,
        fault: ep.fault,
        ejected,
        ejectionRemainingMs:
          ejected && until !== null ? Math.max(0, until - this.now) : 0,
        ejectionCount: st.ejectionCount,
        consecutiveErrors: st.consecutiveErrors,
        lastStatus: st.lastStatus,
        lastStatusAt: st.lastStatusAt,
      }
    })
  }

  private spawn(dt: number): void {
    const total = this.cfg.traffic.totalRequests
    let budget = Number.POSITIVE_INFINITY
    if (this.cfg.traffic.rps > 0) {
      this.spawnAccumulator += (this.cfg.traffic.rps * dt) / 1000
      budget = Math.floor(this.spawnAccumulator)
      this.spawnAccumulator -= budget
    }
    if (budget <= 0) return

    for (let slot = 0; slot < this.slots.length; slot++) {
      if (budget <= 0) break
      if (this.slots[slot]) continue
      if (total > 0 && this.spawned >= total) break
      this.spawnOne(slot)
      budget--
    }
  }

  private spawnOne(slot: number): void {
    const req: SimRequest = {
      id: this.nextId++,
      slot,
      worker: this.spawned % this.breakers.length,
      path: this.pickPath(),
      stage: 'client',
      stageStart: this.now,
      stageEnd: this.now + CLIENT_LEG_MS,
      upstreamStart: 0,
      upstreamTravel: 0,
      completeAt: 0,
      viaWaypoint: false,
      endpointId: null,
      outcome: null,
      status: 0,
      flags: '',
      doneAt: 0,
      routeLabel: '',
    }
    this.requests.push(req)
    this.byId.set(req.id, req)
    this.slots[slot] = true
    this.spawned++
  }

  private pickPath(): string {
    const paths = this.cfg.traffic.paths.filter((p) => p.weight > 0)
    if (paths.length === 0) return '/get'
    const total = paths.reduce((sum, p) => sum + p.weight, 0)
    let r = this.rng.next() * total
    for (const p of paths) {
      r -= p.weight
      if (r < 0) return p.path
    }
    return paths[paths.length - 1].path
  }

  private advance(): void {
    for (const req of this.requests.slice()) {
      if (req.stage === 'done') continue
      if (req.stage === 'client' && this.now >= req.stageEnd) {
        req.stage = 'ztunnel'
        req.stageStart = this.now
        req.stageEnd = this.now + ZTUNNEL_LEG_MS
      } else if (req.stage === 'ztunnel' && this.now >= req.stageEnd) {
        this.enterDestination(req)
      } else if (req.stage === 'waypoint' && this.now >= req.stageEnd) {
        this.evaluateAtWaypoint(req)
      } else if (req.stage === 'upstream' && this.now >= req.completeAt) {
        this.finishUpstream(req)
      }
    }
  }

  private enterDestination(req: SimRequest): void {
    const handlesService =
      this.cfg.waypoint &&
      (this.cfg.waypointFor === 'service' || this.cfg.waypointFor === 'all')
    req.viaWaypoint = handlesService

    if (!handlesService) {
      const ep = this.endpointMap.get(this.pickRoundRobin(this.endpointIds()))
      if (!ep) {
        this.complete(req, 'upstreamError', 503, 'UF', 'no endpoint available')
        return
      }
      req.endpointId = ep.id
      req.routeLabel = 'ztunnel direct (L4)'
      req.stage = 'upstream'
      req.upstreamStart = this.now
      const latency = this.latencyFor(ep)
      req.upstreamTravel = Math.min(TRAVEL_MS + 140, Math.max(40, latency * 0.5))
      req.completeAt = this.now + latency
      if (!this.bypassNoticeLogged) {
        this.bypassNoticeLogged = true
        this.log(
          'warn',
          req.id,
          'no L7 waypoint for this destination: ztunnel forwards directly, so the DestinationRule is never enforced',
          'BYPASS',
          null,
        )
      }
      return
    }

    req.stage = 'waypoint'
    req.stageStart = this.now
    req.stageEnd = this.now + WAYPOINT_LEG_MS
  }

  private evaluateAtWaypoint(req: SimRequest): void {
    const route = resolveRoute(this.cfg.httpRoute, req.path, this.cfg.serviceEntry.host)
    if (!route.matched) {
      req.routeLabel = 'no route'
      this.complete(
        req,
        'routeReject',
        404,
        'NR',
        `no HTTPRoute rule matched ${req.path}; no catch-all rule is attached`,
      )
      return
    }

    req.routeLabel =
      route.ruleIndex === null
        ? 'default self-route'
        : route.ruleIndex >= this.cfg.httpRoute.rules.length
          ? 'catch-all rule'
          : `rule ${route.ruleIndex + 1} ${this.cfg.httpRoute.rules[route.ruleIndex].pathPrefix}`

    const pool = this.outlier.pool(this.cfg.destinationRule.outlier, this.now)
    if (pool.ids.length === 0) {
      this.complete(
        req,
        'noHealthy',
        503,
        'UH',
        'all endpoints ejected and minHealthPercent=0 disables panic mode',
      )
      return
    }

    const breaker = this.breakers[req.worker]
    const result = breaker.tryAdmit(req.id)
    if (result === 'overflow') {
      this.complete(
        req,
        'overflow',
        503,
        'UO',
        `upstream connection pool overflow on worker ${req.worker}`,
      )
      return
    }
    if (result === 'pending') {
      req.stage = 'pending'
      req.stageStart = this.now
      req.stageEnd = this.now
      return
    }
    this.startUpstream(req, pool.ids)
  }

  private startUpstream(req: SimRequest, poolIds: string[]): void {
    const ids =
      poolIds.length > 0
        ? poolIds
        : this.outlier.pool(this.cfg.destinationRule.outlier, this.now).ids
    if (ids.length === 0) {
      this.breakers[req.worker].release(req.id)
      this.complete(req, 'noHealthy', 503, 'UH', 'no healthy upstream')
      return
    }

    const ep = this.endpointMap.get(this.pickRoundRobin(ids))
    if (!ep) {
      this.breakers[req.worker].release(req.id)
      this.complete(req, 'noHealthy', 503, 'UH', 'selected endpoint disappeared')
      return
    }

    req.endpointId = ep.id
    req.stage = 'upstream'
    req.upstreamStart = this.now
    const latency = this.latencyFor(ep)
    req.upstreamTravel = Math.min(TRAVEL_MS + 140, Math.max(40, latency * 0.5))
    req.completeAt = this.now + latency
  }

  private finishUpstream(req: SimRequest): void {
    const ep = req.endpointId ? this.endpointMap.get(req.endpointId) : undefined
    const status = ep?.fault === 'error' ? 500 : 200

    if (req.viaWaypoint && req.endpointId) {
      this.outlier.record(req.endpointId, status, this.now)
      const breaker = this.breakers[req.worker]
      breaker.release(req.id)
      this.promotePending(breaker)
      if (status >= 500) {
        this.complete(
          req,
          'upstreamError',
          status,
          'UF',
          `${this.label(req.endpointId)} returned ${status}`,
        )
      } else {
        this.complete(req, 'ok', status, '-', `${this.label(req.endpointId)} 200`)
      }
      return
    }

    this.bypass.total++
    if (status >= 500) {
      this.bypass.error++
      this.complete(
        req,
        'upstreamError',
        status,
        'UF',
        `direct to ${this.label(req.endpointId)} returned ${status}`,
      )
    } else {
      this.bypass.ok++
      this.complete(
        req,
        'ok',
        status,
        '-',
        `direct to ${this.label(req.endpointId)} 200`,
      )
    }
  }

  private promotePending(breaker: ConnectionPoolBreaker): void {
    let nextId: number | null
    while ((nextId = breaker.nextPending()) !== null) {
      const next = this.byId.get(nextId)
      if (!next || next.stage !== 'pending') continue
      const pool = this.outlier.pool(this.cfg.destinationRule.outlier, this.now)
      if (pool.ids.length === 0) {
        this.complete(
          next,
          'noHealthy',
          503,
          'UH',
          'all endpoints ejected while the request was queued',
        )
        continue
      }
      breaker.admitPending()
      this.startUpstream(next, pool.ids)
      break
    }
  }

  private complete(
    req: SimRequest,
    outcome: OutcomeKind,
    status: number,
    flag: string,
    text: string,
  ): void {
    req.stage = 'done'
    req.doneAt = this.now
    req.outcome = outcome
    req.status = status
    req.flags = flag
    this.completed++
    this.outcomes[outcome]++
    this.statuses[String(status)] = (this.statuses[String(status)] ?? 0) + 1
    if (req.slot >= 0 && req.slot < this.slots.length) this.slots[req.slot] = false

    const sampled = outcome !== 'ok' || this.completed <= 12 || this.completed % 5 === 0
    if (sampled) {
      const level: LogLevel =
        outcome === 'ok' ? 'info' : outcome === 'upstreamError' ? 'warn' : 'error'
      this.log(level, req.id, text, flag, status)
    }
  }

  private latencyFor(ep: EndpointConfig): number {
    if (ep.fault === 'slow') return 420 + this.rng.next() * 180
    if (ep.fault === 'error') return 90 + this.rng.next() * 80
    return 120 + this.rng.next() * 120
  }

  private sweep(): void {
    const interval = Math.max(50, this.cfg.destinationRule.outlier.intervalMs)
    while (this.now >= this.nextSweepAt) {
      const events = this.outlier.sweep(this.cfg.destinationRule.outlier, this.now)
      for (const ev of events) {
        if (ev.type === 'eject') {
          this.log(
            'error',
            null,
            `outlier detection ejected ${this.label(ev.endpointId)} for ${fmtDuration(
              ev.durationMs ?? 0,
            )} (ejection #${ev.ejectionCount})`,
            'OD',
            null,
          )
        } else if (ev.type === 'uneject') {
          this.log(
            'info',
            null,
            `${this.label(ev.endpointId)} returned to the load-balancing pool`,
            'OD',
            null,
          )
        } else {
          this.log(
            'warn',
            null,
            `outlier ejection skipped for ${this.label(
              ev.endpointId,
            )}: maxEjectionPercent cap reached`,
            'OD',
            null,
          )
        }
      }
      this.nextSweepAt += interval
    }
  }

  private cleanup(): void {
    if (this.requests.length === 0) return
    const keep: SimRequest[] = []
    for (const req of this.requests) {
      if (req.stage === 'done' && this.now - req.doneAt >= DONE_LINGER_MS) {
        this.byId.delete(req.id)
      } else {
        keep.push(req)
      }
    }
    this.requests = keep
  }

  private endpointIds(): string[] {
    return this.cfg.serviceEntry.endpoints.map((e) => e.id)
  }

  private upstreamProtocol(): 'http1' | 'http2' {
    return this.cfg.serviceEntry.protocol === 'HTTP2' ? 'http2' : 'http1'
  }

  private pickRoundRobin(ids: string[]): string {
    if (ids.length === 0) return ''
    const id = ids[this.rr % ids.length]
    this.rr = (this.rr + 1) % ids.length
    return id
  }

  private label(endpointId: string | null): string {
    if (!endpointId) return 'upstream'
    return this.endpointMap.get(endpointId)?.address ?? endpointId
  }

  private log(
    level: LogLevel,
    requestId: number | null,
    text: string,
    flag: string,
    status: number | null,
  ): void {
    this.logs.push({
      seq: this.logSeq++,
      at: this.now,
      level,
      requestId,
      text,
      flag,
      status,
    })
    if (this.logs.length > 500) this.logs.splice(0, this.logs.length - 500)
  }

  private computeStats(): EngineStats {
    let cxActive = 0
    let cxTotal = 0
    let cxOverflow = 0
    let rqActive = 0
    let rqTotal = 0
    let pendingActive = 0
    let pendingTotal = 0
    let pendingOverflow = 0

    for (const breaker of this.breakers) {
      cxActive += breaker.cxActive
      cxTotal += breaker.cxTotal
      cxOverflow += breaker.cxOverflow
      rqActive += breaker.rqActive
      rqTotal += breaker.rqTotal
      pendingActive += breaker.pendingActive
      pendingTotal += breaker.pendingTotal
      pendingOverflow += breaker.pendingOverflow
    }

    const pool = this.outlier.pool(this.cfg.destinationRule.outlier, this.now)
    const cp = this.cfg.destinationRule.connectionPool

    return {
      now: this.now,
      spawned: this.spawned,
      completed: this.completed,
      inFlight: this.requests.filter((r) => r.stage !== 'done').length,
      outcomes: { ...this.outcomes },
      statuses: { ...this.statuses },
      cluster: {
        cxActive,
        cxTotal,
        cxOverflow,
        rqActive,
        rqTotal,
        pendingActive,
        pendingTotal,
        pendingOverflow,
        ejectionsActive: pool.total - pool.healthy,
        ejectionsTotal: this.outlier.ejectionsTotal,
        ejectionsOverflow: this.outlier.ejectionsOverflow,
        healthy: pool.healthy,
        total: pool.total,
        panic: pool.panic,
        limits: {
          maxConnections: cp.maxConnections,
          pendingLimit: cp.http1MaxPendingRequests,
          http2MaxRequests: cp.http2MaxRequests,
          workers: this.breakers.length,
        },
      },
      bypass: { ...this.bypass },
      running: this.running,
    }
  }
}
