// Inject synthetic failure and interruption in a separate disposable host.
// The observer still only receives open_pulse / get_pulse_updates calls.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tsImport } from 'tsx/esm/api'
import { runExperiment, waitFor } from './host.mjs'

const script = [
  { type: 'function_call', namespace: 'skills', name: 'read', arguments: '{"package":"probe"}' },
  { type: 'custom_tool_call', name: 'exec', input: 'text(await tools.skills__read({package:"probe"}))' },
  { type: 'custom_tool_call', name: 'exec', input: 'text({error:"synthetic-private-data"})' },
  { type: 'custom_tool_call', name: 'exec', input: 'text(await tools.exec_command({cmd:"ls synthetic-private-missing",login:false}))' },
  { type: 'custom_tool_call', name: 'fixture_unavailable', input: 'synthetic-private-request' },
  { type: 'function_call', namespace: 'collaboration', name: 'spawn_agent',
    arguments: '{"task_name":"tester","message":"synthetic-private-child"}' },
]

await runExperiment(async ({ call, model, cwd, home, root }) => {
  const dir = join(home, 'skills', 'probe')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'SKILL.md')
  writeFileSync(path, '---\nname: probe\ndescription: Synthetic fixture\n---\nsynthetic-private-body\n')
  const { thread } = await call('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'never' })
  const threadId = thread.id
  assert.ok(thread.cwd === cwd && thread.path.startsWith(home + '/sessions/'))
  // Only seed the disposable fixture thread. The desktop can provide app
  // notifications as standalone outputs before the first turn exists.
  const notices = ['mcp_app_context', 'mcp_app_sessions', 'mcp_app_state']
  await call('thread/inject_items', { threadId, items: notices.map((name, index) => ({
    type: 'function_call_output', namespace: 'agent', name,
    ...(index === 1 ? { call_id: 'fixture-notice' } : {}), output: 'synthetic-private-notice',
  })) })
  const text = { type: 'text', text: 'synthetic-private-input' }
  const mention = { type: 'mention', name: 'synthetic-private-display', path: 'plugin://sample@synthetic-private-market' }
  await call('turn/start', { threadId, input: [text, mention, { type: 'skill', name: 'probe', path }] })
  await waitFor('parent and child streams', () => model.held.length === 2)
  const { data } = await call('mcpServerStatus/list', { threadId })
  const server = data.find(s => s.tools.open_pulse).name
  const turns = async () => (await call('thread/turns/list', { threadId, itemsView: 'full' })).data
  const child = (await turns())[0].items.find(i => i.type === 'subAgentActivity')
  assert.equal(child?.kind, 'started')

  async function query(cursor) {
    const result = await call('mcpServer/tool/call', {
      threadId, server,
      tool: cursor ? 'get_pulse_updates' : 'open_pulse',
      arguments: cursor ? { cursor } : {},
    })
    const pulse = result._meta?.pulse
    assert.ok(pulse?.ok, pulse?.error ?? 'Missing Pulse data')
    const raw = JSON.stringify(pulse)
    for (const secret of [threadId, child.agentThreadId, 'synthetic-private-', root]) {
      assert.ok(!raw.includes(secret), 'Fixture data leaked')
    }
    return pulse
  }
  const first = await query()
  const outputs = readFileSync(thread.path, 'utf8').trim().split('\n').map(line => JSON.parse(line).payload)
    .filter(p => p.type === 'function_call_output' && p.namespace === 'agent')
  assert.ok(notices.every(name => outputs.some(p => p.name === name)), 'Missing host notification fixtures')
  assert.ok(!first.events.some(e => e.title.startsWith('agent.mcp_app_')), 'Host notice leaked into the timeline')
  assert.equal(first.turns.length, 1, 'An output-only notice created a phantom turn')
  console.log('✓ Standalone host outputs with and without call IDs add no rows or turns')
  const plugins = first.events.filter(e => e.pluginName)
  assert.deepEqual(plugins.map(e => [e.pluginName, e.phase, e.status]), [['sample', 'pluginSelected', 'unknown']])
  const skills = first.events.filter(e => e.kind === 'skill')
  assert.equal(skills.length, 3)
  assert.equal(skills.filter(e => e.phase === 'skillSelected' && e.title === 'probe · Selected by user').length, 1)
  assert.equal(skills.filter(e => e.phase === 'skillReadConfirmed' && e.title === 'probe · Instructions read').length, 2)
  const agents = first.events.filter(e => e.kind === 'agent')
  assert.equal(agents.length, 1)
  assert.equal(agents[0].status, 'running')
  const tools = first.events.filter(e => e.kind === 'tool')
  assert.deepEqual(tools.map(e => [e.title, e.status]), [
    ['functions.exec', 'completed'], ['functions.exec', 'completed'], ['Shell · ls', 'failed'], ['fixture_unavailable', 'failed'],
  ])
  assert.equal(tools[1].wrapper, true)
  assert.equal(tools[2].action, 'List files')
  assert.equal(tools[2].parentId, tools[1].id)
  console.log('✓ Code-mode wrapper and failed inner command have distinct status and a verified link')
  // Multi-agent v2 rejects direct App Server inputs to child threads. Check
  // the parser separately on this synthetic child's isolated rollout only.
  const { Rollout } = await tsImport('../../../src/server/adapters/codex/rollout.ts', import.meta.url)
  const childView = await new Rollout(home, child.agentThreadId).read()
  assert.deepEqual(childView.turns.map(t => t.status), ['running'])
  assert.ok(!childView.events.some(e => ['skill', 'tool', 'agent'].includes(e.kind)))
  console.log('✓ Plugin and skill selection, direct + wrapped reads, subagent start and inherited history isolation')

  let cursor = first.cursor
  const observe = (label, match) => waitFor(label, async () => {
    const delta = await query(cursor)
    cursor = delta.cursor
    return match(delta)
  })
  model.held.find(s => s.child).complete()
  await observe('agent completion', d => d.events.some(e => e.id === agents[0].id && e.status === 'completed'))
  model.held.find(s => !s.child).tool({
    type: 'function_call', namespace: 'collaboration', name: 'followup_task',
    arguments: '{"target":"tester","message":"synthetic-private-followup"}',
  })
  await waitFor('follow-up parent and child streams', () => model.held.length === 4)
  const followup = await query(cursor)
  cursor = followup.cursor
  const nextAgent = followup.events.find(e => e.kind === 'agent')
  assert.equal(nextAgent?.status, 'running')
  assert.ok(agents[0].agentId)
  assert.equal(nextAgent.agentId, agents[0].agentId)
  assert.notEqual(nextAgent.id, agents[0].id)
  assert.equal(nextAgent.durationMs, undefined)
  model.held.slice(2).find(s => s.child).complete()
  await observe('follow-up completion', d => d.events.some(e => e.id === nextAgent.id && e.status === 'completed'))
  assert.deepEqual((await query()).events.filter(e => e.kind === 'agent').map(e => [e.id, e.status]), [
    [agents[0].id, 'completed'], [nextAgent.id, 'completed'],
  ])
  console.log('✓ Script output, rejected tool and separate follow-up task in the parent log')
  model.held.slice(2).find(s => !s.child).complete()
  await observe('parent completion', d => d.turns.some(t => t.status === 'completed'))

  const expected = ['completed']
  for (const outcome of ['failed', 'interrupted', 'completed']) {
    const index = model.held.length
    const { turn } = await call('turn/start', { threadId, input: [text] })
    await waitFor(outcome + ' stream', () => model.held.length > index)
    const next = expected.length + 1
    const has = status => d => d.turns.some(t => t.number === next && t.status === status)
    await observe('new turn', has('running'))
    if (outcome === 'failed') model.held[index].fail()
    else if (outcome === 'interrupted') {
      // Fault injection only. Never use external IDs or interrupt the A/B experiment.
      await call('turn/interrupt', { threadId, turnId: turn.id })
    } else model.held[index].complete()
    await observe(outcome, has(outcome))
    expected.push(outcome)
    assert.deepEqual((await turns()).reverse().map(t => t.status), expected)
  }
  assert.deepEqual((await query()).turns.map(t => t.status), expected)
  assert.equal(model.leaked, false)
  console.log('✓ agent completion, failed and interrupted test turns, next turn and reopen')
}, { script, features: ['host_skills_read', 'multi_agent_v2', 'code_mode'] })
