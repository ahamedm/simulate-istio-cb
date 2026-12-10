import type { HttpRouteConfig } from './types'

export interface RouteDecision {
  matched: boolean
  ruleIndex: number | null
  backendHost: string | null
  path: string
}

/**
 * Route selection happens before load balancing and circuit breaking.
 * With no HTTPRoute the waypoint falls back to the service's default
 * self-route; with routes attached, unmatched paths are rejected unless a
 * catch-all rule is present.
 */
export function resolveRoute(
  route: HttpRouteConfig,
  path: string,
  defaultHost: string,
): RouteDecision {
  if (!route.enabled) {
    return { matched: true, ruleIndex: null, backendHost: defaultHost, path }
  }

  for (let i = 0; i < route.rules.length; i++) {
    const rule = route.rules[i]
    if (rule.pathPrefix === '' || path.startsWith(rule.pathPrefix)) {
      return { matched: true, ruleIndex: i, backendHost: rule.backendHost, path }
    }
  }

  if (route.catchAll) {
    return {
      matched: true,
      ruleIndex: route.rules.length,
      backendHost: route.rules[0]?.backendHost ?? defaultHost,
      path,
    }
  }

  return { matched: false, ruleIndex: null, backendHost: null, path }
}
