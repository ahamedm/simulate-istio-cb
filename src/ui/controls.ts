import { buildManifests } from '../sim/yaml'
import { cloneConfig } from '../sim/types'
import type {
  FaultMode,
  ScenarioConfig,
  WaypointFor,
} from '../sim/types'
import { EXPLAIN_CARDS } from './explain'
import { escapeHtml, fmtMs } from './format'

export interface ControlsHooks {
  /** Live configuration change. The engine decides whether it needs a restart. */
  onChange: (cfg: ScenarioConfig) => void
}

function range(
  id: string,
  label: string,
  min: number,
  max: number,
  step: number,
  hint = '',
): string {
  return `
    <div class="range-row">
      <div class="range-head"><span>${label}</span><output id="${id}-out">—</output></div>
      <input id="${id}" type="range" min="${min}" max="${max}" step="${step}" />
      ${hint ? `<div class="hint">${hint}</div>` : ''}
    </div>`
}

function toggle(id: string, title: string, sub: string): string {
  return `
    <label class="switch">
      <input id="${id}" type="checkbox" />
      <span class="switch-text"><b>${title}</b><small>${sub}</small></span>
    </label>`
}

function select(id: string, label: string, options: string): string {
  return `
    <label class="field">
      <span>${label}</span>
      <select id="${id}">${options}</select>
    </label>`
}

const FAULTS: { value: FaultMode; label: string }[] = [
  { value: 'ok', label: '200 OK' },
  { value: 'error', label: '500 error' },
  { value: 'slow', label: 'slow (+500ms)' },
]

export class Controls {
  private cfg: ScenarioConfig

  constructor(
    private root: HTMLElement,
    initial: ScenarioConfig,
    private hooks: ControlsHooks,
  ) {
    this.cfg = cloneConfig(initial)
    this.build()
    this.root.addEventListener('input', this.handleInput)
    this.root.addEventListener('change', (ev) => {
      const el = ev.target as HTMLInputElement
      if (el.type === 'range' || el.type === 'checkbox' || el.type === 'text') return
      this.handleInput(ev)
    })
    this.root.addEventListener('click', this.handleClick)
    this.sync(initial)
  }

  /** Re-reads every input from `cfg`. Used on preset change and structural edits. */
  sync(cfg: ScenarioConfig): void {
    this.cfg = cloneConfig(cfg)
    const q = <T extends Element>(id: string) => this.root.querySelector<T>(`#${id}`)
    const set = (id: string, value: string) => {
      const el = q<HTMLInputElement>(id)
      if (el) el.value = value
    }
    const check = (id: string, value: boolean) => {
      const el = q<HTMLInputElement>(id)
      if (el) el.checked = value
    }

    check('wp-enabled', cfg.waypoint)
    set('wp-for', cfg.waypointFor)
    set('upstream-protocol', cfg.serviceEntry.protocol)
    set('workers', String(cfg.workers))
    set('concurrency', String(cfg.traffic.concurrency))
    set('rps', String(cfg.traffic.rps))
    set('path-mix', String(this.otherShare(cfg)))
    set('cp-max-conn', String(cfg.destinationRule.connectionPool.maxConnections))
    set('cp-pending', String(cfg.destinationRule.connectionPool.http1MaxPendingRequests))
    set('cp-http2', String(cfg.destinationRule.connectionPool.http2MaxRequests))
    set('cp-max-rpc', String(cfg.destinationRule.connectionPool.maxRequestsPerConnection))
    set('od-consecutive', String(cfg.destinationRule.outlier.consecutive5xxErrors))
    set('od-failure-pct', String(cfg.destinationRule.outlier.failurePercentageThreshold))
    set('od-interval', String(cfg.destinationRule.outlier.intervalMs))
    set('od-base-eject', String(cfg.destinationRule.outlier.baseEjectionTimeMs))
    set('od-max-eject-pct', String(cfg.destinationRule.outlier.maxEjectionPercent))
    set('od-min-health', String(cfg.destinationRule.outlier.minHealthPercent))
    check('route-enabled', cfg.httpRoute.enabled)
    check('route-catchall', cfg.httpRoute.catchAll)
    set('route-prefix', cfg.httpRoute.rules[0]?.pathPrefix ?? '/get')

    this.renderEndpoints()
    this.paint()
  }

  /** Called after a live edit so derived text (outputs, YAML) stays in sync. */
  private paint(): void {
    const cfg = this.cfg
    const cp = cfg.destinationRule.connectionPool
    const od = cfg.destinationRule.outlier
    const out = (id: string, text: string) => {
      const el = this.root.querySelector<HTMLElement>(`#${id}-out`)
      if (el) el.textContent = text
    }

    out('workers', `${cfg.workers} thread${cfg.workers === 1 ? '' : 's'}`)
    out('concurrency', `-c ${cfg.traffic.concurrency}`)
    out('rps', cfg.traffic.rps > 0 ? `${cfg.traffic.rps} rps` : 'unlimited')
    out('path-mix', `${this.otherShare(cfg)}% /other`)
    out('cp-max-conn', cp.maxConnections === 0 ? '∞' : String(cp.maxConnections))
    out('cp-pending', cp.http1MaxPendingRequests === 0 ? '∞' : String(cp.http1MaxPendingRequests))
    out('cp-http2', cp.http2MaxRequests === 0 ? '∞' : String(cp.http2MaxRequests))
    out('cp-max-rpc', cp.maxRequestsPerConnection === 0 ? '∞' : String(cp.maxRequestsPerConnection))
    out('od-consecutive', od.consecutive5xxErrors === 0 ? 'off' : String(od.consecutive5xxErrors))
    out('od-failure-pct', od.failurePercentageThreshold === 0 ? 'off' : `${od.failurePercentageThreshold}%`)
    out('od-interval', fmtMs(od.intervalMs))
    out('od-base-eject', fmtMs(od.baseEjectionTimeMs))
    out('od-max-eject-pct', `${od.maxEjectionPercent}%`)
    out('od-min-health', od.minHealthPercent === 0 ? '0% · panic off' : `${od.minHealthPercent}%`)

    const count = cfg.serviceEntry.endpoints.length
    const ejectable = Math.floor((count * Math.min(100, od.maxEjectionPercent)) / 100)
    const capNote = this.root.querySelector<HTMLElement>('#ejection-cap-note')
    if (capNote) {
      capNote.innerHTML = `floor(${count} × ${od.maxEjectionPercent}%) = <b>${ejectable}</b> host${
        ejectable === 1 ? '' : 's'
      } can be ejected at once.${
        ejectable === 0
          ? ' With this cap no host can ever be ejected — raise <code>maxEjectionPercent</code> to make outlier detection visible.'
          : ''
      }`
    }

    const expected = this.root.querySelector<HTMLElement>('#expected-text')
    if (expected) expected.textContent = cfg.expected

    const pre = this.root.querySelector<HTMLElement>('#yaml-pre')
    if (pre) pre.textContent = buildManifests(cfg)

    const routeHint = this.root.querySelector<HTMLElement>('#route-hint')
    if (routeHint) {
      routeHint.textContent = cfg.httpRoute.enabled
        ? cfg.httpRoute.catchAll
          ? 'A rule with no matches is attached: unmatched paths still reach the backend.'
          : 'No catch-all rule: a path that matches no rule is rejected with 404 NR at the waypoint, before the breaker.'
        : 'No HTTPRoute attached: the waypoint uses the service default self-route and every path goes to the cluster.'
    }

    const wpHint = this.root.querySelector<HTMLElement>('#wp-hint')
    if (wpHint) {
      wpHint.textContent = cfg.waypoint
        ? cfg.waypointFor === 'service' || cfg.waypointFor === 'all'
          ? 'Traffic to this service is handled by the waypoint, so the DestinationRule is enforced.'
          : 'The waypoint exists but does not handle service traffic: ztunnel forwards directly and the DestinationRule is inert.'
        : 'No waypoint: ztunnel forwards at L4 and the DestinationRule is never evaluated.'
    }
  }

  private otherShare(cfg: ScenarioConfig): number {
    const other = cfg.traffic.paths.find((p) => p.path !== '/get')
    if (!other) return 0
    const total = cfg.traffic.paths.reduce((sum, p) => sum + p.weight, 0)
    return total > 0 ? Math.round((other.weight / total) * 100) : 0
  }

  private renderEndpoints(): void {
    const list = this.root.querySelector<HTMLElement>('#endpoint-list')
    if (!list) return
    list.innerHTML = this.cfg.serviceEntry.endpoints
      .map(
        (ep) => `
        <div class="endpoint-row">
          <span class="dot ${ep.fault}"></span>
          <code title="${escapeHtml(ep.id)}">${escapeHtml(ep.address)}</code>
          <select data-ep="${escapeHtml(ep.id)}" data-role="fault" aria-label="Fault mode for ${escapeHtml(ep.address)}">
            ${FAULTS.map(
              (f) =>
                `<option value="${f.value}"${f.value === ep.fault ? ' selected' : ''}>${f.label}</option>`,
            ).join('')}
          </select>
          <button class="icon-btn" type="button" data-action="remove-endpoint" data-ep="${escapeHtml(
            ep.id,
          )}" title="Remove endpoint" ${
            this.cfg.serviceEntry.endpoints.length <= 1 ? 'disabled' : ''
          }>×</button>
        </div>`,
      )
      .join('')
  }

  /** Opens the Explain tab at a specific card (used by topology clicks). */
  focusCard(id: string): void {
    this.activateTab('learn')
    const card = this.root.querySelector<HTMLDetailsElement>(
      `.explain-card[data-explain="${id}"]`,
    )
    if (!card) return
    card.open = true
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }

  private activateTab(name: string): void {
    for (const tab of this.root.querySelectorAll<HTMLElement>('[data-tab]')) {
      tab.classList.toggle('active', tab.dataset.tab === name)
    }
    for (const panel of this.root.querySelectorAll<HTMLElement>('[data-panel]')) {
      panel.toggleAttribute('hidden', panel.dataset.panel !== name)
    }
  }

  private handleInput = (ev: Event): void => {
    const el = ev.target as HTMLInputElement | HTMLSelectElement
    const id = el.id
    const cfg = this.cfg
    const value = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.value

    if (el instanceof HTMLSelectElement && el.dataset.role === 'fault') {
      const ep = cfg.serviceEntry.endpoints.find((e) => e.id === el.dataset.ep)
      if (ep) ep.fault = el.value as FaultMode
      this.renderEndpoints()
      this.paint()
      this.hooks.onChange(cloneConfig(cfg))
      return
    }

    switch (id) {
      case 'wp-enabled':
        cfg.waypoint = Boolean(value)
        break
      case 'wp-for':
        cfg.waypointFor = String(value) as WaypointFor
        break
      case 'upstream-protocol':
        cfg.serviceEntry.protocol = value === 'HTTP2' ? 'HTTP2' : 'HTTP'
        break
      case 'workers':
        cfg.workers = Number(value)
        break
      case 'concurrency':
        cfg.traffic.concurrency = Number(value)
        break
      case 'rps':
        cfg.traffic.rps = Number(value)
        break
      case 'path-mix': {
        const share = Math.min(90, Math.max(0, Number(value)))
        cfg.traffic.paths =
          share === 0
            ? [{ path: '/get', weight: 100 }]
            : [
                { path: '/get', weight: 100 - share },
                { path: '/other', weight: share },
              ]
        break
      }
      case 'cp-max-conn':
        cfg.destinationRule.connectionPool.maxConnections = Number(value)
        break
      case 'cp-pending':
        cfg.destinationRule.connectionPool.http1MaxPendingRequests = Number(value)
        break
      case 'cp-http2':
        cfg.destinationRule.connectionPool.http2MaxRequests = Number(value)
        break
      case 'cp-max-rpc':
        cfg.destinationRule.connectionPool.maxRequestsPerConnection = Number(value)
        break
      case 'od-consecutive':
        cfg.destinationRule.outlier.consecutive5xxErrors = Number(value)
        break
      case 'od-failure-pct':
        cfg.destinationRule.outlier.failurePercentageThreshold = Number(value)
        break
      case 'od-interval':
        cfg.destinationRule.outlier.intervalMs = Number(value)
        break
      case 'od-base-eject':
        cfg.destinationRule.outlier.baseEjectionTimeMs = Number(value)
        break
      case 'od-max-eject-pct':
        cfg.destinationRule.outlier.maxEjectionPercent = Number(value)
        break
      case 'od-min-health':
        cfg.destinationRule.outlier.minHealthPercent = Number(value)
        break
      case 'route-enabled':
        cfg.httpRoute.enabled = Boolean(value)
        break
      case 'route-catchall':
        cfg.httpRoute.catchAll = Boolean(value)
        break
      case 'route-prefix': {
        const rule = cfg.httpRoute.rules[0]
        if (rule) rule.pathPrefix = String(value) || '/'
        break
      }
      default:
        return
    }

    this.paint()
    this.hooks.onChange(cloneConfig(cfg))
  }

  private handleClick = (ev: MouseEvent): void => {
    const target = (ev.target as Element).closest<HTMLElement>('[data-tab], [data-action]')
    if (!target) return

    if (target.dataset.tab) {
      this.activateTab(target.dataset.tab)
      return
    }

    if (target.dataset.action === 'remove-endpoint') {
      const id = target.dataset.ep
      if (!id || this.cfg.serviceEntry.endpoints.length <= 1) return
      this.cfg.serviceEntry.endpoints = this.cfg.serviceEntry.endpoints.filter(
        (ep) => ep.id !== id,
      )
      this.renderEndpoints()
      this.paint()
      this.hooks.onChange(cloneConfig(this.cfg))
      return
    }

    if (target.dataset.action === 'add-endpoint') {
      const endpoints = this.cfg.serviceEntry.endpoints
      let index = 0
      while (endpoints.some((ep) => ep.id === `ep-${index}`)) index++
      endpoints.push({
        id: `ep-${index}`,
        address: `203.0.113.${10 + index}`,
        fault: 'ok',
      })
      this.renderEndpoints()
      this.paint()
      this.hooks.onChange(cloneConfig(this.cfg))
    }
  }

  private build(): void {
    const learn = EXPLAIN_CARDS.map(
      (card) => `
        <details class="explain-card" data-explain="${card.id}">
          <summary>
            <span class="x-tag ${card.tagClass}">${escapeHtml(card.tag)}</span>
            <span class="x-title">${escapeHtml(card.title)}</span>
          </summary>
          <div class="x-body">${card.html}</div>
        </details>`,
    ).join('')

    this.root.innerHTML = `
      <div class="tabs" role="tablist">
        <button class="tab active" data-tab="controls" type="button" role="tab">Controls</button>
        <button class="tab" data-tab="manifests" type="button" role="tab">Manifests</button>
        <button class="tab" data-tab="learn" type="button" role="tab">Explain</button>
      </div>

      <div class="tab-body" data-panel="controls" role="tabpanel">
        <div class="card callout">
          <h3>What to watch for</h3>
          <p id="expected-text" class="hint"></p>
        </div>

        <div class="card">
          <h3>Ambient topology <span class="tag live">restarts run</span></h3>
          ${toggle(
            'wp-enabled',
            'Waypoint proxy deployed',
            'Off = ztunnel only. The DestinationRule is never enforced.',
          )}
          ${select(
            'wp-for',
            'istio.io/waypoint-for',
            `<option value="service">service</option>
             <option value="workload">workload</option>
             <option value="all">all</option>
             <option value="none">none</option>`,
          )}
          ${select(
            'upstream-protocol',
            'Upstream protocol',
            `<option value="HTTP">HTTP/1.1</option>
             <option value="HTTP2">HTTP/2 (h2c)</option>`,
          )}
          ${range('workers', 'Envoy worker threads', 1, 4, 1, 'Circuit-breaker limits are per worker thread. More workers = more leeway.')}
          <p class="hint">
            <b>service</b> and <b>all</b> make the waypoint handle this service, so the DestinationRule is enforced.
            HTTP/2 multiplexes requests as streams over one connection, so connection churn no longer applies.
          </p>
          <p class="hint" id="wp-hint"></p>
        </div>

        <div class="card">
          <h3>Client traffic</h3>
          ${range('concurrency', 'Concurrency (-c)', 1, 20, 1)}
          ${range('rps', 'Request rate', 0, 100, 5, '0 = issue requests as fast as the concurrency slots allow.')}
          ${range('path-mix', 'Share of /other requests', 0, 80, 10, 'Path mix only matters when an HTTPRoute is attached.')}
        </div>

        <div class="card">
          <h3>Connection pool <span class="tag">DestinationRule</span></h3>
          ${range('cp-max-conn', 'tcp.maxConnections', 0, 10, 1, '0 = unlimited. Per worker thread.')}
          ${range('cp-pending', 'http.http1MaxPendingRequests', 0, 10, 1, '0 = unlimited. Queue in front of the upstream cluster.')}
          ${range('cp-http2', 'http.http2MaxRequests', 0, 40, 2, '0 = unlimited. Streams per connection when the upstream is HTTP/2.')}
          ${range('cp-max-rpc', 'maxRequestsPerConnection', 0, 5, 1, '1 forces connection churn: every request needs a fresh upstream connection. 0 = unlimited.')}
        </div>

        <div class="card">
          <h3>Outlier detection <span class="tag">DestinationRule</span></h3>
          ${range('od-consecutive', 'consecutive5xxErrors', 0, 5, 1, '0 disables ejection by consecutive errors.')}
          ${range('od-failure-pct', 'failurePercentageThreshold', 0, 100, 10, '0 disables ejection by error rate.')}
          ${range('od-interval', 'interval', 500, 5000, 500, 'Analysis sweep period. Ejections are applied on a sweep.')}
          ${range('od-base-eject', 'baseEjectionTime', 5000, 120000, 5000, 'Actual duration = base × ejection count for that host.')}
          ${range('od-max-eject-pct', 'maxEjectionPercent', 0, 100, 10)}
          ${range('od-min-health', 'minHealthPercent', 0, 100, 10, 'Maps to Envoy healthy_panic_threshold. 0 disables panic mode (fail closed).')}
          <p class="hint" id="ejection-cap-note"></p>
        </div>

        <div class="card">
          <h3>HTTPRoute <span class="tag">routing</span></h3>
          ${toggle(
            'route-enabled',
            'Attach an HTTPRoute',
            'Routing runs before load balancing and circuit breaking.',
          )}
          <label class="field">
            <span>Path prefix rule</span>
            <input id="route-prefix" type="text" value="/get" spellcheck="false" />
          </label>
          ${toggle(
            'route-catchall',
            'Catch-all rule',
            'A final rule with backendRefs and no matches.',
          )}
          <p class="hint" id="route-hint"></p>
        </div>

        <div class="card">
          <h3>ServiceEntry endpoints</h3>
          <div id="endpoint-list"></div>
          <button class="btn" type="button" data-action="add-endpoint" style="margin-top:10px">Add endpoint</button>
          <p class="hint" style="margin-top:8px">
            Endpoints live behind one host. <code>fault</code> drives the upstream response used by
            outlier detection: an error endpoint returns 500, a slow one adds latency.
          </p>
        </div>
      </div>

      <div class="tab-body" data-panel="manifests" role="tabpanel" hidden>
        <p class="hint">
          Generated from the live configuration. The waypoint label is applied to the namespace,
          not to the ServiceEntry. Unmatched HTTPRoute paths are rejected before the breaker runs.
        </p>
        <details class="yaml" open>
          <summary>ServiceEntry + DestinationRule + Gateway + HTTPRoute</summary>
          <pre id="yaml-pre"></pre>
        </details>
      </div>

      <div class="tab-body" data-panel="learn" role="tabpanel" hidden>
        ${learn}
      </div>
    `
  }
}
