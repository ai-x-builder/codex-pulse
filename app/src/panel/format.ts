import type { Status, Turn } from '../shared/protocol'

export const statuses: Record<Status, string> = {
  running: 'Running', completed: 'Completed', failed: 'Failed',
  interrupted: 'Interrupted', waiting: 'Waiting', unknown: 'Unknown',
}

export const clock = new Intl.DateTimeFormat('en', { timeStyle: 'medium', hourCycle: 'h23' })
export function elapsed(ms: number) {
  const seconds = Math.floor(Math.max(ms, 0) / 1000)
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .slice(seconds < 3600 ? 1 : 0).map(n => String(n).padStart(2, '0')).join(':')
}

export function duration(ms: number) {
  if (ms === 0) return '<1 ms'
  if (ms < 1000) return ms + ' ms'
  if (ms < 60000) return Number((ms / 1000).toFixed(1)) + ' s'
  return elapsed(ms)
}

export function turnDuration(turn: Turn, updated: number) {
  const end = turn.endedAt ?? (['running', 'waiting'].includes(turn.status) ? updated : undefined)
  const ms = turn.durationMs ?? (turn.startedAt != null && end != null ? end - turn.startedAt : undefined)
  if (ms == null || ms < 0) return
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return seconds + 's'
  if (seconds >= 3600) return elapsed(ms)
  return Math.floor(seconds / 60) + 'm ' + String(seconds % 60).padStart(2, '0') + 's'
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
export const compactCount = (n: number) => compact.format(n).replace('K', 'k')
