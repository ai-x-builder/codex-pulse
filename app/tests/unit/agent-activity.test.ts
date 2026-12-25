import assert from 'node:assert/strict'
import test from 'node:test'
import { Timeline } from '../../src/server/adapters/codex/timeline/index.js'

const parent = 'parent'
function call(id: string, name: string, at: number, turn = 'one', namespace = 'collaboration') {
  return { type: 'response_item', timestamp: at, payload: {
    type: 'function_call', call_id: id, name, namespace, turn_id: turn, arguments: '{"message":"private"}',
  } }
}

function activity(id: string, kind: string, at: number, turn = 'one') {
  return { type: 'event_msg', timestamp: at, payload: {
    type: 'item_completed', thread_id: parent, turn_id: turn, item: {
      type: 'SubAgentActivity', id, kind, agent_thread_id: 'child', agent_path: '/root/reviewer',
    },
  } }
}

test('each followup_task starts its own interval and keeps the original agent history', () => {
  const t = new Timeline(parent)
  t.ingest(call('spawn', 'spawn_agent', 10))
  t.ingest(activity('spawn', 'started', 20))
  t.ingest(activity('first-result', 'completed', 75))
  const [first] = t.drain().events
  assert.equal(first.durationMs, 55)

  t.ingest(call('again', 'followup_task', 100))
  const [request] = t.drain().events
  assert.equal(request.kind, 'tool')
  t.ingest(activity('again', 'interacted', 105))
  t.ingest({ type: 'response_item', timestamp: 108, payload: {
    type: 'function_call_output', turn_id: 'one', call_id: 'again', output: '',
  } })
  const running = t.drain().events
  assert.equal(running.length, 1)
  assert.equal(running[0].id, request.id)
  assert.notEqual(running[0].id, first.id)
  assert.equal(running[0].kind, 'agent')
  assert.equal(running[0].title, 'Subagent · reviewer')
  assert.equal(running[0].status, 'running')
  assert.equal(running[0].durationMs, undefined)

  // Replaying the previous completion (even with a new timestamp) cannot finish this task.
  t.ingest(activity('first-result', 'completed', 140))
  t.ingest(activity('again', 'interacted', 150))
  assert.deepEqual(t.drain().events, [])
  t.ingest(activity('second-result', 'completed', 205))
  t.ingest(activity('second-result', 'completed', 205))
  assert.deepEqual(t.drain().events, [{ ...running[0], status: 'completed', durationMs: 100 }])

  t.ingest(call('third', 'followup_task', 250))
  t.ingest(activity('third', 'interacted', 260))
  t.ingest(call('again', 'followup_task', 100))
  t.ingest(activity('again', 'interacted', 105))
  t.ingest(activity('second-result', 'completed', 205))
  t.ingest(activity('third-result', 'failed', 430))
  const third = t.drain().events
  assert.equal(third.length, 1)
  assert.equal(third[0].kind, 'agent')
  assert.equal(third[0].status, 'failed')
  assert.equal(third[0].durationMs, 170)
  assert.notEqual(third[0].id, request.id)
  assert.notEqual(third[0].id, first.id)
})

test('only a matching followup request in the same turn can turn an interaction into work', () => {
  const t = new Timeline(parent)
  t.ingest(activity('spawn', 'started', 10))
  t.ingest(activity('end', 'completed', 20))
  t.ingest(call('message', 'send_message', 30))
  t.ingest(call('different', 'followup_task', 40, 'one', 'other'))
  t.ingest(call('reuse', 'followup_task', 50))
  t.drain()
  t.ingest(activity('message', 'interacted', 60))
  t.ingest(activity('different', 'interacted', 70))
  t.ingest(activity('unknown', 'interacted', 80))
  t.ingest(activity('reuse', 'interacted', 90, 'two'))
  assert.deepEqual(t.drain().events, [])

  t.ingest(call('reuse', 'followup_task', 100, 'two'))
  t.ingest(activity('reuse', 'interacted', 110, 'two'))
  t.ingest(activity('next', 'completed', 210, 'two'))
  const rows = t.drain().events
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'agent')
  assert.equal(rows[0].turnId, 't2')
  assert.equal(rows[0].durationMs, 100)
})

test('a followup delivered to a busy agent never restarts its interval, even on replay', () => {
  const t = new Timeline(parent)
  const dispatch = call('busy', 'followup_task', 40)
  const message = activity('busy', 'interacted', 50)
  t.ingest(activity('spawn', 'started', 20))
  t.ingest(dispatch)
  t.ingest(message)
  t.ingest(activity('end', 'completed', 120))
  const rows = t.drain().events.filter(row => row.kind === 'agent')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].durationMs, 100)
  t.ingest(dispatch)
  t.ingest(message)
  assert.deepEqual(t.drain().events, [])
})
