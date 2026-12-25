import assert from 'node:assert/strict'
import test from 'node:test'
import { commandKey, wrapperCommands } from '../../src/server/timeline/commands.js'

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

test('wrapped reads and MCP calls reject ambiguous, dynamic, mixed or oversized inputs', () => {
  for (const code of [
    JSON.stringify(read), 'if (false) ' + read, 'async () => ' + read, 'const tools = "other"; ' + read,
    read + '; text(other.contents)', read + '; ' + shell, shell + '; ' + read,
    'await tools["skills__read"]({package:"demo"})', 'await other.skills.read({package:"demo"})',
    'await tools.skills__read({package:dynamic})', 'await tools.skills__read({package:"demo", ...options})',
    'await tools.skills__read({package:"demo", authority:{kind:load()}})',
    'await tools.skills__read({package:"demo", package:"other"})',
    'await tools.skills__read({name:"demo", package:"other"})',
    'await tools.skills__read({name:"demo", resource:"notes.md"})',
    'await tools.skills__read({name:"demo", resource:null})',
    'await tools.skills__read({name:"' + 'a'.repeat(257) + '"})',
    (read + ';').repeat(17), ' '.repeat(24_576) + read,
    mcp + '; ' + mcp, mcp + '; ' + read, shell + '; ' + mcp, mcp + '; ' + shell,
    'await tools.mcp__sample__find({...options})', 'await tools.mcp__sample__find({query:load()})',
    'await tools.mcp__sample({})', 'text((' + shell + ').contents)',
  ]) assert.equal(parse(code), undefined, code.slice(0, 100))
})

test('every literal command is observed without retaining raw lines or changing process matching', () => {
  const lines: string[] = []
  const result = wrapperCommands('text(' + shell + '); await tools.exec_command({cmd:"ls"})',
    line => { lines.push(line); return 'Read file' })
  assert.deepEqual(lines, ['cat /private/file', 'ls'])
  assert.deepEqual(result, { commands: lines.map(commandKey), directOutput: false, action: undefined })
  assert.equal(parse('text(' + shell + ')')?.directOutput, true)
  assert.equal(parse('text((' + shell + ').output)')?.directOutput, false)
})
