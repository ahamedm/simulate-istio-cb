import type {
  ConnectionPoolConfig,
  EndpointConfig,
  OutlierConfig,
  ScenarioConfig,
} from './types'

function endpoint(index: number, fault: EndpointConfig['fault'] = 'ok'): EndpointConfig {
  return {
    id: `ep-${index}`,
    address: `203.0.113.${10 + index}`,
    fault,
  }
}

function pool(overrides: Partial<ConnectionPoolConfig> = {}): ConnectionPoolConfig {
  return {
    maxConnections: 100,
    http1MaxPendingRequests: 100,
    http2MaxRequests: 100,
    maxRequestsPerConnection: 0,
    maxRetries: 0,
    ...overrides,
  }
}

function outlier(overrides: Partial<OutlierConfig> = {}): OutlierConfig {
  return {
    consecutive5xxErrors: 0,
    intervalMs: 1000,
    baseEjectionTimeMs: 30000,
    maxEjectionPercent: 10,
    minHealthPercent: 0,
    failurePercentageThreshold: 0,
    ...overrides,
  }
}

function scenario(partial: Partial<ScenarioConfig> & Pick<ScenarioConfig, 'id' | 'name' | 'description' | 'expected'>): ScenarioConfig {
  return {
    waypoint: true,
    waypointFor: 'service',
    serviceEntry: {
      host: 'httpbin.org',
      port: 80,
      protocol: 'HTTP',
      resolution: 'DNS',
      endpoints: [endpoint(0)],
    },
    destinationRule: {
      host: 'httpbin.org',
      connectionPool: pool(),
      outlier: outlier(),
    },
    httpRoute: {
      enabled: false,
      catchAll: true,
      rules: [{ pathPrefix: '/get', backendHost: 'httpbin.org' }],
    },
    traffic: {
      concurrency: 3,
      rps: 0,
      totalRequests: 0,
      paths: [{ path: '/get', weight: 100 }],
    },
    workers: 2,
    seed: 7,
    ...partial,
  }
}

export const PRESETS: ScenarioConfig[] = [
  scenario({
    id: 'docs',
    name: '1 · Docs reproduction — overflow',
    description:
      'The Istio circuit-breaking task: maxConnections=1, http1MaxPendingRequests=1, maxRequestsPerConnection=1. The client opens 3 concurrent streams; each needs a fresh HTTP/1.1 upstream connection.',
    expected:
      'Some requests succeed, the rest fail with 503 UO. Raise -c and the overflow share climbs. Envoy enforces this per worker thread, which is why -c 2 still lets a surprising number through.',
    serviceEntry: {
      host: 'httpbin.org',
      port: 80,
      protocol: 'HTTP',
      resolution: 'DNS',
      endpoints: [endpoint(0)],
    },
    destinationRule: {
      host: 'httpbin.org',
      connectionPool: pool({
        maxConnections: 1,
        http1MaxPendingRequests: 1,
        maxRequestsPerConnection: 1,
      }),
      outlier: outlier({
        consecutive5xxErrors: 1,
        baseEjectionTimeMs: 180000,
        maxEjectionPercent: 100,
      }),
    },
    traffic: {
      concurrency: 3,
      rps: 0,
      totalRequests: 0,
      paths: [{ path: '/get', weight: 100 }],
    },
    workers: 1,
  }),

  scenario({
    id: 'outlier',
    name: '2 · Outlier detection — eject a bad host',
    description:
      'Three external endpoints behind one ServiceEntry. One returns 500s. After 2 consecutive 5xx the waypoint ejects it for 15s and sends traffic to the healthy pair.',
    expected:
      'The bad endpoint greys out with a countdown; outlier_detection.ejections_active goes to 1; request 5xx stop. When the ejection expires it is retried.',
    serviceEntry: {
      host: 'httpbin.org',
      port: 80,
      protocol: 'HTTP',
      resolution: 'STATIC',
      endpoints: [endpoint(0), endpoint(1), endpoint(2, 'error')],
    },
    destinationRule: {
      host: 'httpbin.org',
      connectionPool: pool(),
      outlier: outlier({
        consecutive5xxErrors: 2,
        baseEjectionTimeMs: 15000,
        maxEjectionPercent: 67,
      }),
    },
    traffic: {
      concurrency: 6,
      rps: 30,
      totalRequests: 0,
      paths: [{ path: '/get', weight: 100 }],
    },
  }),

  scenario({
    id: 'panic',
    name: '3 · Panic threshold — fail open',
    description:
      'Two of three endpoints fail. With minHealthPercent=50 the waypoint ejects both, then the healthy share (33%) drops below the panic threshold and Envoy starts using every host again.',
    expected:
      'Watch ejections_active hit 2 and the panic badge turn on: Envoy ignores the ejections and sends traffic to all three hosts again, so the 5xx keep coming. Set minHealthPercent=0 (the Istio default) to disable panic — the ejected hosts stay out and traffic moves to the healthy one. To see 503 UH, every host has to be ejected: use preset 6 with maxEjectionPercent=100.',
    serviceEntry: {
      host: 'httpbin.org',
      port: 80,
      protocol: 'HTTP',
      resolution: 'STATIC',
      endpoints: [endpoint(0), endpoint(1, 'error'), endpoint(2, 'error')],
    },
    destinationRule: {
      host: 'httpbin.org',
      connectionPool: pool(),
      outlier: outlier({
        consecutive5xxErrors: 2,
        baseEjectionTimeMs: 10000,
        maxEjectionPercent: 100,
        minHealthPercent: 50,
      }),
    },
    traffic: {
      concurrency: 9,
      rps: 40,
      totalRequests: 0,
      paths: [{ path: '/get', weight: 100 }],
    },
  }),

  scenario({
    id: 'httproute',
    name: '4 · HTTPRoute — routing precedes breaking',
    description:
      'An HTTPRoute is attached to the waypoint with one rule for /get and no catch-all. 30% of traffic asks for /other, which never reaches the circuit breaker.',
    expected:
      'Unmatched paths are rejected with 404 NR at the route table. Turn the catch-all rule on and those requests reach the backend and participate in the pool.',
    serviceEntry: {
      host: 'httpbin.org',
      port: 80,
      protocol: 'HTTP',
      resolution: 'DNS',
      endpoints: [endpoint(0)],
    },
    destinationRule: {
      host: 'httpbin.org',
      connectionPool: pool(),
      outlier: outlier(),
    },
    httpRoute: {
      enabled: true,
      catchAll: false,
      rules: [{ pathPrefix: '/get', backendHost: 'httpbin.org' }],
    },
    traffic: {
      concurrency: 6,
      rps: 40,
      totalRequests: 0,
      paths: [
        { path: '/get', weight: 70 },
        { path: '/other', weight: 30 },
      ],
    },
  }),

  scenario({
    id: 'bypass',
    name: '5 · No waypoint — breaker is inert',
    description:
      'The same aggressive DestinationRule as the docs preset, but there is no waypoint. ztunnel is L4-only: it tunnels the request straight to the endpoint and never evaluates the rule.',
    expected:
      'No 503 UO at all. Failures (if any endpoint returns 500) show up as UF. A DestinationRule only takes effect where L7 policy is enforced.',
    waypoint: false,
    serviceEntry: {
      host: 'httpbin.org',
      port: 80,
      protocol: 'HTTP',
      resolution: 'STATIC',
      endpoints: [endpoint(0), endpoint(1, 'error')],
    },
    destinationRule: {
      host: 'httpbin.org',
      connectionPool: pool({
        maxConnections: 1,
        http1MaxPendingRequests: 1,
        maxRequestsPerConnection: 1,
      }),
      outlier: outlier({
        consecutive5xxErrors: 1,
        baseEjectionTimeMs: 15000,
        maxEjectionPercent: 100,
      }),
    },
    traffic: {
      concurrency: 10,
      rps: 50,
      totalRequests: 0,
      paths: [{ path: '/get', weight: 100 }],
    },
  }),

  scenario({
    id: 'single',
    name: '6 · One external host — ejection cap',
    description:
      'A single endpoint that always returns 500. maxEjectionPercent=10 cannot eject 1 host (floor(1 × 10%) = 0), so the waypoint keeps sending traffic into the failure.',
    expected:
      'ejections_overflow grows and the host stays healthy in the pool. Raise maxEjectionPercent to 100: the host is ejected, and with minHealthPercent=0 the result is 503 UH until the ejection expires.',
    serviceEntry: {
      host: 'httpbin.org',
      port: 80,
      protocol: 'HTTP',
      resolution: 'DNS',
      endpoints: [endpoint(0, 'error')],
    },
    destinationRule: {
      host: 'httpbin.org',
      connectionPool: pool(),
      outlier: outlier({
        consecutive5xxErrors: 1,
        baseEjectionTimeMs: 10000,
        maxEjectionPercent: 10,
      }),
    },
    traffic: {
      concurrency: 4,
      rps: 20,
      totalRequests: 0,
      paths: [{ path: '/get', weight: 100 }],
    },
  }),
]

export function presetById(id: string): ScenarioConfig {
  return PRESETS.find((p) => p.id === id) ?? PRESETS[0]
}
