import test from 'node:test'
import assert from 'node:assert/strict'
import { Timeline } from '../../src/server/adapters/codex/timeline/index.js'
import { upsert } from '../../src/panel/feed.js'
import { filterCountsFor, headline, project, rowsFor } from '../../src/panel/projection.js'
import type { PulseEvent } from '../../src/shared/protocol.js'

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
const wrapper = (input: string, call_id = 'wrapped') =>
  record('response_item', { type: 'custom_tool_call', name: 'exec', call_id, input })
const scriptResult = (call_id: string, text = 'Script completed', printed = marker) =>
  record('response_item', { type: 'custom_tool_call_output', call_id, output: [
    { type: 'input_text', text }, { type: 'input_text', text: printed },
  ] }, 30)
const done = scriptResult('wrapped')
const contents = JSON.stringify({ contents: marker, resource: 'SKILL.md' })
const forged = scriptResult('wrapped', 'Script completed', contents)

function feed(...records: unknown[]) {
  const log = new Timeline('thread')
  records.forEach(r => log.ingest(r))
  const { events } = log.drain()
  assert.doesNotMatch(JSON.stringify(events), /private-fixture|plugins\/cache|@market|1\.2\.3|\/tmp\//)
  return events
}

function update(log: Timeline, previous: PulseEvent[], ...records: unknown[]) {
  for (const record of records) log.ingest(record)
  return upsert(previous, log.drain().events, e => e.at)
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

const direct = 'text((await tools.skills__read({package:"demo:check"})).contents)'
const mixed = 'store("k","v");\n' + direct
const requested = 'demo:check · Read requested'
const confirmed = 'demo:check · Instructions read'
const failed = 'demo:check · Read failed'
const hostRead = (call_id: string, name: string, extra = {}) => record('response_item', {
  type: 'function_call', name: 'skills.read', call_id, arguments: { name }, ...extra,
})

function checkSkillRows(view: ReturnType<typeof project>, expected: [string, string | undefined][]) {
  for (const detailed of [false, true]) {
    const rows = rowsFor(view, 'plugin', detailed).flatMap(r => r.children ?? [r])
    assert.equal(filterCountsFor(view, detailed).plugin, expected.length)
    assert.ok(rows.every(r => r.badge === 'Skill'))
    assert.deepEqual(rows.map(({ entry, badge }) => [headline(entry.item, detailed, badge), entry.via?.id]), expected)
  }
}

test('standalone reads stay independent and a commented example makes no request', () => {
  const events = feed(wrapper(direct))
  assert.deepEqual(events.map(e => [e.phase, e.wrapper, e.observation]), [['skillReadRequested', undefined, undefined]])
  checkSkillRows(project(events), [[requested, undefined]])
  const comment = feed(wrapper('// await tools.skills__read({package:"demo:check"})'))
  assert.ok(!comment.some(e => e.kind === 'skill'))
})

test('a mixed script owns its outcome even when it prints apparent skill contents', () => {
  for (const [status, ...records] of [
    ['running', wrapper(mixed)],
    ['completed', wrapper(mixed), forged],
    ['completed', wrapper(direct + '; await helper(dynamic)'), done],
    ['completed', wrapper('const method = load("k"); await tools[method]({}); ' + direct), done],
    ['failed', wrapper('store("private-fixture","/tmp/private-fixture"); ' + direct), scriptResult('wrapped', 'Script failed')],
  ] as const) {
    const events = feed(...records)
    assert.doesNotMatch(JSON.stringify(events), /wrapped|store\(|helper\(|load\(/)
    assert.equal(events.length, 2)
    const [parent, read] = events
    assert.deepEqual([parent.wrapper, parent.title, parent.action, parent.status],
      [true, 'functions.exec', 'Run script', status])
    assert.deepEqual([read.parentId, read.turnId, read.observation, read.evidence, read.status, read.phase],
      [parent.id, parent.turnId, true, 'tools.skills__read', 'unknown', 'skillReadRequested'])
    const view = project(events)
    assert.equal(view.counts[status], 1)
    assert.equal(view.counts.unknown, 0)
    checkSkillRows(view, [[requested, parent.id]])
    for (const detailed of [false, true]) assert.ok(rowsFor(view, 'all', detailed).some(r => r.id === parent.id))
  }
})

test('one host read replaces one mixed-script request only in its own wrapper and turn', () => {
  const code = mixed + '; ' + direct
  const host = (parent_call_id?: string) => record('response_item', { type: 'function_call', name: 'skills.read',
    call_id: marker, parent_call_id, arguments: { package: 'demo:check' } })
  const result = record('response_item', { type: 'function_call_output', call_id: marker, output: contents }, 20)
  const linked = host('wrapped')
  const next = [wrapper(code), linked, done].map(r => ({ ...r, payload: { ...r.payload, turn_id: marker } }))
  const events = feed(wrapper(code), linked, result, done, linked, result, ...next)
  const [first, second] = events.filter(e => e.wrapper)
  const original = events.filter(e => e.turnId === first.turnId)
  assert.equal(original.filter(e => e.observation).length, 2)
  const view = project(original)
  checkSkillRows(view, [[requested, first.id], [confirmed, first.id]])
  assert.equal(view.counts.completed, 1)
  for (const detailed of [false, true]) {
    assert.equal(rowsFor(view, 'all', detailed).some(r => r.id === first.id), detailed)
  }

  const pending = project(events.filter(e => e.turnId === second.turnId))
  checkSkillRows(pending, [[requested, second.id], [requested, second.id]])
  assert.equal(pending.counts.completed, 0)
  assert.equal(pending.counts.running, 1)

  const independent = feed(wrapper(code), host(), result, done)
  const id = independent[0].id
  const unlinked = project(independent)
  checkSkillRows(unlinked, [[requested, id], [requested, id], [confirmed, undefined]])
  assert.equal(unlinked.counts.completed, 2)

  const peers = feed(wrapper(code), wrapper(code, 'peer'), host('peer'), result, done, scriptResult('peer'))
  const [a, b] = peers.filter(e => e.wrapper)
  const both = project(peers)
  checkSkillRows(both, [[requested, a.id], [requested, a.id], [requested, b.id], [confirmed, b.id]])
  assert.equal(both.counts.completed, 2)
})

test('linked reads of different revisions, plugins or skills leave the direct request visible', () => {
  for (const [target, sibling, pending, completed, pluginId] of [
    ['demo:check', 'other:check', requested, 'other:check · Instructions read'],
    ['demo:check', 'check', requested, 'other:check · Instructions read', 'other@market'],
    ['demo:check@22222222', 'demo:check@11111111', requested, confirmed],
    ['check@22222222', 'check@11111111', 'check · Read requested', 'check · Instructions read'],
    ['3d:check', '2d:check', 'check · Read requested', 'check · Instructions read'],
    ['demo:lint', 'demo:check', 'demo:lint · Read requested', confirmed],
  ]) {
    const request = wrapper(`const method = load("k"); await tools[method]({package:"${sibling}"});
      await tools.skills.read({name:"${target}"})`)
    const host = record('response_item', { type: 'function_call', namespace: 'skills', name: 'read',
      call_id: marker, parent_call_id: 'wrapped', arguments: { package: sibling }, pluginId })
    const result = record('response_item', { type: 'function_call_output', call_id: marker, output: contents })
    const events = feed(request, host, result, done)
    assert.doesNotMatch(JSON.stringify(events), /11111111|22222222|3d|2d|[a-f0-9]{64}/)
    checkSkillRows(project(events), [[pending, events[0].id], [completed, events[0].id]])
  }
})

test('plugin attribution on the host keeps one row per matching request across updates in either order', () => {
  const request = wrapper('helper(); await tools.skills__read({package:"check"})')
  const host = record('response_item', { type: 'function_call', name: 'skills__read', call_id: marker,
    parent_call_id: 'wrapped', arguments: { name: 'check' }, invocation: { plugin_id: 'demo@market' } })
  const result = record('response_item', { type: 'function_call_output', call_id: marker, output: contents })
  for (const [first, second] of [[request, host], [host, request]]) {
    const log = new Timeline('thread')
    const initial = update(log, [], first)
    const events = update(log, initial, second, result, done)
    const parent = events.find(e => e.wrapper)!
    checkSkillRows(project(events), [[confirmed, parent.id]])
    for (const record of [request, host, result, done]) log.ingest(record)
    assert.deepEqual(log.drain().events, [])
  }
})

test('named status records retain the requested skill even when only the completion identifies the parent', () => {
  const request = wrapper(mixed + '; await tools.skills.read({name:"demo:lint"})')
  const start = hostRead(marker, 'demo:check')
  for (const args of [undefined, { name: null }, { package: '/tmp/private-fixture' }]) {
    const end = item({ type: 'McpToolCall', id: marker, server: 'skills', tool: 'read',
      parentCallId: 'wrapped', status: 'failed', arguments: args })
    const events = feed(request, start, end, done)
    const view = project(events)
    checkSkillRows(view, [['demo:lint · Read requested', events[0].id], [failed, events[0].id]])
    assert.deepEqual(rowsFor(view, 'issue', false).map(r => headline(r.entry.item)), [failed])
  }
})

test('host qualifiers survive sparse updates without a wrapper link', () => {
  const end = item({ type: 'McpToolCall', id: 'explicit', server: 'skills', tool: 'read',
    pluginId: 'provider@market', status: 'failed' })
  const output = record('response_item', { type: 'function_call_output', call_id: 'bare',
    invocation: { plugin_id: 'other@market' }, output: contents })
  const partial = record('event_msg', { type: 'item_started', item: {
    type: 'DynamicToolCall', id: 'alias', tool: 'read', pluginId: 'peer@market',
  } })
  const events = feed(wrapper(mixed), hostRead('explicit', 'demo:check'), end, hostRead('bare', 'check'), output,
    partial, hostRead('alias', 'check'), done)
  checkSkillRows(project(events), [
    [requested, events[0].id], [failed, undefined], ['other:check · Instructions read', undefined],
    ['peer:check · Read requested', undefined],
  ])
})

test('late explicit qualification restores the request previously matched by metadata', () => {
  const request = wrapper('await Promise.all([' +
    'tools.skills.read({name:"demo:check"}), tools.skills.read({name:"other:check"})])')
  const bare = hostRead(marker, 'check', { parent_call_id: 'wrapped', pluginId: 'other@market' })
  const output = record('response_item', { type: 'function_call_output', call_id: marker, name: 'skills.read',
    arguments: { package: 'demo:check' }, output: contents }, 20)
  const end = item({ type: 'McpToolCall', id: marker, server: 'skills', tool: 'read',
    arguments: { name: 'demo:check' }, status: 'completed' })
  for (const completion of [output, end]) {
    const log = new Timeline('thread')
    const initial = update(log, [], request, bare, done)
    const id = initial[0].id
    checkSkillRows(project(initial), [[requested, id], ['other:check · Read requested', id]])
    const events = update(log, initial, completion)
    checkSkillRows(project(events), [['other:check · Read requested', id], [confirmed, id]])
    for (const r of [bare, completion]) log.ingest(r)
    assert.deepEqual(log.drain().events, [])
  }
  const onlyOther = wrapper('helper(); await tools.skills.read({name:"other:check"})')
  const displaced = feed(onlyOther, bare, output, done)
  checkSkillRows(project(displaced), [['other:check · Read requested', displaced[0].id], [confirmed, displaced[0].id]])
})

test('only a matching plugin and revision can qualify a bare host name, including late attribution', () => {
  const request = wrapper('await Promise.all([tools.skills.read({name:"demo:check@abcdef12"})])')
  const host = hostRead(marker, 'check@abcdef12', { parent_call_id: 'wrapped' })
  const end = item({ type: 'DynamicToolCall', id: marker, name: 'skills__read', status: 'completed',
    invocation: { plugin_id: 'demo@market' } })
  const output = record('response_item', { type: 'function_call_output', call_id: marker,
    pluginId: 'demo@market', output: contents })
  for (const events of [feed(request, host, end, done), feed(host, end, request, done), feed(output, host, request, done)]) {
    checkSkillRows(project(events), [[confirmed, events.find(e => e.wrapper)!.id]])
    assert.doesNotMatch(JSON.stringify(events), /abcdef12|[a-f0-9]{64}/)
  }
  const other = hostRead(marker, 'check@abcdef34', { parent_call_id: 'wrapped', pluginId: 'demo@market' })
  const events = feed(request, other, output, done)
  checkSkillRows(project(events), [[requested, events[0].id], [confirmed, events[0].id]])
})

test('an explicit package wins over host metadata and an exact bare request wins over enrichment', () => {
  const host = hostRead(marker, 'demo:check', { parent_call_id: 'wrapped', plugin_id: 'other@market' })
  const result = record('response_item', { type: 'function_call_output', call_id: marker, output: contents })
  const events = feed(wrapper(mixed + '; await tools.skills.read({name:"other:check"})'), host, result, done)
  checkSkillRows(project(events), [['other:check · Read requested', events[0].id], [confirmed, events[0].id]])

  const bare = hostRead(marker, 'check', { parent_call_id: 'wrapped', pluginId: 'demo@market' })
  const request = wrapper(mixed + '; await tools.skills.read({name:"check"})')
  const second = item({ type: 'McpToolCall', id: 'second', server: 'skills', tool: 'read',
    parent_call_id: 'wrapped', arguments: { name: 'check' }, status: 'failed' })
  for (const records of [[request, bare], [bare, request]]) {
    const log = new Timeline('thread')
    const first = update(log, [], ...records, result, done)
    const parent = first.find(e => e.wrapper)!
    const pending = project(first).entries.find(e => e.item.observation)
    assert.equal(pending?.item.pluginName, 'demo')
    checkSkillRows(project(update(log, first, second)), [[confirmed, parent.id], ['check · Read failed', parent.id]])
  }
  const late = item({ type: 'McpToolCall', id: marker, server: 'skills', tool: 'read',
    pluginId: 'demo@market', status: 'completed', arguments: {} })
  const delayed = feed(request, hostRead(marker, 'check', { parent_call_id: 'wrapped' }), second, late, done)
  checkSkillRows(project(delayed), [[confirmed, delayed[0].id], ['check · Read failed', delayed[0].id]])
})

test('a later qualified call leaves the bare request for the host that still needs it', () => {
  const request = wrapper(mixed + '; await tools.skills.read({name:"check"}); await tools.skills.read({name:"other:check"})')
  const calls = ['other', 'demo'].map(plugin => hostRead(plugin, 'check', {
    pluginId: plugin + '@market', parent_call_id: 'wrapped',
  }))
  const exact = item({ type: 'McpToolCall', id: 'exact', server: 'skills', tool: 'read', status: 'failed',
    parent_call_id: 'wrapped', arguments: { name: 'demo:check' } })
  const events = feed(request, ...calls, exact, done)
  const id = events[0].id
  checkSkillRows(project(events), [['other:check · Read requested', id], [requested, id], [failed, id]])
})

test('a host reporting both spellings of one target can replace only one request', () => {
  const request = wrapper(mixed + '; await tools.skills.read({name:"check"})')
  const onlyBare = wrapper('helper(); await tools.skills.read({name:"check"})')
  const bare = hostRead(marker, 'check', { parent_call_id: 'wrapped', pluginId: 'demo@market' })
  const qualified = item({ type: 'McpToolCall', id: marker, server: 'skills', tool: 'read',
    arguments: { package: 'demo:check' }, status: 'completed' })
  for (const records of [[bare, qualified], [qualified, bare]]) {
    for (const [target, label] of [['check', 'check · Read requested'], ['demo:check', requested]]) {
      const log = new Timeline('thread')
      const initial = update(log, [], request, ...records, done)
      const id = initial[0].id
      checkSkillRows(project(initial), [['check · Read requested', id], [confirmed, id]])
      const second = hostRead('second', target, { parent_call_id: 'wrapped' })
      const events = update(log, initial, second)
      checkSkillRows(project(events), [[confirmed, id], [label, id]])
      for (const r of [...records, second]) log.ingest(r)
      assert.deepEqual(log.drain().events, [])
    }
    const late = feed(...records, onlyBare, done)
    checkSkillRows(project(late), [[confirmed, late.find(e => e.wrapper)!.id]])
  }
})

test('a validated wait transfers an early host read to its script across drains', () => {
  const wait = record('response_item', { type: 'function_call', name: 'wait', call_id: 'waiter',
    arguments: { cell_id: '23' } })
  const host = hostRead(marker, 'demo:check', { parentCallId: 'waiter' })
  const result = record('response_item', { type: 'function_call_output', call_id: marker, output: contents })
  const log = new Timeline('thread')
  const start = [wrapper(mixed), scriptResult('wrapped', 'Script running with cell ID 23'), wait]
  const initial = update(log, [], ...start, host, result)
  checkSkillRows(project(initial), [[requested, initial[0].id], [confirmed, undefined]])
  const events = update(log, initial, scriptResult('waiter'))
  checkSkillRows(project(events), [[confirmed, initial[0].id]])
  log.ingest(host)
  assert.deepEqual(log.drain().events, [])
  const early = record('response_item', { type: 'function_call_output', call_id: marker,
    parent_call_id: 'waiter', output: contents })
  const anonymous = item({ type: 'DynamicToolCall', id: marker, parentCallId: 'waiter',
    pluginId: 'demo@market', status: 'completed' })
  const partial = record('event_msg', { type: 'item_started', item: {
    type: 'McpToolCall', id: marker, tool: 'read', parentCallId: 'waiter',
  } })
  const complete = item({ type: 'McpToolCall', id: marker, server: 'skills', tool: 'read',
    arguments: { package: 'demo:check' }, status: 'completed' })
  const namedOutput = record('response_item', { type: 'function_call_output', call_id: marker,
    name: 'skills.read', arguments: { name: 'demo:check' }, output: contents })
  for (const records of [
    [partial, scriptResult('waiter'), complete],
    [partial, scriptResult('waiter'), namedOutput],
    [early, scriptResult('waiter'), hostRead(marker, 'demo:check')],
    [hostRead(marker, 'demo:check', { parentCallId: 'wrapped' }), early, scriptResult('waiter')],
    [anonymous, scriptResult('waiter'), hostRead(marker, 'check')],
  ]) {
    const linked = feed(...start, ...records)
    const view = project(linked)
    checkSkillRows(view, [[confirmed, linked[0].id]])
    assert.equal(view.counts.completed, 1)
  }
  const mismatch = feed(...start, host, result, scriptResult('waiter', 'Script running with cell ID 24'))
  checkSkillRows(project(mismatch), [[requested, mismatch[0].id], [confirmed, undefined]])

  const bare = hostRead(marker, 'check', { parent_call_id: 'wrapped' })
  const enriched = record('response_item', { type: 'function_call_output', call_id: marker,
    parent_call_id: 'waiter', pluginId: 'demo@market', output: contents })
  const rejected = scriptResult('waiter', 'unsupported call: wait')
  const known = feed(...start, bare, enriched, record('event_msg', { type: 'turn_interrupted' }))
  checkSkillRows(project(known), [[confirmed, known[0].id]])
  const replay = feed(...start, bare, enriched, rejected, enriched)
  checkSkillRows(project(replay), [[confirmed, replay[0].id]])
})

test('two distinct host outcomes consume repeated requests once across both arrival orders and replay', () => {
  const child = (id: string, status: string) => item({ type: 'McpToolCall', id, server: 'skills', tool: 'read',
    parent_call_id: 'wrapped', arguments: { package: 'demo:check' }, status })
  const early = child('early', 'completed'), late = child('late', 'failed')
  const request = wrapper(mixed + '; ' + direct)
  const log = new Timeline('thread')
  const initial = update(log, [], early, request, done)
  const id = initial.find(e => e.wrapper)!.id
  checkSkillRows(project(initial), [[requested, id], [confirmed, id]])
  const events = update(log, initial, late)
  checkSkillRows(project(events), [[confirmed, id], [failed, id]])
  for (const r of [early, request, done, late]) log.ingest(r)
  assert.deepEqual(log.drain().events, [])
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
