// Run with npm run test:app-server using the shipped bundle. Creates synthetic threads
// under a throwaway HOME, with all model requests routed to a local SSE fixture.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { runExperiment, waitFor } from './experiment/host.mjs'

await runExperiment(async ({ call, model, cwd, home, marketplace, pluginId, trace, root }) => {
  async function start(label) {
    const { thread } = await call('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'never' })
    assert.ok(thread.cwd === cwd && thread.path.startsWith(home + '/sessions/'))
    const { turn } = await call('turn/start', {
      threadId: thread.id, input: [{ type: 'text', text: 'synthetic-private-input-' + label }],
    })
    const index = label === 'A' ? 0 : 1
    await waitFor(label + ' model stream', () => model.held.length > index && existsSync(thread.path))
    return { label, threadId: thread.id, turnId: turn.id, path: thread.path, release: model.held[index].complete }
  }
  async function verify(t, status) {
    const { data, nextCursor } = await call('thread/turns/list', { threadId: t.threadId, itemsView: 'full' })
    assert.equal(nextCursor, null)
    assert.equal(data.length, 1)
    const [turn] = data
    assert.ok(turn.id === t.turnId, 'Turn ID changed')
    assert.equal(turn.status, status)
    const expected = ['userMessage']
    if (t.label === 'A') expected.push('commandExecution')
    if (status === 'completed') expected.push('agentMessage')
    assert.deepEqual(turn.items.map(item => item.type), expected)
    const ids = turn.items.map(item => item.id)
    t.initialIds ??= ids
    assert.ok(t.initialIds.every((id, i) => ids[i] === id), 'Original items changed')
  }

  const a = await start('A')
  await delay(120)
  const b = await start('B')
  assert.notEqual(a.threadId, b.threadId)
  await waitFor('newer B rollout', () => statSync(b.path).mtimeMs > statSync(a.path).mtimeMs)
  for (const t of [a, b]) await verify(t, 'inProgress')
  const sizes = () => [a, b].map(t => statSync(t.path).size)
  const before = sizes()
  const { data } = await call('mcpServerStatus/list', { threadId: a.threadId })
  const entry = data.find(s => s.tools.open_pulse)
  assert.ok(entry, 'Missing open_pulse in host inventory')
  if (marketplace) assert.equal(entry.pluginId, pluginId)
  const server = entry.name
  const meta = entry.tools.open_pulse._meta
  assert.ok(meta['openai/ui'].entrypoints.some(e => e.type === 'thread'))
  for (const name of ['open_pulse', 'get_pulse_updates']) {
    assert.deepEqual(entry.tools[name]._meta.ui.visibility, ['app'])
  }
  const uri = 'ui://codex-pulse/timeline.html'
  assert.equal(meta.ui.resourceUri, uri)
  const { contents } = await call('mcpServer/resource/read', { threadId: a.threadId, server, uri })
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app')
  assert.ok(contents[0].text.includes('<script'))
  assert.equal(model.leaked, false, 'Panel tools exposed to model')
  console.log('✓ app-only thread entrypoint, embedded HTML and model tool isolation')

  let calls = 0
  async function pulse(t, open = false) {
    const tool = open ? 'open_pulse' : 'get_pulse_updates'
    const args = open ? {} : { cursor: t.cursor }
    // threadId is exclusively an App Server routing field. Never supply MCP _meta.
    const result = await call('mcpServer/tool/call', { threadId: t.threadId, server, tool, arguments: args })
    calls++
    if (!marketplace) {
      const lines = readFileSync(trace, 'utf8').trim().split('\n')
      assert.equal(lines.length, calls)
      const observed = JSON.parse(lines.at(-1))
      assert.equal(observed.tool, tool)
      assert.deepEqual(observed.fields, Object.keys(args))
      assert.equal(observed.threadIdHash, createHash('sha256').update(t.threadId).digest('hex'),
        'Raw tools/call params._meta.threadId did not match routing target')
      assert.equal(observed.envThreadId, false)
    }
    assert.ok(result.content?.length === 0 && result.structuredContent === undefined)
    const snapshot = result._meta?.pulse
    assert.ok(snapshot?.ok, 'Pulse response: ' + (snapshot?.error ?? 'missing _meta.pulse'))
    const raw = JSON.stringify(snapshot)
    for (const privateValue of [a.threadId, b.threadId, a.turnId, b.turnId, root, 'synthetic-private-']) {
      assert.ok(!raw.includes(privateValue), 'Private fixture data leaked')
    }
    t.session ??= snapshot.session
    assert.equal(snapshot.session, t.session)
    assert.ok(snapshot.cursor)
    t.cursor = snapshot.cursor
    if (open) {
      assert.equal(snapshot.turns.length, 1)
      assert.equal(snapshot.turns[0].status, 'running')
      assert.deepEqual(snapshot.turns[0].usage, t === a
        ? { total: 1100, input: 1000, cached: 100, output: 100, reasoning: 10 }
        : undefined)
      assert.equal(snapshot.events.filter(e => e.kind === 'tool').length, t.label === 'A' ? 1 : 0)
    }
    return snapshot
  }
  for (const t of [a, b, a, b]) await pulse(t, true)
  assert.notEqual(a.session, b.session)
  for (const t of [a, b]) {
    await pulse(t)
    await verify(t, 'inProgress')
  }
  assert.deepEqual(sizes(), before, 'Observing the two threads appended rollout records')
  console.log('✓ A → B → A → B open({}), cursor refresh, unchanged in-progress Turns, messages and rollout sizes')
  if (process.env.PULSE_UI_TEST === '1') {
    const { verifyPanel } = await import('./experiment/panel.mjs')
    await verifyPanel({ html: contents[0].text, call, server, a, b, verify })
    assert.equal(model.requests, 3)
    return
  }
  for (const t of [a, b]) {
    t.release()
    await waitFor(t.label + ' completion delta', async () => {
      const update = await pulse(t)
      const completed = update.turns.find(turn => turn.status === 'completed')
      if (!completed) return false
      assert.deepEqual(completed.usage, t === a
        ? { total: 3200, input: 3000, cached: 300, output: 200, reasoning: 20 }
        : { total: 3100, input: 3000, cached: 300, output: 100, reasoning: 10 })
      return true
    })
    await verify(t, 'completed')
    if (t === a) await verify(b, 'inProgress')
  }
  assert.equal(model.requests, 3)
  if (!marketplace) console.log(`✓ ${calls}/${calls} raw tools/call params._meta.threadId matched (no CODEX_THREAD_ID)`)
  console.log('✓ independent completion deltas and token totals, one original Turn per thread')
}, { marketplace: process.argv.includes('--marketplace') })
