import { createHash, randomBytes } from 'node:crypto'
import { isRetryable, timelineDeltaSchema, type Problem, type PulseResult } from '../shared/protocol.js'
import { SourceError, type ActivitySource, type SessionReader } from './source.js'

function fail(error: Problem): PulseResult {
  return { ok: false, error, retryable: isRetryable(error) }
}

interface Observer {
  key: string
  reader: SessionReader
  expiry: NodeJS.Timeout
}

const ttl = 5 * 60_000

// One reader per open panel. Cursors are single-use and never contain an ID, path or byte offset.
export class Pulse {
  private observers = new Map<string, Observer>()

  constructor(private readonly source: ActivitySource) {}

  private forget(cursor: string, entry: Observer) {
    clearTimeout(entry.expiry)
    this.observers.delete(cursor)
  }

  async query(meta?: Record<string, unknown>, cursor?: string): Promise<PulseResult> {
    try {
      const session = this.source.bind(meta)
      let reader: SessionReader
      if (cursor !== undefined) {
        const entry = this.observers.get(cursor)
        if (!entry) return fail('expired_cursor')
        if (entry.key !== session.key) return fail('wrong_session')
        this.forget(cursor, entry) // claim before any asynchronous I/O
        reader = entry.reader
      } else {
        reader = session.open()
      }
      const delta = timelineDeltaSchema.safeParse(await reader.read())
      if (!delta.success) return fail('invalid_data')
      const next = randomBytes(24).toString('base64url')
      const now = Date.now()
      if (this.observers.size >= 32) {
        const [key, oldest] = this.observers.entries().next().value!
        this.forget(key, oldest)
      }
      // No file watchers or background reads. Expire even if a panel disappears silently.
      const expiry = setTimeout(() => this.observers.delete(next), ttl).unref()
      this.observers.set(next, { key: session.key, reader, expiry })
      return {
        ok: true, cursor: next, updatedAt: now,
        session: createHash('sha256').update(session.key).digest('hex').slice(0, 12),
        ...delta.data,
      }
    } catch (err) {
      return fail(err instanceof SourceError ? err.problem : 'unavailable')
    }
  }
}
