import { memo, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, BookOpen, Bot, ChevronRight, CircleDashed, Clock3, Flag, SquareTerminal } from 'lucide-react'
import type { Kind, PulseEvent } from '../../shared/protocol'
import { clock, duration, elapsed, statuses } from '../format'

const kinds: Record<Kind, string> = {
  skill: 'Skill', tool: 'Tool', agent: 'Subagent', turn: 'Turn', system: 'System',
}
const icons = { skill: BookOpen, tool: SquareTerminal, agent: Bot, turn: Flag, system: CircleDashed }

function eventStatus(item: PulseEvent) {
  if (item.status === 'failed' || item.status === 'interrupted' || item.status === 'waiting') return statuses[item.status]
  switch (item.phase) {
    case 'turnStart': return 'Started'
    case 'skillSelected': return 'Selected'
    case 'skillReadRequested': return 'Unconfirmed'
    case 'skillReadConfirmed': return 'Read'
    case 'skillScript': return item.status === 'completed' ? 'Script completed' : statuses[item.status]
    default: return statuses[item.status]
  }
}

const TimelineEvent = memo(function TimelineEvent({ item, start }: { item: PulseEvent, start?: number }) {
  const Icon = icons[item.kind]
  const stamp = clock.format(item.at)
  return (
    <li className={item.kind}>
      <details>
        <summary>
          <span className="node"><Icon size={15}/></span>
          <span className="row">
            <strong className="clip">{item.title}</strong>
            <span className="meta">
              {kinds[item.kind]}<i/>
              <span className={item.status}>{eventStatus(item)}</span>
              {item.durationMs != null && <><i/>{duration(item.durationMs)}</>}
            </span>
          </span>
          <time title={stamp}>{start != null && item.at >= start ? '+' + elapsed(item.at - start) : stamp}</time>
          <ChevronRight size={13} className="arrow"/>
        </summary>
        <div className="detail">
          {stamp} · {item.evidence || 'Local session log'}
          {item.kind === 'skill' && <p>Reading the instructions alone does not confirm that the skill finished.</p>}
        </div>
      </details>
    </li>
  )
})

const pageSize = 100
export const Timeline = memo(function Timeline({ events, start, empty, onBrowse }: {
  events: PulseEvent[], start?: number, empty: string, onBrowse?: (browsing: boolean) => void
}) {
  const pane = useRef<HTMLDivElement>(null)
  // null follows the newest page. While browsing, keep the same rows mounted.
  const [pinned, pin] = useState<number | null>(null)
  const first = Math.min(pinned ?? events.length, Math.max(0, events.length - pageSize))
  const before = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    onBrowse?.(pinned != null)
  }, [onBrowse, pinned])

  useLayoutEffect(() => {
    const view = pane.current!
    if (pinned == null) view.scrollTop = view.scrollHeight
    else if (before.current != null) view.scrollTop += view.scrollHeight - before.current
    before.current = undefined
  }, [events, pinned])

  useLayoutEffect(() => {
    if (pinned != null) return
    const view = pane.current!
    const resize = new ResizeObserver(() => { view.scrollTop = view.scrollHeight })
    resize.observe(view)
    return () => resize.disconnect()
  }, [pinned])

  return (
    <section className="timeline" aria-label="Timeline">
      <div ref={pane} className="scroll" onScroll={({ currentTarget: el }) => {
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 8) pin(null)
        else if (pinned == null) pin(first)
      }}>
        {first > 0 && <button className="earlier" onClick={() => {
          before.current = pane.current!.scrollHeight
          pin(Math.max(first - pageSize, 0))
        }}>Show earlier events</button>}
        {events.length === 0
          ? <div className="empty"><Clock3 size={19}/>{empty}</div>
          : <ol>{events.slice(first).map(item => <TimelineEvent key={item.id} item={item} start={start}/>)}</ol>}
      </div>
      {pinned != null && <button className="latest" onClick={() => pin(null)}>
        <ArrowDown size={14}/>Jump to latest
      </button>}
    </section>
  )
})
