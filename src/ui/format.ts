export function fmtMs(ms: number): string {
  if (ms >= 60000) {
    const minutes = Math.floor(ms / 60000)
    const seconds = Math.round((ms % 60000) / 1000)
    return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`
  }
  if (ms >= 1000) {
    const seconds = ms / 1000
    return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`
  }
  return `${Math.round(ms)}ms`
}

export function fmtClock(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}
