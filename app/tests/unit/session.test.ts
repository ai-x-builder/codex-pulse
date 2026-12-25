import test from 'node:test'
import assert from 'node:assert/strict'
import { Pulse } from '../../src/server/session.js'
import { SourceError, type ActivitySource } from '../../src/server/source.js'
import { pulseResultSchema, type PulseResult } from '../../src/shared/protocol.js'

function snapshot(result: PulseResult) {
  assert.ok(result.ok)
  assert.match(result.session, /^[a-z0-9]{1,16}$/i)
  assert.match(result.cursor, /^[a-zA-Z0-9_-]{32}$/)
  assert.doesNotMatch(JSON.stringify(result), /private-room|host-grant/)
  return result
}

test('each poll rebinds host metadata and resumes only the reader that owns the cursor', async () => {
  const first = { grant: 'host-grant-1' }
  const other = { grant: 'host-grant-2' }
  const grants = new Map([[first.grant, 'private-room:A'], [other.grant, 'private-room:B']])
  let opens = 0
  const source: ActivitySource = {
    bind(meta) {
      const key = typeof meta?.grant === 'string' && grants.get(meta.grant)
      if (!key) throw new SourceError('invalid_context')
      return {
        key,
        open() {
          opens++
          let reads = 0
          return {
            async read() {
              const skipped = reads++
              return { reset: skipped === 0, more: false, turns: [], events: [], skipped }
            },
          }
        },
      }
    },
  }
  const pulse = new Pulse(source)
  const a = snapshot(await pulse.query(first))
  const b = snapshot(await pulse.query(other))
  const secondPanel = snapshot(await pulse.query(first))
  assert.notEqual(a.session, b.session)
  assert.equal(a.session, secondPanel.session)
  assert.notEqual(a.cursor, secondPanel.cursor)
  assert.equal(a.reset, true)

  grants.delete(first.grant)
  assert.deepEqual(await pulse.query(first, a.cursor), { ok: false, error: 'invalid_context', retryable: false })
  assert.deepEqual(await pulse.query(other, a.cursor), { ok: false, error: 'wrong_session', retryable: false })

  const renewed = { grant: 'host-grant-3' }
  grants.set(renewed.grant, 'private-room:A')
  const update = snapshot(await pulse.query(renewed, a.cursor))
  assert.equal(update.session, a.session)
  assert.notEqual(update.cursor, a.cursor)
  assert.equal(update.reset, false)
  assert.equal(update.skipped, 1)
  assert.equal(snapshot(await pulse.query(renewed, secondPanel.cursor)).skipped, 1)
  assert.equal(snapshot(await pulse.query(other, b.cursor)).skipped, 1)
  assert.equal(opens, 3)
})

test('only normalized fields cross the source boundary, including plans and usage', async () => {
  const key = 'private-room:A'
  const usage = { total: 40, input: 30, cached: 20, output: 10, reasoning: 5 }
  const delta = {
    reset: true, more: false, skipped: 0, session: key, internal: key,
    turns: [{ id: 't1', number: 1, status: 'running' as const, prompt: key, usage: { ...usage, raw: key } }],
    events: [{
      id: 'e1', turnId: 't1', at: 100, kind: 'tool' as const, status: 'completed' as const,
      title: 'Plan', plan: { completed: 1, total: 2, steps: [key] }, output: key,
    }],
  }
  const pulse = new Pulse({
    bind: () => ({ key, open: () => ({ read: async () => delta }) }),
  })
  const result = snapshot(await pulse.query())
  assert.deepEqual(result.turns, [{ id: 't1', number: 1, status: 'running', usage }])
  assert.deepEqual(result.events[0].plan, { completed: 1, total: 2 })

  delta.events[0].plan.completed = 3
  const invalid = { ok: false, error: 'invalid_data', retryable: false }
  assert.deepEqual(await pulse.query(undefined, result.cursor), invalid)
  assert.deepEqual(await pulse.query(undefined, result.cursor), { ok: false, error: 'expired_cursor', retryable: true })
  assert.deepEqual(await pulse.query(), invalid)
})

test('both boundaries reject inconsistent or unsafe turn usage', async () => {
  const turn = { id: 't1', number: 1, status: 'running' as const }
  const usage = { total: 12, input: 10, output: 2 }
  const delta = { reset: false, more: false, skipped: 0, turns: [{ ...turn, usage }], events: [] }
  const pulse = new Pulse({ bind: () => ({ key: 'private-room:A', open: () => ({ read: async () => delta }) }) })
  const valid = snapshot(await pulse.query())
  for (const patch of [
    { total: 13 }, { cached: 11 }, { reasoning: 3 }, { cached: -1 }, { output: 1.5, input: 10.5 },
    { input: Number.MAX_SAFE_INTEGER, total: Number.MAX_SAFE_INTEGER + 2 },
  ]) {
    delta.turns[0].usage = { ...usage, ...patch }
    assert.equal(pulseResultSchema.safeParse({ ...valid, turns: delta.turns }).success, false)
    assert.deepEqual(await pulse.query(), { ok: false, error: 'invalid_data', retryable: false })
  }
})

test('source failures return only public problem codes and retry flags', async () => {
  const pulse = new Pulse({
    bind: () => ({
      key: 'private-room:A',
      open: () => ({ async read() { throw new Error('private-room:A read failed') } }),
    }),
  })
  assert.deepEqual(await pulse.query(), { ok: false, error: 'unavailable', retryable: true })
})
