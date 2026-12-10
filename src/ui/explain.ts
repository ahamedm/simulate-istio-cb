export interface ExplainCard {
  id: string
  title: string
  tag: string
  tagClass: 'l4' | 'l7' | 'policy'
  html: string
}

export const EXPLAIN_CARDS: ExplainCard[] = [
  {
    id: 'flow',
    title: 'The request path',
    tag: 'topology',
    tagClass: 'l7',
    html: `
      <p>Every request crosses four decision points:</p>
      <ul>
        <li><b>client</b> — opens a stream to <code>httpbin.org:80</code>.</li>
        <li><b>ztunnel</b> — node-local L4 redirect and HBONE/mTLS tunnel. It has no HTTP view.</li>
        <li><b>waypoint</b> — Envoy L7 proxy. Routes, load balances, and enforces the DestinationRule.</li>
        <li><b>endpoint</b> — the address the ServiceEntry resolves to.</li>
      </ul>
      <p>Circuit breaking is a property of the <b>waypoint → endpoint</b> hop. The client → waypoint hop is a multiplexed HBONE stream and is not governed by these pool limits.</p>
      <p><a href="https://istio.io/latest/docs/ambient/architecture/data-plane/" target="_blank" rel="noreferrer">Ambient data plane</a></p>
    `,
  },
  {
    id: 'serviceentry',
    title: 'ServiceEntry',
    tag: 'registry',
    tagClass: 'policy',
    html: `
      <p>Adds an external host to Istio's service registry so the mesh can resolve and route to it.</p>
      <ul>
        <li><code>location: MESH_EXTERNAL</code> marks it as outside the mesh.</li>
        <li><code>resolution: DNS</code> resolves the host at request time; <code>STATIC</code> uses the listed endpoints.</li>
        <li>If the namespace (or the ServiceEntry itself) is enrolled with <code>istio.io/use-waypoint</code>, ztunnel resolves the host to the waypoint automatically — no extra routes needed.</li>
      </ul>
      <p>The DestinationRule <code>host</code> must match a host in the registry, otherwise the rule is ignored.</p>
      <p><a href="https://istio.io/latest/docs/ambient/usage/egress-gateway/" target="_blank" rel="noreferrer">Egress gateways in ambient mode</a></p>
    `,
  },
  {
    id: 'destinationrule',
    title: 'DestinationRule',
    tag: 'policy',
    tagClass: 'policy',
    html: `
      <p>Post-routing policy for a destination host. In ambient mode it is enforced by the <b>waypoint</b>, not by ztunnel.</p>
      <ul>
        <li><code>connectionPool.tcp.maxConnections</code> → Envoy <code>max_connections</code>.</li>
        <li><code>connectionPool.http.http1MaxPendingRequests</code> → <code>max_pending_requests</code>.</li>
        <li><code>connectionPool.http.maxRequestsPerConnection</code> → connection churn (1 = new connection per request).</li>
        <li><code>outlierDetection</code> → passive health checks that eject individual hosts.</li>
      </ul>
      <p>Connection-pool limits apply to the upstream cluster on the waypoint's outbound side.</p>
      <p><a href="https://istio.io/latest/docs/reference/config/networking/destination-rule/" target="_blank" rel="noreferrer">DestinationRule reference</a></p>
    `,
  },
  {
    id: 'waypoint',
    title: 'Waypoint proxy',
    tag: 'L7',
    tagClass: 'l7',
    html: `
      <p>An Envoy deployment managed from a Gateway with <code>gatewayClassName: istio-waypoint</code>. It terminates HBONE on port 15008 and gives the mesh an L7 enforcement point.</p>
      <ul>
        <li>Runs HTTPRoute matching, load balancing, circuit breaking, outlier detection, L7 authz and telemetry.</li>
        <li>Only handles traffic when enrolled (<code>istio.io/use-waypoint</code>) and when <code>istio.io/waypoint-for</code> covers the original destination type (service/workload/all).</li>
        <li>Connection-pool limits count waypoint → backend connections. Many client streams can collapse into one upstream connection.</li>
      </ul>
      <p><a href="https://istio.io/latest/docs/ambient/usage/waypoint/" target="_blank" rel="noreferrer">Configure waypoint proxies</a></p>
    `,
  },
  {
    id: 'ztunnel',
    title: 'ztunnel',
    tag: 'L4',
    tagClass: 'l4',
    html: `
      <p>The node-local proxy that powers the ambient L4 overlay. It handles mTLS, HBONE tunneling, L4 authorization, and TCP telemetry.</p>
      <ul>
        <li>No HTTP parsing, no routing, no per-request accounting.</li>
        <li>Therefore it <b>cannot</b> enforce a DestinationRule connection pool or outlier detection.</li>
        <li>If no waypoint covers the destination, ztunnel forwards directly and the policy is inert.</li>
      </ul>
      <p><a href="https://istio.io/latest/docs/ambient/architecture/data-plane/" target="_blank" rel="noreferrer">Ambient data plane</a></p>
    `,
  },
  {
    id: 'httproute',
    title: 'HTTPRoute',
    tag: 'routing',
    tagClass: 'l7',
    html: `
      <p>Selects a backend before load balancing and circuit breaking. Attach it to the waypoint Gateway, or to a Service/ServiceEntry as a mesh route.</p>
      <ul>
        <li>Path, header and method matches are evaluated in order; the first matching rule wins.</li>
        <li>When routes are attached and a request matches nothing, it is rejected unless a rule with <code>backendRefs</code> and no matches acts as a catch-all.</li>
        <li>For external hosts, <code>backendRefs</code> can use <code>group: networking.istio.io</code>, <code>kind: Hostname</code>.</li>
        <li>Only traffic that selects a backend consumes that backend's connection pool.</li>
      </ul>
      <p><a href="https://istio.io/latest/docs/ambient/usage/l7-features/" target="_blank" rel="noreferrer">L7 features at a waypoint</a></p>
    `,
  },
  {
    id: 'overflow',
    title: '503 UO — connection-pool overflow',
    tag: 'breaker',
    tagClass: 'policy',
    html: `
      <p>Load shedding. When active connections/requests hit the configured limit and the pending queue is full, the proxy rejects the request immediately with <b>503</b> and response flag <b>UO</b>.</p>
      <ul>
        <li>Counters: <code>upstream_cx_overflow</code>, <code>upstream_rq_pending_overflow</code>.</li>
        <li>The backend is healthy; it simply never receives the request.</li>
        <li><code>maxRequestsPerConnection: 1</code> makes every request need a fresh connection, so low <code>maxConnections</code> trips quickly.</li>
        <li>Limits are tracked per cluster, per priority, per worker thread.</li>
      </ul>
      <p><a href="https://istio.io/latest/docs/tasks/traffic-management/circuit-breaking/" target="_blank" rel="noreferrer">Istio circuit-breaking task</a></p>
    `,
  },
  {
    id: 'outlier',
    title: 'Outlier detection — eject a host',
    tag: 'breaker',
    tagClass: 'policy',
    html: `
      <p>Passive health checking. The proxy watches responses and removes a misbehaving host from the load-balancing pool.</p>
      <ul>
        <li><code>consecutive5xxErrors</code> counts back-to-back failures; <code>failurePercentageThreshold</code> uses a rate instead.</li>
        <li><code>interval</code> is the analysis sweep; <code>baseEjectionTime × ejectionCount</code> is how long the host stays out.</li>
        <li><code>maxEjectionPercent</code> caps how much of the pool can be ejected. With one host, 10% cannot eject it — use 100%.</li>
        <li>Stat: <code>outlier_detection.ejections_active</code>.</li>
      </ul>
      <p><a href="https://istio.io/latest/docs/reference/config/networking/destination-rule/#OutlierDetection" target="_blank" rel="noreferrer">OutlierDetection reference</a></p>
    `,
  },
  {
    id: 'panic',
    title: 'minHealthPercent / panic mode',
    tag: 'edge case',
    tagClass: 'policy',
    html: `
      <p>Istio maps <code>minHealthPercent</code> onto Envoy's <code>healthy_panic_threshold</code>. The default is 0, which <b>disables</b> panic mode.</p>
      <ul>
        <li>With a non-zero value, once the healthy share drops below it Envoy ignores the ejections and load balances across all hosts (fail open).</li>
        <li>With 0, all hosts can be ejected and the proxy returns <b>503 UH</b> ("no healthy upstream").</li>
        <li>This is why a single external endpoint with outlier detection can oscillate: eject → no traffic → ejection expires → errors again.</li>
      </ul>
      <p><a href="https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/panic_threshold" target="_blank" rel="noreferrer">Envoy panic threshold</a></p>
    `,
  },
  {
    id: 'bypass',
    title: 'No waypoint means no circuit breaking',
    tag: 'gotcha',
    tagClass: 'l4',
    html: `
      <p>ztunnel is L4-only. Without a waypoint covering the destination (or when traffic is addressed to a type the waypoint does not handle), traffic bypasses L7 entirely.</p>
      <ul>
        <li>The DestinationRule exists in the control plane but is never applied to the datapath.</li>
        <li>No <code>UO</code> or <code>UH</code>; only transport/upstream failures (<code>UF</code>) if the backend misbehaves.</li>
        <li>This is also why "require traffic to traverse the waypoint" needs an L4 AuthorizationPolicy, not just a label.</li>
      </ul>
      <p><a href="https://istio.io/latest/docs/ambient/usage/waypoint/#require-waypoint" target="_blank" rel="noreferrer">Require traffic to traverse the waypoint</a></p>
    `,
  },
]
