import './styles.css'
import { SimEngine } from './sim/engine'
import { PRESETS, presetById } from './sim/presets'
import { cloneConfig } from './sim/types'
import type { ScenarioConfig } from './sim/types'
import { Controls } from './ui/controls'
import { LogView } from './ui/log'
import { StatsView } from './ui/stats'
import { Topology } from './ui/topology'

const TICK_MS = 10

function pick<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

/* ---------------- elements ---------------- */

const presetSelect = pick<HTMLSelectElement>('#preset-select')
const scenarioName = pick<HTMLElement>('#scenario-name')
const scenarioDesc = pick<HTMLElement>('#scenario-desc')
const scenarioChips = pick<HTMLElement>('#scenario-chips')
const runButton = pick<HTMLButtonElement>('#btn-run')
const resetButton = pick<HTMLButtonElement>('#btn-reset')
const speedSelect = pick<HTMLSelectElement>('#speed')
const liveIndicator = pick<HTMLElement>('#live-indicator')
const sidebar = pick<HTMLElement>('#sidebar')

presetSelect.innerHTML = PRESETS.map(
  (preset) => `<option value="${preset.id}">${preset.name}</option>`,
).join('')

/* ---------------- state ---------------- */

let cfg: ScenarioConfig = cloneConfig(presetById(PRESETS[0].id))
let engine = new SimEngine(cfg)
let playing = true
let speed = Number(speedSelect.value) || 1
let accumulator = 0
let lastFrame = performance.now()

/* ---------------- views ---------------- */

const topology = new Topology(pick<SVGSVGElement>('#topology'), (id) => {
  controls.focusCard(id)
})
const stats = new StatsView(pick<HTMLElement>('#stats-strip'), pick<HTMLElement>('#metrics'))
const log = new LogView(pick<HTMLElement>('#log'))

const controls = new Controls(sidebar, cfg, {
  onChange: (next) => {
    cfg = next
    const version = engine.structuralVersion
    engine.setConfig(cfg)
    if (engine.structuralVersion !== version) log.reset()
    updateChips()
  },
})

/* ---------------- header ---------------- */

function updateChips(): void {
  const od = cfg.destinationRule.outlier
  const chips: { label: string; cls: string }[] = []

  if (cfg.waypoint) {
    const covers = cfg.waypointFor === 'service' || cfg.waypointFor === 'all'
    chips.push({
      label: covers ? `waypoint · ${cfg.waypointFor}` : `waypoint idle · ${cfg.waypointFor}`,
      cls: covers ? 'on' : 'warn',
    })
  } else {
    chips.push({ label: 'no waypoint', cls: 'off' })
  }

  chips.push({
    label: cfg.serviceEntry.protocol === 'HTTP2' ? 'upstream h2' : 'upstream http/1.1',
    cls: '',
  })

  chips.push({
    label: cfg.httpRoute.enabled
      ? cfg.httpRoute.catchAll
        ? 'HTTPRoute + catch-all'
        : 'HTTPRoute, strict'
      : 'no HTTPRoute',
    cls: cfg.httpRoute.enabled ? 'on' : '',
  })

  chips.push({
    label:
      od.consecutive5xxErrors > 0
        ? `eject after ${od.consecutive5xxErrors} 5xx`
        : 'outlier off',
    cls: od.consecutive5xxErrors > 0 ? 'on' : '',
  })

  chips.push({
    label: od.minHealthPercent > 0 ? `panic ${od.minHealthPercent}%` : 'panic disabled',
    cls: od.minHealthPercent > 0 ? 'warn' : '',
  })

  chips.push({ label: `-c ${cfg.traffic.concurrency}`, cls: '' })
  chips.push({ label: `${cfg.workers} worker${cfg.workers === 1 ? '' : 's'}`, cls: '' })

  scenarioChips.innerHTML = chips
    .map((chip) => `<span class="chip ${chip.cls}">${chip.label}</span>`)
    .join('')
}

function updateScenario(): void {
  scenarioName.textContent = cfg.name
  scenarioDesc.textContent = cfg.description
  scenarioDesc.title = cfg.description
  updateChips()
}

/* ---------------- run controls ---------------- */

function setPlaying(next: boolean): void {
  playing = next
  runButton.textContent = playing ? 'Pause' : 'Resume'
  liveIndicator.classList.toggle('paused', !playing)
  liveIndicator.innerHTML = playing ? '<i></i> running' : '<i></i> paused'
}

function restart(): void {
  accumulator = 0
  engine.reset()
  log.reset()
  lastFrame = performance.now()
}

function loadPreset(id: string): void {
  cfg = cloneConfig(presetById(id))
  engine = new SimEngine(cfg)
  accumulator = 0
  lastFrame = performance.now()
  topology.invalidate()
  log.reset()
  controls.sync(cfg)
  presetSelect.value = cfg.id
  updateScenario()
  setPlaying(true)
}

runButton.addEventListener('click', () => setPlaying(!playing))
resetButton.addEventListener('click', restart)
speedSelect.addEventListener('change', () => {
  speed = Number(speedSelect.value) || 1
})
presetSelect.addEventListener('change', () => loadPreset(presetSelect.value))

/* ---------------- frame loop ---------------- */

function frame(now: number): void {
  const real = Math.min(120, now - lastFrame)
  lastFrame = now

  if (playing) {
    accumulator += real * speed
    let steps = 0
    while (accumulator >= TICK_MS && steps < 80) {
      engine.tick(TICK_MS)
      accumulator -= TICK_MS
      steps++
    }
    if (steps >= 80) accumulator = 0
  }

  topology.frame(engine)
  stats.render(engine)
  log.render(engine)
  requestAnimationFrame(frame)
}

updateScenario()
setPlaying(true)
requestAnimationFrame(frame)
