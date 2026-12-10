import type { SimEngine } from '../sim/engine'
import type { LogEntry } from '../sim/types'
import { escapeHtml, fmtClock } from './format'

/**
 * Appends new log entries rather than re-rendering, so the scroll position and
 * selection stay stable while packets are moving.
 */
export class LogView {
  private lastSeq = 0
  private lastNow = 0
  private autoScroll = true
  private placeholder: HTMLElement | null = null

  constructor(private root: HTMLElement) {
    this.root.addEventListener('scroll', () => {
      const distance =
        this.root.scrollHeight - this.root.scrollTop - this.root.clientHeight
      this.autoScroll = distance < 40
    })
  }

  /** Clears the view. Used on restart so a sequence number reset cannot hide entries. */
  reset(): void {
    this.root.innerHTML = ''
    this.lastSeq = 0
    this.lastNow = 0
    this.placeholder = null
    this.autoScroll = true
  }

  render(engine: SimEngine): void {
    if (engine.now < this.lastNow - 500) {
      this.root.innerHTML = ''
      this.lastSeq = 0
      this.placeholder = null
    }
    this.lastNow = engine.now

    const fresh = engine.logs.filter((entry) => entry.seq > this.lastSeq)
    if (fresh.length === 0) {
      if (this.root.childElementCount === 0) this.showPlaceholder()
      return
    }

    if (this.placeholder) {
      this.placeholder.remove()
      this.placeholder = null
    }

    const fragment = document.createDocumentFragment()
    for (const entry of fresh) {
      fragment.appendChild(this.renderEntry(entry))
    }
    this.root.appendChild(fragment)
    this.lastSeq = fresh[fresh.length - 1].seq

    while (this.root.childElementCount > 260) {
      this.root.firstElementChild?.remove()
    }
    if (this.autoScroll) this.root.scrollTop = this.root.scrollHeight
  }

  private renderEntry(entry: LogEntry): HTMLElement {
    const row = document.createElement('div')
    row.className = `log-row ${entry.level}`
    const id = entry.requestId === null ? '—' : `#${entry.requestId}`
    row.innerHTML = `
      <span class="log-time">${fmtClock(entry.at)}</span>
      <span class="log-id">${id}</span>
      <span class="log-flag">${escapeHtml(entry.flag || '-')}</span>
      <span class="log-text">${escapeHtml(entry.text)}</span>
    `
    return row
  }

  private showPlaceholder(): void {
    const div = document.createElement('div')
    div.className = 'log-empty'
    div.textContent = 'Waiting for traffic…'
    this.root.appendChild(div)
    this.placeholder = div
  }
}
