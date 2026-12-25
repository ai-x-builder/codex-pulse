import test from 'node:test'
import assert from 'node:assert/strict'
import { Timeline } from '../../src/server/adapters/codex/timeline/index.js'
import { identify } from '../../src/server/adapters/codex/timeline/evidence.js'
import { filterCountsFor, headline, latestEntry, project, rowsFor } from '../../src/panel/projection.js'
import type { PulseEvent } from '../../src/shared/protocol.js'

const secret = 'private-marker-XYZ'
const request = (id: string, input: string, turn_id = 'one') => ({
  timestamp: 10, type: 'response_item',
  payload: { type: 'custom_tool_call', name: 'exec', call_id: id, input, turn_id },
})
const wrapper = (id: string, command: string) => request(id,
  'text(await tools.exec_command({cmd:' + JSON.stringify(command) + ', login: false}))')
const result = (id: string, status = 'completed', extra?: object) => ({
  timestamp: 30, type: 'response_item', payload: {
    type: 'custom_tool_call_output', turn_id: 'one', call_id: id, output: [
      { type: 'input_text', text: 'Script ' + status + '\nWall time 0.1 seconds\nOutput:\n' },
      { type: 'input_text', text: JSON.stringify(extra ?? { output: secret }) },
    ],
  },
})
const command = (id: string, line: string, extra = {}, turn_id = 'one') => ({
  timestamp: 20, type: 'event_msg', payload: {
    type: 'item_completed', turn_id, item: {
      type: 'CommandExecution', id: 'exec-' + id, source: 'unified_exec_startup', process_id: '42',
      command: ['/bin/zsh', '-lc', line], duration_ms: 7, exit_code: 0, ...extra,
    },
  },
})
function read(...records: unknown[]) {
  const t = new Timeline('parent')
  for (const record of records) t.ingest(record)
  return t.drain().events
}

const compactTools = (view: ReturnType<typeof project>) =>
  rowsFor(view, 'all', false).filter(row => row.entry.item.kind === 'tool')

test('safe operation labels cover common subcommands without exposing operands', () => {
  for (const [cmd, expected] of [
    ['npm ci', 'Install dependencies'], ['npm install', 'Install dependencies'],
    ['cd app && npm run build', 'Build project'], ['pnpm test', 'Run tests'],
    ['npm run test:unit', 'Run unit tests'], ['npm run test:integration', 'Run integration tests'],
    ['npm run test:e2e', 'Run end-to-end tests'], ['npm run typecheck', 'Run type check'],
    ['git diff --stat', 'Inspect changes'], ['git status', 'Check Git status'],
    ['rg --files', 'List files'], ['rg find', 'Search code'], ['ls -lah', 'List files'],
    ['cat file', 'Read file'], ['node --test', 'Run tests'], ['npm run verify', 'Run checks'],
  ]) {
    const [item] = read(command('one', cmd + ' /' + secret))
    assert.equal(headline(item), expected)
    assert.ok(!JSON.stringify(item).includes(secret))
  }
  assert.equal(identify({ name: 'apply_patch' }, 'customtoolcall')?.action, 'Edit files')
  const [custom] = read(command('unknown', 'npm run ' + secret))
  assert.equal(custom.action, 'Run npm script')
  assert.ok(!JSON.stringify(custom).includes(secret))
  for (const cmd of ['npm', 'npm run', 'npm run $SCRIPT', 'echo npm test', 'git diff; npm test', 'npm ci || true',
    'npm install --dry-run', 'npm test | tee file', 'npm test --help', 'git ' + secret]) {
    assert.equal(read(command('two', cmd))[0].action, undefined)
  }
})

test('a successful wrapper never masks a failed child, even across multiple batches', () => {
  const t = new Timeline('parent')
  const cmd = 'npm test -- ' + secret
  t.ingest(wrapper('private-call', cmd))
  const [pending] = t.drain().events
  assert.equal(headline(pending), 'Run tests')
  assert.equal(pending.status, 'running')
  const child = command('one', cmd, { exit_code: 2 })
  t.ingest(child)
  const [failed] = t.drain().events
  assert.equal(failed.parentId, pending.id)
  t.ingest(result('private-call'))
  const [done] = t.drain().events
  assert.equal(done.id, pending.id)
  assert.equal(done.status, 'completed')
  const view = project([done, failed])
  assert.deepEqual(view.compact.map(e => [headline(e.item), e.item.status, e.item.durationMs]),
    [['Run tests', 'failed', 7]])
  assert.equal(view.compact[0].via, done)
  assert.equal(view.counts.failed, 1)
  assert.equal(view.counts.completed, 0)
  assert.equal(rowsFor(view, 'all', true).length, 2)
  assert.equal(rowsFor(view, 'issue', false).length, 1)
  assert.doesNotMatch(JSON.stringify(view), /private-|exec-one|cmd|[a-f0-9]{64}/)
  t.ingest(child)
  t.ingest(result('private-call'))
  assert.deepEqual(t.drain().events, [])
})

test('only explicit links or unique literal commands inside one invocation are folded', () => {
  const code = 'text(await tools.exec_command({cmd:"ls"}))'
  for (const bad of [JSON.stringify(code), 'if (false) ' + code, '/* ' + code + ' */',
    'await tools.exec_command({cmd:value})', 'await tools.exec_command({cmd:"ls",...other})',
    'await tools.exec_command({cmd:"ls",cmd:"pwd"})', 'await tools.exec_command({cmd:"ls"}', 'other();' + code]) {
    assert.equal(read(request('one', bad), command('two', 'ls'))[1].parentId, undefined)
  }
  for (const records of [
    [wrapper('a', 'ls'), command('b', 'ls', {}, 'two')],
    [wrapper('a', 'ls'), command('b', 'ls -a')],
    [wrapper('a', 'ls'), command('b', 'ls', { source: 'user' })],
    [wrapper('a', 'ls'), result('a'), command('b', 'ls')],
    [wrapper('a', 'ls'), wrapper('b', 'ls'), command('c', 'ls')],
  ]) assert.equal(read(...records).at(-1)?.parentId, undefined)
  const rows = read(request('a', 'arbitrary()'), command('b', 'ls', { parent_call_id: 'a' }), result('a', 'failed'))
  assert.equal(rows[1].parentId, rows[0].id)
  assert.equal(project(rows).compact.length, 2, 'independent wrapper failures remain visible')
})

test('two commands keep separate outcomes, and background process IDs require the same command', () => {
  const multiple = read(request('a', 'const r = await tools.exec_command({cmd:"ls"}); text(r); await tools.exec_command({cmd:"cat f"})'),
    command('b', 'ls'), command('c', 'cat f', { exit_code: 1 }), result('a'))
  assert.deepEqual(project(multiple).compact.map(e => [headline(e.item), e.item.status]),
    [['List files', 'completed'], ['Read file', 'failed']])
  const pending = [wrapper('a', 'ls'), result('a', 'completed', { session_id: 42 })]
  const [job] = project(read(...pending)).compact
  assert.equal(job.item.status, 'running')
  assert.equal(job.item.parentId, 'e1')
  const finished = project(read(...pending, command('b', 'ls'))).compact
  assert.equal(finished.length, 1)
  assert.equal(finished[0].item.id, job.item.id)
  assert.equal(finished[0].item.status, 'completed')
  assert.equal(read(...pending, command('b', 'pwd')).at(-1)?.parentId, undefined)
  assert.equal(read(...pending, command('b', 'ls', { process_id: '43' })).at(-1)?.parentId, undefined)
})

test('explicit parents consume the matching command before or after a background return', () => {
  const start = wrapper('a', 'npm test')
  const returned = result('a', 'completed', { session_id: 42 })
  for (const field of ['parent_call_id', 'parentCallId']) for (const outer of [false, true]) {
    const child = command('b', 'npm test', { exit_code: 2 })
    Object.assign(outer ? child.payload : child.payload.item, { [field]: 'a' })
    const started = { ...child, payload: { ...child.payload, type: 'item_started' } }
    for (const records of [[start, returned, child], [start, child, returned], [start, started, returned, child]]) {
      const view = project(read(...records))
      assert.deepEqual(view.compact.map(e => [e.item.id, e.item.status, e.via?.id]), [['e2', 'failed', 'e1']])
      assert.equal(view.counts.running, 0)
      assert.equal(view.counts.failed, 1)
    }
    const other = command('unrelated', 'npm test', { process_id: '81' })
    assert.equal(read(start, child, other).at(-1)?.parentId, undefined)
  }
  // An explicit parent must not consume another wrapper's pending match.
  const conflict = command('conflict', 'npm test', { parent_call_id: 'different' })
  const correct = command('actual', 'npm test', { parent_call_id: 'a', exit_code: 1 })
  const events = read(start, returned, conflict, correct)
  assert.deepEqual(events.map(e => e.status), ['completed', 'failed', 'completed'])
  assert.notEqual(events[1].parentId, events[2].parentId)
})

test('a process that starts before the script returns can finish through an empty poll', () => {
  const start = wrapper('a', 'npm test')
  const returned = result('a', 'completed', { session_id: 42 })
  const poll = { timestamp: 40, type: 'response_item', payload: {
    type: 'function_call', turn_id: 'one', name: 'write_stdin', call_id: 'poll', arguments: { session_id: 42, chars: '' },
  } }
  const output = { timestamp: 50, type: 'response_item', payload: {
    type: 'function_call_output', turn_id: 'one', call_id: 'poll', output: { session_id: 42, exit_code: 1 },
  } }
  for (const parent_call_id of ['a', undefined]) {
    const child = command('b', 'npm test', { parent_call_id, exit_code: 1 })
    const launch = { ...child, payload: { ...child.payload, type: 'item_started',
      item: { ...child.payload.item, exit_code: null } } }
    for (const pending of [[start, launch, returned], [start, returned, launch]]) {
      for (const tail of [[], [child]]) {
        const view = project(read(...pending, poll, output, ...tail))
        assert.deepEqual(view.compact.map(e => [e.item.id, e.item.action, e.item.status]), [['e2', 'Run tests', 'failed']])
      }
    }
    const other = command('other', 'npm test', { parent_call_id, process_id: '43' })
    for (const records of [[start, other, returned], [start, returned, other]]) {
      const view = project(read(...records, poll, output))
      assert.equal(view.counts.completed, 1)
      assert.equal(view.counts.failed, 1)
      assert.equal(view.compact.every(e => e.item.action === 'Run tests'), true)
      assert.equal(view.compact.find(e => e.item.status === 'completed')?.via?.id, parent_call_id ? 'e1' : undefined)
    }
  }
})

test('a returned process ID resolves competing identical commands in any arrival order', () => {
  const start = wrapper('a', 'npm test')
  const done = result('a', 'completed', { session_id: 42 })
  for (const first of ['a', undefined]) for (const second of ['a', undefined]) {
    const one = command('one', 'npm test', { parent_call_id: first, process_id: '43' })
    const two = command('two', 'npm test', { parent_call_id: second, exit_code: 1 })
    for (const [a, b] of [[one, two], [two, one]]) {
      for (const steps of [[done, a, b], [a, done, b], [a, b, done]]) {
        const { compact } = project(read(start, ...steps))
        assert.equal(compact.length, 2)
        assert.equal(compact.find(e => e.item.status === 'failed')?.via?.id, 'e1')
        assert.equal(compact.find(e => e.item.status === 'completed')?.via?.id, first ? 'e1' : undefined)
      }
    }
  }
})

test('a partial startup can supply its process ID on completion', () => {
  const start = wrapper('a', 'ls')
  const done = result('a', 'completed', { session_id: 42 })
  for (const parent_call_id of ['a', undefined]) {
    const child = command('b', 'ls', { parent_call_id, exit_code: 1 })
    const launch = { ...child, payload: { ...child.payload, type: 'item_started',
      item: { ...child.payload.item, process_id: undefined, exit_code: null } } }
    for (const steps of [[done, launch], [launch, done]]) {
      for (const omit of [false, true]) {
        const completion = omit ? { ...child, payload: { ...child.payload,
          item: { ...child.payload.item, command: undefined, source: undefined } } } : child
        const { compact } = project(read(start, ...steps, completion))
        assert.deepEqual(compact.map(e => [e.via?.id, e.item.action, e.item.status]), [['e1', 'List files', 'failed']])
      }
      for (const other of [command('b', 'ls', { process_id: '43' }), command('b', 'pwd')]) {
        const view = project(read(start, ...steps, other))
        assert.equal(view.counts.running, 1)
        assert.equal(view.counts.completed, 1)
      }
    }
  }
})

test('a partial startup remains visible if the wrapper never supplies a session', () => {
  const end = { type: 'event_msg', timestamp: 90, payload: { type: 'task_complete', turn_id: 'one' } }
  for (const parent_call_id of ['a', undefined]) for (const status of ['completed', 'failed', undefined]) {
    const t = new Timeline('parent')
    t.ingest(wrapper('a', 'ls'))
    const child = command('b', 'ls', { parent_call_id, process_id: undefined, exit_code: null })
    t.ingest({ ...child, payload: { ...child.payload, type: 'item_started' } })
    t.drain()
    if (status) {
      t.ingest(result('a', status))
      assert.equal(t.drain().events.find(e => e.action === 'List files')?.status, 'running')
    }
    t.ingest(end)
    const job = t.drain().events.find(e => e.title === 'Shell · ls')
    assert.equal(job?.at, child.timestamp)
    assert.equal(job?.status, 'unknown')
  }
})

test('late background results update the same row after the turn ends, even across polls and batches', () => {
  const poll = { timestamp: 45, type: 'response_item', payload: {
    type: 'function_call', turn_id: 'one', name: 'write_stdin', call_id: 'poll', arguments: { session_id: 42, chars: '' },
  } }
  const answer = { timestamp: 50, type: 'response_item', payload: {
    type: 'function_call_output', turn_id: 'one', call_id: 'poll', output: { session_id: 42, exit_code: 1 },
  } }
  for (const type of ['task_complete', 'turn_failed', 'turn_aborted']) {
    for (const polled of [false, true]) for (const partial of [false, true]) for (const explicit of [false, true]) {
      const t = new Timeline('parent')
      const events = new Map<string, PulseEvent>()
      const push = (record: unknown) => {
        t.ingest(record)
        const delta = t.drain()
        for (const row of delta.events) events.set(row.id, row)
        return delta
      }
      push(wrapper('a', 'npm test'))
      push(result('a', 'completed', { session_id: 42 }))
      const job = project([...events.values()]).compact[0].item
      const item = command('b', 'npm test', { parent_call_id: explicit ? 'a' : undefined, exit_code: 1 }).payload.item
      if (partial) push({ timestamp: 40, type: 'event_msg', payload: {
        type: 'item_started', turn_id: 'one', item: { ...item, process_id: undefined, exit_code: null },
      } })
      if (polled) { push(poll); push(answer) }
      push({ timestamp: 60, type: 'event_msg', payload: { type, turn_id: 'one' } })
      assert.equal(events.get(job.id)?.status, polled ? 'failed' : 'unknown')

      const late = { timestamp: 70, type: 'event_msg', payload: {
        type: 'item_completed', turn_id: 'one',
        item: partial ? { type: item.type, id: item.id, process_id: '42', exit_code: 1 } : item,
      } }
      assert.deepEqual(push(late).turns, [])
      const view = project([...events.values()])
      assert.deepEqual(compactTools(view).map(row => [row.id, row.entry.item.status]), [[job.id, 'failed']])
      assert.equal(view.counts.failed, 1)
      assert.equal(view.counts.unknown, 0)
      assert.deepEqual(push(late), { turns: [], events: [] })
    }
  }
})

test('late results stay with their turn when the next turn reuses all command identifiers', () => {
  const t = new Timeline('parent')
  const launch = (turn_id: string) => {
    for (const record of [wrapper('a', 'ls'), result('a', 'completed', { session_id: 42 })]) {
      t.ingest({ ...record, payload: { ...record.payload, turn_id } })
    }
    return project(t.drain().events).compact[0].item
  }
  const first = launch('one')
  t.ingest({ timestamp: 40, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'one' } })
  t.drain()
  const second = launch('two')
  assert.notEqual(first.id, second.id)
  t.ingest(command('b', 'ls', { exit_code: 1 }, 'one'))
  assert.deepEqual(t.drain().events.map(e => [e.turnId, e.id, e.status]), [[first.turnId, first.id, 'failed']])
  t.ingest(command('b', 'ls', {}, 'two'))
  assert.deepEqual(t.drain().events.map(e => [e.turnId, e.id, e.status]), [[second.turnId, second.id, 'completed']])
})

test('closing a turn drops speculative links and keeps the evidence checks for deferred commands', () => {
  const end = { timestamp: 40, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'one' } }
  const start = wrapper('a', 'ls')
  assert.equal(read(start, end, command('b', 'ls')).at(-1)?.parentId, undefined)
  for (const conflict of [command('other', 'pwd'), command('other', 'ls', { process_id: '43' }),
    command('other', 'ls', { parent_call_id: 'different' })]) {
    const events = read(start, result('a', 'completed', { session_id: 42 }), end, conflict, command('b', 'ls'))
    const tools = compactTools(project(events))
    assert.equal(tools.length, 2)
    assert.equal(tools[0].entry.item.status, 'completed')
    assert.equal(tools[0].entry.via?.id, events[0].id)
    assert.equal(tools[1].entry.via, undefined)
  }
})

test('a conflicting late completion cannot claim another background process', () => {
  for (const conflict of ['parent', 'command', 'source']) {
    const t = new Timeline('parent')
    const second = conflict === 'command' ? 'ls' : 'npm test'
    t.ingest(wrapper('a', 'npm test'))
    t.ingest(result('a', 'completed', { session_id: 42 }))
    t.ingest(wrapper('b', second))
    t.ingest(result('b', 'completed', { session_id: 43 }))
    const jobs = project(t.drain().events).compact.map(e => e.item.id)
    const start = command('partial', 'npm test', { parent_call_id: conflict === 'command' ? undefined : 'a' })
    t.ingest({ ...start, payload: { ...start.payload, type: 'item_started',
      item: { ...start.payload.item, process_id: undefined, exit_code: null } } })
    t.ingest({ timestamp: 40, type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'one' } })
    t.drain()
    const late = command('partial', second, { process_id: '43', exit_code: 1,
      ...(conflict === 'parent' ? { parent_call_id: 'b', command: undefined, source: undefined } : {}),
      ...(conflict === 'source' ? { process_id: '42', source: 'user' } : {}) })
    t.ingest(late)
    const [independent] = t.drain().events
    assert.equal(independent.status, 'failed')
    assert.ok(!jobs.includes(independent.id))
    assert.equal(independent.parentId, undefined)
    t.ingest(late)
    assert.deepEqual(t.drain().events, [])
    t.ingest(command('first', 'npm test'))
    t.ingest(command('second', second, { process_id: '43' }))
    assert.deepEqual(t.drain().events.map(e => [e.id, e.status]), jobs.map(id => [id, 'completed']))
  }
})

test('partial command sources must agree in either order when both are present', () => {
  const sources = [undefined, 'unified_exec_startup', 'unified_exec_interaction', 'user']
  for (const start of sources) for (const finish of sources) {
    const launch = command('partial', 'ls', { parent_call_id: 'a', source: start, process_id: undefined })
    const end = { timestamp: 40, type: 'event_msg', payload: { type: 'turn_completed', turn_id: 'one' } }
    const late = command('partial', 'ls', { source: finish, command: undefined, exit_code: 1 })
    const events = read(wrapper('a', 'ls'), result('a', 'completed', { session_id: 42 }),
      { ...launch, payload: { ...launch.payload, type: 'item_started' } }, end, late)
    const conflict = start != null && finish != null && start !== finish
    assert.deepEqual(compactTools(project(events)).map(e => e.entry.item.status),
      conflict ? ['unknown', 'failed'] : ['failed'], start + ' -> ' + finish)
  }
})

test('only empty polls with a matching process and an execution result update the original action', () => {
  const call = (call_id: string, name: string, args: object, turn_id = 'one') => ({
    type: 'response_item', timestamp: 50, payload: { type: 'function_call', call_id, name, arguments: args, turn_id },
  })
  const output = (call_id: string, text: string | object) => ({
    type: 'response_item', timestamp: 70, payload: { type: 'function_call_output', call_id, output: text, turn_id: 'one' },
  })
  const pending = [call('a', 'exec_command', { cmd: 'npm test' }), output('a', 'Process running with session ID 42')]
  const poll = call('b', 'write_stdin', { session_id: 42, chars: '' })
  const completed = output('b', 'Process exited with code 0')
  const rows = read(...pending, poll, completed, poll, completed)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'completed')
  assert.equal(rows[0].action, 'Run tests')
  assert.equal(read(...pending, poll, output('b', 'Process exited with code 1'))[0].status, 'failed')
  const rejected = read(...pending, poll, output('b', 'write_stdin failed: invalid id'))
  assert.deepEqual(rejected.map(e => e.status), ['running', 'failed'])
  for (const encode of [(v: object) => v, (v: object) => JSON.stringify(v)]) {
    const running = output('b', encode({ session_id: 42, exit_code: null }))
    const finish = call('c', 'write_stdin', { session_id: 42, chars: '' })
    const failed = output('c', encode({ session_id: 42, exit_code: 1, success: false }))
    for (const results of [[running, failed], [failed, running]]) {
      const events = read(...pending, poll, finish, ...results)
      assert.deepEqual(events.map(e => [e.id, e.status]), [['e1', 'failed']])
    }
    for (const exit_code of [0, 1]) {
      const conflict = output('b', encode({ session_id: 43, exit_code }))
      assert.deepEqual(read(...pending, poll, conflict).map(e => e.status),
        ['running', exit_code === 0 ? 'completed' : 'failed'])
    }
    const denied = output('b', encode({ session_id: 42, error: 'rejected' }))
    assert.deepEqual(read(...pending, poll, denied).map(e => e.status), ['running', 'failed'])
    for (const later of [
      denied, output('b', encode({ session_id: 43, exit_code: 1 })),
      output('b', encode({ session_id: '43', exit_code: 1 })),
      output('b', encode({ session_id: 42, error: 'rejected', exit_code: 1 })),
    ]) {
      assert.deepEqual(read(...pending, poll, running, later).map(e => e.status), ['running', 'failed'])
    }
  }
  for (const other of [
    call('b', 'write_stdin', { session_id: 42, chars: secret }),
    call('b', 'write_stdin', { session_id: 43, chars: '' }),
    call('b', 'write_stdin', { session_id: 42, chars: '' }, 'another'),
  ]) assert.equal(read(...pending, other).length, 2)
})

const event = (n: number, patch: Partial<PulseEvent>): PulseEvent => ({
  id: 'e' + n, turnId: 't1', at: n, title: 'Tool', status: 'completed', kind: 'tool', ...patch,
})

test('counts skip markers, selections and plans and never change with filters', () => {
  const rows = [
    event(0, { kind: 'turn', phase: 'turnStart' }),
    event(1, { kind: 'skill', phase: 'skillSelected', status: 'unknown', skillName: 'review' }),
    event(2, { kind: 'skill', phase: 'skillReadConfirmed', skillName: 'review' }),
    event(3, { status: 'waiting' }), event(4, { status: 'running' }),
    event(5, { kind: 'system', plan: { completed: 2, total: 4 }, status: 'running' }),
    event(6, { status: 'interrupted' }), event(7, { status: 'unknown' }),
  ]
  const view = project(rows)
  assert.deepEqual(view.plan, { completed: 2, total: 4 })
  assert.equal(rowsFor(view, 'plugin', false)[0]?.group?.detail, '2 events')
  const filterCounts = filterCountsFor(view, false)
  assert.deepEqual(filterCounts, { plugin: 2, agent: 0, issue: 2 })
  assert.equal(rowsFor(view, 'issue', false).length, filterCounts.issue)
  assert.deepEqual(view.counts, { completed: 1, running: 1, waiting: 1, interrupted: 1, failed: 0, unknown: 1 })
  assert.equal(project([]).plan, undefined)
})

test('agent intervals retain separate identities, explicit ancestry and issue visibility', () => {
  const agent = (n: number, id: string, patch: Partial<PulseEvent>) =>
    event(n, { kind: 'agent', agentId: id, title: 'Subagent · reviewer', ...patch })
  const view = project([
    agent(1, 'a1', {}), agent(2, 'a2', {}), agent(3, 'a1', { status: 'running' }),
    agent(4, 'a3', { parentId: 'e3', status: 'failed' }),
    event(5, { status: 'running' }), agent(6, 'a4', { parentId: 'e5' }),
  ])
  const rows = rowsFor(view, 'all', false)
  // Three distinct agents in the group, including a nested failure.
  // The fourth belongs to a separate, explicitly linked tool.
  assert.equal(rows[0].group?.detail, '1/3 done · 1 failed')
  assert.equal(rows[0].children?.[2].entry.interval, 2)
  assert.equal(rows[0].children?.[2].children?.[0].id, 'e4')
  assert.equal(latestEntry(rows[0]).item.at, 4)
  assert.equal(rows[1].children?.[0].id, 'e6')
  assert.deepEqual(rowsFor(view, 'issue', false).map(row => row.id), ['e4'])
  assert.equal(rowsFor(view, 'all', true).length, 6)
  assert.deepEqual(filterCountsFor(view, false), { plugin: 0, agent: 5, issue: 1 })
  assert.equal(view.counts.completed, 3)
})

test('the newest descendant stays last even in a large subagent group with tied timestamps', () => {
  const view = project([
    event(1, { kind: 'agent', agentId: 'a1' }),
    ...Array.from({ length: 110 }, (_, i) => event(i + 2, { kind: 'agent', agentId: 'a' + (i + 2) })),
    event(112, {}),
    event(113, { kind: 'agent', agentId: 'a113', parentId: 'e1', status: 'failed', at: 112 }),
  ])
  for (const filter of ['agent', 'all'] as const) {
    const group = rowsFor(view, filter, false).at(-1)!
    assert.equal(group.children?.at(-1)?.children?.at(-1)?.id, 'e113')
    assert.equal(latestEntry(group).item.id, 'e113')
  }
  assert.equal(rowsFor(view, 'issue', false)[0].id, 'e113')
})

test('only valid structured plan counts reach the UI, with no action text', () => {
  const plan = (timestamp: number, ...states: string[]) => ({ timestamp, type: 'event_msg',
    payload: { type: 'plan_update', plan: states.map(status => ({ status, step: secret })) } })
  const rows = read(plan(2, 'completed', 'in_progress'), plan(1, 'pending'), plan(3, 'invalid'))
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].plan, { completed: 1, total: 2 })
  assert.ok(!JSON.stringify(rows).includes(secret))
})
