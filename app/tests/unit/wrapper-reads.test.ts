import assert from 'node:assert/strict'
import test from 'node:test'
import { literalKey, wrapperCommands } from '../../src/server/adapters/codex/timeline/commands.js'

const parse = (code: string) => wrapperCommands(code, () => undefined)
const read = 'await tools.skills__read({package:"sample:lint"})'
const mcp = 'await tools.mcp__codex_apps__sample__find({query:"private", options:[{limit:2}]})'
const shell = 'await tools.exec_command({cmd:"cat /private/file"})'

test('literal skill requests keep their order and omit unrelated arguments', () => {
  const result = parse(`
    const name = "sample:review@12345678"
    const r = await tools.skills.read({
      authority: {kind:"orchestrator", id:"private"}, resource:"SKILL.md", name,
    })
    text(r.contents)
    text((${read}).contents)
    const last = await tools.skills__read({"package":"sample:check"})
    text(last)
  `)
  assert.deepEqual(result, { commands: [], directOutput: false, reads: [
    { package: 'sample:review@12345678', resource: 'SKILL.md' },
    { package: 'sample:lint' }, { package: 'sample:check' },
  ] })
  assert.deepEqual(parse('const r = (' + read + ').contents; text(r)')?.reads, [{ package: 'sample:lint' }])
})

test('a single static MCP request retains only the full method name', () => {
  assert.deepEqual(parse('text(' + mcp + ')'), {
    commands: [], directOutput: false, mcp: 'mcp__codex_apps__sample__find',
  })
  assert.equal(parse('const r = await tools.mcp__demo__search({}); text(r)')?.mcp, 'mcp__demo__search')
})

function compound(code: string, expected: unknown[], commands: string[] = []) {
  const steps: unknown[] = []
  const result = wrapperCommands(code, line => { steps.push('command'); return 'Read file' }, step => steps.push(step))
  assert.deepEqual(steps, expected, code)
  assert.deepEqual(result, { commands: commands.map(literalKey), directOutput: false, compound: true }, code)
}

test('parallel calls, static maps and literal loops retain only ordered skill requests', () => {
  const expected = [{ package: 'sample:lint' }, { package: 'sample:check' }]
  const names = '["sample:lint","sample:check"]'
  const calls = '[tools.skills__read({package:"sample:lint"}),tools.skills.read({name:"sample:check"})]'
  for (const code of [
    'text(await Promise.all(' + calls + '))',
    'const [a,b] = await Promise.all(' + calls + '); text(a.contents); text(b.contents.slice(0,100))',
    'const rows = await Promise.all(' + calls + '); text(rows[0].contents); text(rows[1].contents.slice(0,100))',
    'for (const name of ' + names + ') text((await tools.skills__read({package:name})).contents)',
    'const names = ' + names + '; for (const name of names) { const r = await tools.skills.read({name}); text(r.contents) }',
    'const names = ' + names + '; text(await Promise.all(names.map(pkg => tools.skills__read({package:pkg}))))',
    'await Promise.all(' + names + '.map(async pkg => { const r = await tools.skills__read({package:pkg}); text(r.contents) }))',
    'const [a,b] = await Promise.all(' + names + '.map(async name => { return await tools.skills.read({name}) })); text(a); text(b)',
  ]) compound(code, expected)
  for (const code of [
    'text((' + read + ').contents.slice(0,200))',
    'const r = ' + read + '; text(r.contents); text(r.next_cursor)',
    'const r = ' + read + '; text(r.contents.slice(10))',
    'text(await Promise.all([' + read.slice(6) + ']))',
    'for (const pkg of ["sample:lint"]) await tools.skills__read({package:pkg})',
  ]) compound(code, expected.slice(0, 1))
})

test('mixed and repeated operations keep command matching without claiming a direct return', () => {
  const skill = { package: 'sample:lint' }
  const method = 'mcp__codex_apps__sample__find'
  const commands = ['cat /private/file']
  compound(mcp + '; ' + mcp, [method, method])
  compound(mcp + '; ' + read, [method, skill])
  compound(read + '; ' + shell, [skill, 'command'], commands)
  compound(shell + '; ' + read, ['command', skill], commands)
  compound(shell + '; ' + mcp, ['command', method], commands)
  compound(mcp + '; ' + shell, [method, 'command'], commands)
  compound('text(await Promise.all([' + [mcp, shell, read, mcp].map(call => call.slice(6)).join(',') + ']))',
    [method, 'command', skill, method], commands)
})

const mixed = 'helper(dynamic); ' + read
const plain = 'tools.skills.read({name:"sample:lint"})'
const actions = 'await tools.skills__list({}); await tools.clock__curr_time({})'
const sixteenStatements = 'const r = ' + read + '; helper(r);' + 'text(r);'.repeat(14)
const batch = (size: number) => 'await Promise.all([' + Array(size).fill(read.slice(6)).join(',') + '])'

function reusedBatches(size: number) {
  const start = 'const p = ' + plain + '; await Promise.all(['
  return [
    start + Array(size).fill('p').join(',') + '])',
    start + Array(size).fill('"a"').join(',') + '].map(name => p))',
  ]
}

test('helpers and script actions preserve only direct skill requests in source order', () => {
  const skill = { package: 'sample:lint' }
  compound(`
    const name = "sample:check"
    ${read}
    text(await helper({name}, dynamic))
    ${read}
    const r = await tools.skills.read({name, resource:"SKILL.md"})
  `, [skill, skill, { package: 'sample:check', resource: 'SKILL.md' }])
  compound('await tools.skills__list({}); ' + read, [skill])
  compound(actions + '; ' + read, [skill])
  compound(shell + '; ' + mixed + '; ' + mcp, [skill])
  compound(mixed + '; for (const p of ["other"]) ' + read +
    '; await Promise.all(["other"].map(async p => await tools.skills.read({name:p})))', [skill])
  compound(sixteenStatements, [skill])
  compound(mixed + '; ' + batch(14), [skill])
})

test('progress output and empty statements keep requests within the wrapper limits', () => {
  const skill = { package: 'sample:lint' }
  compound('text(' + JSON.stringify(read) + '); ' + mixed + '; text(progress)', [skill])
  compound('const msg = "done"; ' + read + '; text({msg}); ' + batch(14), [skill])
  compound(';' + read, [skill])
  compound(';'.repeat(14) + mixed, [skill])
})

test('unawaited skill calls are requests without a resolved result', () => {
  const skill = { package: 'sample:lint' }
  compound(plain, [skill])
  compound('const r = ' + plain + '; ' + mixed + '; text(' + read.slice(6) + ')', [skill, skill, skill])
})

test('consuming a saved promise preserves the original request without spending another call', () => {
  const code = mixed + '; const p = tools.skills.read({name:"sample:check"}); '
  const expected = [{ package: 'sample:lint' }, { package: 'sample:check' }]
  for (const use of [
    'await p; text(await p); text((await p).output)',
    'const r = await p; text(r.next_cursor); const s = (await p).contents; text(s.slice(1))',
    'const [a,b] = await Promise.all([p, await p]); text(a.contents); text(b.next_cursor)',
    'await Promise.all(["a"].map(name => p))',
    'await Promise.all(["a","b"].map(async name => (await p).contents))',
    'for (const name of ["a"]) text((await p).contents.slice(1))',
    batch(13) + '; await p',
  ]) compound(code + use, expected)
  for (const input of reusedBatches(16)) compound(input, [{ package: 'sample:lint' }])
})

test('awaiting a saved helper result leaves direct requests independent of the helper', () => {
  const expected = [{ package: 'sample:lint' }]
  compound('const p = tools[method]({}); await p; ' + mixed, expected)
  compound('const p = text("progress"); await p; ' + read, expected)
  compound(mixed + '; const p = helper(-1); await Promise.all([p, await p]); ' + batch(13), expected)
})

test('aliases retain promise and resolved result types through projections and map returns', () => {
  const expected = [{ package: 'sample:lint' }]
  const saved = 'const p = ' + plain + '; const q = p; '
  compound(saved + 'const r = await q; const s = r.contents; text(s.slice(1))', expected)
  compound(saved + 'const rows = await Promise.all([q]); const r = rows[0]; text(r.contents)', expected)
  compound(saved + 'const [r] = await Promise.all([q]); const s = r.next_cursor; text(s)', expected)
  compound(saved + 'await Promise.all(["a"].map(async x => { const r = await q; return r.contents }))', expected)
  compound(saved + 'const rows = await Promise.all([q]); ' +
    'const [s] = await Promise.all(["a"].map(x => rows[0].contents)); text(s.slice(1))', expected)
  compound('const r = ' + read + '; const s = r.contents; text(s)', expected)
  compound(read + '; await Promise.all(["a"].map(async name => {' +
    'const r = await tools.skills.read({name}); const s = r.next_cursor.slice(1); return s }))', expected)
})

test('plain tool siblings contribute no shell, MCP or action evidence', () => {
  const skill = { package: 'sample:lint' }
  compound('tools.clock__curr_time({}); ' + read, [skill])
  compound(mixed + '; ' + mcp.slice(6), [skill])
  compound('const p = ' + shell.slice(6) + '; ' + read + '; text((await p).output)', [skill])
  compound('text(' + mcp.slice(6) + '); ' + read + '; ' + batch(14), [skill])
})

test('awaited output validates progress and direct reads without granting a direct return', () => {
  const skill = { package: 'sample:lint' }
  compound('await text("done"); ' + read + '; ' + batch(14), [skill])
  compound('await text((' + read + ').contents)', [skill])
  compound('await text(' + plain + '); await text(await helper(data))', [skill])
})

test('signed numeric data stays request-only and slice bounds and indexes stay integral', () => {
  const skill = { package: 'sample:lint' }
  compound('text(-1); helper([+0.5]); tools[method]({delta:-1e2}); ' + read, [skill])
  compound('await tools.skills__read({name:"sample:lint", offset:-1})', [skill])
  compound('await tools.exec_command({cmd:"ls", yield_time_ms:+1}); ' + read, [skill])
  compound('await tools.mcp__demo__find({limits:[-2]}); ' + read, [skill])
  compound('const r = ' + read + '; text(r.contents.slice(-2,+3))', [skill])
  compound(read + '; const rows = ' + batch(1) + '; text(rows[+0].contents)', [skill])
})

test('wrapped reads and MCP calls reject ambiguous, dynamic or oversized inputs without partial observations', () => {
  const steps: unknown[] = []
  for (const code of [
    'helper(' + JSON.stringify(read) + '); // ' + read,
    'helper(); async function unused() { ' + read + ' }',
    'helper(); if (false) ' + read, 'helper(); false && ' + read, 'helper(); throw error; ' + read,
    mixed + '; const tools = "other"', mixed + '; (' + read + ').slice(0)',
    mixed + '; const name = load("k"); await tools.skills.read({name})',
    actions, actions + '; ' + read + '; await tools.view_image({})',
    mixed + '; text(tools)', 'text("done"); ' + read + '; ' + batch(15), ';'.repeat(15) + mixed,
    mixed + '; const p = ' + plain + '; text(p.contents)', read + '; ' + plain + '.next_cursor',
    mixed + '; text(' + plain + '.output)', ';' + shell,
    mixed + '; tools.skills.read({name:dynamic})', mixed + '; tools.mcp__demo__find({value:load()})',
    mixed + '; await missing', mixed + '; await Promise.all([missing])',
    'const p = ' + plain + '; await Promise.all(["a"].map(name => p.contents))',
    mixed + '; const p = helper(data); const r = await p; const s = r.contents',
    mixed + '; const p = ' + plain + '; const q = p; const s = q.next_cursor',
    mixed + '; const rows = ' + batch(1) + '; const s = rows[1].contents',
    mixed + '; await Promise.all(["a"].map(x => {}))',
    read + '; const p = ' + shell.slice(6) + '; text(p.output)',
    read + '; const p = ' + mcp.slice(6) + '; text((await p).contents)',
    read + '; ' + shell.slice(6) + '; ' + batch(15),
    'await text("done"); ' + read + '; ' + batch(15), mixed + '; await text(other.contents)',
    mixed + '; text(-dynamic)', mixed + '; helper(+ -1)', mixed + '; tools[method]({delta:-run()})',
    mixed + '; await tools.exec_command({cmd:"ls", yield_time_ms:-dynamic})',
    'text((' + read + ').contents.slice(-1.5))', 'text((' + read + ').contents.slice(+1e20))',
    mixed + '; const rows = ' + batch(1) + '; text(rows[-1].contents)',
    mixed + '; const rows = ' + batch(1) + '; text(rows[+1].contents)',
    'helper({option: (tools.skills__read = other)}); ' + read,
    'const method = load("k"); await tools[method]({package:"sample:lint"})',
    read + '; helper(load())', read + '; helper(tools)', read + '; helper?.()',
    read + '; eval(code)', read + '; Function(code)', read + '; await tools[load()]({})',
    read + '; for (const p of ["one"]) helper(p)', 'helper(); ' + shell + '; ' + mcp,
    sixteenStatements + 'text(r);', ' '.repeat(24_576) + mixed,
    mixed + '; ' + batch(15), batch(15) + '; ' + read + '; helper()',
    JSON.stringify(read), 'if (false) ' + read, 'async () => ' + read, 'const tools = "other"; ' + read,
    read + '; text(other.contents)', '/* ' + read + ' */', read + '; if(false) ' + mcp,
    'await tools["skills__read"]({package:"demo"})', 'await other.skills.read({package:"demo"})',
    'await tools.skills__read({package:dynamic})', 'await tools.skills__read({package:"demo", ...options})',
    'await tools.skills__read({package:"demo", authority:{kind:load()}})',
    'await tools.skills__read({package:"demo", package:"other"})',
    'await tools.skills__read({name:"demo", package:"other"})',
    'await tools.skills__read({name:"demo", resource:"notes.md"})',
    'await tools.skills__read({name:"demo", resource:null})',
    'await tools.skills__read({name:"' + 'a'.repeat(257) + '"})',
    (read + ';').repeat(17), ' '.repeat(24_576) + read,
    'await tools.mcp__sample__find({...options})', 'await tools.mcp__sample__find({query:load()})',
    'await tools.mcp__sample({})', 'text((' + shell + ').contents)',
    'const Promise = "other"; await Promise.all([' + read + '])',
    'await Promise.any([' + read + '])', 'await Promise.all([' + read + ', ...other])',
    'await Promise.all([' + shell + ', false && tools.skills__read({package:"demo"})])',
    'const [tools] = await Promise.all([' + read + ']); ' + read,
    'const r = ' + read + '; text(r.contents.slice(0,run()))',
    'for (const p of packages) ' + read, 'for (const tools of ["demo"]) ' + read,
    'for (const p of ["one",dynamic]) ' + read, 'for (const p of ["one"]) { if (p) ' + read + ' }',
    'for (const p of ["one"]) { ' + read + '; break }',
    'for (const p of ["one"]) for (const q of ["two"]) ' + read,
    'await Promise.all(["a"].map(tools => tools.skills__read({package:"demo"})))',
    'await Promise.all(["a"].map(p => false && tools.skills__read({package:p})))',
    'await Promise.all(["a"].map(async p => { if (p) ' + read + ' }))',
    'await Promise.all(["a"].map(async p => { await Promise.all([' + read + ']) }))',
    'const r = await Promise.all([' + read + ']); text(r[i].contents)',
    'const r = await Promise.all([' + read + ']); text(r[1].contents)',
    batch(17), ...reusedBatches(17),
    'for (const p of [' + Array(9).fill('"a"').join(',') + ']) { ' + read + '; ' + mcp + ' }',
  ]) {
    const result = wrapperCommands(code, () => { steps.push('command'); return undefined }, step => steps.push(step))
    assert.equal(result, undefined, code.slice(0, 100))
    assert.deepEqual(steps, [], code.slice(0, 100))
  }
})

test('every literal command is observed without retaining raw lines or changing process matching', () => {
  const lines: string[] = []
  const result = wrapperCommands('text(' + shell + '); await tools.exec_command({cmd:"ls"})',
    line => { lines.push(line); return 'Read file' })
  assert.deepEqual(lines, ['cat /private/file', 'ls'])
  assert.deepEqual(result, { commands: lines.map(literalKey), directOutput: false, action: undefined })
  assert.equal(parse('text(' + shell + ')')?.directOutput, true)
  assert.equal(parse('text((' + shell + ').output)')?.directOutput, false)
})
