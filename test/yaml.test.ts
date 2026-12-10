import { describe, expect, it } from 'vitest'
import { presetById } from '../src/sim/presets'
import { cloneConfig } from '../src/sim/types'
import { buildManifests } from '../src/sim/yaml'

describe('buildManifests', () => {
  it('renders the ServiceEntry, DestinationRule and waypoint gateway', () => {
    const cfg = cloneConfig(presetById('docs'))
    const yaml = buildManifests(cfg)

    expect(yaml).toContain('kind: ServiceEntry')
    expect(yaml).toContain('kind: DestinationRule')
    expect(yaml).toContain('kind: Gateway')
    expect(yaml).toContain('gatewayClassName: istio-waypoint')
    expect(yaml).toContain('maxConnections: 1')
    expect(yaml).toContain('consecutive5xxErrors: 1')
    expect(yaml).not.toContain('kind: HTTPRoute')
  })

  it('omits the waypoint and says the rule is inert when there is none', () => {
    const cfg = cloneConfig(presetById('bypass'))
    const yaml = buildManifests(cfg)

    expect(yaml).not.toContain('kind: Gateway')
    expect(yaml).toContain('never enforced')
  })

  it('renders HTTPRoute rules and the catch-all note', () => {
    const cfg = cloneConfig(presetById('httproute'))
    const yaml = buildManifests(cfg)

    expect(yaml).toContain('kind: HTTPRoute')
    expect(yaml).toContain('type: PathPrefix')
    expect(yaml).toContain('kind: Hostname')
    expect(yaml).toContain('No catch-all')

    cfg.httpRoute.catchAll = true
    expect(buildManifests(cfg)).toContain('Catch-all')
  })
})
