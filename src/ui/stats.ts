import type { SimEngine } from '../sim/engine'
import { OUTCOME_LABELS, type OutcomeKind } from '../sim/types'
import { escapeHtml, fmtMs } from './format'

const ORDER: OutcomeKind[] = ['ok', 'overflow', 'noHealthy', 'upstreamError', 'routeReject']
const SHORT: Record<OutcomeKind, string> = {
  ok: '200',
  overflow: 'UO',
  noHealthy: 'UH',
  upstreamError: 'UF',
  routeReject: 'NR',
}
const COLOR: Record<OutcomeKind, string> = {
  ok: '#34d399',
  overflow: '#fbbf24',
  noHealthy: '#f87171',
  upstreamError: '#fb7185',
  routeReject: '#64748b',
}

function pct(part: number, total: number): number {
  return total > 0 ? Math.min(100, (part / total) * 100) : 0
}

export class StatsView {
  private lastPaint = 0

  constructor(
    private strip: HTMLElement,
    private metrics: HTMLElement,
  ) {}

  render(engine: SimEngine): void {
    const now = performance.now()
    if (now - this.lastPaint < 90) return
    this.lastPaint = now
    this.renderStrip(engine)
    this.renderMetrics(engine)
  }

  private renderStrip(engine: SimEngine): void {
    const stats = engine.stats
    const outcomes = stats.outcomes
    const totalOutcomes = ORDER.reduce((sum, key) => sum + outcomes[key], 0)
    const segments = ORDER.map((key) =>
      outcomes[key] > 0
        ? `<div class="seg ${key}" style="width:${pct(outcomes[key], totalOutcomes).toFixed(2)}%" title="${OUTCOME_LABELS[key]}: ${outcomes[key]}"></div>`
        : '',
    ).join('')
    const legend = ORDER.map(
      (key) =>
        `<span><i style="background:${COLOR[key]}"></i>${SHORT[key]} ${outcomes[key]}</span>`,
    ).join('')

    const c = stats.cluster
    const connCap = c.limits.maxConnections > 0 ? c.limits.maxConnections * c.limits.workers : 0
    const pendingCap = c.limits.pendingLimit > 0 ? c.limits.pendingLimit * c.limits.workers : 0
    const connRatio = connCap > 0 ? pct(c.cxActive, connCap) : c.cxActive > 0 ? 35 : 0
    const pendingRatio = pendingCap > 0 ? pct(c.pendingActive, pendingCap) : c.pendingActive > 0 ? 35 : 0
    const ejectRatio = pct(c.ejectionsActive, c.total)
    const overflowCount = stats.outcomes.overflow

    this.strip.innerHTML = `
      <div class="strip-grid">
        <div class="outcome-block">
          <div class="outcome-head">
            <span>Outcomes</span>
            <span>${stats.completed} done · ${stats.inFlight} in flight</span>
          </div>
          <div class="outcome-bar">${segments || '<div class="seg ok" style="width:0%"></div>'}</div>
          <div class="outcome-legend">${legend}</div>
        </div>

        <div class="mini">
          <div class="mini-label">Connections</div>
          <div class="mini-value">${c.cxActive}<small>/${connCap > 0 ? connCap : '∞'}</small></div>
          <div class="mini-bar ${connRatio >= 100 ? 'bad' : connRatio > 72 ? 'warn' : ''}"><i style="width:${connRatio.toFixed(1)}%"></i></div>
        </div>

        <div class="mini">
          <div class="mini-label">Pending queue</div>
          <div class="mini-value">${c.pendingActive}<small>/${pendingCap > 0 ? pendingCap : '∞'}</small></div>
          <div class="mini-bar ${pendingRatio >= 100 ? 'bad' : pendingRatio > 72 ? 'warn' : ''}"><i style="width:${pendingRatio.toFixed(1)}%"></i></div>
        </div>

        <div class="mini">
          <div class="mini-label">Ejected hosts</div>
          <div class="mini-value">${c.ejectionsActive}<small>/${c.total}</small></div>
          <div class="mini-bar ${c.panic ? 'warn' : 'bad'}"><i style="width:${ejectRatio.toFixed(1)}%"></i></div>
        </div>

        <div class="mini">
          <div class="mini-label">Rejected 503s</div>
          <div class="mini-value">${overflowCount}<small>${c.panic ? ' · panic' : ''}</small></div>
          <div class="mini-bar warn"><i style="width:${pct(overflowCount, Math.max(1, stats.completed)).toFixed(1)}%"></i></div>
        </div>
      </div>
    `
  }

  private renderMetrics(engine: SimEngine): void {
    const stats = engine.stats
    const c = stats.cluster
    const host = engine.cfg.serviceEntry.host
    const views = engine.endpointViews()
    const row = (name: string, value: number, cls = '') =>
      `<tr class="${cls}"><td>${name}</td><td>${value}</td></tr>`

    const rows = [
      row('upstream_cx_active', c.cxActive),
      row('upstream_cx_total', c.cxTotal),
      row('upstream_cx_overflow', c.cxOverflow, c.cxOverflow > 0 ? 'hot' : ''),
      row('upstream_rq_active', c.rqActive),
      row('upstream_rq_total', c.rqTotal),
      row('upstream_rq_pending_active', c.pendingActive),
      row('upstream_rq_pending_total', c.pendingTotal),
      row('upstream_rq_pending_overflow', c.pendingOverflow, c.pendingOverflow > 0 ? 'hot' : ''),
      row('outlier_detection.ejections_active', c.ejectionsActive, c.ejectionsActive > 0 ? 'bad' : ''),
      row('outlier_detection.ejections_enforced_total', c.ejectionsTotal),
      row('outlier_detection.ejections_overflow', c.ejectionsOverflow, c.ejectionsOverflow > 0 ? 'hot' : ''),
    ].join('')

    const epRows = views
      .map((v) => {
        const dot = v.ejected
          ? 'ejected'
          : v.fault === 'error'
            ? 'error'
            : v.fault === 'slow'
              ? 'slow'
              : ''
        const state = v.ejected
          ? `ejected · ${fmtMs(v.ejectionRemainingMs)}`
          : v.consecutiveErrors > 0
            ? `${v.consecutiveErrors} consecutive 5xx`
            : v.fault === 'error'
              ? 'returns 500'
              : v.fault === 'slow'
                ? 'slow'
                : 'healthy'
        return `<div class="endpoint-mini-row">
          <span class="dot ${dot}"></span>
          <b>${escapeHtml(v.address)}</b>
          <em>${state}</em>
        </div>`
      })
      .join('')

    const bypassNote = engine.cfg.waypoint
      ? ''
      : `<div class="hint" style="margin-top:8px">
          No waypoint: the DestinationRule is not evaluated.
          ${stats.bypass.total} direct requests (${stats.bypass.ok} ok, ${stats.bypass.error} failed).
        </div>`

    this.metrics.innerHTML = `
      <div class="metrics-head">
        <h2>Envoy metrics${c.panic ? ' · <span style="color:var(--red)">panic</span>' : ''}</h2>
        <code>inbound-vip|${engine.cfg.serviceEntry.port}|http|${escapeHtml(host)}</code>
      </div>
      <table class="metrics-table"><tbody>${rows}</tbody></table>
      <div class="endpoint-mini">${epRows}</div>
      ${bypassNote}
    `
  }
}
