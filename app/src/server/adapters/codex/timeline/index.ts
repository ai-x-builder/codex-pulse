import type { Kind, PulseEvent, Status, Turn } from '../../../../shared/protocol.js'
import { duration, fields, hostPluginId, identify, key, ms, result, status, tag } from './evidence.js'
import type { Fields, Tool } from './evidence.js'
import { CommandLinks } from './commands.js'
import { label, pluginName, skillIdentity, skillPath } from './identifiers.js'
import { TokenCounts } from './usage.js'

type Activity = {
  id: string
  pendingFollowup?: boolean
  view?: PulseEvent
  tool?: Tool
  parentId?: string
  pendingParent?: string
  commandConflict?: boolean
  agentId?: string
  skillName?: string
  pluginName?: string
  readPlugin?: string
  observation?: true
  readMatched?: true
  plan?: PulseEvent['plan']
  cell?: string
  processId?: string
  pollTarget?: Activity
  start?: number
  end?: number
  duration?: number
  state?: Status
  confirmed?: boolean
  success?: boolean
}

type ReadGroup = { requests: Activity[], bareCalls: Set<Activity> }

type State = {
  turn: Turn
  anonymous: boolean
  activities: Map<string, Activity>
  ignored: Set<string>
  waiting: Set<string>
  pending: Set<Activity>
  partialStarts: Map<Activity, { signature: string, source?: string }>
  readLinks: Map<string, Set<Activity> | Map<string, ReadGroup>>
  mcpMethods: Map<string, string>
  readonly commands: CommandLinks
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
const unnamedMcp = (type: string, p: Fields) =>
  type.startsWith('mcptoolcall') && !p.name && !p.tool && !fields(p.invocation).tool
const isTerminal = (s?: Status) => s === 'completed' || s === 'failed' || s === 'interrupted'
const elapsed = (a?: number, b?: number) => a != null && b != null && b >= a ? b - a : undefined
const seconds = (v: unknown) => typeof v === 'number' ? ms(v * 1000) : undefined

function mergeTool(previous: Tool | undefined, next: Tool | undefined, fragment: boolean): Tool | undefined {
  if (!previous) return next
  if (!next || fragment || (previous.observations && !next.observations)) return previous
  const skill = previous.skill
  if (!skill) return next
  if (!next.skill || next.skill.targetForm === 'omitted') return previous
  // Split and qualified spellings can arrive in either order, even before the wrapper.
  if (skill.via === 'skills.read' && next.skill.via === skill.via &&
      skill.targetDigest && skill.targetDigest === next.skill.targetDigest) {
    if (skill.pluginName === next.skill.pluginName) return previous
    if (!skill.pluginName || !next.skill.pluginName) {
      const qualified = skill.pluginName ? skill : next.skill
      return { ...next, skill: { ...qualified, targetForm: 'both' } }
    }
  }
  return next
}

/** Reduces one thread. No raw log records, command lines or tool results are retained. */
export class Timeline {
  private turns = new Map<string, State>()
  private active?: State
  private tokens = new TokenCounts()
  private pendingContext?: string
  // Unscoped acknowledgements may repeat before the next turn boundary.
  private noticeCalls?: Set<string>
  // A hidden call can precede the first visible record in its turn.
  private ignoredBeforeTurn = new Map<string, Set<string>>()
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

  invalidateUsage() {
    this.tokens.begin(false)
    const s = this.active
    if (s?.turn.usage && !isTerminal(s.turn.status)) this.update(s, { usage: undefined })
  }

  private select(id: string, begin: boolean, at: number): State {
    if (begin || id === this.pendingContext) {
      this.pendingContext = undefined
      this.noticeCalls = undefined
    }
    const lookup = id ? 'id:' + id : 'start:' + at
    const existing = this.turns.get(lookup)
    if (existing) return existing
    if (!id && this.active && !begin) return this.active
    const ignored = this.ignoredBeforeTurn.get(id) ?? new Set<string>()
    this.ignoredBeforeTurn.delete(id)
    // Older logs may first identify a Turn in the following turn_context.
    if (id && this.active?.anonymous && !begin && !isTerminal(this.active.turn.status)) {
      for (const call of ignored) this.active.ignored.add(call)
      this.turns.set(lookup, this.active)
      this.active.anonymous = false
      return this.active
    }
    this.tokens.begin(begin && (!this.active || isTerminal(this.active.turn.status)))
    const number = ++this.turnCount
    const turn: Turn = { id: 't' + number, number, status: 'unknown' }
    const state: State = {
      turn, anonymous: !id, activities: new Map(), ignored, waiting: new Set(), pending: new Set(),
      commands: new CommandLinks(), partialStarts: new Map(), readLinks: new Map(), mcpMethods: new Map(),
    }
    this.turns.set(lookup, state)
    this.active = state
    this.pendingContext = undefined
    this.noticeCalls = undefined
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
    if (kind === 'tool' && row.tool?.action) {
      event.action = state === 'running' ? row.tool.invocation?.action ?? row.tool.action : row.tool.action
    }
    if (kind === 'tool' && row.tool?.execution === 'script') event.wrapper = true
    if (kind === 'tool' && row.tool?.family) event.family = row.tool.family
    if (kind === 'skill' && (row.tool?.family === 'shell' || row.observation && evidence !== 'tools.skills__read')) {
      event.family = 'shell'
    }
    if (row.parentId && row.tool?.mcpMethod) {
      const key = row.tool.mcpMethod
      const alias = s.mcpMethods.get(key) ?? 'm' + (s.mcpMethods.size + 1)
      s.mcpMethods.set(key, alias)
      event.mcpMethodId = alias
    }
    if (row.parentId) event.parentId = row.parentId
    if (row.agentId) event.agentId = row.agentId
    if (row.skillName) event.skillName = row.skillName
    if (row.pluginName) event.pluginName = row.pluginName
    if (row.observation) event.observation = true
    if (row.plan) event.plan = row.plan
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
    // Keep only partial starts backed by a returned process. A late result
    // may omit the command and source that were present on item_started.
    s.commands.endTurn()
    this.releaseStarts(s)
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
    const explicitTurn = key(outer.turn_id ?? outer.turnId ?? p.turn_id ?? p.turnId
      ?? fields(p.internal_chat_message_metadata_passthrough).turn_id)
    if (source === 'turncontext') {
      // Host notifications may have their own context before the first
      // actual turn. Retain its routing hint without emitting an empty row.
      if (!explicitTurn || explicitTurn === this.pendingContext) return
      this.noticeCalls = undefined
      const known = this.turns.get('id:' + explicitTurn)
      if (known) {
        if (known === this.active) this.pendingContext = undefined
      } else if (this.active?.anonymous && !isTerminal(this.active.turn.status)) {
        this.select(explicitTurn, false, at)
      } else this.pendingContext = explicitTurn
      return
    }
    const turnId = explicitTurn || (started.has(type) ? '' : this.pendingContext ?? '')
    if (raw.type === 'event_msg' && outer.type === 'token_count') {
      // Usually unscoped. A count may update the open turn, never create one.
      const s = this.active
      if (p.info == null || [p.turn_id, p.turnId].some(id => id != null && (!explicitTurn || id !== explicitTurn)) ||
          (s?.turn.startedAt != null && at < s.turn.startedAt)) return
      // An app notification alone doesn't start a different model turn.
      const owner = !explicitTurn && this.noticeCalls ? '' : turnId
      const target = owner ? this.turns.get('id:' + owner) : s
      if (explicitTurn && !target) return
      const active = s?.turn.startedAt != null && !isTerminal(s.turn.status)
      const usage = this.tokens.observe(fields(p.info), active && target === s)
      if (active) this.update(s, { usage })
      return
    }
    const turn = () => this.select(turnId, started.has(type), at)
    if (started.has(type) || ended.has(type)) return this.lifecycle(turn(), type, at, p)
    const recordId = key(p.call_id ?? p.callId ?? p.id)
    const id = recordId || type + ':' + at
    if (requests.has(type) || outputs.has(type) || tools.has(type)) {
      const tool = identify(p, type)
      let known = turnId ? this.turns.get('id:' + turnId) : this.active
      const pending = this.ignoredBeforeTurn.get(turnId)
      // A notice may interrupt an outstanding call. Only a matching reply
      // can go back to that call. New requests still belong to the context.
      const reply = outputs.has(type) || envelope === 'itemcompleted' || type.endsWith('end')
      const anonymousMcp = unnamedMcp(type, p)
      if (!explicitTurn && (reply || anonymousMcp) && this.noticeCalls?.has(id)) return
      // New requests establish their own ownership even if the host reuses
      // an ID from an intervening, otherwise invisible notification.
      if (!tool?.ignore && !anonymousMcp && recordId &&
          (requests.has(type) || envelope === 'itemstarted' || type.endsWith('begin'))) {
        this.noticeCalls?.delete(recordId)
        known?.ignored.delete(recordId)
        if (!known) pending?.delete(recordId)
      }
      if (!explicitTurn && this.pendingContext && this.noticeCalls && reply && recordId &&
          !tool?.ignore && this.active && !isTerminal(this.active.turn.status)) {
        const previous = this.active.activities.get('tool:' + recordId)
        if ((previous?.tool && !isTerminal(previous.state)) || this.active.ignored.has(recordId)) known = this.active
      }
      const ignored = known?.ignored ?? pending
      if (tool?.ignore || ignored?.has(id)) {
        // Keep the ID for both the output and a possible separate MCP item,
        // in either order, even when the request carried its own turn ID.
        const remember = recordId && !outputs.has(type)
        if (!known) {
          this.noticeCalls ??= new Set()
          if (remember) this.noticeCalls.add(id)
        }
        if (remember) {
          if (ignored) ignored.add(id)
          else this.ignoredBeforeTurn.set(turnId, new Set([id]))
        }
        return
      }
      const s = known ?? turn()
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
        if (tag(input.type) === 'mention' && key(input.path).startsWith('plugin://')) {
          const plugin = pluginName(key(input.path).slice('plugin://'.length))
          if (!plugin) continue
          const s = turn(), row = this.entry(s, 'plugin:' + plugin)
          row.pluginName = plugin
          this.emit(s, row, at, 'plugin', 'Selected by user', 'unknown',
            'Plugin selection in user input', undefined, 'pluginSelected')
        } else if (tag(input.type) === 'skill') {
          const { name, pluginName: source } = skillIdentity(input.name)
          if (!name) continue
          const path = skillPath(input.path)
          const plugin = source ?? (path?.name === name ? path.pluginName : undefined)
          const s = turn(), row = this.entry(s, 'selected:' + (plugin ?? '') + ':' + name)
          row.pluginName = plugin
          row.skillName = name
          this.emit(s, row, at, 'skill', name + ' · Selected by user',
            'unknown', 'Skill selection in user input', undefined, 'skillSelected')
        }
      }
    } else if (type === 'skillcompleted' || type === 'skillfailed') {
      const s = turn(), failed = type === 'skillfailed' || status(p.status) === 'failed'
      const row = this.entry(s, 'skill:' + id)
      const skill = skillIdentity(p.name)
      row.skillName = skill.name
      row.pluginName = pluginName(p.pluginId ?? p.plugin_id) ?? skill.pluginName
      this.emit(s, row, at, 'skill',
        (row.skillName || 'Skill') + (failed ? ' · Execution failed' : ' · Execution completed'),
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
      const row = this.entry(s, 'plan')
      if (row.view && row.view.at > at) return
      row.plan = { completed: done, total: steps.length }
      this.emit(s, row, at, 'system', 'Plan progress · ' + done + '/' + steps.length,
        done === steps.length ? 'completed' : 'running', 'Completed steps in the latest plan')
    }
  }

  // Keep a partial start only while a matching wrapper can still return
  // a session, or a background row already represents that command.
  private releaseStarts(s: State) {
    for (const [row, { signature }] of s.partialStarts) {
      if (s.commands.awaitingId(signature, row.parentId)) continue
      s.partialStarts.delete(row)
      this.emitTool(s, row, row.start!)
    }
  }

  private reparent(s: State, child: Activity, parentId?: string) {
    if (child.parentId === parentId) return
    child.parentId = parentId
    const v = child.view
    if (v) this.emit(s, child, v.at, v.kind, v.title, v.status, v.evidence ?? 'Tool call', v.durationMs, v.phase)
  }

  // Host records can precede their wrapper or name a wait whose script
  // header hasn't arrived yet. Queue them under that provisional owner.
  private linkRead(s: State, call: Activity) {
    const owner = call.parentId
    if (!owner || call.readMatched) return
    const pending = s.readLinks.get(owner) ?? new Set<Activity>()
    if (pending instanceof Set) {
      pending.add(call)
      s.readLinks.set(owner, pending)
      return
    }
    const skill = call.tool?.skill
    if (skill?.via !== 'skills.read' || !skill.targetDigest) return
    const group = pending.get(skill.targetDigest)
    if (!group) return
    const { requests, bareCalls } = group
    const bare = requests.filter(r => !r.pluginName)
    const index = requests.findIndex(r => r.pluginName === call.pluginName)
    if (index >= 0 && (skill.targetForm !== 'bare' || !bare.length)) {
      bareCalls.delete(call)
      this.reparent(s, requests.splice(index, 1)[0], call.id)
      call.readMatched = true
    } else if (bare.length && skill.targetForm !== 'qualified') {
      bareCalls.add(call)
    } else return
    if (bare.length) this.pairBareReads(s, owner, group, bare)
    if (!requests.length) pending.delete(skill.targetDigest)
    if (!pending.size) s.readLinks.delete(owner)
  }

  // An enriched bare host can describe either "check" or "demo:check".
  // Reserve exact bare matches first. Keep those links provisional while
  // later attribution or a qualified host can still change the assignment.
  private pairBareReads(s: State, owner: string, { requests, bareCalls }: ReadGroup, bare: Activity[]) {
    const hosts = [...bareCalls]
    const matches = new Map<Activity, Activity>()
    for (const request of requests) {
      if (hosts.length <= bare.length) break
      if (!request.pluginName) continue
      const index = hosts.findLastIndex(host => host.pluginName === request.pluginName)
      if (index >= 0) matches.set(request, hosts.splice(index, 1)[0])
    }
    for (const request of bare) {
      const host = hosts.shift()
      if (host) matches.set(request, host)
    }
    for (const request of requests) this.reparent(s, request, matches.get(request)?.id ?? owner)
    if (matches.size === requests.length || bare.length === requests.length) {
      for (const host of matches.values()) host.readMatched = true
      requests.splice(0, matches.size)
      bareCalls.clear()
    } else {
      // Keep at most one candidate per request. A later host update can
      // supply a missing qualifier and enter the queue again.
      for (const excess of hosts.slice(requests.length - matches.size)) bareCalls.delete(excess)
    }
  }

  private tool(s: State, id: string, at: number, type: string, tool: Tool | undefined, p: Fields, outer: Fields) {
    const call = 'tool:' + id
    let row = this.entry(s, call)
    // A dispatch acknowledgement cannot finish an agent's work.
    if (row.view?.kind === 'agent') return
    // Empty stdin polls are continuations only if both the process ID and
    // its result envelope match. Actual input is a separate action.
    if (tool?.pollProcess && requests.has(type)) {
      if (row.pollTarget) return
      const target = s.activities.get('process:' + tool.pollProcess)
      if (target && !row.view) {
        row.tool = tool
        row.pollTarget = target
        row.start ??= at
        return
      }
    }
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
    const fragment = output || waiting || !tool || unnamedMcp(type, p)
    const request = requests.has(type) || type.endsWith('begin') || tag(outer.type) === 'itemstarted'
    if (tool?.invocation && request && !row.view && !isTerminal(row.state)) {
      s.commands.begin(row.id, tool.invocation)
    }
    // A wait may resolve between an anonymous fragment and the first
    // named read. Look up its alias again when the read becomes known.
    const parent = key(p.parent_call_id ?? p.parentCallId ?? outer.parent_call_id ?? outer.parentCallId)
      || (tool?.skill?.via === 'skills.read' && row.pendingParent)
    const priorParent = row.parentId
    if (parent && parent !== id && !row.commandConflict) {
      const owner = this.entry(s, 'tool:' + parent)
      if (!row.readMatched || owner.view) row.parentId = owner.id
      row.pendingParent = fragment && !owner.view && !row.tool?.skill && !tool?.skill ? parent : undefined
    }
    // Explicit ownership narrows the match. It still needs to consume the
    // invocation or replace the job that was emitted when the script returned.
    const rawProcessId = p.process_id ?? p.processId
    const processId = Number.isSafeInteger(rawProcessId) ? String(rawProcessId) : key(rawProcessId)
    // Some hosts include the command and source only on item_started.
    const partial = type === 'commandexecution' ? s.partialStarts.get(row) : undefined
    if (partial) s.partialStarts.delete(row)
    const source = p.source == null ? partial?.source : key(p.source)
    // Conflicting fragments must not consume either job's link, even on replay.
    if (partial && ((priorParent && priorParent !== row.parentId) ||
        (tool?.signature && tool.signature !== partial.signature) ||
        (partial.source != null && partial.source !== source))) {
      row.commandConflict = true
      row.parentId = undefined
      row.tool = undefined
    }
    if (type === 'commandexecution' && p.command == null && fields(p.action).command == null &&
        !tool?.signature && row.tool?.signature) tool = row.tool
    if (!row.view && !row.commandConflict && type === 'commandexecution' && tool?.signature &&
        (row.parentId || (source === 'unified_exec_startup' && id.startsWith('exec-')))) {
      // A wrapper or its background job is already visible. Wait for the
      // completion to supply the missing ID before emitting another row.
      if (!processId && request && s.commands.awaitingId(tool.signature, row.parentId)) {
        row.tool = tool
        row.start ??= ms(outer.started_at_ms ?? p.startedAtMs) ?? at
        row.state = 'running'
        s.partialStarts.set(row, { signature: tool.signature, source })
        return
      }
      if (processId) {
        const owner = s.commands.match(tool.signature, processId, call, row.parentId)
        const deferred = owner && s.activities.get('background:' + owner)
        if (deferred && deferred.processId === processId) {
          deferred.start ??= row.start
          row = deferred
          s.activities.set(call, row)
          this.releaseStarts(s)
        } else row.parentId ??= owner
      }
    }
    const script = output && !row.view && row.tool?.waitCell
      ? s.activities.get('cell:' + row.tool.waitCell) : undefined
    const facts = request ? undefined : result(p, script?.tool ?? row.tool ?? tool)
    if (script && facts?.script && (!facts.cell || facts.cell === script.cell)) {
      const reads = s.readLinks.get(row.id)
      s.readLinks.delete(row.id)
      row = script
      s.activities.set(call, row)
      if (reads instanceof Set) for (const read of reads) {
        this.reparent(s, read, row.id)
        this.linkRead(s, read)
      }
    } else if (output && !row.view && row.pollTarget && facts?.processResult &&
        (!facts.processId || facts.processId === row.pollTarget.processId)) {
      // Keep the poll's own entry so every replay must pass the same check.
      row = row.pollTarget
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
    // A host MCP item can supply the plugin after the function request.
    // An anonymous end record must not discard either the name or source.
    if (tool?.pluginName) row.pluginName = tool.pluginName
    else if (fragment) row.readPlugin ??= pluginName(hostPluginId(p))
    row.tool = mergeTool(row.tool, tool, fragment)
    if (waiting && !row.tool) row.tool = { title: type === 'requestuserinput' ? 'Waiting for input' : 'Waiting for approval' }
    row.start ??= ms(outer.started_at_ms ?? p.startedAtMs) ?? (request || waiting ? at : undefined)
    if (row.tool?.invocation && !request && next !== 'running' && next !== 'waiting') {
      const pid = next === 'completed' ? facts?.processId : undefined
      const background = s.commands.finish(row.id, pid, s.activities.has('process:' + pid))
      const unlink = background?.unlink && s.activities.get(background.unlink)
      const matched = background?.matched && s.activities.get(background.matched)
      if (unlink && unlink.parentId === row.id) this.reparent(s, unlink)
      if (matched && !matched.parentId) this.reparent(s, matched, row.id)
      if (background?.create && pid) {
        // The wrapper returned, but the process it reported is still active.
        // Its eventual CommandExecution replaces this same row.
        const job = this.entry(s, 'background:' + row.id)
        s.activities.set('process:' + pid, job)
        job.processId = pid
        job.parentId = row.id
        job.tool = { title: 'Shell', execution: 'process', action: row.tool.invocation.action }
        job.state = 'running'
        this.emit(s, job, at, 'tool', 'Shell', 'running', 'Process running in background')
      }
      this.releaseStarts(s)
    }
    if (isTerminal(next)) {
      row.end ??= ms(outer.completed_at_ms ?? p.completedAtMs) ?? at
      row.duration ??= duration(p)
      row.success ||= facts?.success
      row.confirmed ||= facts?.read
      if (row.cell && s.activities.get('cell:' + row.cell) === row) s.activities.delete('cell:' + row.cell)
      if (row.processId && s.activities.get('process:' + row.processId) === row) {
        s.activities.delete('process:' + row.processId)
      }
    } else if (row.tool?.family === 'shell' && row.state === 'running') {
      // CommandExecution may start before the wrapper returns a session.
      const pid = facts?.processId ?? (type === 'commandexecution' ? processId : undefined)
      if (pid && !s.activities.has('process:' + pid)) {
        row.processId = pid
        s.activities.set('process:' + pid, row)
      }
    } else if (facts?.cell && row.tool?.execution === 'script' && !row.cell && row.state === 'running') {
      row.cell = facts.cell
      s.activities.set('cell:' + row.cell, row)
    }
    this.emitTool(s, row, at)
  }

  private emitTool(s: State, row: Activity, at: number) {
    if (!row.tool) return
    let title = row.tool.title
    let evidence = row.state === 'waiting' ? 'Input or approval request' : isTerminal(row.state) ? 'Tool result' : 'Tool call'
    const skill = row.tool.skill
    let final = row.state ?? 'unknown'
    let phase: PulseEvent['phase']
    if (skill) {
      row.skillName = skill.name
      if (skill.via === 'skills.read' && row.parentId) {
        row.pluginName = skill.pluginName ?? row.pluginName ?? row.readPlugin
        this.linkRead(s, row)
      } else row.pluginName ??= skill.pluginName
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
    if (!row.tool.observations) return
    // A script result cannot attest individual requests. Only a command
    // that requires every file to succeed can confirm its file reads.
    const confirmed = row.tool.allRequired && row.success && final === 'completed'
    const requests = new Map<string, ReadGroup>()
    for (const [index, read] of row.tool.observations.entries()) {
      if ('family' in read) {
        const child = this.entry(s, 'mcp:' + row.id + ':' + index)
        child.parentId = row.id
        child.observation = true
        child.tool = read
        child.pluginName = read.pluginName
        this.emit(s, child, row.start ?? row.end ?? at, 'tool', read.title, 'unknown',
          'MCP request in script', undefined, 'mcpRequested')
        continue
      }
      if (!read.name) continue
      // A shell command can list the same file more than once. Separate
      // skills.read invocations each have their own place in the batch.
      const target = read.targetDigest ? String(index) : (read.pluginName ?? '') + ':' + read.name
      const key = 'read:' + row.id + ':' + target
      const child = this.entry(s, key)
      child.parentId ??= row.id
      if (read.targetDigest && !child.view) {
        const group = requests.get(read.targetDigest) ?? { requests: [], bareCalls: new Set<Activity>() }
        group.requests.push(child)
        requests.set(read.targetDigest, group)
      }
      child.observation = true
      child.skillName = read.name
      child.pluginName = read.pluginName
      this.emit(s, child, row.start ?? row.end ?? at, 'skill',
        read.name + (confirmed ? ' · Instructions read' : ' · Read requested'),
        confirmed ? 'completed' : 'unknown', read.via, undefined,
        confirmed ? 'skillReadConfirmed' : 'skillReadRequested')
    }
    if (requests.size) {
      const calls = s.readLinks.get(row.id)
      s.readLinks.set(row.id, requests)
      if (calls instanceof Set) for (const call of calls) this.linkRead(s, call)
    }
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
    // The alias identifies an agent within this turn. Every follow-up
    // interval retains its own row ID and start/end times.
    row.agentId ??= previous?.agentId ?? 'a' + row.id.slice(1)
    const parent = key(p.parent_call_id ?? p.parentCallId)
    if (parent && parent !== itemId) row.parentId = this.entry(s, 'tool:' + parent).id
    const supervisor = key(p.parent_agent_thread_id ?? p.parentAgentThreadId)
    if (supervisor && supervisor !== id) row.parentId ??= s.activities.get('agent:' + supervisor)?.id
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
