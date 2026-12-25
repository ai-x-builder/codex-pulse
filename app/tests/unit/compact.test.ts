import assert from 'node:assert/strict'
import test from 'node:test'
import { project, rowsFor } from '../../src/panel/projection.js'
import { Timeline } from '../../src/server/adapters/codex/timeline/index.js'
import { identify } from '../../src/server/adapters/codex/timeline/evidence.js'
import type { PulseEvent } from '../../src/shared/protocol.js'

function call(t: Timeline, type: string, payload: object) {
  t.ingest({ type: 'response_item', timestamp: 200, payload: { type, turn_id: 'turn', ...payload } })
}

test('host MCP app notifications are absent in both views without suppressing tools with similar names', () => {
  const t = new Timeline('parent')
  t.ingest({ type: 'event_msg', timestamp: 100, payload: { type: 'task_started', turn_id: 'turn' } })
  t.drain()
  for (const name of ['mcp_app_context', 'mcp_app_sessions', 'mcp_app_state']) {
    call(t, 'function_call', { namespace: 'agent', name, call_id: name })
    call(t, 'function_call_output', { call_id: name, output: 'private-content' })
    call(t, 'custom_tool_call', { name: 'agent.' + name, call_id: name + 'other' })
  }
  assert.deepEqual(t.drain(), { events: [], turns: [] })
  call(t, 'function_call', { namespace: 'other', name: 'mcp_app_state', call_id: 'a' })
  call(t, 'function_call', { namespace: 'agent', name: 'mcp_app_state_backup', call_id: 'b' })
  call(t, 'function_call', { name: 'mcp__agent__mcp_app_context', call_id: 'c' })
  const visible = t.drain().events
  assert.deepEqual(visible.map(e => e.title), ['other.mcp_app_state', 'agent.mcp_app_state_backup', 'MCP · agent · mcp_app_context'])
  assert.deepEqual(visible.map(e => e.status), ['running', 'running', 'running'])
})

test('UI actions get one consistent, static label for all host call shapes', () => {
  for (const payload of [{ name: 'mcp__cua_repl__js' }, { name: 'js', namespace: 'mcp__cua_repl' },
    { name: 'mcp__cua_repl.js' }, { server: 'cua_repl', tool: 'js' }]) {
    const tool = identify({ ...payload, arguments: { title: 'private-title', code: 'private-code' } }, 'functioncall')
    assert.deepEqual(tool, { title: 'MCP · cua_repl · js', action: 'Computer use', family: 'mcp',
      mcpMethod: JSON.stringify(['cua_repl', 'js']) })
  }
  assert.equal(identify({ server: 'other', tool: 'js' }, 'mcptoolcall')?.action, undefined)
})

test('inspection labels require a complete allowlisted command sequence or recognized host records', () => {
  const check = (cmd: string, parsed_cmd?: unknown) =>
    identify({ command: ['/bin/zsh', '-lc', cmd], parsed_cmd }, 'commandexecution')
  for (const [cmd, action] of [
    ['pwd; ls -la; cat private.txt', 'Inspect workspace'],
    ['cat secret1; cat secret2', 'Read files'],
    ["sed -n '1,25p' file", 'Read file'],
    ['git status --short && git diff --stat', 'Inspect workspace'],
    ["node --input-type=module <<'EOF'\nconsole.log('private')\nEOF", 'Run Node.js script'],
    ['python3 script.py', 'Run Python script'],
    ['node file.mjs', 'Run Node.js script'],
    ['zsh script.sh', 'Run shell script'],
  ]) {
    const found = check(cmd)
    assert.equal(found?.action, action)
    assert.ok(!JSON.stringify(found).includes('private'))
  }
  assert.equal(check('cat ./file | custom', [{ type: 'read', path: 'private' }, { type: 'unknown' }])?.action, undefined)
  assert.equal(check('rg "a|b" src', [{ type: 'search', query: 'private' }])?.action, 'Search code')
  assert.equal(check('custom', [{ type: 'list_files' }, { type: 'search' }])?.action, 'Inspect workspace')
  for (const cmd of ['cat a; npm test', 'git status || true', 'cat file > backup', 'ls $(echo x)',
    "node <<'EOF'\nfoo\nEOF\nnpm test", 'echo "npm test"', 'npm test | tee log']) {
    assert.equal(check(cmd)?.action, undefined)
  }
})

test('literal command output projections link only exact commands and never attest a printed process ID', () => {
  for (const input of [
    'text((await tools.exec_command({cmd:"ls"})).output)',
    'const cmd = "ls"; const r = await tools.exec_command({cmd}); text(r.output)',
    'const r = await tools.exec_command({cmd:String.raw' + String.fromCharCode(96) + 'ls' + String.fromCharCode(96) + '}); text(r.output)',
  ]) {
    const t = new Timeline('parent')
    call(t, 'custom_tool_call', { name: 'exec', input, call_id: 'wrapper' })
    t.ingest({ type: 'event_msg', timestamp: 201, payload: { type: 'item_completed', turn_id: 'turn', item: {
      type: 'CommandExecution', id: 'exec-c', command: ['/bin/sh', '-c', 'ls'], source: 'unified_exec_startup', process_id: '73', exit_code: 1,
    } } })
    call(t, 'custom_tool_call_output', { call_id: 'wrapper', output: [
      { type: 'input_text', text: 'Script completed' }, { type: 'input_text', text: '{"session_id":73}' },
    ] })
    const view = project(t.drain().events)
    assert.equal(view.entries.length, 2)
    assert.deepEqual(view.compact.map(e => [e.item.action, e.item.status]), [['List files', 'failed']])
    assert.equal(view.compact[0].via?.status, 'completed')
  }
  for (const input of ['let cmd="ls";await tools.exec_command({cmd})', 'text(await tools.exec_command({cmd:load("cmd")}))',
    'text((await tools.exec_command({cmd:"ls"})).other)', 'const tools="ls"; await tools.exec_command({cmd:tools})']) {
    assert.equal(identify({ name: 'exec', input }, 'customtoolcall')?.invocation, undefined)
  }
})

test('printing only stdout cannot start a background job before the command record arrives', () => {
  for (const projection of ['.output', '']) {
    const t = new Timeline('parent')
    call(t, 'custom_tool_call', {
      name: 'exec', call_id: 'wrapper', input: 'text((await tools.exec_command({cmd:"ls"}))' + projection + ')',
    })
    call(t, 'custom_tool_call_output', { call_id: 'wrapper', output: [
      { type: 'input_text', text: 'Script completed' }, { type: 'input_text', text: '{"session_id":73}' },
    ] })
    const view = project(t.drain().events)
    assert.equal(view.counts.running, projection ? 0 : 1)
    assert.deepEqual(view.compact.map(e => e.item.action), [projection ? 'Run script' : 'List files'])
  }
})

const tool = (n: number, patch: Partial<PulseEvent> = {}): PulseEvent => ({
  id: 'e' + n, turnId: 't1', kind: 'tool', status: 'completed', title: 'MCP · cua_repl · js',
  family: 'mcp', action: 'Computer use', at: n * 1000, durationMs: 200, ...patch,
})

test('ten successful calls form a single expandable run without changing the count or losing durations', () => {
  const events = Array.from({ length: 10 }, (_, n) => tool(n))
  const view = project(events)
  const compact = rowsFor(view, 'all', false)
  assert.equal(compact.length, 1)
  assert.equal(compact[0].group?.detail, '10 calls')
  assert.deepEqual(compact[0].children?.map(row => row.entry.item), events)
  assert.equal(rowsFor(view, 'all', true).length, 10)
  assert.equal(view.counts.completed, 10)
  assert.equal(rowsFor(project(events.slice(0, 2)), 'all', false).length, 2)
  assert.equal(rowsFor(project([...events, tool(10)]), 'all', false)[0].id, compact[0].id)
})

test('a filtered agent, skill, nonterminal call, failed call or different tool breaks a run', () => {
  for (const patch of [
    { status: 'running' }, { status: 'failed' }, { status: 'unknown' }, { status: 'waiting' },
    { status: 'interrupted' }, { kind: 'agent' }, { kind: 'skill' }, { title: 'MCP · other · js' },
  ] as Partial<PulseEvent>[]) {
    const view = project([tool(0), tool(1), tool(2, patch), tool(3), tool(4)])
    assert.equal(rowsFor(view, 'plugin', false).some(r => r.group), false)
  }
  const generic = [tool(0, { wrapper: true, action: 'Run script' }), tool(1, { family: 'shell', action: undefined }),
    tool(2, { wrapper: true, action: 'Run script' }), tool(3, { status: 'failed' })]
  const view = project(generic)
  assert.equal(rowsFor(view, 'all', false)[0].group?.label, 'Scripts & commands')
  assert.equal(rowsFor(view, 'issue', false)[0].id, 'e3')
  assert.equal(view.counts.completed, 3)
  assert.equal(view.counts.failed, 1)
})

test('long runs are split into bounded groups with all child identities intact', () => {
  const entries = Array.from({ length: 203 }, (_, i) => tool(i))
  const rows = rowsFor(project(entries), 'all', false)
  assert.ok(rows.every(r => r.children && r.children.length <= 50))
  assert.deepEqual(rows.flatMap(row => row.children!.map(c => c.id)), entries.map(e => e.id))
})

test('standalone and replayed host outputs never create activities, unknowns or phantom turns', () => {
  const t = new Timeline('parent')
  const names = ['mcp_app_context', 'mcp_app_sessions', 'mcp_app_state']
  const replay = () => {
    for (const name of names) {
      for (const type of ['function_call_output', 'custom_tool_call_output']) {
        for (const ids of [{}, { id: 'item-' + name }, { call_id: 'call-' + name }]) {
          call(t, type, { namespace: 'agent', name, ...ids, output: 'synthetic-private' })
          call(t, type, { name: 'agent.' + name, ...ids, output: [{ type: 'input_text', text: 'private' }] })
        }
      }
    }
  }
  replay()
  assert.deepEqual(t.drain(), { turns: [], events: [] })
  t.ingest({ type: 'event_msg', timestamp: 100, payload: { type: 'task_started', turn_id: 'turn' } })
  t.drain()
  replay()
  assert.deepEqual(t.drain(), { turns: [], events: [] })
  call(t, 'function_call_output', { namespace: 'other', name: 'mcp_app_state', call_id: 'other' })
  call(t, 'function_call_output', { namespace: 'agent', name: 'mcp_app_context_extra', call_id: 'extra' })
  call(t, 'function_call_output', { name: 'mcp_app_sessions', call_id: 'plain' })
  call(t, 'function_call_output', { name: 'request_user_input_async', call_id: 'question', output: 'unverified' })
  call(t, 'function_call_output', { name: 'mcp__agent__mcp_app_state', call_id: 'actual-mcp', isError: true, error: 'failed' })
  const view = project(t.drain().events)
  assert.deepEqual(view.entries.map(e => e.item.title), [
    'other.mcp_app_state', 'agent.mcp_app_context_extra', 'mcp_app_sessions', 'request_user_input_async', 'MCP · agent · mcp_app_state',
  ])
  assert.equal(view.counts.unknown, 4)
  assert.equal(view.counts.failed, 1)
  for (const detailed of [true, false]) assert.equal(rowsFor(view, 'all', detailed).length, 5)
})

test('a standalone context stays invisible across batches but still routes legacy work to its turn', () => {
  const t = new Timeline('parent')
  const context = (turn_id: string) => t.ingest({ type: 'turn_context', timestamp: 100, payload: { turn_id } })
  context('notifications')
  assert.deepEqual(t.drain(), { turns: [], events: [] })
  call(t, 'function_call_output', { namespace: 'agent', name: 'mcp_app_context', turn_id: 'notifications' })
  assert.deepEqual(t.drain(), { turns: [], events: [] })
  context('actual')
  call(t, 'function_call', { name: 'exec_command', arguments: { cmd: 'npm test' }, turn_id: undefined, call_id: 'job' })
  call(t, 'function_call_output', { turn_id: 'actual', call_id: 'job', output: 'Exit code: 0' })
  const data = t.drain()
  assert.equal(data.turns.length, 1)
  assert.equal(data.events.length, 1)
  assert.equal(data.events[0].status, 'completed')
  assert.equal(data.events[0].action, 'Run tests')
})

test('named notices are independently ignored before and after a real unconfirmed response', () => {
  const t = new Timeline('parent')
  for (const name of ['mcp_app_context', 'mcp_app_sessions', 'mcp_app_state']) {
    t.ingest({ type: 'response_item', timestamp: 100, payload: { type: 'function_call_output',
      namespace: 'agent', name, output: 'private' } })
  }
  assert.deepEqual(t.drain(), { turns: [], events: [] })
  call(t, 'function_call', { name: 'request_user_input_async', call_id: 'question' })
  call(t, 'function_call_output', { name: 'agent.mcp_app_state', call_id: 'notice' })
  call(t, 'function_call_output', { call_id: 'question', output: '{"accepted":true}' })
  const events = t.drain().events
  assert.equal(events.length, 1)
  assert.equal(events[0].action, 'Request user input')
  assert.equal(events[0].status, 'unknown')
  assert.equal(project(events).counts.unknown, 1)
})

test('a notification-only context cannot redirect the active command result', () => {
  const t = new Timeline('parent')
  call(t, 'function_call', { name: 'exec_command', arguments: { cmd: 'npm test' }, call_id: 'job' })
  const [before] = t.drain().events
  t.ingest({ type: 'turn_context', timestamp: 201, payload: { turn_id: 'notification' } })
  call(t, 'function_call_output', { name: 'agent.mcp_app_state', turn_id: 'notification' })
  call(t, 'function_call_output', { turn_id: undefined, call_id: 'job', output: 'Exit code: 1' })
  const delta = t.drain()
  assert.deepEqual(delta.turns, [])
  assert.deepEqual(delta.events.map(e => [e.id, e.status]), [[before.id, 'failed']])
})

test('a hidden notification preserves the context for new requests but not earlier replies', () => {
  const t = new Timeline('parent')
  call(t, 'function_call', { name: 'exec_command', call_id: 'old', arguments: { cmd: 'ls' } })
  const [original] = t.drain().events
  t.ingest({ type: 'turn_context', timestamp: 201, payload: { turn_id: 'next' } })
  call(t, 'function_call_output', { name: 'agent.mcp_app_state', turn_id: 'next' })
  call(t, 'function_call_output', { turn_id: undefined, call_id: 'old', output: 'Exit code: 0' })
  assert.deepEqual(t.drain().events.map(e => [e.id, e.status]), [[original.id, 'completed']])
  call(t, 'function_call', { name: 'exec_command', turn_id: undefined, call_id: 'new', arguments: { cmd: 'npm test' } })
  call(t, 'function_call_output', { turn_id: 'next', call_id: 'new', output: 'Exit code: 1' })
  const delta = t.drain()
  assert.deepEqual(delta.turns.map(t => t.id), ['t2'])
  assert.deepEqual(delta.events.map(e => [e.turnId, e.status]), [['t2', 'failed']])
  assert.equal(rowsFor(project(delta.events), 'issue', false).length, 1)
})

test('ignored calls before a visible turn absorb their own anonymous acknowledgements across batches', () => {
  for (const name of ['agent.mcp_app_context', 'agent.mcp_app_sessions', 'agent.mcp_app_state', 'open_pulse', 'get_pulse_updates']) {
    for (const type of ['function_call', 'custom_tool_call']) for (const explicit of [true, false]) {
      const t = new Timeline('parent')
      t.ingest({ type: 'turn_context', timestamp: 100, payload: { turn_id: 'turn' } })
      call(t, type, { name, call_id: 'shared' })
      assert.deepEqual(t.drain(), { turns: [], events: [] })
      const turn_id = explicit ? 'turn' : undefined
      t.ingest({ type: 'event_msg', timestamp: 201, payload: { type: 'item_completed', turn_id,
        item: { type: 'McpToolCall', id: 'shared', status: 'completed' } } })
      call(t, type + '_output', { turn_id, call_id: 'shared', output: 'synthetic' })
      assert.deepEqual(t.drain(), { turns: [], events: [] })
      call(t, 'function_call', { turn_id: 'later', call_id: 'shared', name: 'exec_command', arguments: { cmd: 'ls' } })
      assert.equal(t.drain().events[0].action, 'List files')
    }
  }
})

test('an ignored request and replayed acknowledgements cannot rewrite another turn that reused its ID', () => {
  for (const first of [true, false]) for (const context of [true, false]) {
    const t = new Timeline('parent')
    call(t, 'function_call', { name: 'exec_command', call_id: 'shared', arguments: { cmd: 'npm test' } })
    const [job] = t.drain().events
    if (context) t.ingest({ type: 'turn_context', timestamp: 201, payload: { turn_id: 'notification' } })
    call(t, 'function_call', { name: 'agent.mcp_app_state', turn_id: 'notification', call_id: 'shared' })
    const success = () => call(t, 'function_call_output', { call_id: 'shared', output: 'Exit code: 0' })
    if (first) success()
    for (let i = 0; i < 2; i++) {
      call(t, 'function_call_output', { turn_id: undefined, call_id: 'shared', output: { success: false } })
    }
    t.ingest({ type: 'event_msg', timestamp: 203, payload: { type: 'item_completed',
      item: { type: 'McpToolCall', id: 'shared', status: 'failed' } } })
    if (!first) success()
    const delta = t.drain()
    assert.deepEqual(delta.turns, [])
    assert.deepEqual(delta.events.map(e => [e.id, e.status]), [[job.id, 'completed']])
    call(t, 'function_call', { name: 'exec_command', turn_id: 'later', call_id: 'shared', arguments: { cmd: 'ls' } })
    call(t, 'function_call_output', { turn_id: undefined, call_id: 'shared', output: 'Exit code: 1' })
    assert.deepEqual(t.drain().events.map(e => [e.action, e.status]), [['List files', 'failed']])
  }
})

test('a detached notice absorbs unnamed MCP starts but cannot hide a later real request', () => {
  for (const explicit of [true, false]) for (const active of [true, false]) {
    const t = new Timeline('parent')
    if (active) t.ingest({ type: 'event_msg', timestamp: 100, payload: { type: 'task_started', turn_id: 'turn' } })
    t.drain()
    call(t, 'function_call', { name: 'agent.mcp_app_state', turn_id: 'hidden', call_id: 'x' })
    t.ingest({ type: 'event_msg', timestamp: 201, payload: { type: 'item_started', item: { type: 'McpToolCall', id: 'x' } } })
    call(t, 'mcp_tool_call_begin', { turn_id: undefined, call_id: 'x' })
    call(t, 'function_call_output', { turn_id: undefined, call_id: 'x', output: 'synthetic' })
    assert.deepEqual(t.drain(), { turns: [], events: [] })
    call(t, 'function_call', { turn_id: explicit ? 'turn' : undefined, call_id: 'x', name: 'exec_command', arguments: { cmd: 'ls' } })
    call(t, 'function_call_output', { turn_id: undefined, call_id: 'x', output: 'Exit code: 1' })
    assert.deepEqual(t.drain().events.map(e => [e.action, e.status]), [['List files', 'failed']])
  }
})

test('a reused call ID on a new command start always belongs to the new context', () => {
  for (const notice of [false, true]) {
    const t = new Timeline('parent')
    call(t, 'function_call', { name: 'exec_command', call_id: 'job', arguments: { cmd: 'ls' } })
    const [old] = t.drain().events
    t.ingest({ type: 'turn_context', timestamp: 201, payload: { turn_id: 'next' } })
    if (notice) call(t, 'function_call_output', { name: 'agent.mcp_app_context', turn_id: 'next' })
    const item = { type: 'CommandExecution', id: 'job', command: ['git', 'diff'] }
    t.ingest({ type: 'event_msg', timestamp: 202, payload: { type: 'item_started', item } })
    call(t, 'function_call_output', { turn_id: 'next', call_id: 'job', output: 'Exit code: 1' })
    const [recent] = t.drain().events
    assert.notEqual(recent.id, old.id)
    assert.equal(recent.turnId, 't2')
    assert.equal(recent.status, 'failed')
  }
})

test('two consecutive successful edits collapse while detail, counts and issue boundaries survive', () => {
  const edit = (n: number, patch: Partial<PulseEvent> = {}) =>
    tool(n, { title: 'File edit', family: undefined, action: 'Edit files', durationMs: 10 + n, ...patch })
  const events = [edit(1), edit(2), edit(3, { status: 'failed' }), edit(4), edit(5), edit(6, { status: 'running' })]
  const view = project(events)
  const rows = rowsFor(view, 'all', false)
  assert.deepEqual(rows.map(row => row.group?.detail ?? row.entry.item.status), ['2 edits', 'failed', '2 edits', 'running'])
  assert.deepEqual(rows[0].children?.map(child => child.entry.item.durationMs), [11, 12])
  assert.deepEqual(rowsFor(view, 'all', true).map(row => row.entry.item), events)
  assert.equal(view.counts.completed, 4)
  assert.deepEqual(rowsFor(view, 'issue', false).map(row => row.id), ['e3'])
  for (const barrier of [{ kind: 'skill' }, { kind: 'agent' }, { status: 'waiting' }, { status: 'interrupted' },
    { status: 'unknown' }, { status: 'running' }, { title: 'Other', action: 'Run script' }] as Partial<PulseEvent>[]) {
    const split = project([edit(1), edit(2, barrier), edit(3)])
    assert.equal(rowsFor(split, 'all', false).some(r => r.group), false)
  }
  assert.equal(rowsFor(project([edit(1), edit(2, { turnId: 't2' })]), 'all', false).length, 2)
  assert.equal(rowsFor(project([tool(1), tool(2)]), 'all', false).length, 2)
})

test('npm workspaces, known checks and complete build chains use fixed labels', () => {
  const summary = (cmd: string) => identify({ name: 'exec_command', arguments: { cmd } }, 'functioncall')
  for (const [cmd, expected] of [
    ['npm --prefix ./private-app run test:bridge', 'Test panel bridge'],
    ['npm run --workspace private-app test:app-server', 'Test App Server'],
    ['npm run test:repository', 'Test marketplace'],
    ['npm run test:lifecycle', 'Test lifecycle'],
    ['npm run --silent build:ui', 'Build UI'],
    ['npm run build:server', 'Build server'],
    ['npm run private-app', 'Run npm script'],
    ['npm ls --depth=0', 'Check dependencies'],
    ['cd app && npm run typecheck && npm test', 'Check types and run tests'],
    ['npm run typecheck && npm run build', 'Check types and build'],
    ['npm ci && npm run verify', 'Install dependencies and verify'],
    ['npm run build && npm run test:e2e', 'Build and run tests'],
    ['npm run verify && npm run package', 'Verify and package'],
    ['npm run typecheck && npm run build && npm test', 'Build and run checks'],
  ]) {
    const tool = summary(cmd)
    assert.equal(tool?.action, expected, cmd)
    assert.ok(!JSON.stringify(tool).includes('private-app'))
  }
  for (const cmd of ['npm run --help', 'npm ci || npm run build', 'npm run build && unknown',
    'npm run build && npm test & true', 'npm run build & false && npm test',
    'npm test && npm run hidden', 'npm --workspace test', 'npm run $VALUE', 'npm run build | npm test']) {
    assert.equal(summary(cmd)?.action, undefined, cmd)
  }
  assert.equal(summary('npm run build && npm test -- "a&b"')?.action, 'Build and run tests')
})

test('allowlisted code-mode operations stay independent from shell result and skill handling', () => {
  const recognize = (input: string) => identify({ name: 'exec', input }, 'customtoolcall')
  for (const [input, action] of [
    ['text(await tools.write_stdin({session_id:42, chars:""}))', 'Check process'],
    ['await tools.write_stdin({session_id:42, chars:"private"})', 'Send process input'],
    ['await tools.view_image({path:"/private/file"})', 'Inspect image'],
    ['await tools.web__run({search_query:[{q:"private"}]})', 'Search the web'],
    ['await tools.web__run({open:[{ref_id:"private"}]})', 'Read web pages'],
    ['text(await tools.apply_patch("*** Begin Patch\n*** Add File: private\n+private\n*** End Patch"))'.replaceAll('\n', '\\n'), 'Apply patch'],
    ['await tools.clock__curr_time({})', 'Check time'],
    ['await tools.skills__list({})', 'List skills'],
  ]) {
    const match = recognize(input)
    assert.equal(match?.action, action)
    assert.equal(match?.invocation, undefined)
    assert.equal(match?.skill, undefined)
    assert.ok(!JSON.stringify(match).includes('private'))
  }
  for (const input of ['"await tools.web__run({open:[]})"', 'if(false) await tools.view_image({path:"private"})',
    'await tools.apply_patch(dynamicPatch)', 'await tools.web__run({...opts})', 'await tools.write_stdin({chars:value})',
    'await tools.view_image({path:readPath()})', 'await tools.web__run({open:[{ref_id:other()}]})',
    'await tools.view_image({path:"private"}); await tools.exec_command({cmd:"ls"})']) {
    assert.equal(recognize(input)?.action, 'Run script')
  }
})
