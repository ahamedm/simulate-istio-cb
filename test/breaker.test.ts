import { describe, expect, it } from 'vitest'
import { ConnectionPoolBreaker } from '../src/sim/breaker'
import type { ConnectionPoolConfig } from '../src/sim/types'

function pool(overrides: Partial<ConnectionPoolConfig> = {}): ConnectionPoolConfig {
  return {
    maxConnections: 1,
    http1MaxPendingRequests: 1,
    http2MaxRequests: 100,
    maxRequestsPerConnection: 1,
    maxRetries: 0,
    ...overrides,
  }
}

describe('ConnectionPoolBreaker (HTTP/1.1)', () => {
  it('admits, queues, then rejects once both limits are reached', () => {
    const breaker = new ConnectionPoolBreaker(0, pool())

    expect(breaker.tryAdmit(1)).toBe('admitted')
    expect(breaker.tryAdmit(2)).toBe('pending')
    expect(breaker.tryAdmit(3)).toBe('overflow')

    expect(breaker.cxActive).toBe(1)
    expect(breaker.rqActive).toBe(1)
    expect(breaker.pendingActive).toBe(1)
    expect(breaker.pendingOverflow).toBe(1)
    expect(breaker.cxOverflow).toBe(1)
    expect(breaker.rqTotal).toBe(3)
  })

  it('promotes a queued request after a slot is released', () => {
    const breaker = new ConnectionPoolBreaker(0, pool())
    breaker.tryAdmit(1)
    breaker.tryAdmit(2)

    breaker.release(1)
    expect(breaker.nextPending()).toBe(2)
    breaker.admitPending()

    expect(breaker.pendingActive).toBe(0)
    expect(breaker.rqActive).toBe(1)
    expect(breaker.nextPending()).toBeNull()
  })

  it('treats zero limits as unlimited', () => {
    const breaker = new ConnectionPoolBreaker(
      0,
      pool({
        maxConnections: 0,
        http1MaxPendingRequests: 0,
        maxRequestsPerConnection: 0,
      }),
    )
    for (let i = 0; i < 40; i++) {
      expect(breaker.tryAdmit(i)).toBe('admitted')
    }
    expect(breaker.cxOverflow).toBe(0)
    expect(breaker.pendingOverflow).toBe(0)
    expect(breaker.rqActive).toBe(40)
  })

  it('keeps one connection and counts streams for HTTP/2', () => {
    const breaker = new ConnectionPoolBreaker(
      0,
      pool({ http2MaxRequests: 2, http1MaxPendingRequests: 1 }),
      'http2',
    )

    expect(breaker.tryAdmit(1)).toBe('admitted')
    expect(breaker.tryAdmit(2)).toBe('admitted')
    expect(breaker.tryAdmit(3)).toBe('pending')
    expect(breaker.tryAdmit(4)).toBe('overflow')

    expect(breaker.cxActive).toBe(1)
    expect(breaker.cxTotal).toBe(1)
    expect(breaker.cxOverflow).toBe(0)
    expect(breaker.pendingOverflow).toBe(1)

    breaker.release(1)
    expect(breaker.nextPending()).toBe(3)
    breaker.admitPending()
    expect(breaker.rqActive).toBe(2)
  })
})
