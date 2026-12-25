import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { SourceError, type SessionReader } from '../../source.js'
import { Timeline } from './timeline/index.js'

// Only examine directory entries, never open another rollout to choose a session.
async function locate(home: string, thread: string) {
  const root = join(await realpath(home), 'sessions')
  if ((await lstat(root)).isSymbolicLink()) throw new SourceError('unsafe_path')
  let dirs = [root]
  let link = false
  for (const pattern of [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/]) {
    const next: string[] = []
    for (const dir of dirs) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!pattern.test(entry.name)) continue
        if (entry.isSymbolicLink()) link = true
        if (entry.isDirectory()) next.push(join(dir, entry.name))
      }
    }
    dirs = next
  }
  let match: string | undefined
  for (const dir of dirs) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.name.startsWith('rollout-') || !entry.name.toLowerCase().endsWith('-' + thread + '.jsonl')) continue
      if (!entry.isFile()) throw new SourceError('unsafe_path')
      if (match) throw new SourceError('ambiguous')
      match = join(dir, entry.name)
    }
  }
  if (!match) throw new SourceError(link ? 'unsafe_path' : 'not_found')
  return match
}

// Revalidate parents and the opened inode before reading any bytes, even on a cache hit.
async function checkedOpen(path: string) {
  if (await realpath(path) !== path) throw new SourceError('unsafe_path')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    const named = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== named.dev || stat.ino !== named.ino ||
        await realpath(path) !== path) throw new SourceError('unsafe_path')
    return { file, stat }
  } catch (error) {
    await file.close()
    throw error
  }
}

const chunkSize = 64 * 1024
const maxLine = 4 * 1024 * 1024
const batchBytes = 1024 * 1024
const batchLines = 512
const decoder = new TextDecoder('utf-8', { fatal: true })

// Store hashes, not log text. Check the entire header, since its ID can be
// after a large instructions field. Also check for a rewritten cursor region.
async function fingerprint(file: FileHandle, start: number, end: number) {
  const buf = Buffer.allocUnsafe(end - start)
  const { bytesRead } = await file.read(buf, 0, buf.length, start)
  if (bytesRead !== buf.length) throw new SourceError('unavailable')
  return createHash('sha256').update(buf).digest('hex')
}

export class Rollout implements SessionReader {
  private path?: string
  private dirModified?: number
  private locatedAt = 0
  private more = false
  private identity?: string
  private headerEnd = 0
  private headerHash?: string
  private mark?: string
  private size = 0
  private modified = 0
  private offset = 0
  private skipping = false
  private skipped = 0
  private ownHistoryFrom = 0
  private events: Timeline

  constructor(private readonly home: string, private readonly thread: string) {
    this.events = new Timeline(thread)
  }

  async read() {
    try {
      return await this.readBatch()
    } catch (err) {
      if (err instanceof SourceError) throw err
      switch ((err as NodeJS.ErrnoException)?.code) {
        case 'ENOENT': throw new SourceError('not_found')
        case 'EACCES': case 'EPERM': throw new SourceError('permission')
        case 'ELOOP': case 'ENOTDIR': throw new SourceError('unsafe_path')
        default: throw new SourceError('unavailable')
      }
    }
  }

  private async readBatch() {
    // Keep a per-reader location. Recheck uniqueness on changes to the day
    // directory, and periodically for copies made in other date directories.
    if (!this.path || Date.now() - this.locatedAt > 60_000 ||
        (await lstat(dirname(this.path))).mtimeMs !== this.dirModified) {
      this.path = await locate(this.home, this.thread)
      this.locatedAt = Date.now()
      this.dirModified = (await lstat(dirname(this.path))).mtimeMs
    }
    const { file, stat } = await checkedOpen(this.path)
    try {
      const identity = [stat.dev, stat.ino, stat.birthtimeMs].join(':')
      const changed = stat.size !== this.size || stat.ctimeMs !== this.modified
      const reset = this.identity !== identity || stat.size < this.size || (changed && (
        stat.size === this.size ||
        this.headerHash !== await fingerprint(file, 0, this.headerEnd) ||
        this.mark !== await fingerprint(file, Math.max(0, this.offset - 4096), this.offset)
      ))
      if (reset) {
        this.events = new Timeline(this.thread)
        this.offset = 0
        this.skipping = false
        this.skipped = 0
        this.ownHistoryFrom = 0
        this.identity = identity
      }
      // Don't keep rereading a large unterminated line if no bytes changed.
      if (reset || this.more || changed) {
        this.more = await this.consume(file, stat.size)
        if (!this.offset) throw new SourceError('pending')
        this.mark = await fingerprint(file, Math.max(0, this.offset - 4096), this.offset)
        if (this.headerHash !== await fingerprint(file, 0, this.headerEnd)) throw new SourceError('invalid_header')
      }
      this.size = stat.size
      this.modified = stat.ctimeMs
      return { ...this.events.drain(), reset, more: this.more, skipped: this.skipped }
    } finally {
      await file.close()
    }
  }

  // Never decode partial UTF-8. At EOF leave the cursor before an unfinished line.
  // A line larger than the limit is discarded through its next newline, across polls.
  private async consume(file: FileHandle, size: number) {
    const start = this.offset
    let position = start
    let lines = 0
    let fragments: Buffer[] = []
    while (position < size) {
      const buf = Buffer.allocUnsafe(Math.min(size - position, chunkSize))
      const { bytesRead } = await file.read(buf, 0, buf.length, position)
      if (!bytesRead) throw new SourceError('unavailable')
      const data = buf.subarray(0, bytesRead)
      let from = 0
      while (from < data.length) {
        const nl = data.indexOf(10, from)
        const end = nl < 0 ? data.length : nl
        if (!this.skipping && position + end - this.offset > maxLine) {
          if (!this.offset) throw new SourceError('invalid_header')
          this.skipping = true
          this.skipped++
          this.events.invalidateUsage()
          fragments = []
        }
        if (nl < 0) {
          if (this.skipping) this.offset = position + end
          else fragments.push(data.subarray(from))
          break
        }
        if (!this.skipping) {
          const part = data.subarray(from, end)
          this.record(fragments.length ? Buffer.concat([...fragments, part]) : part)
        }
        fragments = []
        this.skipping = false
        from = end + 1
        this.offset = position + from
        if (++lines >= batchLines || this.offset - start >= batchBytes) return this.offset < size
      }
      position += bytesRead
      if (this.offset - start >= batchBytes) return this.offset < size
    }
    return false
  }

  private record(line: Buffer) {
    let record
    try {
      record = JSON.parse(decoder.decode(line))
    } catch {
      if (!this.offset) throw new SourceError('invalid_header')
      this.skipped++
      this.events.invalidateUsage()
      return
    }
    if (!this.offset) {
      const id = record?.payload?.id
      if (record?.type !== 'session_meta' || typeof id !== 'string' || id.toLowerCase() !== this.thread) {
        throw new SourceError('invalid_header')
      }
      this.headerEnd = line.length + 1
      this.headerHash = createHash('sha256').update(line).update('\n').digest('hex')
      // A child rollout can begin with the parent's inherited history,
      // including a second session_meta. Only accept an explicit boundary.
      const boundary = record.payload.subagent_history_start_ordinal
      if (boundary != null || record.payload.forked_from_id != null) this.events.invalidateUsage()
      if (boundary != null) {
        if (!Number.isSafeInteger(boundary) || boundary < 0) throw new SourceError('invalid_header')
        this.ownHistoryFrom = boundary
      }
      return
    }
    if (this.ownHistoryFrom > 0) {
      if (!Number.isSafeInteger(record?.ordinal)) throw new SourceError('invalid_header')
      if (record.ordinal < this.ownHistoryFrom) return
    }
    if (record?.type === 'session_meta' && record.payload?.id !== this.thread) {
      throw new SourceError('invalid_header')
    }
    this.events.ingest(record)
  }
}
