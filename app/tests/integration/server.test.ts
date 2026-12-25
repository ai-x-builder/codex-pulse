import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import pkg from '../../package.json' with { type: 'json' }
import { pluginRoot } from '../../scripts/paths.mjs'
import { A, B, a, b, fixture, privateValue } from '../fixtures/rollout.js'

test('production stdio server exposes one thread entrypoint, a private delta tool and a self-contained resource', async t => {
  const { home, create } = await fixture(t)
  await create()
  await create(B)
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve(pluginRoot, 'dist/server.mjs')], cwd: home,
    env: { CODEX_HOME: home, CODEX_THREAD_ID: B }, stderr: 'pipe',
  })
  let diagnostics = ''
  transport.stderr?.on('data', chunk => { diagnostics += chunk })
  const client = new Client({ name: 'isolated-fixture', version: '1' })
  t.after(() => client.close())
  await client.connect(transport)
  assert.equal(client.getServerVersion()?.name, pkg.name)
  assert.equal(client.getServerVersion()?.version, pkg.version)
  assert.match(client.getServerVersion()?.icons?.[0]?.src ?? '', /^data:image\/svg\+xml/)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name), ['open_pulse', 'get_pulse_updates'])
  const uri = 'ui://codex-pulse/timeline.html'
  const mimeType = 'text/html;profile=mcp-app'
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true)
    assert.equal(tool.annotations?.openWorldHint, false)
    assert.deepEqual((tool._meta?.ui as { visibility: string[] }).visibility, ['app'])
    assert.equal(tool.inputSchema.type, 'object')
    assert.equal(tool.inputSchema.additionalProperties, false)
  }
  assert.equal(tools[0].title, 'Pulse')
  assert.deepEqual(tools[0]._meta?.['openai/ui'], { entrypoints: [{ type: 'thread' }] })
  assert.deepEqual(tools[0]._meta?.ui, { resourceUri: uri, visibility: ['app'] })
  assert.deepEqual(tools[0].inputSchema.properties, {})
  assert.deepEqual(Object.keys(tools[1].inputSchema.properties!), ['cursor'])
  assert.equal(tools[1]._meta?.['openai/ui'], undefined)
  const { resources } = await client.listResources()
  assert.deepEqual(resources.map(r => [r.uri, r.mimeType]), [[uri, mimeType]])
  const { contents } = await client.readResource({ uri })
  const content = contents[0]
  assert.ok('text' in content)
  assert.equal(content.mimeType, mimeType)
  assert.equal(content.text, await readFile(resolve(pluginRoot, 'dist/index.html'), 'utf8'))
  assert.doesNotMatch(content.text, /<script[^>]+\bsrc=|<link[^>]+stylesheet|localhost:\d{4}/i)
  const invoke = (name: string, args = {}, _meta = {}) => client.callTool({ name, arguments: args, _meta })
  const open = await invoke('open_pulse', {}, a)
  assert.deepEqual(open.content, [])
  assert.equal(open.structuredContent, undefined)
  const snapshot = open._meta?.pulse as {ok: boolean, cursor: string}
  assert.ok(snapshot.ok)
  assert.doesNotMatch(JSON.stringify(open), new RegExp([A, B, privateValue, 'original'].join('|')))
  const cursor = snapshot.cursor
  for (const [meta, error] of [
    [{}, 'missing_context'], [{ threadId: A, thread_id: B }, 'conflicting_context'], [b, 'wrong_session'],
  ] as const) {
    const reply = await invoke('get_pulse_updates', { cursor }, meta)
    assert.deepEqual(reply._meta?.pulse, { ok: false, error, retryable: false })
    assert.deepEqual(reply.content, [])
  }
  const next = await invoke('get_pulse_updates', { cursor }, a)
  assert.deepEqual((next._meta?.pulse as { events: unknown[] }).events, [])
  for (const result of [
    await invoke('open_pulse', { threadId: A }),
    await invoke('open_pulse', { [privateValue]: privateValue }, a),
    await invoke('get_pulse_updates', { cursor, path: home }, a),
    await invoke('get_pulse_updates', { cursor: '../' + privateValue }, a),
    await invoke('get_pulse_updates', {}, a),
  ]) {
    assert.equal(result.isError, true)
    assert.deepEqual(result.content, [])
    assert.ok(!JSON.stringify(result).includes(privateValue))
  }
  await assert.rejects(client.readResource({ uri: 'file:///' + privateValue }), (err: Error) =>
    !err.message.includes(privateValue))
  assert.equal(diagnostics, '')
})
