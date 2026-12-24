import { createHash, randomBytes } from 'node:crypto'
import type { Problem, PulseResult } from '../shared/protocol.js'
import { Rollout, SourceError } from './rollout.js'

function fail(error: Problem): PulseResult {
  return { ok: false, error, retryable: ['expired_cursor', 'pending', 'not_found', 'unavailable'].includes(error) }
}

function binding(meta?: Record<string, unknown>): string {
  const a = meta?.threadId
  const b = meta?.thread_id
  if (a === undefined && b === undefined) throw new SourceError('missing_context')
  if (a !== undefined && b !== undefined && a !== b) throw new SourceError('conflicting_context')
  const id = a === undefined ? b : a
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new SourceError('invalid_context')
  }
  return id.toLowerCase()
}

interface Observer {
  reader: Rollout
  expiry: NodeJS.Timeout
}

const ttl = 5 * 60_000

// One reader per open panel. Cursors are single-use and never contain an ID, path or byte offset.
export class Pulse {
  private observers = new Map<string, Observer>()

  constructor(private readonly home: string) {}

  private forget(cursor: string, entry: Observer) {
    clearTimeout(entry.expiry)
    this.observers.delete(cursor)
  }

  async query(meta?: Record<string, unknown>, cursor?: string): Promise<PulseResult> {
    try {
      const thread = binding(meta)
      let reader: Rollout
      if (cursor !== undefined) {
        const entry = this.observers.get(cursor)
        if (!entry) return fail('expired_cursor')
        if (entry.reader.thread !== thread) return fail('wrong_session')
        this.forget(cursor, entry) // claim before any asynchronous I/O
        reader = entry.reader
      } else {
        reader = new Rollout(this.home, thread)
      }
      const delta = await reader.read()
      const next = randomBytes(24).toString('base64url')
      const now = Date.now()
      if (this.observers.size >= 32) {
        const [key, oldest] = this.observers.entries().next().value!
        this.forget(key, oldest)
      }
      // No file watchers or background reads. Expire even if a panel disappears silently.
      const expiry = setTimeout(() => this.observers.delete(next), ttl).unref()
      this.observers.set(next, { reader, expiry })
      return {
        ok: true, cursor: next, updatedAt: now,
        session: createHash('sha256').update(thread).digest('hex').slice(0, 12),
        ...delta
      }
    } catch (err) {
      if (err instanceof SourceError) return fail(err.problem)
      switch ((err as NodeJS.ErrnoException)?.code) {
        case 'ENOENT': return fail('not_found')
        case 'EACCES': case 'EPERM': return fail('permission')
        case 'ELOOP': case 'ENOTDIR': return fail('unsafe_path')
        default: return fail('unavailable')
      }
    }
  }
}
