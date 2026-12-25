import { memo, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowDown, BookOpen, Bot, Check, ChevronDown, ChevronRight, CircleDashed, CircleDot,
  CirclePause, Clock3, Flag, Minus, Plug, SquareTerminal, X,
} from 'lucide-react'
import type { Kind, PulseEvent } from '../../shared/protocol'
import { clock, duration, elapsed, statuses } from '../format'
import { headline, latestEntry, type Entry, type Row } from '../projection'

const kinds: Record<Kind, string> = {
  skill: 'Skill', plugin: 'Plugin', tool: 'Tool', agent: 'Subagent', turn: 'Turn', system: 'System',
}
const icons = { skill: BookOpen, plugin: Plug, tool: SquareTerminal, agent: Bot, turn: Flag, system: CircleDashed }
const markers = {
  running: CircleDot, waiting: CirclePause, interrupted: Minus, unknown: CircleDashed, completed: Check, failed: X,
}

function eventStatus(item: PulseEvent) {
  if (item.status === 'failed' || item.status === 'interrupted' || item.status === 'waiting') return statuses[item.status]
  switch (item.phase) {
    case 'turnStart': return 'Started'
    case 'pluginSelected': case 'skillSelected': return 'Selected'
    case 'skillReadRequested': case 'mcpRequested': return 'Unconfirmed'
    case 'skillReadConfirmed': return 'Read'
    case 'skillScript': return item.status === 'completed' ? 'Script completed' : statuses[item.status]
    default: return statuses[item.status]
  }
}

function EventTitle({ name, badge }: { name: string, badge?: Row['badge'] }) {
  const title = <strong className="clip">{name}</strong>
  if (!badge) return title
  return <span className="tagged-title">
    <span className="activity-badge">{badge}</span>
    {title}
  </span>
}

const TimelineEvent = memo(function TimelineEvent({ entry, badge, detailed, start, now }: {
  entry: Entry, badge?: Row['badge'], detailed: boolean, start?: number, now?: number
}) {
  const { item, via, interval } = entry
  const Icon = detailed ? icons[item.kind] : markers[item.status]
  const stamp = clock.format(item.at)
  const relative = start != null && item.at >= start ? '+' + elapsed(item.at - start) : stamp
  const name = headline(item, detailed, badge)
  const timing = item.durationMs != null ? duration(item.durationMs) :
    now != null && now >= item.at ? elapsed(now - item.at) : undefined
  const quietTiming = !detailed && item.status === 'completed' && item.durationMs === 0
  const status = eventStatus(item)
  return <details>
    <summary title={name + ' · ' + status}>
      <span className={'node ' + item.status}><Icon size={15}/></span>
      {!detailed && <time className="offset" title={stamp}>{relative}</time>}
      <span className="row">
        <EventTitle badge={badge} name={interval && interval > 1 ? name + ' · Follow-up ' + (interval - 1) : name}/>
        <span className="meta">
          {detailed && !badge && <>{kinds[item.kind]}<i/></>}
          <span className={item.status}>{status}</span>
          {timing && <><i/><time className={quietTiming ? 'sub-ms' : undefined} title={stamp}>{timing}</time></>}
        </span>
      </span>
      {detailed && <time title={stamp}>{relative}</time>}
      <ChevronRight size={13} className="arrow"/>
    </summary>
    <div className="detail">
      <div>{stamp}{relative !== stamp && ' · ' + relative} · {status}</div>
      <div>{item.action ? (detailed ? item.action : item.title) : kinds[item.kind]} · {item.evidence || 'Local session log'}</div>
      {item.kind === 'tool' && item.status === 'unknown' && <p>The log does not confirm the outcome of this call.</p>}
      {item.wrapper && item.action !== 'Run script' && <p>This status describes the wrapper script. Inner operations can have separate results.</p>}
      {via && <div>Via {headline(via, true)} · {statuses[via.status]}{via.durationMs != null && ' · ' + duration(via.durationMs)}</div>}
      {item.phase === 'pluginSelected' && <p>Selection alone does not confirm that the plugin ran.</p>}
      {item.kind === 'skill' && <p>Reading the instructions alone does not confirm that the skill finished.</p>}
    </div>
  </details>
})

function GroupTime({ row, start }: { row: Row, start?: number }) {
  const { at } = latestEntry(row).item
  const stamp = clock.format(at)
  return <span className="group-when" title={'Latest event · ' + stamp}>
    Latest <time>{start != null && at >= start ? '+' + elapsed(at - start) : stamp}</time>
  </span>
}

interface BranchProps {
  row: Row
  start?: number
  now: number
  detailed: boolean
  expansion: ReadonlyMap<string, boolean>
  toggle: (id: string, open: boolean) => void
}

function Branch({ row, ...props }: BranchProps) {
  const { start, now, detailed, expansion, toggle } = props
  const { group, entry, children } = row
  const expanded = expansion.get(row.id) ?? group?.kind !== 'tool'
  const onToggle = () => toggle(row.id, !expanded)
  const { item } = entry
  const active = !item.plan && (item.status === 'running' || item.status === 'waiting')
  const GroupIcon = group?.kind === 'tool' ? Check : group && icons[group.kind]
  const nested = children?.length && expanded
  return <li className={group ? 'group ' + group.kind : item.kind} data-badge={row.badge}>
    {group && GroupIcon
      ? <button className="branch" aria-expanded={expanded} onClick={onToggle}>
          <span className="node"><GroupIcon size={15}/></span>
          <EventTitle name={group.label} badge={row.badge}/>
          <GroupTime row={row} start={start}/>
          <span className={'group-count' + (group.issue ? ' attention' : '')}>{group.detail}</span>
          {expanded ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
        </button>
      : <TimelineEvent entry={entry} badge={row.badge} start={start} now={active ? now : undefined} detailed={detailed}/>}
    {children && !group && <button className="toggle-children" aria-expanded={expanded} onClick={onToggle}>
      {expanded ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}
      {children.length} {children.length === 1 ? 'subagent' : 'subagents'}
    </button>}
    {nested && <ol>{children.map(child =>
      <Branch key={child.id} row={child} {...props}/>
    )}</ol>}
  </li>
}

const pageSize = 100
export const Timeline = memo(function Timeline({ rows, start, empty, onBrowse, detailed, now }: {
  rows: Row[], start?: number, empty: string, onBrowse?: (browsing: boolean) => void, detailed: boolean, now: number
}) {
  const pane = useRef<HTMLDivElement>(null)
  // null follows the newest page. While browsing, keep the same rows mounted.
  const [pinned, pin] = useState<number | null>(null)
  const first = Math.min(pinned ?? rows.length, Math.max(0, rows.length - pageSize))
  const before = useRef<number | undefined>(undefined)
  const [expansion, setExpansion] = useState(new Map<string, boolean>())
  const toggle = (id: string, open: boolean) => setExpansion(prev => new Map(prev).set(id, open))

  function jumpToLatest() {
    // Reveal only the path to the newest event. Ordinary polls preserve
    // the user's choices, including intentionally collapsed groups.
    const next = new Map(expansion)
    for (let row = rows.at(-1); row?.children; row = row.children.at(-1)) next.set(row.id, true)
    setExpansion(next)
    pin(null)
  }

  useLayoutEffect(() => {
    onBrowse?.(pinned != null)
  }, [onBrowse, pinned])

  useLayoutEffect(() => {
    const view = pane.current!
    if (pinned == null) view.scrollTop = view.scrollHeight
    else if (before.current != null) view.scrollTop += view.scrollHeight - before.current
    before.current = undefined
  }, [rows, pinned])

  useLayoutEffect(() => {
    if (pinned != null) return
    const view = pane.current!
    const resize = new ResizeObserver(() => { view.scrollTop = view.scrollHeight })
    resize.observe(view)
    return () => resize.disconnect()
  }, [pinned])

  return (
    <section className={'timeline ' + (detailed ? 'detailed' : 'compact')} aria-label="Timeline">
      <div ref={pane} className="scroll" onScroll={({ currentTarget: el }) => {
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 8) pin(null)
        else if (pinned == null) pin(first)
      }}>
        {first > 0 && <button className="earlier" onClick={() => {
          before.current = pane.current!.scrollHeight
          pin(Math.max(first - pageSize, 0))
        }}>Show earlier events</button>}
        {rows.length === 0
          ? <div className="empty"><Clock3 size={19}/>{empty}</div>
          : <ol>{rows.slice(first).map(row =>
            <Branch key={row.id} row={row} start={start} now={now} detailed={detailed} expansion={expansion} toggle={toggle}/>
          )}</ol>}
      </div>
      {pinned != null && <button className="latest" onClick={jumpToLatest}>
        <ArrowDown size={14}/>Jump to latest
      </button>}
    </section>
  )
})
