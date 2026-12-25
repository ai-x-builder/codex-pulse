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
  if (turn.durationMs != null) return elapsed(turn.durationMs)
  const end = turn.endedAt ?? (['running', 'waiting'].includes(turn.status) ? updated : undefined)
  if (turn.startedAt != null && end != null && end >= turn.startedAt) return elapsed(end - turn.startedAt)
}
