import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, chmod, link, readFile, readdir, rename, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PulseResult } from '../../src/shared/protocol.js'
import { codexSource } from '../../src/server/adapters/codex/index.js'
import { Pulse } from '../../src/server/session.js'
import { A, B, a, b, header, event, fixture, privateValue } from '../fixtures/rollout.js'

function ok(value: PulseResult) {
  assert.ok(value.ok, value.ok ? '' : value.error)
  return value
}

test('context required on every call, even with a valid cursor; no lookup fallback', async t => {
  const { create, pulse } = await fixture(t)
  await create()
  await create(B)
  for (const meta of [undefined, {}, { 'openai/session': A }, { sessionId: B }, { session_id: A }, { conversationId: A }]) {
    assert.deepEqual(await pulse.query(meta), { ok: false, error: 'missing_context', retryable: false })
  }
  for (const threadId of ['..', '/' + A, A + '\n', '../' + A, A + '.jsonl', '', null, [], 42]) {
    assert.deepEqual(await pulse.query({ threadId }), { ok: false, error: 'invalid_context', retryable: false })
  }
  assert.deepEqual(await pulse.query({ threadId: A, thread_id: B }), {
    ok: false, error: 'conflicting_context', retryable: false,
  })
  const first = ok(await pulse.query({ thread_id: A }))
  assert.deepEqual(await pulse.query(b, first.cursor), { ok: false, error: 'wrong_session', retryable: false })
  assert.equal((await pulse.query({}, first.cursor)).ok, false)
  const second = ok(await pulse.query({ thread_id: A, threadId: A }, first.cursor))
  assert.equal(first.session, second.session)
  assert.notEqual(first.cursor, second.cursor)
  assert.deepEqual(await pulse.query(a, first.cursor), { ok: false, error: 'expired_cursor', retryable: true })
  assert.deepEqual(await new Pulse(codexSource('/unreachable')).query(a, second.cursor), {
    ok: false, error: 'expired_cursor', retryable: true,
  })
})

test('same directory, independent A and B snapshots, reopens and single-use cursors', async t => {
  const { create, pulse } = await fixture(t)
  const file = await create()
  await create(B, header(B) + event('task_started') + event('task_failed'))
  const [first, other, same] = (await Promise.all([pulse.query(a), pulse.query(b), pulse.query(a)])).map(ok)
  assert.notEqual(first.session, other.session)
  assert.equal(other.turns[0].status, 'failed')
  assert.equal(first.turns[0].status, 'running')
  assert.deepEqual(first.events, same.events)
  await appendFile(file, event('task_complete') + event('task_started', 'second'))
  const replies = await Promise.all([pulse.query(a, first.cursor), pulse.query(a, first.cursor)])
  assert.equal(replies.filter(r => r.ok).length, 1)
  const delta = ok(replies.find(r => r.ok)!)
  assert.equal(delta.reset, false)
  assert.deepEqual(delta.turns.map(t => t.status), ['completed', 'running'])
  assert.deepEqual(ok(await pulse.query(a, same.cursor)).events, delta.events)
  assert.deepEqual(ok(await pulse.query(b, other.cursor)).events, [])
  const reopened = ok(await pulse.query(a))
  assert.equal(reopened.reset, true)
  assert.deepEqual(reopened.events, [...first.events, ...delta.events])
  assert.deepEqual(ok(await pulse.query(a, delta.cursor)).turns, [])
})

test('wait for header and final newline, match exact suffix and verify session_meta', async t => {
  const { create, pulse } = await fixture(t)
  const missing = { ok: false, error: 'not_found', retryable: true }
  assert.deepEqual(await pulse.query(a), missing)
  await create(B)
  assert.deepEqual(await pulse.query(a), missing)
  const file = await create(A, header().trim())
  assert.deepEqual(await pulse.query(a), { ok: false, error: 'pending', retryable: true })
  await appendFile(file, '\n')
  assert.deepEqual(ok(await pulse.query(a)).events, [])
  for (const body of ['{}\n', 'not json\n', event('task_started'), header(B)]) {
    await writeFile(file, body)
    assert.deepEqual(await pulse.query(a), { ok: false, error: 'invalid_header', retryable: false })
  }
  await writeFile(file, header())
  await create(A, header(), '2026/12/31')
  assert.deepEqual(await pulse.query(a), { ok: false, error: 'ambiguous', retryable: false })
})

test('file links, swapped ancestors and linked sessions root never escape the store', async t => {
  const { home, create, pulse, root } = await fixture(t)
  const file = await create()
  const outside = join(home, 'outside')
  await writeFile(outside, header() + event('task_complete'))
  const blocked = { ok: false, error: 'unsafe_path', retryable: false }
  const first = ok(await pulse.query(a))
  await unlink(file)
  await symlink(outside, file)
  assert.deepEqual(await pulse.query(a), blocked)
  assert.deepEqual(await pulse.query(a, first.cursor), blocked)
  await unlink(file)
  await link(outside, file)
  assert.deepEqual(await pulse.query(a), blocked)
  await unlink(file)
  await create()
  const next = ok(await pulse.query(a))
  await rename(join(root, '2019'), join(home, 'moved'))
  await symlink(join(home, 'moved'), join(root, '2019'))
  assert.deepEqual(await pulse.query(a, next.cursor), blocked)
  assert.deepEqual(await pulse.query(a), blocked)
  await rename(root, root + '-old')
  await symlink(root + '-old', root)
  assert.deepEqual(await pulse.query(a), blocked)
})

for (const code of ['ENOTDIR', 'ELOOP']) {
  test(`refresh stops on ${code} when an ancestor of a cached rollout changes`, async t => {
    const { home, root, create, pulse } = await fixture(t)
    await create()
    const { cursor } = ok(await pulse.query(a))
    const year = join(root, '2019')
    await rename(year, join(home, 'moved'))
    if (code === 'ENOTDIR') await writeFile(year, '')
    else await symlink(year, year)
    assert.deepEqual(await pulse.query(a, cursor), { ok: false, error: 'unsafe_path', retryable: false })
  })
}

test('permission errors stay distinct from an absent rollout', { skip: process.getuid?.() === 0 }, async t => {
  const { create, pulse } = await fixture(t)
  const file = await create()
  await chmod(file, 0)
  try {
    assert.deepEqual(await pulse.query(a), { ok: false, error: 'permission', retryable: false })
  } finally {
    await chmod(file, 0o600)
  }
})

test('byte cursors preserve split UTF-8 across writes and read chunks; bad/unknown lines do not block', async t => {
  const { create, pulse, home } = await fixture(t)
  const file = await create()
  let reply = ok(await pulse.query(a))
  const payload = Buffer.from(event('task_complete', 'original', { last_agent_message: '进度' + privateValue }))
  const padding = Buffer.alloc(65535 - payload.indexOf('进度'), 32)
  const bytes = Buffer.concat([padding, payload])
  await appendFile(file, bytes.subarray(0, 65536))
  reply = ok(await pulse.query(a, reply.cursor))
  assert.deepEqual(reply.events, [])
  assert.equal(reply.skipped, 0)
  assert.equal(reply.more, false)
  await appendFile(file, bytes.subarray(65536))
  await appendFile(file, Buffer.from([255, 10]))
  await appendFile(file, 'bad-' + privateValue + '\nnull\n' + event('unknown') + event('task_started', 'later'))
  reply = ok(await pulse.query(a, reply.cursor))
  assert.equal(reply.skipped, 2)
  assert.deepEqual(reply.turns.map(t => t.status), ['completed', 'running'])
  assert.deepEqual((await readdir(home)), ['sessions'])
  const wire = JSON.stringify(reply)
  for (const value of [privateValue, home, '进度', A, 'original']) assert.ok(!wire.includes(value))
  assert.equal((await readFile(file)).includes(bytes), true)
})

test('bounded replay across large logs and oversized lines, with no duplicate upserts', async t => {
  const { create, pulse } = await fixture(t)
  const file = await create(A, header() + event('task_started') + event('task_started').repeat(1800)
    + event('message', 'original', { message: privateValue.repeat(4000) }).repeat(120))
  await appendFile(file, 'x'.repeat(5 * 1024 * 1024))
  const events = []
  let reply = ok(await pulse.query(a))
  for (let batches = 0; ; batches++) {
    assert.ok(batches < 30)
    events.push(...reply.events)
    if (!reply.more) {
      assert.ok(batches >= 8)
      break
    }
    reply = ok(await pulse.query(a, reply.cursor))
    assert.equal(reply.reset, false)
  }
  assert.equal(events.length, 1)
  assert.equal(reply.skipped, 1)
  await appendFile(file, event('turn_aborted') + event('task_complete'))
  const last = ok(await pulse.query(a, reply.cursor))
  assert.equal(last.skipped, 1)
  assert.equal(last.turns[0].status, 'completed')
  assert.equal(last.events.length, 1)
})

const count = (input: number, id = 'original') => event('token_count', id, {
  info: { total_token_usage: { input_tokens: input, output_tokens: 5, total_tokens: input + 5, extra: privateValue } },
})

test('token baselines survive pagination and refresh, and restart on file replay', async t => {
  const { create, pulse } = await fixture(t)
  const file = await create(A, header() + event('task_started') + count(10) + event('unknown').repeat(509)
    + count(20) + event('task_complete') + event('task_started', 'next') + count(45, 'next'))
  const first = ok(await pulse.query(a))
  assert.equal(first.more, true)
  assert.equal(first.turns[0].usage?.total, 15)
  const next = ok(await pulse.query(a, first.cursor))
  assert.deepEqual(next.turns.map(t => t.usage?.total), [25, 25])
  assert.ok(!JSON.stringify(next).includes(privateValue))
  await appendFile(file, count(45, 'next'))
  const repeated = ok(await pulse.query(a, next.cursor))
  assert.deepEqual(repeated.turns, [])
  await writeFile(file, header() + event('task_started') + count(3))
  const reset = ok(await pulse.query(a, repeated.cursor))
  assert.equal(reset.reset, true)
  assert.deepEqual(reset.turns[0].usage, { total: 8, input: 3, output: 5 })
})

test('skipping a broken line invalidates usage until a new baseline is available', async t => {
  const { create, pulse } = await fixture(t)
  const file = await create(A, header() + event('task_started') + count(10))
  const first = ok(await pulse.query(a))
  assert.equal(first.turns[0].usage?.total, 15)
  await appendFile(file, 'broken\n' + count(30) + event('task_complete') + event('task_started', 'next') + count(40, 'next'))
  const next = ok(await pulse.query(a, first.cursor))
  assert.equal(next.skipped, 1)
  assert.deepEqual(next.turns.map(t => t.usage?.total), [undefined, 10])
})

test('truncation, in-place regrowth, inode replacement and session mismatch invalidate cached state', async t => {
  const { create, pulse } = await fixture(t)
  const file = await create()
  let reply = ok(await pulse.query(a))
  await writeFile(file, header())
  reply = ok(await pulse.query(a, reply.cursor))
  assert.equal(reply.reset, true)
  assert.equal(reply.events.length, 0)
  await appendFile(file, event('task_started') + event('task_complete'))
  reply = ok(await pulse.query(a, reply.cursor))
  assert.equal(reply.reset, false)
  await writeFile(file, header() + event('task_started', 'new') + event('turn_aborted', 'new') + event('unknown'))
  reply = ok(await pulse.query(a, reply.cursor))
  assert.equal(reply.reset, true)
  assert.equal(reply.turns[0].status, 'interrupted')
  await writeFile(file + '.new', header() + event('task_started'))
  await rename(file + '.new', file)
  reply = ok(await pulse.query(a, reply.cursor))
  assert.equal(reply.reset, true)
  assert.equal(reply.turns[0].status, 'running')
  await writeFile(file, header(B) + event('task_started') + event('task_complete'))
  assert.deepEqual(await pulse.query(a, reply.cursor), { ok: false, error: 'invalid_header', retryable: false })
})

test('conflicting thread IDs on either side of a nested event cannot create turns or update calls', async t => {
  const { create, pulse } = await fixture(t)
  const file = await create(A, header())
  const first = ok(await pulse.query(a))
  const command = { type: 'CommandExecution', id: 'cmd', command: ['git'] }
  const records = []
  for (const type of ['item_started', 'item_completed']) {
    for (const field of ['thread_id', 'threadId']) {
      const other = { ...command, [field]: B }
      records.push(
        event(type, 'foreign', { item: other }),
        event(type, 'foreign', { thread_id: A, item: other }),
        event(type, 'foreign', { [field]: B, item: { ...command, threadId: A } }),
        event(type, 'foreign', { item: { ...command, thread_id: A, threadId: B } }),
      )
    }
  }
  await appendFile(file, records.join(''))
  const skipped = ok(await pulse.query(a, first.cursor))
  assert.deepEqual(skipped.turns, [])
  assert.deepEqual(skipped.events, [])
  await appendFile(file,
    event('item_started', 'own', { threadId: A, item: { ...command, thread_id: A } }) +
    event('item_completed', 'own', { item: { ...command, threadId: B, status: 'failed' } }) +
    event('item_completed', 'own', { item: { type: 'SubAgentActivity', agent_thread_id: B, kind: 'started' } }))
  const accepted = ok(await pulse.query(a, skipped.cursor))
  assert.deepEqual(accepted.turns.map(turn => turn.id), ['t1'])
  assert.deepEqual(accepted.events.map(row => [row.kind, row.status]), [['tool', 'running'], ['agent', 'running']])
})

test('a child rollout skips inherited parent history using its explicit ordinal boundary', async t => {
  const { create, pulse } = await fixture(t)
  const line = (ordinal: number, value: string) => JSON.stringify({ ordinal, ...JSON.parse(value) }) + '\n'
  const file = await create(A,
    line(0, JSON.stringify({ type: 'session_meta', payload: { id: A, subagent_history_start_ordinal: 4 } }))
    + line(1, header(B)) + line(2, event('task_started', 'parent')) + line(3, event('task_failed', 'parent'))
    + line(4, event('task_started', 'child')) + line(5, count(500, 'child')))
  const result = ok(await pulse.query(a))
  assert.deepEqual(result.turns.map(t => t.status), ['running'])
  assert.equal(result.turns[0].usage, undefined)
  assert.equal(result.events.length, 1)
  await appendFile(file, event('task_complete', 'parent'))
  assert.deepEqual(await pulse.query(a, result.cursor), { ok: false, error: 'invalid_header', retryable: false })
})

test('an in-place rewrite cannot hide a changed session ID deep inside a large header', async t => {
  const { create, pulse } = await fixture(t)
  const body = (id: string) =>
    JSON.stringify({ type: 'session_meta', payload: { instructions: 'x'.repeat(100_000), id } }) + '\n'
      + event('task_started') + event('message', 'original', { text: 'y'.repeat(8000) })
  const file = await create(A, body(A))
  const first = ok(await pulse.query(a))
  await writeFile(file, body(B) + event('task_complete'))
  assert.deepEqual(await pulse.query(a, first.cursor), { ok: false, error: 'invalid_header', retryable: false })
})

test('directory changes invalidate cached locations, including a new duplicate', async t => {
  const { create, pulse } = await fixture(t)
  const file = await create()
  const first = ok(await pulse.query(a))
  await writeFile(file.replace('12-34-56', '12-34-57'), header())
  assert.deepEqual(await pulse.query(a, first.cursor), { ok: false, error: 'ambiguous', retryable: false })
})
