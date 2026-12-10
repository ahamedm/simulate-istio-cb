# Circuit Breaker Explorer

An interactive, framework-free visualization of how Istio circuit breaking behaves in
**ambient mode**, where traffic goes:

```
client workload → ztunnel (L4 / HBONE) → waypoint (L7 Envoy) → ServiceEntry endpoint
```

The app focuses on the two mechanisms that people usually mean by "circuit breaking" in
Istio:

1. **Connection-pool overflow** — the proxy sheds load immediately with `503` and response
   flag `UO` (`upstream_cx_overflow` / `upstream_rq_pending_overflow`).
2. **Outlier detection** — the proxy ejects individual hosts that keep failing, with
   consecutive-5xx and failure-percentage triggers, ejection backoff, an ejection cap, and
   Envoy's panic threshold.

It also shows the parts that surround them: `ServiceEntry` endpoint resolution, the
ambient waypoint, `HTTPRoute` matching (which runs *before* load balancing and breaking),
and the generated Istio manifests for the current configuration.

![Circuit Breaker Explorer showing the docs reproduction preset](docs/screenshot.jpg)

---

## Quick start

Requirements: Node 18+.

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # 31 engine/unit tests (vitest)
npm run build      # type-check + static build into dist/
npm run preview    # serve the production build
```

The production build is fully static and works from `dist/` (Vite's `base` is `./`).

---

## Reading the screen

- **Preset bar** — six scenarios, each with its own explanation and a "what to watch for"
  note in the sidebar.
- **Topology** — a packet moves through Client → ztunnel → waypoint → endpoint. Green is a
  2xx, rose is an upstream 5xx, amber is a queued/overflow packet, red is a breaker
  rejection, grey is an unmatched route.
- **Connection pool / outlier detection panels inside the waypoint** — live utilisation
  bars and ejection state. When the panic threshold is crossed a `PANIC MODE` badge appears.
- **Outcome strip** — running count of `200`, `UO`, `UH`, `UF`, `NR`, plus active
  connections, pending queue, ejected hosts, and rejected 503s.
- **Event log** — per-request and outlier events with the Envoy-style flag.
- **Envoy metrics** — counters named like the real ones (`upstream_cx_active`,
  `upstream_rq_pending_overflow`, `outlier_detection.ejections_active`, …), aggregated over
  the simulated worker threads.
- **Sidebar tabs**
  - **Controls** — live controls for topology, traffic, pool limits, outlier detection,
    HTTPRoute and endpoint faults. Editing a *structural* setting (waypoint, endpoints,
    worker count, upstream protocol) restarts the run; policy knobs apply live.
  - **Manifests** — the `ServiceEntry`, `DestinationRule`, `Gateway` and `HTTPRoute` that
    correspond to the current settings.
  - **Explain** — reference cards for every concept in the diagram, linked to the Istio and
    Envoy documentation.

The header has pause/resume, restart, simulation speed, and the preset picker. The
simulation is deterministic for a given preset and seed.

---

## The two breakers

### 1. Connection-pool overflow (`DestinationRule.connectionPool`)

| UI control | DestinationRule field | Meaning in the simulator |
| --- | --- | --- |
| `tcp.maxConnections` | `connectionPool.tcp.maxConnections` | Active upstream connections allowed |
| `http.http1MaxPendingRequests` | `connectionPool.http.http1MaxPendingRequests` | Queue in front of the upstream cluster |
| `http.http2MaxRequests` | `connectionPool.http.http2MaxRequests` | Concurrent streams when the upstream is HTTP/2 |
| `maxRequestsPerConnection` | `connectionPool.http.maxRequestsPerConnection` | `1` forces a new connection for every request |

When there is neither a free slot nor room in the pending queue, the waypoint rejects the
request immediately with **503 / UO**. The backend never sees it. The docs reproduction
preset uses `maxConnections: 1`, `http1MaxPendingRequests: 1` and
`maxRequestsPerConnection: 1`; with three concurrent clients you can watch one request
succeed, one queue, and the next overflow.

Two details make the numbers surprising:

- **Limits are per Envoy worker thread** (per cluster, priority, and worker). With two
  workers, a `maxConnections: 1` rule effectively allows two connections. The simulator
  models this directly; the workers slider makes the effect visible.
- **HTTP/1.1 connection churn vs HTTP/2 multiplexing.** With `maxRequestsPerConnection: 1`,
  every completed request exhausts its connection. Switching the ServiceEntry port to
  HTTP/2 keeps one connection and counts concurrent streams instead, so
  `maxRequestsPerConnection` stops mattering and `http2MaxRequests` takes over.

### 2. Outlier detection (`DestinationRule.outlierDetection`)

- `consecutive5xxErrors` (or `failurePercentageThreshold`) marks a host unhealthy on an
  analysis sweep (`interval`).
- The ejected host is removed from the load-balancing pool, so healthy hosts take its
  traffic. Its ejection duration is `baseEjectionTime × ejectionCount`, and the count grows
  each time it is re-ejected.
- `maxEjectionPercent` caps how much of the pool can be ejected at once:
  `floor(total × percent / 100)`. This is why a single external endpoint with the default
  10% **can never be ejected** — `floor(1 × 10%) = 0` — and why the Istio docs use 100% for
  a one-host service. (Envoy has an `always_eject_one_host` option, but it defaults off and
  Istio does not set it.)
- When a host's ejection expires it can be ejected again, with a longer duration.

#### `minHealthPercent` = panic threshold

Istio maps `minHealthPercent` onto Envoy's `healthy_panic_threshold`.

- Istio's default is **0**, which **disables panic mode** (fail closed). If every host is
  ejected, Envoy cannot select one and returns **503 / UH** ("no healthy upstream").
- A non-zero value makes the proxy **fail open**: once the healthy share drops below the
  threshold, Envoy ignores all ejections and balances across every host again — including
  the failing ones. The simulator shows the `PANIC MODE` badge and continues sending traffic
  to ejected hosts.
- Panic does **not** empty or refill the pool; the hosts stay ejected (with their recovery
  timers), the load balancer just stops honouring the ejection state.

So "all hosts ejected → UH" requires **both** that every host is unhealthy **and** that
panic is disabled (or not triggered). Preset 3 demonstrates fail-open; preset 6 with
`maxEjectionPercent: 100` demonstrates UH.

---

## Ambient specifics the simulator exposes

### ztunnel cannot circuit-break

ztunnel is the node-local L4 proxy: mTLS, HBONE tunnelling, L4 authorization, TCP telemetry.
It does not parse HTTP, so it has no connection-pool or outlier-detection view. The
`DestinationRule` is enforced by the **waypoint**, on the waypoint → backend hop (not on the
client → waypoint HBONE hop).

Turn the waypoint off (or set `istio.io/waypoint-for` to `workload`/`none` for this service)
and ztunnel forwards the request directly. The DestinationRule still exists in the control
plane, but the datapath never evaluates it: no `UO`, no `UH`, only upstream failures (`UF`).
The metrics and the manifest tab say this explicitly.

### HTTPRoute runs first

Routing chooses the backend cluster before load balancing and circuit breaking. With an
`HTTPRoute` attached and no catch-all rule, a path that matches no rule is rejected with
**404 / NR** at the route table — it never consumes a connection-pool slot or touches the
backend. Enable the catch-all rule and the same requests reach the cluster and participate
in the pool. The generated manifest uses a `backendRef` with
`group: networking.istio.io`, `kind: Hostname` for the external host.

---

## Presets

| # | Preset | Shows | Things to try |
| --- | --- | --- | --- |
| 1 | Docs reproduction — overflow | `maxConnections: 1`, 1 pending request, 1 request per connection, one worker | Raise `-c`; add workers to see the per-thread leeway; switch the upstream to HTTP/2 |
| 2 | Outlier detection — eject a bad host | 2 consecutive 5xx ejects one of three hosts for 15 s | Watch the countdown; wait for the longer re-ejection; change the threshold |
| 3 | Panic threshold — fail open | 2 of 3 hosts fail; `minHealthPercent: 50` turns on panic | Set `minHealthPercent` to 0: the bad hosts stay out and traffic moves to the healthy one |
| 4 | HTTPRoute — routing precedes breaking | `/get` rule, no catch-all, 30% of traffic to `/other` | Enable the catch-all; watch `NR` stop growing while `200` continues |
| 5 | No waypoint — breaker is inert | The docs rule with no waypoint | Compare `UO`/`UH` (zero) with the direct-request counters |
| 6 | One external host — ejection cap | `maxEjectionPercent: 10` cannot eject a single host | Raise it to 100: the host is ejected and, with panic off, requests become `503 UH` |

Preset 6 is intentionally the "why is my single-host outlier detection doing nothing?"
case. Preset 3 is intentionally the "panic mode is a fail-open, not a recovery" case.

---

## Model and simplifications

The engine is a discrete-time model, not a copy of Envoy:

- Fixed **10 ms ticks**, with a seeded PRNG for path selection and synthetic latency.
  Request legs (client → ztunnel → waypoint → upstream) are exaggerated so packets are
  visible at 1× speed.
- One `ConnectionPoolBreaker` per worker thread. Requests are assigned to workers
  round-robin at spawn. HTTP/1.1 models connection churn and the pending queue; HTTP/2
  models streams over a single connection.
- Outlier detection runs on the configured `interval` sweep, ejects with
  `baseEjectionTime × ejectionCount`, caps ejections with `floor(total × percent / 100)`,
  and implements panic as "ignore ejections when the healthy share is below the threshold".
  The failure-percentage trigger requires at least 5 responses in a sweep (an
  approximation of Envoy's volume requirements).
- The displayed counters aggregate over workers, while the enforcement is per worker.
  Cumulative counters (`*_total`, `*_overflow`) are lifetime counts of the run.
- Retries are **not** simulated; `maxRetries` appears in the generated YAML but the client
  simply retries as a new request after a rejection. This is why the overflow share can be
  higher than the numbers in the Istio task: fast 503s let a client loop faster.
- `resolution: DNS` endpoints are illustrative addresses; the sim does not do DNS.
- Zero has the meaning shown in the UI: for pool limits `0 = unlimited`; for outlier
  triggers `0 = disabled`; `minHealthPercent: 0` disables panic. In particular, this is a
  teaching model, so the percentages are directional rather than byte-for-byte reproductions
  of a specific Envoy build.
- Not modeled: priority levels, locality load balancing/panic across priorities, retry
  budgets, HTTP/2 GOAWAY handling, connection draining, and active health checks.

The engine is covered by tests for pool boundaries, pending promotion, HTTP/2 streams,
outlier thresholds/durations/caps/panic, routing, engine-level overflow/bypass/route/UH
scenarios, and manifest generation.

---

## Project layout

```
index.html
src/
  main.ts                 wiring, animation loop, preset switching
  styles.css
  sim/
    types.ts              config, request, stats interfaces
    breaker.ts            per-worker connection-pool breaker
    outlier.ts            ejection + panic state machine
    router.ts             HTTPRoute matching
    engine.ts             datapath and tick loop
    presets.ts            the six scenarios
    yaml.ts               generated Istio manifests
    rng.ts                seeded PRNG
  ui/
    topology.ts           SVG datapath + packet animation
    controls.ts           sidebar tabs, live config, YAML, explain cards
    stats.ts              outcome strip + Envoy metrics
    log.ts                incremental event log
    explain.ts            documentation cards
    format.ts             formatting helpers
test/                     vitest suites
```

---

## References

- [Istio: Circuit Breaking task](https://istio.io/latest/docs/tasks/traffic-management/circuit-breaking/)
- [Istio: DestinationRule reference](https://istio.io/latest/docs/reference/config/networking/destination-rule/)
- [Istio: Ambient data plane architecture](https://istio.io/latest/docs/ambient/architecture/data-plane/)
- [Istio: Configure waypoint proxies](https://istio.io/latest/docs/ambient/usage/waypoint/)
- [Istio: L7 features at a waypoint](https://istio.io/latest/docs/ambient/usage/l7-features/)
- [Envoy: Outlier detection proto](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/cluster/v3/outlier_detection.proto)
- [Envoy: Panic threshold](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/panic_threshold)
