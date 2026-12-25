// Exercise the actual Codex FileChange records and the production MCP bundle.
// The fixture may only edit two known files in the disposable workspace.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tsImport } from 'tsx/esm/api'
import { runExperiment, waitFor } from './host.mjs'

const { project, rowsFor } = await tsImport('../../../src/panel/projection.ts', import.meta.url)
const files = ['one-private.txt', 'two-private.txt']
const script = files.map(file => ({
  type: 'function_call', name: 'exec_command',
  arguments: JSON.stringify({
    cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: " + file + "\n+synthetic-private\n*** End Patch\nPATCH",
    login: false,
  }),
}))

await runExperiment(async ({ call, cwd, model, home, root }) => {
  assert.equal(cwd, join(root, 'workspace'))
  const { thread } = await call('thread/start', { cwd, sandbox: 'workspace-write', approvalPolicy: 'never' })
  assert.ok(thread.cwd === cwd && thread.path.startsWith(home + '/sessions/'))
  const threadId = thread.id
  await call('turn/start', { threadId, input: [{ type: 'text', text: 'synthetic-private' }] })
  await waitFor('edit calls', () => model.held.length === 1)
  model.held[0].complete()
  await waitFor('turn complete', () => readFileSync(thread.path, 'utf8').includes('"task_complete"'))
  for (const file of files) assert.ok(readFileSync(join(cwd, file), 'utf8').trim() === 'synthetic-private')
  const { data } = await call('mcpServerStatus/list', { threadId })
  const server = data.find(s => s.tools.open_pulse).name
  const result = await call('mcpServer/tool/call', { threadId, server, tool: 'open_pulse', arguments: {} })
  const pulse = result._meta.pulse
  assert.ok(pulse.ok && pulse.turns.length === 1)
  assert.ok(!JSON.stringify(pulse).includes('private'))
  const view = project(pulse.events)
  const compact = rowsFor(view, 'tool', false)
  assert.equal(view.counts.completed, 2)
  assert.equal(compact.length, 1)
  assert.equal(compact[0].group?.label, 'Edit files')
  assert.equal(compact[0].group?.detail, '2 edits')
  assert.equal(compact[0].children.length, 2)
  assert.equal(rowsFor(view, 'tool', true).length, 2)
  console.log('✓ Two real file changes in a temporary workspace, one compact group and two distinct results')
}, { script })
