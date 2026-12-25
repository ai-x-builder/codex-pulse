// Check file bodies in a disposable rollout independently of the Pulse summaries.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tsImport } from 'tsx/esm/api'
import { runExperiment, waitFor } from './host.mjs'

const { project, rowsFor } = await tsImport('../../../src/panel/projection.ts', import.meta.url)
const files = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota']
const packages = ['pair-one', 'pair-two', 'loop-one', 'loop-two', 'excerpt', 'mixed']
const file = name => `plugins/sample/skills/${name}/SKILL.md`
const commands = [
  `pwd\ncat ${file('alpha')}`,
  `cat ${file('beta')}`,
  `cat ${file('gamma')} ${file('delta')}\nls plugins/* 2>/dev/null; cat ${file('{eta,theta,iota}')}`,
  `cat ${file('epsilon')}\nls plugins/{sample,other}(N/) plugins/*(N) | head -1\ncat ${file('zeta')}`,
  `ls plugins/* | head -1\ncat ${file('eta')}; pwd`,
]
const script = [
  ...commands.map(cmd => `text(await tools.exec_command(${JSON.stringify({ cmd, shell: '/bin/zsh', login: false })}))`),
  'text(await Promise.all([tools.skills__read({package:"pair-one"}), tools.skills__read({package:"pair-two"})]))',
  'for (const pkg of ["loop-one", "loop-two"]) text((await tools.skills__read({package:pkg})).contents)',
  'const r = await tools.skills__read({package:"excerpt"}); text(r.contents.slice(0, 200))',
  'text(await tools.skills__read({package:"mixed"})); text(await tools.exec_command({cmd:"pwd",login:false}))',
].map(input => ({ type: 'custom_tool_call', name: 'exec', input }))

await runExperiment(async ({ call, cwd, home, model, root }) => {
  for (const name of [...files, ...packages]) {
    const dir = files.includes(name) ? join(cwd, 'plugins/sample/skills', name) : join(home, 'skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Synthetic fixture\n---\nprivate-body-${name}!\n`)
  }
  const { thread } = await call('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'never' })
  assert.ok(thread.cwd === cwd && thread.path.startsWith(home + '/sessions/'))
  const threadId = thread.id
  await call('turn/start', { threadId, input: [{ type: 'text', text: 'synthetic-private' }] })
  await waitFor('skill reads', () => model.held.length === 1)
  model.held[0].complete()
  await waitFor('turn complete', () => readFileSync(thread.path, 'utf8').includes('"task_complete"'))

  const records = readFileSync(thread.path, 'utf8').trim().split('\n').map(line => JSON.parse(line).payload)
  const outputs = records.filter(p => p.type === 'custom_tool_call_output').map(p => JSON.stringify(p.output))
  // A completed wrapper can contain a failed command. Report only exit codes
  // and fixed categories, never the command, paths or raw output.
  const exits = records.filter(p => p.type === 'item_completed' && p.item?.type === 'CommandExecution')
    .map(p => Number.isInteger(p.item.exit_code) ? p.item.exit_code : null)
  if (exits.length !== commands.length + 1 || exits.some(code => code !== 0)) {
    const output = outputs.join('\n')
    const hints = {
      helper: /codex-linux-sandbox|helper binar/i, namespace: /namespace|RTM_NEW/i,
      sandbox: /bwrap|bubblewrap|sandbox/i, denied: /permission denied|operation not permitted/i,
      missing: /no such file|not found/i,
    }
    const causes = Object.keys(hints).filter(key => hints[key].test(output))
    assert.fail(`Skill fixture shell exits (zsh, then pwd): ${JSON.stringify(exits)}, hints: ${causes.join(', ') || 'none'}`)
  }
  // The brace list and a later command both read eta.
  const bodies = [...outputs.join('\n').matchAll(/private-body-([a-z-]+)!/g)].map(match => match[1])
  assert.deepEqual(bodies.sort(), [...files, 'eta', ...packages].sort())

  const { data } = await call('mcpServerStatus/list', { threadId })
  const server = data.find(s => s.tools.open_pulse).name
  const result = await call('mcpServer/tool/call', { threadId, server, tool: 'open_pulse', arguments: {} })
  const pulse = result._meta.pulse
  assert.ok(pulse.ok && !pulse.more && !pulse.skipped && pulse.turns.length === 1)
  for (const secret of [threadId, root, 'private-body-', 'plugins/sample/skills/']) {
    assert.ok(!JSON.stringify(pulse).includes(secret), 'Fixture data leaked')
  }
  const view = project(pulse.events)
  const expected = [...files.map(name => 'sample:' + name), 'sample:eta', ...packages].sort()
  for (const detailed of [false, true]) {
    const rows = rowsFor(view, 'plugin', detailed)
    assert.equal(rows.length, detailed ? expected.length : new Set(expected).size)
    const items = rows.flatMap(row => row.children ?? [row]).map(row => row.entry.item)
    assert.deepEqual(items.map(item => [item.pluginName, item.skillName].filter(Boolean).join(':')).sort(), expected)
    for (const item of items) {
      assert.equal(item.phase, item.skillName === 'beta' ? 'skillReadConfirmed' : 'skillReadRequested')
    }
  }
  assert.equal(view.counts.completed, script.length)
  assert.equal(Object.values(view.counts).reduce((a, b) => a + b), script.length)
  console.log('✓ Nine distinct shell skills and six code-mode skills with one operation per script')
}, { script, features: ['host_skills_read', 'code_mode'] })
