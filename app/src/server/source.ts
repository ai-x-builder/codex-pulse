import type { Problem, TimelineDelta } from '../shared/protocol.js'

// Bind synchronously on every request using only metadata supplied by the host.
// Reject uncertain ownership before opening a reader or claiming a cursor.
export interface ActivitySource {
  bind(meta?: Record<string, unknown>): BoundSession
}

export interface BoundSession {
  readonly key: string // Stable, private identity within this source.
  open(): SessionReader // Fresh reader for each panel, scoped to the verified key.
}

export interface SessionReader {
  // Construct allowlisted summaries. Never copy log text into titles or evidence.
  read(): Promise<TimelineDelta>
}

export class SourceError extends Error {
  constructor(readonly problem: Problem) { super(problem) }
}
