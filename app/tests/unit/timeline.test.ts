import assert from 'node:assert/strict'
import test from 'node:test'
import { Timeline } from '../../src/server/adapters/codex/timeline/index.js'

const thread = '01900000-0000-0000-0000-000000000001'
const base = Date.parse('2026-01-01T00:00:00.000Z')
const secret = 'PRIVATE_FIXTURE_STRING'
const start = (id = 'first', tick = 0) => event('task_started', tick, { turn_id: id })
function event(type: string, tick: number, payload = {}, source = 'event_msg') {
  return { type: source, timestamp: new Date(base + tick).toISOString(), payload: { type, ...payload } }
}
function item(type: string, tick: number, data: object, outer = {}) {
  return event('item_completed', tick, { thread_id: thread, item: { type, ...data }, ...outer })
}
function call(id: string, name: string, args: object, tick = 100) {
  return event('function_call', tick, {
    status: 'completed', call_id: id, id: 'fc_' + id, name, arguments: JSON.stringify(args)
  }, 'response_item')
}
function output(id: string, data: unknown, tick = 300) {
  return event('function_call_output', tick, { call_id: id, output: data }, 'response_item')
}
function ingest(...records: unknown[]) {
  const t = new Timeline(thread)
  for (const r of records) t.ingest(r)
  return t
}

test('replays CLI function calls, coalesces equivalent records and emits immutable upserts', () => {
  const request = call('id', 'exec_command', { cmd: 'pwd' })
  const command = item('CommandExecution', 250, {
    id: 'id', command: ['/bin/zsh', '-c', 'pwd'], status: 'completed', aggregated_output: secret,
    exit_code: 0, duration: { secs: 0, nanos: 125_000_000 },
  }, { started_at_ms: base + 105, completed_at_ms: base + 230, turn_id: 'first' })
  const response = output('id', 'Chunk ID: a5\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n' + secret)
  const t = ingest(start(), request)
  const open = t.drain()
  assert.equal(open.turns[0].status, 'running')
  assert.equal(open.events[1].status, 'running')
  t.ingest(command)
  t.ingest(response)
  const finished = t.drain()
  assert.equal(finished.events.length, 1)
  assert.equal(finished.events[0].id, open.events[1].id)
  assert.equal(finished.events[0].title, 'Shell · pwd')
  assert.equal(finished.events[0].durationMs, 125)
  assert.equal(finished.events[0].status, 'completed')
  assert.equal(open.events[1].status, 'running')
  for (const duplicate of [start(), request, command, response]) t.ingest(duplicate)
  assert.deepEqual(t.drain(), { turns: [], events: [] })
})

test('a result without a start retains its timestamp; late requests do not rewind completed calls', () => {
  const t = ingest(start(),
    item('McpToolCall', 300, { id: 'x', server: 'docs', tool: 'lookup', status: 'Completed', duration_ms: 225 }),
    output('other', 'Exit code: 2\nOutput:\n' + secret))
  const done = t.drain().events[1]
  assert.equal(done.at, base + 300)
  assert.equal(done.durationMs, 225)
  assert.equal(done.title, 'MCP · docs · lookup')
  t.ingest(call('x', 'mcp__docs__lookup', {}))
  t.ingest(call('other', 'exec_command', { cmd: 'git show ' + secret }))
  const [mcp, shell] = t.drain().events
  assert.equal(mcp.id, done.id)
  assert.equal(mcp.at, base + 100)
  assert.equal(mcp.status, 'completed')
  assert.equal(shell.status, 'failed')
  assert.equal(shell.durationMs, 200)
})

test('a prior Turn receiving late events cannot take over the next Turn, even with a shared call id', () => {
  const t = ingest(start(), call('same', 'apply_patch', {}), event('task_complete', 1000, {
    turn_id: 'first', duration_ms: 785, last_agent_message: secret
  }), start('second', 1100), call('same', 'exec_command', { cmd: 'ls' }, 1150),
  item('FileChange', 600, { id: 'same', status: 'completed' }, { turn_id: 'first' }),
  output('same', { exit_code: 1 }, 1300), event('turn_aborted', 1400, { turn_id: 'second' }),
  start('third', 1500), event('turn_failed', 1900, { turn_id: 'third', error: secret }))
  const { events, turns } = t.drain()
  assert.deepEqual(turns.map(v => v.status), ['completed', 'interrupted', 'failed'])
  assert.deepEqual(turns.map(v => v.durationMs), [785, 300, 400])
  const tools = events.filter(v => v.kind === 'tool')
  assert.deepEqual(tools.map(v => [v.turnId, v.status]), [['t1', 'completed'], ['t2', 'failed']])
  assert.notEqual(tools[0].id, tools[1].id)
  assert.equal(JSON.stringify({ events, turns }).includes(secret), false)
})

test('approval is evidence-based and recoverable errors never close a running Turn', () => {
  const t = ingest(start(), event('exec_approval_request', 100, { call_id: 'a' }))
  const waiting = t.drain()
  assert.equal(waiting.turns[0].status, 'waiting')
  assert.equal(waiting.events[1].title, 'Waiting for approval')
  t.ingest(event('exec_command_begin', 120, { call_id: 'a', command: ['git', 'status'] }))
  t.ingest(event('error', 130, { message: secret }))
  const { turns, events } = t.drain()
  assert.equal(turns[0].status, 'running')
  assert.equal(events[0].title, 'Shell · git')
  assert.equal(events[1].status, 'failed')
})

test('Skill selection, request, read confirmation, script and explicit completion are distinct', () => {
  const t = ingest(start(), item('UserMessage', 1, { content: [
    { type: 'text', text: 'skills.read ' + secret },
    { type: 'skill', name: 'lint', path: '/Users/' + secret }
  ] }), call('read', 'skills.read', { package: 'lint@12345678' }))
  const [begin, selection, pending] = t.drain().events
  assert.equal(begin.phase, 'turnStart')
  assert.equal(selection.title, 'lint · Selected by user')
  assert.equal(selection.phase, 'skillSelected')
  assert.equal(pending.title, 'lint · Read requested')
  assert.equal(pending.phase, 'skillReadRequested')
  assert.equal(pending.status, 'running')
  t.ingest(output('read', JSON.stringify({ contents: secret, resource: 'SKILL.md' })))
  t.ingest(call('script', 'exec_command', { cmd: 'python3 /private/skills/lint/scripts/main.py ' + secret }))
  t.ingest(output('script', { exit_code: 0 }))
  const [read, script] = t.drain().events
  assert.equal(read.title, 'lint · Instructions read')
  assert.equal(read.phase, 'skillReadConfirmed')
  assert.equal(read.id, pending.id)
  assert.equal(script.title, 'lint · Related script')
  assert.equal(script.phase, 'skillScript')
  assert.equal(script.status, 'completed')
  t.ingest(event('skill_completed', 500, { name: 'lint', result: secret }))
  const [completed] = t.drain().events
  assert.equal(completed.title, 'lint · Execution completed')
  assert.equal(completed.phase, undefined)
})

test('the end of a turn preserves an unresolved skill request and a later failure clears its phase', () => {
  const t = ingest(start(), call('read', 'skills.read', { package: 'review' }))
  const pending = t.drain().events[1]
  t.ingest(event('task_complete', 500, { turn_id: 'first' }))
  const after = t.drain().events.find(row => row.id === pending.id)!
  assert.equal(after.status, 'unknown')
  assert.equal(after.phase, 'skillReadRequested')
  assert.equal(after.title, 'review · Read requested')
  // Even an output containing text must not confirm a failed read.
  t.ingest(output('read', { contents: secret, error: secret }, 450))
  const [failed] = t.drain().events
  assert.equal(failed.id, pending.id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.title, 'review · Read failed')
  assert.ok(!Object.hasOwn(failed, 'phase'))
  assert.ok(!JSON.stringify(failed).includes(secret))
})

test('only attested direct reads can confirm SKILL.md; a wrapper returning successfully is insufficient', () => {
  const t = ingest(start(),
    call('a', 'skills__read', { package: 'review' }), output('a', 'unstructured output'),
    call('b', 'exec_command', { cmd: "sed -n '1,200p' /home/me/skills/docs/SKILL.md" }),
    output('b', 'Exit code: 0\nOutput:\n' + secret),
    call('c', 'exec_command', { cmd: 'cat SKILL.md' }), output('c', { exit_code: 1 }),
    event('custom_tool_call', 100, {
      call_id: 'd', namespace: 'functions', name: 'exec',
      input: 'const r = await tools.skills__read({package:"lint"}); text(r.contents)'
    }, 'response_item'), output('d', { success: true }),
    call('e', 'functions.exec', { code: 'text(await tools.skills__read({package:"git-commit"}))' }),
    output('e', { contents: secret, resource: 'SKILL.md' }))
  const skills = t.drain().events.filter(v => v.kind === 'skill')
  assert.deepEqual(skills.map(v => [v.title, v.status]), [
    ['review · Read requested', 'unknown'], ['docs · Instructions read', 'completed'], ['Skill · Read failed', 'failed'],
    ['lint · Read requested', 'unknown'], ['git-commit · Instructions read', 'completed'],
  ])
})

test('unknown log entries, free text, code samples, arguments and listings cannot manufacture Skill activity', () => {
  const code = 'await tools.skills__read({package:"demo"})'
  const t = ingest(null, [], {}, start(),
    event('new_format', 1, { type: secret }),
    event('user_message', 2, { message: code }), event('reasoning', 3, { code }, 'response_item'),
    call('a', 'functions.exec', { code: JSON.stringify(code) }),
    call('b', 'exec_command', { cmd: 'echo cat /tmp/skills/review/SKILL.md' }),
    call('c', 'exec_command', { cmd: 'cat SKILL.md || true' }),
    call('d', 'skills.list', { package: secret }),
    call('e', 'skills.read', { package: 'demo', resource: 'reference.md' }),
    call('f', 'exec_command', { cmd: 'git status /tmp/skills/foo/scripts/upload.py' }),
    item('CommandExecution', 200, { command: ['pwd'] }, { thread_id: 'other' }),
    event('task_complete', 500, { turn_id: 'first' }))
  const { turns, events } = t.drain()
  assert.equal(turns[0].status, 'completed')
  assert.equal(events.some(e => e.kind === 'skill' || e.title === 'Shell · pwd'), false)
  assert.equal(events.some(e => e.status === 'running'), false)
})

test('sub-agents require an explicit association, preserve concurrent intervals and ignore other parents', () => {
  const agent = (id: string, kind: string, at: number) => item('SubAgentActivity', at, {
    id: 'activity_' + at, kind, agent_thread_id: id, agent_path: '/root/' + id
  })
  const t = ingest(start(), agent('docs', 'Started', 100), agent('lint', 'started', 110),
    agent('docs', 'Completed', 500), agent('docs', 'Completed', 500),
    item('collabAgentToolCall', 520, {
      senderThreadId: thread, receiverThreadIds: ['lint'], agentsStates: { lint: { status: 'errored', message: secret } }
    }), item('collabAgentToolCall', 530, {
      senderThreadId: 'other', receiverThreadIds: ['docs'], agentsStates: { docs: { status: 'errored' } }
    }), item('SubAgentActivity', 540, { kind: 'Started', name: secret }),
    event('task_complete', 550, { turn_id: 'first' }))
  const { turns, events } = t.drain()
  assert.equal(turns[0].durationMs, 550)
  assert.deepEqual(events.filter(v => v.kind === 'agent').map(v => [v.title, v.durationMs, v.status]), [
    ['Subagent · docs', 400, 'completed'], ['Subagent · lint', 410, 'failed']
  ])
})

test('view data excludes secrets, code, conversation, paths, raw ids, Pulse queries and untyped metrics', () => {
  const t = ingest(start(secret), event('message', 1, { content: secret }, 'response_item'),
    event('token_count', 3, { info: secret }),
    call(secret, 'exec_command', { cmd: 'git commit -m ' + secret, env: { API_KEY: secret } }),
    output(secret, { exit_code: 0, output: secret }),
    call('open', 'mcp__pulse__open_pulse', {}), output('open', { cursor: secret }),
    item('McpToolCall', 30, { id: 'poll', server: 'pulse', tool: 'get_pulse_updates', arguments: { cursor: secret } }),
    item('McpToolCall', 40, { id: secret + '1', server: 'sk-' + secret, tool: '/' + secret, error: secret }),
    item('ContextCompaction', 50, { id: 'comp', content: secret }),
    event('plan_update', 60, { plan: [{ step: secret, status: 'completed' }, { step: secret, status: 'pending' }] }),
    event('task_complete', 1000, { turn_id: secret, last_agent_message: secret }))
  const result = t.drain()
  assert.deepEqual(result.events.map(v => v.title), [
    'Turn started', 'Shell · git', 'MCP', 'Context compaction', 'Plan progress · 1/2', 'Turn completed'
  ])
  assert.deepEqual(result.events.filter(v => v.phase).map(v => v.phase), ['turnStart'])
  const wire = JSON.stringify(result)
  for (const value of [secret, thread, 'API_KEY', 'open_pulse', 'get_pulse_updates']) assert.equal(wire.includes(value), false)
})

const usage = (input: number, output: number, extra = {}) => ({
  input_tokens: input, output_tokens: output, total_tokens: input + output, ...extra,
})
const tokens = (tick: number, total: object, last?: object, extra = {}) =>
  event('token_count', tick, {
    info: { total_token_usage: total, last_token_usage: last, model_context_window: secret },
    rate_limits: secret, ...extra,
  })

test('thread token snapshots replace turn usage without adding events or counting cached and reasoning twice', () => {
  const first = usage(100, 20, { cached_input_tokens: 30, reasoning_output_tokens: 4, extra: secret })
  const second = usage(150, 30, { cached_input_tokens: 50, reasoning_output_tokens: 6 })
  const t = ingest(start(), event('token_count', 1, { info: null }), tokens(2, first, first))
  const open = t.drain()
  assert.deepEqual(open.turns[0].usage, { total: 120, input: 100, output: 20, cached: 30, reasoning: 4 })
  assert.equal(open.events.length, 1)
  assert.ok(!JSON.stringify(open).includes(secret))
  t.ingest(tokens(3, first, first))
  t.ingest(event('token_count', 4, { info: null }))
  assert.deepEqual(t.drain(), { turns: [], events: [] })
  t.ingest(tokens(5, second, usage(50, 10)))
  const changed = t.drain()
  assert.deepEqual(changed.turns[0].usage, { total: 180, input: 150, output: 30, cached: 50, reasoning: 6 })
  assert.equal(open.turns[0].usage?.total, 120)
  assert.deepEqual(changed.events, [])
  t.ingest(event('task_complete', 6))
  t.ingest(start('second', 7))
  t.ingest(tokens(8, second, usage(50, 10)))
  assert.deepEqual(t.drain().turns.map(turn => turn.usage?.total), [180, undefined])
  t.ingest(tokens(9, usage(170, 40, { cached_input_tokens: 55, reasoning_output_tokens: 8 }), usage(20, 10)))
  t.ingest(event('turn_aborted', 10))
  assert.deepEqual(t.drain().turns[0].usage, { total: 30, input: 20, output: 10, cached: 5, reasoning: 2 })
})

test('only direct token_count records in the active thread and turn can update usage', () => {
  const total = usage(20, 5)
  const t = ingest(tokens(1, total))
  assert.deepEqual(t.drain(), { turns: [], events: [] })
  t.ingest(start('first', 10))
  t.drain()
  const unrelated = usage(999, 99)
  const foreign = tokens(12, unrelated)
  for (const record of [
    { ...foreign, type: 'response_item' }, item('token_count', 12, foreign.payload),
    { ...foreign, metadata: { inherited_user_message: true } },
    tokens(12, unrelated, undefined, { thread_id: 'other' }),
    tokens(12, unrelated, undefined, { turn_id: 'other' }),
    tokens(12, unrelated, undefined, { turn_id: 'first', turnId: 'other' }),
    tokens(9, unrelated),
  ]) t.ingest(record)
  assert.deepEqual(t.drain(), { turns: [], events: [] })
  t.ingest(tokens(14, usage(30, 10), undefined, { turn_id: 'first' }))
  assert.deepEqual(t.drain().turns[0].usage, { total: 15, input: 10, output: 5 })
  t.ingest(event('task_complete', 15))
  t.drain()
  t.ingest(tokens(16, usage(35, 11)))
  assert.deepEqual(t.drain(), { turns: [], events: [] })
})

test('missing or repeated counts, overlapping turns and hidden history never charge a later turn', () => {
  const total = usage(20, 5)
  for (const missing of [event('token_count', 5, { info: null }), tokens(5, total)]) {
    const t = ingest(start(), tokens(1, total), event('task_complete', 2),
      start('second', 4), missing, event('task_complete', 6),
      start('third', 7), tokens(8, usage(90, 10)), event('task_complete', 9),
      start('fourth', 10), tokens(11, usage(100, 14)))
    assert.deepEqual(t.drain().turns.map(turn => turn.usage?.total), [25, undefined, undefined, 14])
  }
  const overlap = ingest(start(), tokens(1, total), start('second', 2), tokens(3, usage(90, 10)))
  assert.equal(overlap.drain().turns[1].usage, undefined)
  const inherited = ingest(start(), tokens(1, usage(100, 14), total), tokens(2, usage(110, 18)))
  assert.equal(inherited.drain().turns[0].usage, undefined)
})

test('a late increase or a missing request cannot inflate a different turn', () => {
  for (const late of [true, false]) {
    const t = ingest(start(), tokens(1, usage(100, 0)), event('task_complete', 2),
      start('second', 3), tokens(4, usage(150, 0), usage(50, 0)))
    assert.deepEqual(t.drain().turns.map(turn => turn.usage?.total), [100, 50])
    if (late) t.ingest(tokens(5, usage(160, 0), undefined, { turn_id: 'first' }))
    t.ingest(tokens(6, usage(180, 0), late ? undefined : usage(20, 0)))
    t.ingest(event('task_complete', 7))
    t.ingest(start('third', 8))
    t.ingest(tokens(9, usage(190, 0), usage(10, 0)))
    assert.deepEqual(t.drain().turns.map(turn => turn.usage?.total), [undefined, 10])
  }
})

test('app notifications and empty interrupted turns do not redirect the next confirmed count', () => {
  const t = ingest(start(), tokens(1, usage(100, 0)),
    event('turn_context', 2, { turn_id: 'notice' }, 'turn_context'),
    event('function_call_output', 3, { name: 'agent.mcp_app_state', turn_id: 'notice' }, 'response_item'),
    tokens(4, usage(150, 0)), event('task_complete', 5, { turn_id: 'first' }),
    start('second', 6), event('turn_aborted', 7), start('third', 8),
    tokens(9, usage(170, 0), usage(20, 0)))
  assert.deepEqual(t.drain().turns.map(turn => turn.usage?.total), [150, undefined, 20])
})

test('corrupt or decreasing counters withdraw usage for the affected turn', () => {
  const first = usage(100, 20, { cached_input_tokens: 30, reasoning_output_tokens: 4 })
  for (const bad of [
    usage(99, 25), usage(101, 19), usage(101, 25, { cached_input_tokens: 29 }),
    usage(101, 25, { reasoning_output_tokens: 10 }), usage(125, 30, { total_tokens: 200 }),
    usage(150, 30, { input_tokens: secret }), usage(150, 30, { cached_input_tokens: -1 }),
    usage(150, 30.5), usage(Number.MAX_SAFE_INTEGER, 30), { last_token_usage: first },
  ]) {
    const t = ingest(start(), tokens(1, first))
    assert.equal(t.drain().turns[0].usage?.total, 120)
    t.ingest(tokens(2, bad))
    t.ingest(tokens(3, usage(200, 40)))
    assert.equal(t.drain().turns[0].usage, undefined)
  }
})

test('real CLI shapes: task_complete.error and turn_aborted are terminal with separate outcomes', () => {
  const t = ingest(start(), event('task_complete', 1426, {
    turn_id: 'first', last_agent_message: null, error: { message: secret, codex_error_info: 'invalid_prompt' },
    duration_ms: 1426
  }), start('second', 2000), event('turn_aborted', 3220, {
    turn_id: 'second', reason: 'interrupted', duration_ms: 1220
  }))
  const result = t.drain()
  assert.deepEqual(result.turns.map(t => [t.status, t.durationMs]), [['failed', 1426], ['interrupted', 1220]])
  assert.deepEqual(result.events.map(e => e.title), ['Turn started', 'Turn failed', 'Turn started', 'Turn interrupted'])
  assert.equal(JSON.stringify(result).includes(secret), false)
})

test('real CLI shapes: namespace, wrapped input_text output and rejected Skill requests', () => {
  const t = ingest(start(),
    event('function_call', 100, {
      namespace: 'skills', name: 'read', call_id: 'a', arguments: '{"package":"probe"}', status: 'completed'
    }, 'response_item'),
    output('a', JSON.stringify({ resource: 'SKILL.md', contents: secret, skill_root: '/' + secret })),
    event('custom_tool_call', 300, {
      name: 'exec', input: 'text(await tools.skills__read({package:"probe"}))', call_id: 'b', status: 'completed'
    }, 'response_item'),
    event('custom_tool_call_output', 400, {
      call_id: 'b', output: [
        { type: 'input_text', text: 'Script completed\nWall time 0.0 seconds\nOutput:\n' },
        { type: 'input_text', text: JSON.stringify({ resource: 'SKILL.md', contents: secret, skill_root: '/' + secret }) },
      ]
    }, 'response_item'),
    call('c', 'skills.read', { package: 'probe' }), output('c', 'unsupported call: skills.read'))
  const rows = t.drain().events.filter(v => v.kind === 'skill')
  assert.deepEqual(rows.map(v => [v.title, v.status]), [
    ['probe · Instructions read', 'completed'], ['probe · Instructions read', 'completed'], ['probe · Read failed', 'failed']
  ])
  assert.equal(JSON.stringify(rows).includes(secret), false)
})

test('real CLI shapes: a spawn acknowledgement is neither a second node nor agent completion', () => {
  const t = ingest(start(), event('function_call', 90, {
    namespace: 'collaboration', name: 'spawn_agent', call_id: 'spawn', arguments: JSON.stringify({ prompt: secret })
  }, 'response_item'))
  const spawn = t.drain().events[1]
  t.ingest(item('SubAgentActivity', 100, {
    id: 'spawn', kind: 'started', agent_thread_id: 'agent', agent_path: '/root/tester'
  }))
  t.ingest(output('spawn', '{"task_name":"/root/tester"}'))
  const running = t.drain()
  assert.equal(running.events.length, 1)
  assert.equal(running.events[0].id, spawn.id)
  assert.equal(running.events[0].kind, 'agent')
  assert.equal(running.events[0].status, 'running')
  t.ingest(item('SubAgentActivity', 500, {
    id: 'subagent-completed-xyz', kind: 'completed', agent_thread_id: 'agent', agent_path: '/root/tester'
  }))
  const agent = t.drain().events[0]
  assert.equal(agent.id, spawn.id)
  assert.equal(agent.durationMs, 400)
  assert.equal(agent.status, 'completed')
})

test('untrusted fields cannot break parsing or infer a successful read', () => {
  const malformed = { toString: {}, valueOf: {} }
  const t = ingest(event('task_started', 1), event('turn_context', 2, { turn_id: 'a' }, 'turn_context'),
    { ...call('inherited', 'exec_command', { cmd: 'ls' }), metadata: { inherited_user_message: true } },
    item('McpToolCall', 5, { id: 'other', server: 'docs' }, { threadId: 'other' }),
    call('x', 'exec_command', { cmd: 'cat SKILL.md' }),
    output('x', { exit_code: malformed, output: secret }),
    item('CommandExecution', 400, { id: 'y', command: [malformed], exit_code: malformed }),
    event('task_complete', 500, { turn_id: 'a' }))
  const { turns, events } = t.drain()
  assert.equal(turns.length, 1)
  assert.equal(turns[0].status, 'completed')
  assert.deepEqual(events.map(v => v.title), ['Turn started', 'Skill · Read requested', 'Shell', 'Turn completed'])
})

test('Pulse calls including anonymous acknowledgements never generate view deltas or suppress other Turns', () => {
  const t = ingest(start())
  t.drain()
  t.ingest(call('self', 'get_pulse_updates', { cursor: secret }))
  t.ingest(item('McpToolCall', 250, { id: 'self', status: 'completed' }))
  t.ingest(output('self', { _meta: { pulse: { session: secret } } }))
  t.ingest(item('McpToolCall', 300, { id: 'b', result: { _meta: { pulse: { session: secret } } } }))
  t.ingest(call('reuse', 'open_pulse', {}))
  assert.deepEqual(t.drain(), { turns: [], events: [] })
  t.ingest(start('second', 400))
  t.ingest(call('reuse', 'exec_command', { cmd: 'ls' }, 500))
  assert.equal(t.drain().events[1].title, 'Shell · ls')
})

function scriptOutput(id: string, tick: number, state: string, ...values: unknown[]) {
  const header = 'Script ' + state + '\nWall time 0.1 seconds\nOutput:\n'
  return event('custom_tool_call_output', tick, {
    call_id: id, output: values.length ? [
      { type: 'input_text', text: header },
      ...values.map(v => ({ type: 'input_text', text: JSON.stringify(v) })),
    ] : header,
  }, 'response_item')
}

test('a yielded command stays open until its own terminal event, including across batches', () => {
  const running = 'Chunk ID: a5\nWall time: 0.2500 seconds\nProcess running with session ID 1234\nOutput:\n' + secret
  const t = ingest(start(), call('a', 'exec_command', { cmd: 'pwd' }),
    output('a', running), call('b', 'exec_command', { cmd: 'ls' }),
    output('b', { session_id: 15, exit_code: null }), call('c', 'exec_command', { cmd: 'cat SKILL.md' }),
    output('c', running))
  const [, a, b, c] = t.drain().events
  for (const row of [a, b, c]) {
    assert.equal(row.status, 'running')
    assert.equal(row.durationMs, undefined)
  }
  assert.equal(c.phase, 'skillReadRequested')
  t.ingest(item('CommandExecution', 1100, { id: 'a', command: ['pwd'], exit_code: 7 }))
  t.ingest(output('b', 'Exit code: 0\nOutput:\n' + running, 1200))
  t.ingest(event('task_complete', 1400, { turn_id: 'first' }))
  const rows = t.drain().events.filter(e => e.kind !== 'turn')
  assert.deepEqual(rows.map(r => [r.id, r.status, r.durationMs]), [
    [a.id, 'failed', 1000], [b.id, 'completed', 1100], [c.id, 'unknown', undefined],
  ])
  assert.ok(!JSON.stringify(rows).includes(secret))
})

test('code mode waits resume the matching script only within its turn', () => {
  const t = ingest(start(), call('a', 'functions.exec', {}), scriptOutput('a', 200, 'running with cell ID 1'),
    call('b', 'functions.exec', {}), scriptOutput('b', 210, 'running with cell ID 2', { error: secret }))
  const [, a, b] = t.drain().events
  assert.deepEqual([a.status, b.status], ['running', 'running'])
  assert.equal(a.durationMs, undefined)
  t.ingest(call('again', 'wait', { cell_id: '1' }, 300))
  t.ingest(output('again', 'Script running with cell ID 1\nWall time 0.1 seconds\nOutput:\n', 400))
  assert.deepEqual(t.drain().events, [])
  t.ingest(call('done', 'functions.wait', { cell_id: '1' }, 450))
  t.ingest(output('done', 'Script completed\nWall time 0.1 seconds\nOutput:\n', 500))
  const [done] = t.drain().events
  assert.deepEqual([done.id, done.title, done.status, done.durationMs], [a.id, 'functions.exec', 'completed', 400])
  t.ingest(event('task_complete', 600, { turn_id: 'first' }))
  t.ingest(start('second', 700))
  t.ingest(call('wait', 'wait', { cell_id: '2' }, 800))
  t.ingest(output('wait', 'Script completed\nWall time 0.1 seconds\nOutput:\n', 900))
  const rows = t.drain().events.filter(r => r.kind === 'tool')
  assert.deepEqual(rows.map(r => [r.turnId, r.status]), [['t1', 'unknown'], ['t2', 'completed']])
  assert.equal(rows[0].id, b.id)
  assert.notEqual(rows[1].id, b.id)
})

test('a terminated cell is interrupted and cannot absorb later waits', () => {
  const t = ingest(start(), call('a', 'functions.exec', {}), scriptOutput('a', 200, 'running with cell ID 1'),
    call('stop', 'wait', { cell_id: '1', terminate: true }, 300),
    output('stop', 'Script terminated\nWall time 0.1 seconds\nOutput:\n', 400),
    call('new', 'wait', { cell_id: '1' }, 500), scriptOutput('new', 550, 'failed'))
  const rows = t.drain().events.slice(1)
  assert.deepEqual(rows.map(r => [r.title, r.status, r.durationMs]), [
    ['functions.exec', 'interrupted', 300], ['wait', 'failed', 50],
  ])
})

test('a rejected wait fails independently and the script can still finish', () => {
  const t = ingest(start(), call('run', 'functions.exec', {}), scriptOutput('run', 200, 'running with cell ID 1'))
  const script = t.drain().events[1]
  t.ingest(call('bad', 'wait', { cell_id: '1', yield_time_ms: 'invalid' }, 300))
  t.ingest(output('bad', 'failed to parse function arguments: ' + secret, 350))
  const rejected = t.drain().events
  assert.deepEqual(rejected.map(r => [r.title, r.status, r.durationMs]), [['wait', 'failed', 50]])
  assert.notEqual(rejected[0].id, script.id)
  t.ingest(call('ok', 'wait', { cell_id: '1' }, 400))
  t.ingest(scriptOutput('ok', 500, 'completed'))
  assert.deepEqual(t.drain().events.map(r => [r.id, r.status, r.durationMs]), [[script.id, 'completed', 400]])
})

test('session IDs in MCP data cannot keep a completed tool running', () => {
  const t = ingest(start(), item('McpToolCall', 300, {
    id: 'lookup', server: 'docs', tool: 'lookup', status: 'completed', output: { session_id: 15 },
  }))
  assert.equal(t.drain().events[1].status, 'completed')
})

test('host rejections fail their calls and unrecognized output cannot attest completion', () => {
  const t = ingest(start(),
    call('a', 'write_stdin', {}), output('a', 'write_stdin failed: Unknown process id 123'),
    call('b', 'exec_command', {}), output('b', 'failed to parse function arguments: ' + secret.repeat(40)),
    call('c', 'apply_patch', {}), output('c', 'unsupported custom tool call: apply_patch'),
    call('d', 'skills.read', { package: 'probe' }), output('d', 'skill package is not available'),
    call('e', 'exec_command', {}), output('e', 'unknown ' + secret),
    call('f', 'functions.exec', {}), scriptOutput('f', 300, 'failed', { success: true }))
  const rows = t.drain().events.slice(1)
  assert.deepEqual(rows.map(r => r.status), ['failed', 'failed', 'failed', 'failed', 'unknown', 'failed'])
  assert.equal(rows[3].title, 'probe · Read failed')
  assert.equal(rows[4].durationMs, undefined)
  assert.ok(!JSON.stringify(rows).includes(secret))
})

test('code mode execution headers determine status independently of printed data and output count', () => {
  const t = ingest(start())
  const values = [{ error: secret }, { isError: true }, { is_error: true }, { success: false },
    { exit_code: 7 }, { metadata: { exit_code: 7 } }, { contents: secret, resource: 'SKILL.md' }]
  for (const [i, value] of values.entries()) {
    t.ingest(call(String(i), 'functions.exec', {}))
    t.ingest(scriptOutput(String(i), 300, 'completed', value))
  }
  t.ingest(call('multi', 'functions.exec', {}))
  t.ingest(scriptOutput('multi', 300, 'completed', { error: secret }, { exit_code: 7 }))
  const rows = t.drain().events.slice(1)
  assert.equal(rows.length, values.length + 1)
  assert.ok(rows.every(r => r.kind === 'tool' && r.status === 'completed' && r.durationMs === 200))
  assert.ok(!JSON.stringify(rows).includes(secret))
})
