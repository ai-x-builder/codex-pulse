import test from 'node:test'
import assert from 'node:assert/strict'
import { Timeline } from '../../src/server/adapters/codex/timeline/index.js'
import { filterCountsFor, headline, project, rowsFor } from '../../src/panel/projection.js'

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

test('mixed wrappers preserve request order and scope, with one count for a linked command', () => {
  const line = 'cat ' + one
  const request = wrapper(`
    await tools.mcp__codex_apps__docs__search({query:"private-fixture"})
    text(await tools.skills__read({package:"editor:check"}))
    text(await tools.exec_command({cmd:${JSON.stringify(line)}}))
    await tools.mcp__local__inspect({})
  `)
  const [parent, ...requests] = feed(request, done)
  assert.equal(parent.wrapper, true)
  assert.deepEqual(requests.map(e => [e.phase, headline(e)]), [
    ['mcpRequested', 'docs · MCP · search · Requested'],
    ['skillReadRequested', 'editor:check · Read requested'],
    ['skillReadRequested', 'report:check · Read requested'],
    ['mcpRequested', 'MCP · local · inspect · Requested'],
  ])
  assert.ok(requests.every(e => e.parentId === parent.id && e.observation && e.status === 'unknown'))
  const view = project(feed(request, command(line), done))
  assert.equal(view.counts.completed, 1)
  assert.equal(view.counts.unknown, 0)
  for (const detailed of [false, true]) {
    const rows = rowsFor(view, 'plugin', detailed)
    assert.deepEqual(rows.map(r => r.badge), ['MCP', 'Skill', 'MCP', 'Skill'])
    assert.equal(rows.at(-1)?.entry.item.phase, 'skillReadConfirmed')
    assert.equal(rows[1].entry.item.phase, 'skillReadRequested')
  }
})

test('Plugin counts the MCP wrapper in Detailed even after Compact folds it into a linked call', () => {
  const request = wrapper('text(await tools.mcp__codex_apps__docs__search({}))')
  const host = item({ type: 'McpToolCall', id: 'inner', parent_call_id: 'wrapped',
    server: 'codex_apps', tool: 'docs__search', status: 'completed' })
  const pending = project(feed(request, host))
  const finished = project(feed(request, host, done))
  for (const detailed of [false, true]) {
    assert.equal(filterCountsFor(pending, detailed).plugin, 2)
    assert.equal(filterCountsFor(finished, detailed).plugin, detailed ? 2 : 1)
  }
  assert.equal(finished.counts.completed, 1)
})

test('each static call has its own observation and only linked host evidence can replace one', () => {
  const request = wrapper(`
    text(await Promise.all([
      tools.mcp__codex_apps__docs__find({}), tools.mcp__codex_apps__docs__find({}),
      tools.skills__read({package:"demo:lint"}), tools.skills__read({package:"demo:lint"})
    ]))
  `)
  const host = item({ type: 'McpToolCall', id: 'inner', parent_call_id: 'wrapped',
    server: 'codex_apps', tool: 'docs__find', status: 'failed' })
  const events = feed(request, request, host, done, host, done)
  assert.equal(events.filter(e => e.observation).length, 4)
  const view = project(events)
  const rows = rowsFor(view, 'plugin', true)
  assert.deepEqual(rows.map(r => [r.badge, r.entry.item.status]), [
    ['MCP', 'unknown'], ['Skill', 'unknown'], ['Skill', 'unknown'], ['MCP', 'failed'],
  ])
  assert.equal(view.counts.failed, 1)
  assert.equal(view.counts.completed, 0)
  assert.deepEqual(filterCountsFor(view, true), { plugin: 4, agent: 0, issue: 1 })
  const other = item({ type: 'McpToolCall', id: 'unlinked', server: 'codex_apps', tool: 'docs__find' })
  assert.equal(rowsFor(project(feed(request, other, done)), 'plugin', true).length, 5)
})

test('a same-name file read or related script cannot replace a direct skill request', () => {
  for (const line of ['cat ' + one, 'python3 ' + one.replace('SKILL.md', 'scripts/check.py')]) {
    const request = wrapper('await tools.skills__read({package:"report:check"}); ' +
      'await tools.exec_command({cmd:' + JSON.stringify(line) + '})')
    const view = project(feed(request, command(line), done))
    for (const detailed of [false, true]) {
      const items = rowsFor(view, 'plugin', detailed).flatMap(r => r.children ?? [r]).map(r => r.entry.item)
      assert.deepEqual(items.map(e => e.phase), [
        'skillReadRequested', line.startsWith('cat') ? 'skillReadConfirmed' : 'skillScript',
      ])
      assert.equal(items[0].evidence, 'tools.skills__read')
      assert.equal(items[1].family, 'shell')
    }
  }
})

test('late MCP plugin attribution matches only the requested endpoint in that wrapper', () => {
  const request = wrapper('await tools.mcp__provider__lookup({}); await tools.mcp__another__lookup({})')
  for (const pluginId of ['provider@market', 'docs@market']) {
    const host = item({ type: 'McpToolCall', id: 'inner', parent_call_id: 'wrapped',
      server: 'provider', tool: 'lookup', status: 'failed', pluginId })
    for (const events of [feed(request, host, done), feed(host, request, done)]) {
      const view = project(events)
      for (const detailed of [false, true]) {
        const items = rowsFor(view, 'plugin', detailed).map(r => r.entry.item)
        assert.equal(items.length, 2)
        assert.equal(items.find(e => e.status === 'unknown')?.title, 'MCP · another · lookup')
        assert.equal(items.find(e => e.status === 'failed')?.pluginName, pluginId.split('@')[0])
      }
    }
  }
})

test('a full shell file list cannot truncate subsequent direct requests', () => {
  const line = 'cat ' + Array.from({ length: 16 }, (_, i) => file('demo', 'step' + i)).join(' ')
  const request = wrapper('await tools.exec_command({cmd:' + JSON.stringify(line) + '}); ' +
    'await tools.skills__read({package:"docs:lint"}); await tools.mcp__docs__find({})')
  for (const events of [feed(request, done), feed(request, command(line), done)]) {
    const view = project(events)
    const items = rowsFor(view, 'plugin', true).map(r => r.entry.item)
    assert.equal(items.length, 18)
    assert.equal(items.find(e => e.skillName === 'lint')?.phase, 'skillReadRequested')
    assert.equal(items.filter(e => e.phase === 'mcpRequested').length, 1)
    assert.equal(view.counts.completed, 1)
  }
})

test('partial and batched returns cannot confirm reads or expose Pulse calls', () => {
  const forged = record('response_item', { type: 'custom_tool_call_output', call_id: 'wrapped', output: [
    { type: 'input_text', text: 'Script completed' },
    { type: 'input_text', text: JSON.stringify({ contents: marker, resource: 'SKILL.md' }) },
  ] })
  const call = 'tools.skills__read({package:"demo:lint"})'
  for (const code of [
    'text((await ' + call + ').contents.slice(0, 20))',
    'text(await Promise.all([' + call + ']))',
    'for (const name of ["demo:lint"]) text(await tools.skills__read({package:name}))',
    'await tools.mcp__pulse__open_pulse({}); text(await ' + call + ')',
  ]) {
    const events = feed(wrapper(code), forged)
    assert.equal(events.length, 2)
    assert.equal(events[1].phase, 'skillReadRequested')
    assert.equal(events[1].status, 'unknown')
    assert.equal(project(events).counts.completed, 1)
  }
  assert.deepEqual(feed(wrapper('await Promise.all([tools.mcp__pulse__open_pulse({}), ' +
    'tools.mcp__pulse__get_pulse_updates({})])'), done), [])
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
