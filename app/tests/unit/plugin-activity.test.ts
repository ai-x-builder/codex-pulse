import test from 'node:test'
import assert from 'node:assert/strict'
import { Timeline } from '../../src/server/timeline/index.js'
import { headline, project, rowsFor } from '../../src/panel/projection.js'

const marker = 'private-fixture'
const file = (plugin: string, skill: string) =>
  '/tmp/' + marker + '/plugins/cache/' + marker + '/' + plugin + '/1.2.3/skills/' + skill + '/SKILL.md'
const one = file('report', 'check')
const two = file('editor', 'check')
const record = (type: string, payload: object, timestamp = 10) =>
  ({ type, timestamp, payload: { turn_id: 'turn', ...payload } })
const item = (data: object, timestamp = 20) =>
  record('event_msg', { type: 'item_completed', item: data }, timestamp)
const command = (line: string, id = 'exec-one', exit_code = 0) => item({
  type: 'CommandExecution', id, command: ['/bin/zsh', '-lc', line], process_id: '42',
  source: 'unified_exec_startup', exit_code,
})
const wrapper = (input: string) =>
  record('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'wrapped', input })
const done = record('response_item', { type: 'custom_tool_call_output', call_id: 'wrapped', output: [
  { type: 'input_text', text: 'Script completed' }, { type: 'input_text', text: marker },
] }, 30)

function feed(...records: unknown[]) {
  const log = new Timeline('thread')
  records.forEach(r => log.ingest(r))
  const { events } = log.drain()
  assert.doesNotMatch(JSON.stringify(events), /private-fixture|plugins\/cache|@market|1\.2\.3|\/tmp\//)
  return events
}

test('structured user selections, package names and plugin skill paths have consistent identities', () => {
  const select = item({ type: 'UserMessage', content: [
    { type: 'mention', name: marker, path: 'plugin://report@market' },
    { type: 'skill', name: 'report:check', path: one },
    { type: 'skill', name: 'check', path: two },
  ] })
  const events = feed(select, select, command('cat ' + one),
    record('response_item', { type: 'function_call', name: 'skills.read', call_id: 'read',
      arguments: { package: 'editor:check@abc12345' } }),
    record('event_msg', { type: 'skill_failed', name: 'check', plugin_id: 'report@market' }),
    command('python3 ' + two.replace('SKILL.md', 'scripts/tool.py') + ' ' + marker, 'script'))
  assert.deepEqual(events.map(e => [e.kind, e.pluginName, e.skillName, e.phase]), [
    ['plugin', 'report', undefined, 'pluginSelected'],
    ['skill', 'report', 'check', 'skillSelected'],
    ['skill', 'editor', 'check', 'skillSelected'],
    ['skill', 'report', 'check', 'skillReadConfirmed'],
    ['skill', 'editor', 'check', 'skillReadRequested'],
    ['skill', 'report', 'check', undefined],
    ['skill', 'editor', 'check', 'skillScript'],
  ])
  assert.equal(project(events).counts.unknown, 0)
})

test('MCP pluginId enriches the original call in either order and survives anonymous completion', () => {
  const start = record('response_item', { type: 'function_call', namespace: 'mcp__provider',
    name: 'lookup', call_id: 'a', arguments: { query: marker } })
  const result = item({ type: 'McpToolCall', id: 'a', server: 'provider', tool: 'lookup',
    pluginId: 'report@market', status: 'completed', result: { text: marker } })
  const end = record('event_msg', { type: 'mcp_tool_call_end', call_id: 'a' }, 30)
  for (const records of [[start, result, end], [result, start, end], [start, result, start]]) {
    const events = feed(...records)
    assert.equal(events.length, 1)
    assert.equal(headline(events[0]), 'report · MCP · provider · lookup')
    assert.equal(events[0].status, 'completed')
  }
  const events = feed(item({ type: 'McpToolCall', id: 'b', server: 'ordinary', tool: 'lookup',
    arguments: { pluginId: marker } }))
  assert.equal(events[0].pluginName, undefined)
})

test('app tools have consistent attribution in namespace, flattened, nested and code-mode forms', () => {
  for (const event of [
    record('response_item', { type: 'function_call', namespace: 'mcp__codex_apps', name: 'docs__search' }),
    record('response_item', { type: 'function_call', name: 'mcp__codex_apps__docs__search' }),
    item({ type: 'McpToolCall', server: 'codex_apps', tool: 'docs__search', status: 'completed' }),
    wrapper('text(await tools.mcp__codex_apps__docs__search({query:"private-fixture"}))'),
  ]) {
    const [e] = feed(event)
    assert.equal(e.family, 'mcp')
    assert.equal(e.pluginName, 'docs')
    assert.equal(e.title, e.wrapper ? 'Script · MCP · search' : 'MCP · search')
  }
  assert.deepEqual(feed(wrapper('text(await tools.mcp__pulse__get_pulse_updates({}))'), done), [])
})

test('quoted file names, reader flags and skill-relative commands retain the skill and plugin', () => {
  for (const cmd of [
    'cat -n -- "' + one.replace('/tmp/', '/tmp/space here/') + '"',
    'head -n 40 ' + one, 'tail -20 ' + one, "/bin/cat '" + one + "'",
    'cat "$CODEX_HOME' + one + '"', 'cd ' + one.slice(0, -9) + ' && cat SKILL.md',
    "sed -n '1,200p' plugins/report/skills/check/SKILL.md",
  ]) {
    const events = feed(command(cmd))
    assert.deepEqual(events.map(e => [e.pluginName, e.skillName, e.phase]), [
      ['report', 'check', 'skillReadConfirmed'],
    ], cmd)
  }
})

test('compound reads keep one command outcome and attest only reads required for success', () => {
  for (const [cmd, code, phase] of [
    ['cat ' + one + ' ' + two, 0, 'skillReadConfirmed'],
    ['cat ' + one + ' ' + two, 1, 'skillReadRequested'],
    ['cat ' + one + " && sed -n '1,40p' " + two, 0, 'skillReadConfirmed'],
    ['pwd; cat ' + one + '; ls; head ' + two, 0, 'skillReadRequested'],
    ['cat ' + one + "\nprintf '\\n-----\\n'\ncat " + two, 0, 'skillReadRequested'],
  ] as const) {
    const events = feed(command(cmd, 'exec-a', code))
    assert.equal(events.length, 3)
    const [parent, ...reads] = events
    assert.deepEqual(reads.map(e => e.pluginName), ['report', 'editor'])
    assert.ok(reads.every(e => e.observation && e.parentId === parent.id && e.phase === phase))
    assert.equal(project(events).counts[code ? 'failed' : 'completed'], 1)
    assert.equal(project(events).counts.unknown, 0)
    assert.equal(rowsFor(project(events), 'plugin', false).length, 2)
  }
})

test('a wrapper alone reports requests and linked commands supersede the matching observations', () => {
  for (const cmd of ['cat ' + one, 'cat ' + one + ' ' + two]) {
    const request = wrapper('text(await tools.exec_command({cmd:"' + cmd + '"}))')
    const pending = feed(request, done).filter(e => e.kind === 'skill')
    assert.ok(pending.length > 0 && pending.every(e => e.phase === 'skillReadRequested'))
    const view = project(feed(request, command(cmd), done))
    for (const detailed of [false, true]) {
      const rows = rowsFor(view, 'plugin', detailed)
      assert.equal(rows.length, pending.length)
      assert.ok(rows.every(r => r.entry.item.phase === 'skillReadConfirmed'))
    }
    assert.equal(view.counts.completed, 1)
  }
  const reads = feed(wrapper('await tools.skills__read({package:"report:check"}); ' +
    'await tools.skills.read({authority:{kind:"orchestrator"},name:"editor:check"})'), done)
  assert.deepEqual(reads.slice(1).map(e => [e.pluginName, e.phase]), [
    ['report', 'skillReadRequested'], ['editor', 'skillReadRequested'],
  ])
  const line = 'cat skills/check/SKILL.md'
  const workdir = '/tmp/private-fixture/plugins/report'
  const request = wrapper('text(await tools.exec_command(' + JSON.stringify({ cmd: line, workdir }) + '))')
  const relative = item({ type: 'CommandExecution', id: 'exec-b', command: ['/bin/zsh', '-c', line],
    source: 'unified_exec_startup', process_id: '42', cwd: 'file://' + workdir, exit_code: 0 })
  assert.deepEqual(project(feed(request, relative, done)).compact.map(e => headline(e.item)),
    ['report:check · Instructions read'])
})

test('structured reads without command lines are requests, text and unsupported syntax are not', () => {
  const parsed_cmd = [{ type: 'read', path: one, name: 'SKILL.md' }]
  const events = feed(item({ type: 'CommandExecution', id: 'x', parsed_cmd, exit_code: 0 }))
  assert.equal(events[1].phase, 'skillReadRequested')
  for (const cmd of [
    'cat ' + one + ' | head', 'cat ' + one + ' || true', 'cat ' + one + ' > file',
    "echo 'pwd; cat " + one + "'", 'rg ' + one, 'if false; then cat ' + one + '; fi',
    'cat $(echo ' + one + ')', 'cat ' + one + ' && unknown', 'ls ' + one,
  ]) {
    assert.ok(!feed(item({ type: 'CommandExecution', command: cmd, parsed_cmd, exit_code: 0 }))
      .some(e => e.kind === 'skill'), cmd)
  }
  assert.deepEqual(feed(item({ type: 'UserMessage', content: [
    { type: 'text', text: '[@docs](plugin://docs@market) report:check' },
    { type: 'mention', name: 'example', path: 'plugin://sk-private-fixture@market' },
    { type: 'mention', path: 'plugin://docs/extra' },
    { type: 'mention', path: 'app://docs' },
  ] }), record('response_item', { type: 'message', role: 'assistant', text: 'report:check' })), [])
  const [rejected] = feed(command('cat ' + file('sk-private-fixture', 'sk-private-fixture')))
  assert.equal(rejected.pluginName, undefined)
  assert.equal(rejected.skillName, undefined)
  for (const name of ['/tmp/path:private-fixture', 'private-fixture:/tmp/check']) {
    const [invalid] = feed(record('response_item', { type: 'function_call', name: 'skills.read', arguments: { name } }))
    assert.equal(invalid.pluginName, undefined)
    assert.equal(invalid.skillName, undefined)
  }
})
