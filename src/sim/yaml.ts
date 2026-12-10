import type { ScenarioConfig } from './types'

export function yamlDuration(ms: number): string {
  if (ms > 0 && ms % 60000 === 0) return `${ms / 60000}m`
  if (ms > 0 && ms % 1000 === 0) return `${ms / 1000}s`
  return `${Math.round(ms)}ms`
}

function resourceName(host: string): string {
  return host.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()
}

function serviceEntry(cfg: ScenarioConfig, ns: string): string {
  const se = cfg.serviceEntry
  const isH2 = se.protocol === 'HTTP2'
  const lines = [
    'apiVersion: networking.istio.io/v1',
    'kind: ServiceEntry',
    'metadata:',
    `  name: ${resourceName(se.host)}`,
    `  namespace: ${ns}`,
    'spec:',
    '  hosts:',
    `  - ${se.host}`,
    '  ports:',
    `  - number: ${se.port}`,
    `    name: ${isH2 ? 'http2' : 'http'}`,
    `    protocol: ${se.protocol}`,
    `  resolution: ${se.resolution}`,
    '  location: MESH_EXTERNAL',
  ]
  if (se.resolution === 'STATIC') {
    lines.push('  endpoints:')
    for (const ep of se.endpoints) {
      lines.push(`  - address: ${ep.address}`)
    }
  } else {
    lines.push(
      `  # DNS resolves ${se.host} to: ${se.endpoints
        .map((ep) => ep.address)
        .join(', ')}`,
    )
  }
  return lines.join('\n')
}

function destinationRule(cfg: ScenarioConfig, ns: string): string {
  const cp = cfg.destinationRule.connectionPool
  const od = cfg.destinationRule.outlier
  const zero = (value: number, note: string) =>
    value === 0 ? ` # ${note}` : ''
  return [
    'apiVersion: networking.istio.io/v1',
    'kind: DestinationRule',
    'metadata:',
    `  name: ${resourceName(cfg.destinationRule.host)}`,
    `  namespace: ${ns}`,
    'spec:',
    `  host: ${cfg.destinationRule.host}`,
    '  trafficPolicy:',
    '    connectionPool:',
    '      tcp:',
    `        maxConnections: ${cp.maxConnections}${zero(cp.maxConnections, '0 = unlimited')}`,
    '      http:',
    `        http1MaxPendingRequests: ${cp.http1MaxPendingRequests}${zero(cp.http1MaxPendingRequests, '0 = unlimited')}`,
    `        http2MaxRequests: ${cp.http2MaxRequests}${zero(cp.http2MaxRequests, '0 = unlimited')}`,
    `        maxRequestsPerConnection: ${cp.maxRequestsPerConnection}${zero(cp.maxRequestsPerConnection, '0 = unlimited')}`,
    '    outlierDetection:',
    `      consecutive5xxErrors: ${od.consecutive5xxErrors}${zero(od.consecutive5xxErrors, '0 = disabled')}`,
    `      interval: ${yamlDuration(od.intervalMs)}`,
    `      baseEjectionTime: ${yamlDuration(od.baseEjectionTimeMs)}`,
    `      maxEjectionPercent: ${od.maxEjectionPercent}`,
    `      minHealthPercent: ${od.minHealthPercent}${zero(od.minHealthPercent, '0 = panic disabled')}`,
    `      failurePercentageThreshold: ${od.failurePercentageThreshold}${zero(od.failurePercentageThreshold, '0 = disabled')}`,
  ].join('\n')
}

function gateway(cfg: ScenarioConfig, ns: string): string {
  return [
    'apiVersion: gateway.networking.k8s.io/v1',
    'kind: Gateway',
    'metadata:',
    '  name: waypoint',
    `  namespace: ${ns}`,
    '  labels:',
    `    istio.io/waypoint-for: ${cfg.waypointFor}`,
    'spec:',
    '  gatewayClassName: istio-waypoint',
    '  listeners:',
    '  - name: mesh',
    '    port: 15008',
    '    protocol: HBONE',
  ].join('\n')
}

function httpRoute(cfg: ScenarioConfig, ns: string): string {
  const name = resourceName(cfg.serviceEntry.host)
  const lines = [
    'apiVersion: gateway.networking.k8s.io/v1',
    'kind: HTTPRoute',
    'metadata:',
    `  name: ${name}`,
    `  namespace: ${ns}`,
    'spec:',
    '  parentRefs:',
    '  - group: gateway.networking.k8s.io',
    '    kind: Gateway',
    '    name: waypoint',
    '  rules:',
  ]

  for (const rule of cfg.httpRoute.rules) {
    lines.push('  - matches:')
    lines.push('    - path:')
    lines.push('        type: PathPrefix')
    lines.push(`        value: ${rule.pathPrefix}`)
    lines.push('    backendRefs:')
    lines.push('    - group: networking.istio.io')
    lines.push('      kind: Hostname')
    lines.push(`      name: ${rule.backendHost}`)
    lines.push(`      port: ${cfg.serviceEntry.port}`)
  }

  if (cfg.httpRoute.catchAll) {
    lines.push('  # Catch-all: requests that match no rule still reach the backend.')
    lines.push('  - backendRefs:')
    lines.push('    - group: networking.istio.io')
    lines.push('      kind: Hostname')
    lines.push(`      name: ${cfg.httpRoute.rules[0]?.backendHost ?? cfg.serviceEntry.host}`)
    lines.push(`      port: ${cfg.serviceEntry.port}`)
  } else {
    lines.push('  # No catch-all: unmatched paths are rejected (404 NR) before the breaker.')
  }

  return lines.join('\n')
}

export function buildManifests(cfg: ScenarioConfig): string {
  const ns = 'istio-egress'
  const parts: string[] = []

  const header = [
    '# Generated from the simulator configuration.',
    `# Namespace: ${ns}`,
    '# Ambient enrollment (labels, not a manifest):',
    `#   kubectl label ns ${ns} istio.io/dataplane-mode=ambient`,
    cfg.waypoint
      ? `#   kubectl label ns ${ns} istio.io/use-waypoint=waypoint`
      : '#   (no waypoint enrolled: ztunnel stays L4-only)',
  ]
  if (!cfg.waypoint) {
    header.push(
      '# No waypoint is configured. ztunnel forwards traffic directly and this',
      '# DestinationRule is never enforced — it is shown to make that explicit.',
    )
  }
  parts.push(header.join('\n'))

  if (cfg.waypoint) parts.push(gateway(cfg, ns))
  parts.push(serviceEntry(cfg, ns))
  parts.push(destinationRule(cfg, ns))
  if (cfg.httpRoute.enabled) {
    if (!cfg.waypoint) {
      parts.push(
        '# NOTE: HTTPRoute requires an L7 proxy. With no waypoint this route has',
        '# no enforcement point and is not applied to traffic.',
      )
    }
    parts.push(httpRoute(cfg, ns))
  }

  return parts.join('\n---\n')
}
