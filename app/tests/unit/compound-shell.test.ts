import assert from 'node:assert/strict'
import test from 'node:test'
import { Timeline } from '../../src/server/adapters/codex/timeline/index.js'
import { shellReads } from '../../src/server/adapters/codex/timeline/skill-reads.js'

const first = '/private-marker/plugins/alpha/skills/check/SKILL.md'
const second = 'plugins/beta/skills/read/SKILL.md'
const example = 'cat plugins/dummy/skills/decoy/SKILL.md'

function requested(command: string, exit_code = 0) {
  const log = new Timeline('thread')
  log.ingest({ type: 'event_msg', timestamp: 1, payload: {
    type: 'item_completed', turn_id: 'turn', item: {
      type: 'CommandExecution', id: 'command', command: ['/bin/zsh', '-lc', command], exit_code,
    },
  } })
  const { events } = log.drain()
  assert.doesNotMatch(JSON.stringify(events), /private-marker|dummy|decoy|plugins\//)
  const [parent, ...reads] = events
  assert.equal(parent.kind, 'tool')
  assert.equal(parent.status, exit_code ? 'failed' : 'completed')
  for (const read of reads) {
    assert.ok(read.observation && read.parentId === parent.id)
    assert.equal(read.phase, 'skillReadRequested')
    assert.equal(read.status, 'unknown')
  }
  return reads.map(r => [r.pluginName, r.skillName])
}

test('independent literal reads survive unsupported neighbours with no inferred outcome', () => {
  for (const other of [
    'ls docs/*.{md,txt}(N) tests/{unit,integration}(N/) | head',
    'ls -l *.md', 'find . -name "*.ts" 2>/dev/null | head -10', 'git status > report',
    'ls dir/*(N) dir/*(.) test/*(N/) | head',
    'rg -n "(foo|bar)\\s+" .', 'node script.js', 'echo "$(pwd)"', 'printf "%s" "${FOO}"',
    'echo "$(echo x; ' + example + ')"', 'sh -c "pwd; ' + example + '"',
    'echo "check if true\n' + example + '\nlast line"', '# if false; ' + example,
    example + ' | head', example + ' > output', example + ' || true',
  ]) {
    const line = 'cat ' + first + '; ' + other + "\nsed -n '1,20p' " + second
    assert.deepEqual(requested(line), [['alpha', 'check'], ['beta', 'read']], other)
  }
  assert.deepEqual(requested('pwd | head; cat ' + first + '; exit 1', 1), [['alpha', 'check']])
})

test('bounded unquoted brace lists report literal skill paths as requests only', () => {
  assert.deepEqual(requested('cat plugins/{alpha/skills/check,beta/skills/read}/SKILL.md'),
    [['alpha', 'check'], ['beta', 'read']])
  assert.deepEqual(requested('cat plugins/foo/skills/{a,b}/SKILL.md'), [['foo', 'a'], ['foo', 'b']])
  assert.deepEqual(requested('cat plugins/foo/skills/a/SKILL.md; cat plugins/foo/skills/{a,b}/SKILL.md'),
    [['foo', 'a'], ['foo', 'b']])
  assert.deepEqual(requested('cat ./plugins/foo/skills/{a,b}/SKILL.md'), [['foo', 'a'], ['foo', 'b']])
  assert.deepEqual(requested('ls *; head -n 15 $CODEX_HOME/plugins/cache/m/foo/v1/skills/{a,b}/SKILL.md'),
    [['foo', 'a'], ['foo', 'b']])
  const many = Array.from({ length: 17 }, (_, i) => 'name' + i)
  const brace = (names: string[]) => 'plugins/foo/skills/{' + names.join(',') + '}/SKILL.md'
  assert.equal(requested('cat ' + brace(many.slice(0, 16))).length, 16)
  for (const word of [
    brace(many), brace(['a', '..']), brace(['a', '../b']), brace(['a', 'b*']), brace(['a', '$b']),
    brace(['a', '{b,c}']), '"' + brace(['a', 'b']) + '"', "'" + brace(['a', 'b']) + "'",
  ]) assert.equal(shellReads('cat ' + word, [], undefined), undefined, word)
  assert.equal(shellReads('cat ' + brace(many.slice(0, 16)) + '; cat ' + first, [], undefined), undefined)
})

test('comments, control flow, here documents and quoted samples cannot invent independent reads', () => {
  for (const line of [
    '# ignored; ' + example, 'echo x # note; ' + example, 'echo "x; ' + example + '"',
    'cat <<EOF\n' + example + '\nEOF', 'if false; then\n' + example + '\nfi',
    'for file in *.txt; do ' + example + '; done', 'fn() { echo x; ' + example + '; }',
    'echo "$(false; ' + example + ')"', 'echo \x60false; ' + example + '\x60',
    'false &&\n' + example, 'ls |\n' + example, 'echo "unterminated; ' + example,
    'ls dir/*(N; ' + example + '; pwd)', 'ls dir/(N); ' + example,
    'echo a\\; ' + example, 'echo "\\\"; ' + example + '"', 'pwd; '.repeat(16) + example,
  ]) assert.equal(shellReads(line, [], undefined), undefined, line)
})
