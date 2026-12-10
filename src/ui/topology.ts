import type { SimEngine } from '../sim/engine'
import type { EndpointView, ScenarioConfig } from '../sim/types'
import { clamp, escapeHtml, fmtMs, truncate } from './format'

const SVG_NS = 'http://www.w3.org/2000/svg'

const CLIENT = { x: 100, y: 216 }
const ZTUNNEL = { x: 236, y: 216 }
const WAYPOINT_ENTRY = { x: 360, y: 200 }
const PACKET_R = 4.2

interface EpRefs {
  group: SVGGElement
  box: SVGRectElement
  dot: SVGCircleElement
  status: SVGTextElement
  countdown: SVGTextElement
}

interface Refs {
  wpNode: SVGGElement | null
  wpRoute: SVGTextElement | null
  connFill: SVGRectElement | null
  connText: SVGTextElement | null
  pendingFill: SVGRectElement | null
  pendingText: SVGTextElement | null
  outlierText: SVGTextElement | null
  panic: SVGGElement | null
  panicText: SVGTextElement | null
  bypassEdges: SVGPathElement[]
  wpEdges: SVGPathElement[]
}

export class Topology {
  private cfg: ScenarioConfig | null = null
  private builtVersion = -1
  private refs: Refs = {
    wpNode: null,
    wpRoute: null,
    connFill: null,
    connText: null,
    pendingFill: null,
    pendingText: null,
    outlierText: null,
    panic: null,
    panicText: null,
    bypassEdges: [],
    wpEdges: [],
  }
  private epRefs = new Map<string, EpRefs>()
  private epY = new Map<string, number>()
  private epAnchors = new Map<string, { x: number; y: number }>()
  private paths = new Map<string, SVGPathElement>()
  private lengths = new Map<string, number>()
  private packets = new Map<number, SVGCircleElement>()

  constructor(
    private svg: SVGSVGElement,
    private onExplain?: (id: string) => void,
  ) {
    this.svg.addEventListener('click', (ev) => {
      const target = (ev.target as Element).closest('[data-explain]')
      if (!target) return
      const id = target.getAttribute('data-explain')
      if (id) this.onExplain?.(id)
    })
  }

  /** Force a rebuild on the next frame (used when a whole new engine is created). */
  invalidate(): void {
    this.builtVersion = -1
    this.cfg = null
  }

  frame(engine: SimEngine): void {
    if (engine.structuralVersion !== this.builtVersion || !this.cfg) {
      this.build(engine.cfg)
      this.builtVersion = engine.structuralVersion
    }
    const cfg = this.cfg
    if (!cfg) return

    const stats = engine.stats
    const cluster = stats.cluster
    const waypointOn = cfg.waypoint

    if (this.refs.wpNode) {
      this.refs.wpNode.setAttribute(
        'class',
        waypointOn ? 'node waypoint' : 'node waypoint disabled',
      )
    }
    for (const edge of this.refs.wpEdges) {
      edge.setAttribute('class', waypointOn ? 'edge active' : 'edge dim')
    }
    for (const edge of this.refs.bypassEdges) {
      edge.setAttribute('class', waypointOn ? 'edge bypass dim' : 'edge bypass active')
    }

    if (this.refs.wpRoute) {
      const text = cfg.httpRoute.enabled
        ? `${cfg.httpRoute.rules.map((r) => r.pathPrefix).join(' · ')}${
            cfg.httpRoute.catchAll ? ' · catch-all' : ' · no catch-all'
          }`
        : 'default self-route (no HTTPRoute)'
      this.refs.wpRoute.textContent = truncate(text, 40)
    }

    const connCap =
      cluster.limits.maxConnections > 0
        ? cluster.limits.maxConnections * cluster.limits.workers
        : 0
    const connRatio =
      connCap > 0 ? clamp(cluster.cxActive / connCap, 0, 1) : cluster.cxActive > 0 ? 0.35 : 0
    if (this.refs.connFill) {
      this.refs.connFill.setAttribute('width', String(247 * connRatio))
      this.refs.connFill.setAttribute(
        'class',
        `bar-fill${connRatio >= 1 ? ' bad' : connRatio > 0.72 ? ' warn' : ''}`,
      )
    }
    if (this.refs.connText) {
      this.refs.connText.textContent = `${cluster.cxActive}/${
        connCap > 0 ? connCap : '∞'
      } conns · ${cluster.rqActive} active`
    }

    const pendingCap =
      cluster.limits.pendingLimit > 0
        ? cluster.limits.pendingLimit * cluster.limits.workers
        : 0
    const pendingRatio =
      pendingCap > 0
        ? clamp(cluster.pendingActive / pendingCap, 0, 1)
        : cluster.pendingActive > 0
          ? 0.35
          : 0
    if (this.refs.pendingFill) {
      this.refs.pendingFill.setAttribute('width', String(247 * pendingRatio))
      this.refs.pendingFill.setAttribute(
        'class',
        `bar-fill${pendingRatio >= 1 ? ' bad' : pendingRatio > 0.72 ? ' warn' : ''}`,
      )
    }
    if (this.refs.pendingText) {
      this.refs.pendingText.textContent = `${cluster.pendingActive} pending · ${cluster.pendingOverflow} overflow`
    }

    if (this.refs.outlierText) {
      this.refs.outlierText.textContent = `${cluster.ejectionsActive}/${cluster.total} ejected · panic ${
        cluster.panic ? 'ON' : 'off'
      }`
      this.refs.outlierText.setAttribute(
        'class',
        `wp-value${cluster.panic ? ' bad' : cluster.ejectionsActive > 0 ? ' warn' : ''}`,
      )
    }

    if (this.refs.panic) {
      this.refs.panic.setAttribute('style', cluster.panic ? '' : 'display:none')
    }

    const views = engine.endpointViews()
    for (const v of views) {
      this.updateEndpoint(v, engine.now)
    }

    this.updatePackets(engine)
  }

  private build(cfg: ScenarioConfig): void {
    this.cfg = cfg
    this.paths.clear()
    this.lengths.clear()
    this.epRefs.clear()
    this.epY.clear()
    this.epAnchors.clear()
    this.packets.clear()
    this.refs = {
      wpNode: null,
      wpRoute: null,
      connFill: null,
      connText: null,
      pendingFill: null,
      pendingText: null,
      outlierText: null,
      panic: null,
      panicText: null,
      bypassEdges: [],
      wpEdges: [],
    }

    const eps = cfg.serviceEntry.endpoints
    const n = eps.length
    const startY = 216 - (n - 1) * 44
    const waypointClass = cfg.waypoint ? 'node waypoint' : 'node waypoint disabled'

    let epMarkup = ''
    let wpPaths = ''
    let bypassPaths = ''
    for (let i = 0; i < n; i++) {
      const ep = eps[i]
      const y = startY + i * 44
      const cy = y + 34
      this.epY.set(ep.id, y)
      this.epAnchors.set(ep.id, { x: 1012, y: cy })
      epMarkup += `
        <g id="epbox-${escapeHtml(ep.id)}" class="ep" data-explain="serviceentry">
          <title>${escapeHtml(ep.address)} — ${escapeHtml(ep.fault)}</title>
          <rect class="ep-box" x="700" y="${y}" width="304" height="68" rx="10"></rect>
          <circle class="ep-dot" cx="722" cy="${cy - 8}" r="5"></circle>
          <text class="ep-index" x="700" y="${y + 14}">EP ${i + 1}</text>
          <text class="ep-addr" x="736" y="${cy - 4}">${escapeHtml(ep.address)}</text>
          <text class="ep-sub" x="736" y="${cy + 12}">fault: ${escapeHtml(ep.fault)}</text>
          <text class="ep-status" x="992" y="${cy - 4}" text-anchor="end">healthy</text>
          <text class="ep-countdown" x="992" y="${cy + 12}" text-anchor="end"></text>
        </g>`
      wpPaths += `<path id="wppath-${escapeHtml(ep.id)}" class="edge active" d="M640 200 C 670 200 676 ${cy} 700 ${cy}" marker-end="url(#arrow-cyan)"></path>`
      bypassPaths += `<path id="bypass-${escapeHtml(ep.id)}" class="edge bypass dim" d="M236 268 C 340 ${
        404 + i * 8
      } 540 ${410 + i * 6} 700 ${cy}"></path>`
    }

    this.svg.innerHTML = `
      <defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" fill="#2a3b5c"></path>
        </marker>
        <marker id="arrow-cyan" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" fill="#2f6f86"></path>
        </marker>
      </defs>

      <g id="zones">
        <rect class="zone" x="16" y="48" width="304" height="372" rx="16"></rect>
        <text class="zone-label" x="30" y="72">NODE A</text>
        <text class="zone-sub" x="30" y="86">client workload + ztunnel</text>

        <rect class="zone" x="344" y="48" width="312" height="372" rx="16"></rect>
        <text class="zone-label" x="358" y="72">WAYPOINT DEPLOYMENT</text>
        <text class="zone-sub" x="358" y="86">L7 enforcement point</text>

        <rect class="zone" x="680" y="48" width="344" height="372" rx="16" data-explain="serviceentry"></rect>
        <text class="zone-label" x="694" y="72">EXTERNAL · SERVICE ENTRY</text>
        <text class="zone-sub" x="694" y="86">${escapeHtml(cfg.serviceEntry.host)}:${
          cfg.serviceEntry.port
        } · ${cfg.serviceEntry.resolution} · MESH_EXTERNAL</text>
      </g>

      <g id="edges">
        <line class="edge active" x1="160" y1="216" x2="176" y2="216" marker-end="url(#arrow)"></line>
        <text class="edge-label" x="168" y="208" text-anchor="middle">redirect</text>

        <path class="edge active" d="M296 200 C 322 200 330 176 360 176" marker-end="url(#arrow-cyan)"></path>
        <text class="edge-label" x="318" y="158" text-anchor="middle">HBONE · mTLS</text>

        <text class="edge-label bypass" x="500" y="432" text-anchor="middle">ztunnel bypass (no L7)</text>
        ${bypassPaths}
        ${wpPaths}
      </g>

      <g id="nodes">
        <g data-explain="flow">
          <title>Client workload (fortio) — concurrency slots</title>
          <rect class="node client" x="40" y="164" width="120" height="104" rx="12"></rect>
          <text class="node-title" x="58" y="196">Client</text>
          <text class="node-sub" x="58" y="214">fortio</text>
          <text class="node-badge good" x="58" y="242">-c ${cfg.traffic.concurrency}</text>
        </g>

        <g data-explain="ztunnel">
          <title>ztunnel — L4 mTLS/HBONE. No HTTP parsing, no circuit breaking.</title>
          <rect class="node ztunnel" x="176" y="164" width="120" height="104" rx="12"></rect>
          <text class="node-title" x="192" y="196">ztunnel</text>
          <text class="node-sub" x="192" y="214">L4 · HBONE</text>
          <text class="node-badge warn" x="192" y="242">no L7</text>
        </g>

        <g id="wp-node" class="${waypointClass}" data-explain="waypoint">
          <title>Waypoint proxy — Envoy L7. DestinationRule is enforced here.</title>
          <rect class="node waypoint" x="360" y="96" width="280" height="292" rx="14"></rect>
          <text class="wp-title" x="376" y="122">Waypoint proxy</text>
          <text class="node-sub" x="376" y="138">Envoy · Gateway istio-waypoint</text>

          <text class="wp-label" x="376" y="166">HTTPRoute</text>
          <text id="wp-route" class="wp-value" x="376" y="181">—</text>

          <text class="wp-label" x="376" y="208">Connection pool</text>
          <rect class="bar-track" x="376" y="214" width="248" height="8" rx="4"></rect>
          <rect id="wp-conn-fill" class="bar-fill" x="376" y="214" width="0" height="8" rx="4"></rect>
          <text id="wp-conn-text" class="wp-value accent" x="376" y="238">—</text>
          <rect class="bar-track" x="376" y="244" width="248" height="5" rx="2.5"></rect>
          <rect id="wp-pending-fill" class="bar-fill" x="376" y="244" width="0" height="5" rx="2.5"></rect>
          <text id="wp-pending-text" class="wp-value" x="376" y="262">—</text>

          <text class="wp-label" x="376" y="286">Outlier detection</text>
          <text id="wp-outlier-text" class="wp-value" x="376" y="301">—</text>

          <rect class="wp-badge" x="376" y="322" width="248" height="30" rx="7"></rect>
          <text class="wp-badge-text" x="500" y="341" text-anchor="middle">DestinationRule enforced here</text>

          <text class="wp-label" x="376" y="373">pending queue</text>

          <g id="wp-panic" style="display:none">
            <rect class="wp-panic" x="544" y="104" width="82" height="20" rx="6"></rect>
            <text id="wp-panic-text" class="wp-panic-text" x="585" y="118" text-anchor="middle">PANIC MODE</text>
          </g>
        </g>

        ${epMarkup}
      </g>

      <g id="packets"></g>
    `

    this.refs.wpNode = this.svg.querySelector<SVGGElement>('#wp-node')
    this.refs.wpRoute = this.svg.querySelector<SVGTextElement>('#wp-route')
    this.refs.connFill = this.svg.querySelector<SVGRectElement>('#wp-conn-fill')
    this.refs.connText = this.svg.querySelector<SVGTextElement>('#wp-conn-text')
    this.refs.pendingFill = this.svg.querySelector<SVGRectElement>('#wp-pending-fill')
    this.refs.pendingText = this.svg.querySelector<SVGTextElement>('#wp-pending-text')
    this.refs.outlierText = this.svg.querySelector<SVGTextElement>('#wp-outlier-text')
    this.refs.panic = this.svg.querySelector<SVGGElement>('#wp-panic')
    this.refs.panicText = this.svg.querySelector<SVGTextElement>('#wp-panic-text')

    this.refs.bypassEdges = Array.from(
      this.svg.querySelectorAll<SVGPathElement>('path.edge.bypass'),
    )
    this.refs.wpEdges = Array.from(
      eps.map((ep) => this.svg.querySelector<SVGPathElement>(`#wppath-${ep.id}`)!),
    ).filter(Boolean)

    for (const ep of eps) {
      const group = this.svg.querySelector<SVGGElement>(`#epbox-${ep.id}`)
      if (!group) continue
      this.epRefs.set(ep.id, {
        group,
        box: group.querySelector<SVGRectElement>('.ep-box')!,
        dot: group.querySelector<SVGCircleElement>('.ep-dot')!,
        status: group.querySelector<SVGTextElement>('.ep-status')!,
        countdown: group.querySelector<SVGTextElement>('.ep-countdown')!,
      })
      const wpPath = this.svg.querySelector<SVGPathElement>(`#wppath-${ep.id}`)
      if (wpPath) this.paths.set(`wp-${ep.id}`, wpPath)
      const bypassPath = this.svg.querySelector<SVGPathElement>(`#bypass-${ep.id}`)
      if (bypassPath) this.paths.set(`bypass-${ep.id}`, bypassPath)
    }
  }

  private updateEndpoint(view: EndpointView, now: number): void {
    const refs = this.epRefs.get(view.id)
    if (!refs) return
    const flash = view.lastStatusAt > 0 && now - view.lastStatusAt < 380
    refs.box.setAttribute(
      'class',
      `ep-box${view.ejected ? ' ejected' : ''}${
        view.fault === 'error' ? ' fault-error' : view.fault === 'slow' ? ' fault-slow' : ''
      }${flash ? (view.lastStatus ?? 0) >= 500 ? ' flash-error' : ' flash-ok' : ''}`,
    )
    refs.dot.setAttribute(
      'class',
      `ep-dot${view.ejected ? ' ejected' : view.fault === 'error' ? ' error' : view.fault === 'slow' ? ' slow' : ''}`,
    )
    refs.status.setAttribute(
      'class',
      `ep-status${view.ejected ? ' ejected' : view.fault === 'error' ? ' error' : view.fault === 'slow' ? ' slow' : ''}`,
    )
    if (view.ejected) {
      refs.status.textContent = 'ejected'
      refs.countdown.textContent = `back in ${fmtMs(view.ejectionRemainingMs)}`
    } else if (view.fault === 'error') {
      refs.status.textContent = 'returns 500'
      refs.countdown.textContent = view.ejectionCount > 0 ? `ejected ×${view.ejectionCount}` : ''
    } else if (view.fault === 'slow') {
      refs.status.textContent = 'slow +400ms'
      refs.countdown.textContent = view.ejectionCount > 0 ? `ejected ×${view.ejectionCount}` : ''
    } else {
      refs.status.textContent = 'healthy'
      refs.countdown.textContent = view.ejectionCount > 0 ? `ejected ×${view.ejectionCount}` : ''
    }
  }

  private updatePackets(engine: SimEngine): void {
    const group = this.svg.querySelector<SVGGElement>('#packets')
    if (!group) return
    const cfg = this.cfg
    if (!cfg) return
    const now = engine.now
    const alive = new Set<number>()
    const waypointActive =
      cfg.waypoint && (cfg.waypointFor === 'service' || cfg.waypointFor === 'all')

    for (const req of engine.requests) {
      alive.add(req.id)
      let packet = this.packets.get(req.id)
      if (!packet) {
        packet = document.createElementNS(SVG_NS, 'circle')
        packet.setAttribute('r', String(PACKET_R))
        packet.setAttribute('class', 'pkt')
        group.appendChild(packet)
        this.packets.set(req.id, packet)
      }

      let pos = CLIENT
      if (req.stage === 'client') {
        const t = clamp(
          (now - req.stageStart) / Math.max(1, req.stageEnd - req.stageStart),
          0,
          1,
        )
        pos = lerp(CLIENT, ZTUNNEL, t)
      } else if (req.stage === 'ztunnel') {
        const t = clamp(
          (now - req.stageStart) / Math.max(1, req.stageEnd - req.stageStart),
          0,
          1,
        )
        pos = waypointActive ? lerp(ZTUNNEL, WAYPOINT_ENTRY, t) : ZTUNNEL
      } else if (req.stage === 'waypoint') {
        pos = waypointLane(req.id)
      } else if (req.stage === 'pending') {
        pos = {
          x: 470 + (req.id % 5) * 16,
          y: 372,
        }
      } else if (req.stage === 'upstream' && req.endpointId) {
        const path = this.paths.get(
          `${req.viaWaypoint ? 'wp' : 'bypass'}-${req.endpointId}`,
        )
        if (path) {
          const t = clamp(
            (now - req.upstreamStart) / Math.max(1, req.upstreamTravel),
            0,
            1,
          )
          pos = pointAt(path, this.pathLength(`p-${req.endpointId}-${req.viaWaypoint}`), t)
        }
      } else if (req.stage === 'done') {
        if (
          req.endpointId &&
          req.outcome !== 'overflow' &&
          req.outcome !== 'noHealthy' &&
          req.outcome !== 'routeReject'
        ) {
          pos = this.epAnchors.get(req.endpointId) ?? waypointLane(req.id)
        } else {
          pos = waypointLane(req.id)
        }
      }

      const outcomeClass =
        req.stage === 'done' && req.outcome ? ` ${req.outcome}` : ''
      const pendingClass = req.stage === 'pending' ? ' pending' : ''
      packet.setAttribute('class', `pkt${pendingClass}${outcomeClass}`)
      packet.setAttribute('cx', pos.x.toFixed(1))
      packet.setAttribute('cy', pos.y.toFixed(1))

      let opacity = 1
      if (req.stage === 'done') {
        opacity = clamp(1 - (now - req.doneAt) / 450, 0, 1)
      }
      packet.setAttribute('opacity', opacity.toFixed(2))
    }

    for (const [id, packet] of this.packets) {
      if (!alive.has(id)) {
        packet.remove()
        this.packets.delete(id)
      }
    }
  }

  private pathLength(key: string): number {
    const cached = this.lengths.get(key)
    if (cached !== undefined) return cached
    const epId = key.split('-').slice(1, -1).join('-')
    const viaWaypoint = key.endsWith('-true')
    const path = this.paths.get(`${viaWaypoint ? 'wp' : 'bypass'}-${epId}`)
    if (!path) return 0
    const length = path.getTotalLength()
    this.lengths.set(key, length)
    return length
  }
}

function lerp(a: { x: number; y: number }, b: { x: number; y: number }, t: number) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

/** Where packets wait while the waypoint evaluates route + breaker. */
function waypointLane(_id: number) {
  return { x: 650, y: 200 }
}

function pointAt(path: SVGPathElement, length: number, t: number) {
  if (length <= 0) return { x: 0, y: 0 }
  const pt = path.getPointAtLength(length * clamp(t, 0, 1))
  return { x: pt.x, y: pt.y }
}
