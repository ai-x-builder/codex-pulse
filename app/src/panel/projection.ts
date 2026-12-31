import type { PulseEvent, Status } from '../shared/protocol'

export type Filter = 'all' | 'plugin' | 'agent' | 'issue'
export type Entry = {
  item: PulseEvent
  via?: PulseEvent
  interval?: number
}
export type Row = {
  id: string
  entry: Entry
  badge?: 'Plugin' | 'Skill' | 'MCP'
  children?: Row[]
  group?: { kind: 'agent' | 'skill' | 'tool', label: string, detail: string, issue: boolean }
}

const problem = ({ status }: PulseEvent) => ['failed', 'waiting', 'interrupted'].includes(status)

function pluginBadge(item: PulseEvent): Row['badge'] {
  if (item.kind === 'skill') return 'Skill'
  if (item.kind === 'tool' && item.family === 'mcp') return 'MCP'
  if (item.kind === 'plugin' || (item.kind === 'tool' && item.pluginName)) return 'Plugin'
}

function withPlugin(item: PulseEvent, name: string) {
  return item.pluginName ? item.pluginName + (item.kind === 'skill' ? ':' : ' · ') + name : name
}

export function headline(item: PulseEvent, detailed = false, badge?: Row['badge']) {
  const name = detailed ? item.title : item.action ?? item.title
  // The MCP badge already supplies the protocol prefix. Keep the script marker.
  const label = badge === 'MCP' ? name.replace(/^(Script · )?MCP · /, '$1') : name
  return withPlugin(item, item.phase === 'mcpRequested' ? label + ' · Requested' : label)
}

// Prefer linked host records over wrapper observations. Each result replaces
// at most one request, even when a batch calls the same MCP method twice.
function distinctObservations(events: PulseEvent[], byId: Map<string, PulseEvent>) {
  if (!events.some(item => item.observation)) return events
  const key = (id: string, item: PulseEvent) => {
    if (item.kind === 'skill' && item.family === 'shell' && item.skillName && item.phase !== 'skillScript') {
      return JSON.stringify([item.turnId, id, item.pluginName, item.skillName])
    }
    if (item.mcpMethodId) return JSON.stringify([item.turnId, id, item.mcpMethodId])
  }
  const observed = new Map<string, number>()
  for (const item of events) {
    if (!item.parentId || item.wrapper) continue
    const parent = byId.get(item.parentId)
    if (!parent || parent.turnId !== item.turnId || (item.observation && parent.wrapper)) continue
    const owner = item.observation ? parent.parentId && byId.get(parent.parentId) : parent
    if (!owner || !owner.wrapper || owner.turnId !== item.turnId) continue
    const id = key(owner.id, item)
    if (id) observed.set(id, (observed.get(id) ?? 0) + 1)
  }
  return events.filter(item => {
    if (!item.observation || !item.parentId) return true
    // The adapter links a direct request to its exact host read before
    // redacting the target. Display names alone cannot establish a match.
    if (item.kind === 'skill' && !item.family) {
      const parent = byId.get(item.parentId)
      return parent?.kind !== 'skill' || parent.turnId !== item.turnId
    }
    const id = key(item.parentId, item)
    if (!id) return true
    const count = observed.get(id)
    if (!count) return true
    observed.set(id, count - 1)
    return false
  })
}

// Presentation is derived from the complete set of upserts for one turn.
// Do not delete evidence when compacting. A failed wrapper is itself actionable.
export function project(events: PulseEvent[]) {
  const byId = new Map(events.map(item => [item.id, item]))
  const redundant = new Set<string>()
  const intervals = new Map<string, number>()
  const entries = distinctObservations(events, byId).map(item => {
    const entry: Entry = { item }
    const parent = item.parentId && byId.get(item.parentId)
    if (parent && (parent.wrapper || item.observation) && parent.turnId === item.turnId && parent.id !== item.id &&
        !item.wrapper && (item.kind === 'tool' || item.kind === 'skill')) {
      entry.via = parent
      if (!item.observation && parent.status === 'completed') redundant.add(parent.id)
    }
    if (item.kind === 'agent' && item.agentId) {
      entry.interval = (intervals.get(item.agentId) ?? 0) + 1
      intervals.set(item.agentId, entry.interval)
    }
    return entry
  })
  const compact = entries.filter(({ item }) => !redundant.has(item.id) && !item.plan)
  const counts: Record<Status, number> = {
    completed: 0, running: 0, failed: 0, interrupted: 0, waiting: 0, unknown: 0,
  }
  const plan = events.findLast(item => item.plan)?.plan
  for (const { item } of compact) {
    if (item.kind === 'turn' || item.observation || item.phase === 'skillSelected' || item.phase === 'pluginSelected') continue
    counts[item.status]++
  }
  return { entries, compact, counts, plan }
}

type View = ReturnType<typeof project>

function entriesFor(view: View, detailed: boolean) {
  return detailed ? view.entries : view.compact
}

// Tabs count matching events in the current mode before grouping or pagination.
export function filterCountsFor(view: View, detailed: boolean) {
  const counts = { plugin: 0, agent: 0, issue: 0 }
  for (const { item } of entriesFor(view, detailed)) {
    if (pluginBadge(item)) counts.plugin++
    if (item.kind === 'agent') counts.agent++
    if (problem(item)) counts.issue++
  }
  return counts
}

// Grouping is visual only. Adjacent commands need not be causally related.
// The summary still counts each individual call and Detailed stays flat.
function runKey(row: Row) {
  const { item } = row.entry
  if (row.children || item.kind !== 'tool' || item.status !== 'completed') return
  if (!item.pluginName) {
    if (item.action === 'Edit files' && !item.wrapper) return 'edits'
    if ((item.wrapper && (item.action === 'Run script' || (!item.action && item.family !== 'mcp'))) ||
        (item.family === 'shell' && !item.action)) return 'scripts'
  }
  return JSON.stringify([item.pluginName, item.family, item.action, item.title, item.wrapper])
}

function collapseRuns(rows: Row[], position: Map<Entry, number>) {
  // A filtered-out event still ends a run.
  const result: Row[] = []
  for (let i = 0; i < rows.length;) {
    const first = rows[i]
    const key = runKey(first)
    let end = i + 1
    const start = position.get(first.entry)!
    while (key && end < rows.length && end - i < 50 && rows[end].entry.item.turnId === first.entry.item.turnId &&
        position.get(rows[end].entry) === start + end - i && runKey(rows[end]) === key) end++
    const threshold = key === 'edits' ? 2 : 3
    if (end - i < threshold) {
      result.push(...rows.slice(i, end))
    } else {
      const children = rows.slice(i, end)
      const label = key === 'scripts' ? 'Scripts & commands' : headline(first.entry.item, false, first.badge)
      result.push({
        ...first, id: 'calls-' + first.id, children,
        group: { kind: 'tool', label, detail: children.length + (key === 'edits' ? ' edits' : ' calls'), issue: false },
      })
    }
    i = end
  }
  return result
}

function group(rows: Row[], kind: 'agent' | 'skill', label: string): Row {
  const first = rows[0]
  // Summarize each agent's latest interval while keeping every run visible.
  const latest = new Map<string, PulseEvent>()
  const all = rows.flatMap(row => [row, ...(row.children ?? [])])
  for (const { entry: { item } } of all) {
    const key = item.agentId ?? item.id
    if ((latest.get(key)?.at ?? -1) <= item.at) latest.set(key, item)
  }
  const items = [...latest.values()]
  const done = items.filter(item => item.status === 'completed').length
  const failures = all.filter(row => row.entry.item.status === 'failed').length
  const summary = kind === 'agent' ? done + '/' + items.length + ' done' : rows.length + ' events'
  const detail = failures ? summary + ' · ' + failures + ' failed' : summary
  const issue = all.some(row => problem(row.entry.item))
  return {
    ...first, id: kind + '-' + label,
    group: { kind, label, detail, issue },
    children: rows,
  }
}

// Group timestamps and branch ordering both follow the newest descendant.
export function latestEntry(row: Row): Entry {
  const child = row.children?.at(-1)
  return child ? latestEntry(child) : row.entry
}

export function rowsFor(view: View, filter: Filter, detailed: boolean): Row[] {
  const entries = entriesFor(view, detailed)
  const rows: Row[] = []
  for (const entry of entries) {
    const { item } = entry
    if (filter === 'plugin') {
      const badge = pluginBadge(item)
      if (badge) rows.push({ id: item.id, entry, badge })
    } else if (filter === 'all' || filter === item.kind || (filter === 'issue' && problem(item))) {
      rows.push({ id: item.id, entry })
    }
  }
  // Flat issue results make every failure directly reachable, even if its
  // parent is collapsed or excluded by the filter.
  if (detailed || filter === 'issue') return rows
  const byId = new Map(rows.map(row => [row.id, row]))
  const roots: Row[] = []
  const agents: Row[] = []
  const skills = new Map<string, Row[]>()
  for (const row of rows) {
    const item = row.entry.item
    if (item.kind === 'agent') {
      const parent = item.parentId && byId.get(item.parentId)
      // Only attach to an explicitly referenced, earlier row. This also
      // excludes cycles and caps indentation on a narrow panel.
      if (parent && parent.entry.item.turnId === item.turnId && parent.entry.item.at < item.at &&
          (parent.entry.item.kind === 'tool' || parent.entry.item.kind === 'agent') &&
          !parent.entry.item.parentId) {
        parent.children ??= []
        parent.children.push(row)
        continue
      }
      agents.push(row)
    } else if (item.kind === 'skill' && item.skillName) {
      const name = withPlugin(item, item.skillName)
      const list = skills.get(name) ?? []
      list.push(row)
      skills.set(name, list)
    } else roots.push(row)
  }
  // The last page is sliced by root row. Order each branch by its newest
  // member so following the tail also reaches a late, deeply nested event.
  const position = new Map(entries.map((entry, index) => [entry, index]))
  const byLatest = (a: Row, b: Row) => position.get(latestEntry(a))! - position.get(latestEntry(b))!
  if (agents.length > 1) roots.push(group(agents.sort(byLatest), 'agent', 'Subagents'))
  else roots.push(...agents)
  for (const [name, members] of skills) {
    roots.push(members.length > 1 ? group(members, 'skill', name) : members[0])
  }
  return collapseRuns(roots.sort(byLatest), position)
}
