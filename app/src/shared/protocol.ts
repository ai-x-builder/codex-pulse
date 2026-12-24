// Shared wire format. The only IDs in view data are local aliases.
export type Status = 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting' | 'unknown'
export type Kind = 'turn' | 'tool' | 'skill' | 'agent' | 'system'
// The panel uses these markers to distinguish a read from a completed skill,
// and a start record from a completed turn, independently of the display text.
export const eventPhases = [
  'turnStart', 'skillSelected', 'skillReadRequested', 'skillReadConfirmed', 'skillScript',
] as const
export interface PulseEvent {
  id: string
  turnId: string
  at: number // Unix ms
  kind: Kind
  status: Status
  title: string
  phase?: typeof eventPhases[number]
  durationMs?: number
  evidence?: string
  parentId?: string
}
export interface Turn {
  id: string
  number: number
  status: Status
  startedAt?: number
  endedAt?: number
  durationMs?: number
}
export type Problem = 'missing_context' | 'conflicting_context' | 'invalid_context' | 'wrong_session'
  | 'expired_cursor' | 'not_found' | 'pending' | 'ambiguous' | 'unsafe_path'
  | 'invalid_header' | 'permission' | 'unavailable'
export type PulseResult = {
  ok: true
  session: string // opaque short alias
  cursor: string
  reset: boolean // discard previous rows before merging by id
  more: boolean // immediately fetch next batch
  turns: Turn[]
  events: PulseEvent[]
  updatedAt: number
  skipped: number // cumulative malformed / oversized record count
} | {
  ok: false
  error: Problem
  retryable: boolean
}
