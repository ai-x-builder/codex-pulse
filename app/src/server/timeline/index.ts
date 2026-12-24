import type { Kind, PulseEvent, Status, Turn } from '../../shared/protocol.js'
import { duration, fields, identify, key, label, ms, result, skillName, status, tag } from './evidence.js'
import type { Fields, Tool } from './evidence.js'

type Activity = {
  id: string
  pendingFollowup?: boolean
  view?: PulseEvent
  tool?: Tool
  cell?: string
  start?: number
  end?: number
  duration?: number
  state?: Status
  confirmed?: boolean
  success?: boolean
}

type State = {
  turn: Turn
  anonymous: boolean
  activities: Map<string, Activity>
  ignored: Set<string>
  waiting: Set<string>
  pending: Set<Activity>
}

const requests = new Set(['functioncall', 'customtoolcall', 'localshellcall', 'toolsearchcall'])
const outputs = new Set(['functioncalloutput', 'customtoolcalloutput', 'toolsearchoutput'])
const tools = new Set([
  'commandexecution', 'execcommandbegin', 'execcommandend', 'filechange', 'patchapplybegin', 'patchapplyend',
  'websearch', 'websearchcall', 'websearchbegin', 'websearchend', 'mcptoolcall', 'mcptoolcallbegin',
  'mcptoolcallend', 'dynamictoolcall', 'execapprovalrequest', 'applypatchapprovalrequest', 'requestuserinput',
])
const started = new Set(['taskstarted', 'turnstarted'])
const ended = new Set(['taskcomplete', 'taskcompleted', 'turncomplete', 'turncompleted', 'taskfailed', 'turnfailed',
  'turnaborted', 'taskaborted', 'turninterrupted', 'taskinterrupted'])
const isTerminal = (s?: Status) => s === 'completed' || s === 'failed' || s === 'interrupted'
const elapsed = (a?: number, b?: number) => a != null && b != null && b >= a ? b - a : undefined
const seconds = (v: unknown) => typeof v === 'number' ? ms(v * 1000) : undefined

/** Reduces one thread. No raw log records, command lines or tool results are retained. */
export class Timeline {
  private turns = new Map<string, State>()
  private active?: State
  private changedTurns = new Map<string, Turn>()
  private changedEvents = new Map<string, PulseEvent>()
  private sequence = 0
  private turnCount = 0

  constructor(private readonly threadId: string) {}

  drain() {
    const turns = [...this.changedTurns.values()], events = [...this.changedEvents.values()]
    this.changedTurns.clear()
    this.changedEvents.clear()
    return { turns, events }
  }

  private select(id: string, begin: boolean, at: number): State {
    const lookup = id ? 'id:' + id : 'start:' + at
    const existing = this.turns.get(lookup)
    if (existing) return existing
    if (!id && this.active && !begin) return this.active
    // Older logs may first identify a Turn in the following turn_context.
    if (id && this.active?.anonymous && !begin && !isTerminal(this.active.turn.status)) {
      this.turns.set(lookup, this.active)
      this.active.anonymous = false
      return this.active
    }
    const number = ++this.turnCount
    const turn: Turn = { id: 't' + number, number, status: 'unknown' }
    const state: State = {
      turn, anonymous: !id, activities: new Map(), ignored: new Set(), waiting: new Set(), pending: new Set()
    }
    this.turns.set(lookup, state)
    this.active = state
    this.changedTurns.set(turn.id, turn)
    return state
  }

  private update(s: State, patch: Partial<Turn>) {
    const turn = { ...s.turn, ...patch }
    if (JSON.stringify(s.turn) === JSON.stringify(turn)) return
    s.turn = turn
    this.changedTurns.set(turn.id, turn)
  }

  private entry(s: State, id: string) {
    const row = s.activities.get(id) ?? { id: 'e' + ++this.sequence }
    s.activities.set(id, row)
    return row
  }

  private emit(s: State, row: Activity, at: number, kind: Kind, title: string, state: Status,
    evidence: string, durationMs?: number, phase?: PulseEvent['phase']) {
    if (state === 'running' || state === 'waiting') {
      if (isTerminal(s.turn.status)) state = 'unknown'
      else s.pending.add(row)
    } else s.pending.delete(row)
    const event: PulseEvent = { id: row.id, turnId: s.turn.id, at, kind, title, status: state, evidence }
    if (durationMs != null) event.durationMs = durationMs
    if (phase) event.phase = phase
    if (row.view && JSON.stringify(row.view) === JSON.stringify(event)) return
    row.view = event
    this.changedEvents.set(row.id, event)
  }

  private lifecycle(s: State, type: string, at: number, p: Fields) {
    if (started.has(type)) {
      const start = s.turn.startedAt ?? at
      const state = s.waiting.size ? 'waiting' : 'running'
      this.update(s, { startedAt: start, status: isTerminal(s.turn.status) ? s.turn.status : state,
        durationMs: s.turn.durationMs ?? elapsed(start, s.turn.endedAt) })
      this.emit(s, this.entry(s, 'start'), start, 'turn', 'Turn started', 'completed',
        'Turn start record', undefined, 'turnStart')
      return
    }
    const observed = status(p.status)
    const end = s.turn.endedAt ?? at
    const terminal = type.endsWith('failed') || p.error ? 'failed' :
      type.endsWith('aborted') || type.endsWith('interrupted') ? 'interrupted' :
      isTerminal(observed) ? observed : 'completed'
    const start = s.turn.startedAt ?? seconds(p.started_at)
    this.update(s, { status: terminal, startedAt: start, endedAt: end,
      durationMs: duration(p) ?? s.turn.durationMs ?? elapsed(start, end) })
    this.emit(s, this.entry(s, 'end'), end, 'turn',
      terminal === 'failed' ? 'Turn failed' : terminal === 'interrupted' ? 'Turn interrupted' : 'Turn completed',
      terminal, 'Turn end record', s.turn.durationMs)
    // The end of a Turn doesn't establish the outcome of unfinished calls.
    for (const row of s.pending) {
      const v = row.view
      if (v) this.emit(s, row, v.at, v.kind, v.title, 'unknown', v.evidence ?? 'No result recorded', v.durationMs, v.phase)
    }
    s.pending.clear()
    s.waiting.clear()
  }

  ingest(record: unknown) {
    const raw = fields(record), source = tag(raw.type), outer = fields(raw.payload)
    if (!['eventmsg', 'responseitem', 'turncontext', 'compacted'].includes(source)) return
    if (fields(raw.metadata).inherited_user_message === true) return
    const at = ms(raw.timestamp) ?? Date.parse(key(raw.timestamp))
    if (ms(at) == null) return
    const envelope = tag(outer.type)
    const nested = envelope === 'itemstarted' || envelope === 'itemcompleted'
    const p = nested ? fields(outer.item) : outer
    // An item can declare its own owner. Agent and receiver IDs describe related threads.
    if ([outer.thread_id, outer.threadId, p.thread_id, p.threadId].some(id => id != null && id !== this.threadId)) return
    const type = source === 'compacted' ? source : tag(p.type)
    const turnId = key(outer.turn_id ?? outer.turnId ?? p.turn_id ?? p.turnId
      ?? fields(p.internal_chat_message_metadata_passthrough).turn_id)
    const turn = () => this.select(turnId, started.has(type), at)
    if (source === 'turncontext') {
      if (turnId) turn()
      return
    }
    if (started.has(type) || ended.has(type)) return this.lifecycle(turn(), type, at, p)
    const id = key(p.call_id ?? p.callId ?? p.id) || type + ':' + at
    if (requests.has(type) || outputs.has(type) || tools.has(type)) {
      const tool = identify(p, type)
      const known = turnId ? this.turns.get('id:' + turnId) : this.active
      if (tool?.ignore || known?.ignored.has(id)) {
        if (outputs.has(type)) known?.ignored.delete(id)
        else known?.ignored.add(id)
        return
      }
      const s = turn()
      if (type === 'functioncall' && key(p.call_id ?? p.callId) &&
          (p.namespace == null || p.namespace === 'collaboration') &&
          (p.name === 'followup_task' || p.name === 'collaboration.followup_task')) {
        this.entry(s, 'tool:' + id).pendingFollowup ??= true
      }
      this.tool(s, id, at, type, tool, p, outer)
    } else if (type === 'subagentactivity') {
      this.agent(turn(), p, at)
    } else if (type === 'collabagenttoolcall' && (p.sender_thread_id ?? p.senderThreadId) === this.threadId) {
      const states = fields(p.agents_states ?? p.agentsStates)
      const ids = p.receiver_thread_ids ?? p.receiverThreadIds
      if (Array.isArray(ids)) for (const agent of ids) {
        if (key(agent) && Object.hasOwn(states, key(agent))) {
          this.agent(turn(), { agent_thread_id: agent, status: fields(states[key(agent)]).status }, at)
        }
      }
    } else if (type === 'usermessage' && Array.isArray(p.content)) {
      for (const item of p.content) {
        const input = fields(item)
        if (tag(input.type) === 'skill' && skillName(input.name)) {
          const s = turn(), name = skillName(input.name)
          this.emit(s, this.entry(s, 'selected:' + name), at, 'skill', name + ' · Selected by user',
            'unknown', 'Skill selection in user input', undefined, 'skillSelected')
        }
      }
    } else if (type === 'skillcompleted' || type === 'skillfailed') {
      const s = turn(), failed = type === 'skillfailed' || status(p.status) === 'failed'
      this.emit(s, this.entry(s, 'skill:' + id), at, 'skill',
        (skillName(p.name) || 'Skill') + (failed ? ' · Execution failed' : ' · Execution completed'),
        failed ? 'failed' : 'completed', 'Explicit skill result', duration(p))
    } else if (['contextcompaction', 'compacted', 'contextcompacted'].includes(type)) {
      const s = turn(), running = envelope === 'itemstarted'
      const row = this.entry(s, 'compact:' + id)
      if (row.view?.status === 'completed' && running) return
      this.emit(s, row, row.view?.at ?? at, 'system', 'Context compaction',
        running ? 'running' : 'completed', 'Context compaction record', duration(p))
    } else if (type === 'error') {
      // An error may be recoverable. Only explicit Turn events close the Turn.
      const s = turn()
      this.emit(s, this.entry(s, 'error:' + id), at, 'system', 'Error', 'failed', 'Error record')
    } else if (['planupdate', 'turnplanupdated'].includes(type) && Array.isArray(p.plan) && p.plan.length) {
      const steps = p.plan.map(step => tag(fields(step).status))
      if (!steps.every(v => ['pending', 'inprogress', 'completed'].includes(v))) return
      const s = turn(), done = steps.filter(v => v === 'completed').length
      this.emit(s, this.entry(s, 'plan'), at, 'system', 'Plan progress · ' + done + '/' + steps.length,
        done === steps.length ? 'completed' : 'running', 'Completed steps in the latest plan')
    }
  }

  private tool(s: State, id: string, at: number, type: string, tool: Tool | undefined, p: Fields, outer: Fields) {
    const call = 'tool:' + id
    let row = this.entry(s, call)
    // A dispatch acknowledgement cannot finish an agent's work.
    if (row.view?.kind === 'agent') return
    // Defer a matched wait until the host reports a script header. A rejected
    // wait gets its own failure row and leaves the original script running.
    if (tool?.waitCell && requests.has(type)) {
      if (row.cell) return
      if (!row.view && s.activities.has('cell:' + tool.waitCell)) {
        row.tool = tool
        row.start ??= at
        return
      }
    }
    const waiting = type.endsWith('approvalrequest') || type === 'requestuserinput'
    const output = outputs.has(type)
    const request = requests.has(type) || type.endsWith('begin') || tag(outer.type) === 'itemstarted'
    const script = output && !row.view && row.tool?.waitCell
      ? s.activities.get('cell:' + row.tool.waitCell) : undefined
    const facts = request ? undefined : result(p, script?.tool ?? row.tool ?? tool)
    if (script && facts?.script && (!facts.cell || facts.cell === script.cell)) {
      row = script
      s.activities.set(call, row)
    }
    // A function_call with status "completed" describes model generation,
    // not the result of running that tool.
    const ended = type.endsWith('end') || (!output && tag(outer.type) === 'itemcompleted')
    const next: Status = waiting ? 'waiting' : !facts ? 'running' :
      ended && facts.state === 'unknown' ? 'completed' : facts.state
    if (!isTerminal(row.state) || next === 'failed' || next === 'interrupted') row.state = next
    if (waiting && row.state === 'waiting') s.waiting.add(id)
    else s.waiting.delete(id)
    if (!isTerminal(s.turn.status)) {
      if (s.waiting.size) this.update(s, { status: 'waiting' })
      else if (s.turn.status === 'waiting') this.update(s, { status: 'running' })
    }
    if (tool && (!row.tool || (!output && !waiting && (!row.tool.skill || tool.skill)))) row.tool = tool
    if (waiting && !row.tool) row.tool = { title: type === 'requestuserinput' ? 'Waiting for input' : 'Waiting for approval' }
    row.start ??= ms(outer.started_at_ms ?? p.startedAtMs) ?? (request || waiting ? at : undefined)
    if (isTerminal(next)) {
      row.end ??= ms(outer.completed_at_ms ?? p.completedAtMs) ?? at
      row.duration ??= duration(p)
      row.success ||= facts?.success
      row.confirmed ||= facts?.read
      if (row.cell && s.activities.get('cell:' + row.cell) === row) s.activities.delete('cell:' + row.cell)
    } else if (facts?.cell && row.tool?.execution === 'script' && !row.cell && row.state === 'running') {
      row.cell = facts.cell
      s.activities.set('cell:' + row.cell, row)
    }
    if (!row.tool) return
    let title = row.tool.title
    let evidence = row.state === 'waiting' ? 'Input or approval request' : isTerminal(row.state) ? 'Tool result' : 'Tool call'
    const skill = row.tool.skill
    let final = row.state ?? 'unknown'
    let phase: PulseEvent['phase']
    if (skill) {
      let action: string
      if (skill.action === 'script') {
        phase = 'skillScript'
        action = 'Related script'
      } else if (final === 'failed') {
        action = 'Read failed'
      } else if (row.confirmed || (row.success && !skill.via.startsWith('tools.'))) {
        phase = 'skillReadConfirmed'
        action = 'Instructions read'
      } else {
        phase = 'skillReadRequested'
        action = 'Read requested'
        if (final === 'completed') final = 'unknown'
      }
      title = (skill.name || 'Skill') + ' · ' + action
      evidence = skill.via
    }
    this.emit(s, row, row.start ?? row.end ?? at, skill ? 'skill' : 'tool', title, final, evidence,
      row.duration ?? elapsed(row.start, row.end), phase)
  }

  private agent(s: State, p: Fields, at: number) {
    const id = key(p.agent_thread_id ?? p.agentThreadId)
    if (!id || id === this.threadId) return
    const itemId = key(p.id)
    const interaction = tag(p.kind) === 'interacted'
    const phase = interaction ? 'running' : status(p.status ?? p.kind)
    if (phase === 'unknown') return
    const agentKey = 'agent:' + id
    const previous = s.activities.get(agentKey)
    const call = 'tool:' + itemId
    const request = itemId && phase === 'running' ? s.activities.get(call) : undefined
    // Messages also produce Interacted. Only a matching followup_task can
    // restart a finished agent. A busy agent keeps its current interval.
    if (request?.view?.kind === 'agent') return
    if (interaction) {
      if (!request?.pendingFollowup) return
      request.pendingFollowup = false
      if (previous && !isTerminal(previous.state)) return
    }
    let row: Activity
    if (request && (!previous || interaction)) {
      // Keep the dispatch row ID but measure work from the agent's own start.
      s.pending.delete(request)
      row = { id: request.id }
      s.activities.set(agentKey, row)
    } else {
      row = this.entry(s, agentKey)
    }
    if (phase === 'running' && itemId) s.activities.set(call, row)
    if (isTerminal(phase) && itemId) {
      // Replayed completions belong to the original interval.
      const resultKey = 'agent-end:' + JSON.stringify([id, itemId])
      if (s.activities.has(resultKey)) return
      s.activities.set(resultKey, row)
    }
    const path = key(p.agent_path ?? p.agentPath).match(/^\/root(?:\/[\w.-]+)*\/([\w.-]+)$/)
    const name = label(p.role ?? p.agent_role ?? path?.[1])
    const title = name ? 'Subagent · ' + name : previous?.view?.title ?? 'Subagent #' + row.id.slice(1)
    if (phase === 'running') row.start ??= at
    if (isTerminal(phase)) row.end ??= at
    if (!isTerminal(row.state) || phase === 'failed') row.state = phase
    this.emit(s, row, row.start ?? row.end ?? at, 'agent', title, row.state ?? phase, 'Subagent status in parent thread',
      duration(p) ?? elapsed(row.start, row.end))
  }
}
