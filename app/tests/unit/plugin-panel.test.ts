import assert from 'node:assert/strict'
import test from 'node:test'
import { filterCountsFor, headline, project, rowsFor } from '../../src/panel/projection.js'
import type { PulseEvent } from '../../src/shared/protocol.js'

const event = (n: number, patch: Partial<PulseEvent>): PulseEvent => ({
  id: 'e' + n, turnId: 't1', at: n, kind: 'tool', status: 'completed', title: 'Shell', ...patch,
})
const skill = { kind: 'skill', skillName: 'check', phase: 'skillReadConfirmed', title: 'check · Instructions read' } as const
const wrapper = { wrapper: true, title: 'functions.exec', action: 'Run script' } as const

test('Plugin combines selections, skills and MCP calls without changing counts or other filters', () => {
  const view = project([
    event(1, { kind: 'plugin', pluginName: 'alpha', title: 'Selected by user', phase: 'pluginSelected', status: 'unknown' }),
    event(2, { ...skill, pluginName: 'alpha' }),
    event(3, { ...skill, pluginName: 'beta' }),
    event(4, skill),
    event(5, { ...skill, pluginName: 'alpha' }),
    event(6, { pluginName: 'beta', family: 'mcp', title: 'MCP · inspect', status: 'failed' }),
    event(7, { title: 'MCP · other · inspect', family: 'mcp' }),
    event(8, { pluginName: 'alpha', title: 'Inspect' }),
    event(9, { family: 'shell' }),
  ])
  const ids = (filter: Parameters<typeof rowsFor>[1]) => rowsFor(view, filter, true).map(r => r.id)
  assert.deepEqual(ids('plugin'), ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8'])
  assert.deepEqual(ids('all'), ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9'])
  assert.deepEqual(ids('issue'), ['e6'])
  assert.deepEqual(filterCountsFor(view, false), { plugin: 8, agent: 0, issue: 1 })
  for (const filter of ['all', 'plugin'] as const) {
    const rows = rowsFor(view, filter, false)
    const compactIds = rows.flatMap(r => (r.children ?? [r]).map(child => child.id))
    assert.deepEqual(compactIds.sort(), ids(filter).sort())
    assert.deepEqual(rows.filter(r => r.group).map(r => r.group?.label), ['alpha:check'])
    assert.deepEqual(rows.find(r => r.group)?.children?.map(r => r.id), ['e2', 'e5'])
    assert.equal(headline(rows.find(r => r.id === 'e3')!.entry.item), 'beta:check · Instructions read')
  }
  assert.deepEqual(view.counts, { completed: 7, failed: 1, running: 0, waiting: 0, interrupted: 0, unknown: 0 })
})

test('plugin calls retain the plugin and method when compacting adjacent wrapper scripts', () => {
  const call = { wrapper: true, family: 'mcp', title: 'MCP · inspect', pluginName: 'alpha' } as const
  const view = project([
    event(1, wrapper), event(2, wrapper), event(3, call), event(4, call), event(5, call),
    event(6, { ...call, pluginName: 'beta' }), event(7, { ...call, title: 'MCP · list' }),
  ])
  const rows = rowsFor(view, 'all', false)
  assert.deepEqual(rows.filter(r => r.group).map(r => [r.group?.label, r.group?.detail]),
    [['alpha · MCP · inspect', '3 calls']])
  assert.equal(rowsFor(view, 'plugin', false).length, 3)
  assert.equal(view.counts.completed, 7)
  const standalone = event(8, { wrapper: true, family: 'mcp', title: 'Script · MCP · standalone · inspect' })
  const tools = project([event(1, wrapper), event(2, wrapper), standalone])
  assert.equal(rowsFor(tools, 'all', false).length, 3)
  assert.deepEqual(rowsFor(tools, 'plugin', false).map(r => r.id), [standalone.id])
})

test('file observations retain the operation and yield only to matching child evidence in both views', () => {
  const file = { ...skill, family: 'shell' } as const
  const observation = { ...file, pluginName: 'alpha', observation: true, parentId: 'e1',
    status: 'unknown', phase: 'skillReadRequested', title: 'check · Read requested' } as const
  const events = [
    event(1, wrapper), event(2, observation), event(3, { ...observation, pluginName: 'beta' }),
    event(4, wrapper), event(5, { ...observation, parentId: 'e4' }),
  ]
  const initial = project(events)
  assert.deepEqual(initial.compact.map(e => e.item.id), ['e1', 'e2', 'e3', 'e4', 'e5'])
  assert.equal(initial.counts.completed, 2)
  assert.equal(initial.counts.unknown, 0)
  for (const children of [
    [event(7, { ...file, pluginName: 'alpha', parentId: 'e1' })],
    [event(6, { parentId: 'e1' }), event(7, { ...file, pluginName: 'alpha', observation: true, parentId: 'e6' })],
  ]) {
    const view = project([...events, ...children])
    for (const detailed of [false, true]) {
      const ids = rowsFor(view, 'plugin', detailed).flatMap(r => (r.children ?? [r]).map(child => child.id))
      assert.deepEqual(ids, ['e3', 'e5', 'e7'])
    }
    assert.equal(view.compact.some(e => e.item.id === 'e1'), false)
    assert.equal(view.counts.completed, 2)
    assert.equal(view.counts.unknown, 0)
  }
})
