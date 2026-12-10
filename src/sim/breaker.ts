import type { ConnectionPoolConfig, Protocol } from './types'

export type AdmitResult = 'admitted' | 'pending' | 'overflow'

interface Conn {
  id: number
  served: number
}

function limit(value: number): number {
  return value > 0 ? value : Number.POSITIVE_INFINITY
}

/**
 * A single Envoy worker thread's upstream connection pool for one cluster.
 *
 * Envoy tracks circuit breakers per cluster, per priority, per worker thread.
 * That is why the Istio docs show "leeway": two client goroutines can both get
 * through a `maxConnections: 1` breaker when they land on different workers.
 */
export class ConnectionPoolBreaker {
  private conns: Conn[] = []
  private pending: number[] = []
  private nextConnId = 1

  rqActive = 0
  cxTotal = 0
  cxOverflow = 0
  rqTotal = 0
  pendingTotal = 0
  pendingOverflow = 0

  constructor(
    readonly id: number,
    private cfg: ConnectionPoolConfig,
    private protocol: Protocol = 'http1',
  ) {}

  updateConfig(cfg: ConnectionPoolConfig, protocol: Protocol = this.protocol): void {
    this.cfg = cfg
    this.protocol = protocol
  }

  get cxActive(): number {
    return this.conns.length
  }

  get pendingActive(): number {
    return this.pending.length
  }

  private maxConnections(): number {
    return limit(this.cfg.maxConnections)
  }

  private maxPending(): number {
    return limit(this.cfg.http1MaxPendingRequests)
  }

  private maxPerConnection(): number {
    return limit(this.cfg.maxRequestsPerConnection)
  }

  private maxStreams(): number {
    return limit(this.cfg.http2MaxRequests)
  }

  hasCapacity(): boolean {
    if (this.protocol === 'http2') {
      return this.rqActive < this.maxStreams()
    }
    return (
      this.conns.some((c) => c.served < this.maxPerConnection()) ||
      this.conns.length < this.maxConnections()
    )
  }

  tryAdmit(requestId: number): AdmitResult {
    this.rqTotal++
    if (this.hasCapacity()) {
      this.take()
      return 'admitted'
    }
    if (this.pending.length < this.maxPending()) {
      this.pending.push(requestId)
      this.pendingTotal++
      return 'pending'
    }
    this.pendingOverflow++
    // `upstream_cx_overflow` only moves when a new connection was needed but
    // `maxConnections` was already reached. With unlimited connections the
    // pending queue is the only thing that can overflow.
    if (
      this.protocol === 'http1' &&
      this.cfg.maxConnections > 0 &&
      this.conns.length >= this.cfg.maxConnections
    ) {
      this.cxOverflow++
    }
    return 'overflow'
  }

  /** Called when a request that held a slot completes. */
  release(_requestId: number): void {
    if (this.rqActive > 0) this.rqActive--
    if (this.protocol === 'http1') {
      this.conns = this.conns.filter((c) => c.served < this.maxPerConnection())
    }
  }

  /** Next queued request that can now be admitted, without taking a slot yet. */
  nextPending(): number | null {
    if (this.pending.length === 0 || !this.hasCapacity()) return null
    return this.pending.shift() ?? null
  }

  /** Commit a slot for a request previously returned by `nextPending`. */
  admitPending(): void {
    this.take()
  }

  private take(): void {
    this.rqActive++
    if (this.protocol === 'http2') {
      if (this.conns.length === 0 && this.conns.length < this.maxConnections()) {
        this.conns.push({ id: this.nextConnId++, served: 0 })
        this.cxTotal++
      }
      return
    }
    let conn = this.conns.find((c) => c.served < this.maxPerConnection())
    if (!conn) {
      conn = { id: this.nextConnId++, served: 0 }
      this.conns.push(conn)
      this.cxTotal++
    }
    conn.served++
  }

  reset(): void {
    this.conns = []
    this.pending = []
    this.nextConnId = 1
    this.rqActive = 0
    this.cxTotal = 0
    this.cxOverflow = 0
    this.rqTotal = 0
    this.pendingTotal = 0
    this.pendingOverflow = 0
  }
}
