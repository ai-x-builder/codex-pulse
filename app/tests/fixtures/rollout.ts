import type { TestContext } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexSource } from '../../src/server/adapters/codex/index.js'
import { Pulse } from '../../src/server/session.js'

export const A = '01912345-1111-7777-8800-123456789001'
export const B = '01912345-1111-7777-8800-123456789002'
export const a = { threadId: A }, b = { threadId: B }
export const privateValue = 'synthetic-secret-DA4XK'
export const header = (id = A) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/' + privateValue } }) + '\n'
export const event = (type: string, id = 'original', extra = {}) => JSON.stringify({
  timestamp: '2026-01-10T10:00:00Z', type: 'event_msg', payload: { type, turn_id: id, ...extra },
}) + '\n'

export async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'pulse test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'sessions')
  async function create(thread = A, content = header(thread) + event('task_started'), day = '2019/03/09') {
    const dir = join(root, day)
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'rollout-2019-03-09T12-34-56-' + thread + '.jsonl')
    await writeFile(path, content)
    return path
  }
  return { home, root, pulse: new Pulse(codexSource(home)), create }
}
