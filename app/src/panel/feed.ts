import { App } from '@modelcontextprotocol/ext-apps'
import { z } from 'zod/v4'
import { version } from '../../package.json'
import { actions, eventPhases, type Problem, type PulseResult } from '../shared/protocol'

export type Snapshot = Extract<PulseResult, {ok: true}>
export type Issue = Problem | 'disconnected' | 'no_result' | 'unsupported'
export type Feed = {
  data?: Snapshot
  paused: boolean
  issue?: Issue
  retrying?: boolean
}

// Validate the host envelope too. Never render bridge errors or a text fallback.
const status = z.enum(['running', 'completed', 'failed', 'interrupted', 'waiting', 'unknown'])
// Only server actions declared in the shared allowlist can label compact rows.
const action = z.enum(actions)
const timestamp = z.int().min(0).max(8640000000000000)
const reply: z.ZodType<PulseResult> = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true), session: z.string().regex(/^[a-z0-9]{1,16}$/i),
    cursor: z.string().regex(/^[a-zA-Z0-9_-]{32}$/),
    reset: z.boolean(), more: z.boolean(), updatedAt: timestamp, skipped: z.int().nonnegative(),
    turns: z.array(z.object({
      id: z.string(), number: z.int(), status, startedAt: timestamp.optional(),
      endedAt: timestamp.optional(), durationMs: z.number().optional(),
    })),
    events: z.array(z.object({
      id: z.string(), turnId: z.string(), at: timestamp, title: z.string(), status,
      kind: z.enum(['turn', 'tool', 'skill', 'plugin', 'agent', 'system']),
      phase: z.enum(eventPhases).optional(),
      evidence: z.string().optional(), durationMs: z.number().nonnegative().optional(),
      action: action.optional(), wrapper: z.literal(true).optional(), observation: z.literal(true).optional(),
      family: z.enum(['shell', 'mcp']).optional(),
      mcpMethodId: z.string().regex(/^m[1-9]\d*$/).optional(),
      parentId: z.string().regex(/^e\d+$/).optional(), agentId: z.string().regex(/^a\d+$/).optional(),
      skillName: z.string().regex(/^[a-zA-Z][a-zA-Z0-9._:-]{0,47}$/).optional(),
      pluginName: z.string().regex(/^[a-zA-Z][a-zA-Z0-9._-]{0,47}$/).optional(),
      plan: z.object({ completed: z.int().nonnegative(), total: z.int().positive() })
        .refine(plan => plan.completed <= plan.total).optional(),
    }).refine(e => {
      if (e.mcpMethodId && (e.kind !== 'tool' || e.family !== 'mcp' || !e.parentId)) return false
      if (e.phase === 'mcpRequested') return e.observation && e.parentId && e.kind === 'tool' &&
        e.family === 'mcp' && e.status === 'unknown' && !e.wrapper && !e.action
      return !e.observation || (e.kind === 'skill' && !!e.parentId &&
        (e.phase === 'skillReadRequested' || e.phase === 'skillReadConfirmed'))
    })
      .refine(e => e.kind === 'plugin' ? e.phase === 'pluginSelected' && !!e.pluginName : e.phase !== 'pluginSelected')),
  }),
  z.object({
    ok: z.literal(false), retryable: z.boolean(),
    error: z.enum(['missing_context', 'conflicting_context', 'invalid_context', 'wrong_session',
      'expired_cursor', 'not_found', 'pending', 'ambiguous', 'unsafe_path', 'invalid_header',
      'permission', 'unavailable']),
  }),
])

function upsert<T extends {id: string}>(prev: T[], incoming: T[], order: (t: T) => number) {
  if (!incoming.length) return prev
  const byId = new Map(prev.map(item => [item.id, item]))
  for (const row of incoming) byId.set(row.id, row)
  return Array.from(byId.values()).sort((a, b) => order(a) - order(b))
}

function merge(previous: Snapshot | undefined, next: Snapshot): Snapshot {
  const base = next.reset ? undefined : previous
  return {
    ...next,
    turns: upsert(base?.turns ?? [], next.turns, row => row.number),
    events: upsert(base?.events ?? [], next.events, row => row.at),
  }
}

export function observe(render: (state: Feed) => void, dispose: () => void) {
  const app = new App({ name: 'Pulse', version }, {}, { autoResize: false })
  let state: Feed = { paused: false }
  let generation = 0
  let closed = false
  let pending = false
  let waiting = true
  let onScreen = true
  let retries = 0
  let timer: number | undefined
  let cursor: string | undefined

  function show(next: Feed) {
    if (closed) return
    // A poll already in flight consumes its cursor. Keep its validated update
    // for resume, but clear the screen immediately if the binding is lost.
    const frozen = state.paused && next.paused
    state = next
    if (!frozen) render(state)
  }

  function schedule(delay = state.data?.more ? 0 : 1000) {
    if (closed || waiting) return
    clearTimeout(timer)
    if (pending || state.paused || (state.issue && !state.retrying)) return
    timer = window.setTimeout(poll, document.hidden || !onScreen ? Math.max(delay, 12000) : delay)
  }

  function retry(issue: Issue) {
    show({ ...state, issue, retrying: true })
    schedule(Math.min(16000, 1000 * 2 ** Math.min(retries++, 4)))
  }

  function stop(issue: Issue) {
    waiting = false
    generation++
    clearTimeout(timer)
    cursor = undefined
    show({ paused: false, issue })
  }

  function receive(value: unknown) {
    const { data } = reply.safeParse(value)
    if (!data) return stop('unsupported')
    if (!data.ok) {
      const recoverable = ['expired_cursor', 'not_found', 'pending', 'unavailable']
      if (!data.retryable || !recoverable.includes(data.error)) return stop(data.error)
      cursor = undefined
      return retry(data.error)
    }
    if (state.data && state.data.session !== data.session) return stop('wrong_session')
    retries = 0
    cursor = data.cursor
    show({ data: merge(state.data, data), paused: state.paused })
    schedule()
  }

  async function poll() {
    if (closed) return
    // Always settle one host call before sending the next, even after a new entrypoint event.
    const start = generation
    pending = true
    let result
    try {
      result = await app.callServerTool(cursor
        ? { name: 'get_pulse_updates', arguments: { cursor } }
        : { name: 'open_pulse', arguments: {} }, { timeout: 8000 })
    } catch {
      // Never include exception text from the host in the UI or diagnostics.
    }
    pending = false
    if (closed) return
    if (start !== generation) return schedule(0)
    if (!result) return retry('disconnected')
    receive(result._meta?.pulse)
  }

  function waitForInitialResult() {
    clearTimeout(timer)
    timer = window.setTimeout(() => stop('no_result'), 10000)
  }

  function enter() {
    if (closed) return
    // Host result and cancellation notifications have no request ID. Only
    // the first entry can use them. On reuse ask the host for a fresh snapshot
    // through the same generation-checked RPC path as cursor recovery.
    waiting = generation === 0
    generation++
    retries = 0
    cursor = undefined
    show({ paused: false })
    if (waiting) waitForInitialResult()
    else schedule(0)
  }

  function theme(context?: { theme?: string }) {
    if (context?.theme) document.documentElement.dataset.theme = context.theme
  }

  function visible() {
    if (!waiting) schedule(document.hidden || !onScreen ? 12000 : 0)
  }

  const intersection = new IntersectionObserver(([entry]) => {
    if (entry && onScreen !== entry.isIntersecting) {
      onScreen = entry.isIntersecting
      visible()
    }
  })
  intersection.observe(document.documentElement)
  document.addEventListener('visibilitychange', visible)
  window.addEventListener('pagehide', dispose)

  function close() {
    if (closed) return
    closed = true
    waiting = false
    generation++
    clearTimeout(timer)
    intersection.disconnect()
    document.removeEventListener('visibilitychange', visible)
    window.removeEventListener('pagehide', dispose)
    // Allow the SDK to acknowledge ui/resource-teardown before closing postMessage.
    window.setTimeout(() => { void app.close() }, 0)
  }

  app.onteardown = () => { dispose(); return {} }
  app.onhostcontextchanged = theme
  app.ontoolinput = enter
  app.ontoolcancelled = () => { if (waiting) stop('no_result') }
  app.ontoolresult = result => {
    if (closed || !waiting) return
    generation++
    waiting = false
    clearTimeout(timer)
    receive(result._meta?.pulse)
  }
  async function connect() {
    try {
      await app.connect(undefined, { timeout: 8000 })
      if (closed) return
      theme(app.getHostContext())
      if (waiting && generation === 0) waitForInitialResult()
    } catch {
      if (closed) return
      show({ paused: false, issue: 'disconnected', retrying: true })
      timer = window.setTimeout(connect, 3000)
    }
  }
  void connect()
  return {
    close,
    pause(paused: boolean) {
      show({ ...state, paused })
      schedule(0)
    },
  }
}
