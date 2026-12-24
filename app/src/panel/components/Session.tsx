import { useCallback, useMemo, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { PulseEvent } from '../../shared/protocol'
import type { Snapshot } from '../feed'
import { statuses, turnDuration } from '../format'
import { Timeline } from './Timeline'

const filters = { all: 'All', skill: 'Skills', tool: 'Tools', agent: 'Subagents', issue: 'Issues' }
type Filter = keyof typeof filters

function isProblem(event: PulseEvent) {
  return ['failed', 'interrupted', 'waiting'].includes(event.status)
}

export function Session({ data }: { data: Snapshot }) {
  const [selected, select] = useState('')
  const [filter, choose] = useState<Filter>('all')
  const latest = data.turns.at(-1)
  const turn = data.turns.find(t => t.id === selected) ?? latest
  // Hold the current turn as soon as the reader scrolls up. Once a newer turn
  // arrives, only the turn selector can switch back to following it.
  const holdLatest = useCallback((browsing: boolean) => {
    select(browsing ? latest?.id ?? '' : '')
  }, [latest?.id])
  const events = useMemo(() => data.events.filter(e => e.turnId === turn?.id), [data.events, turn?.id])
  const shown = useMemo(() => filter === 'all' ? events : events.filter(e =>
    filter === 'issue' ? isProblem(e) : e.kind === filter), [events, filter])
  const issues = useMemo(() => events.filter(isProblem).length, [events])
  const active = turn && ['running', 'waiting'].includes(turn.status)
    ? events.findLast(e => e.kind !== 'turn' && ['running', 'waiting'].includes(e.status)) : undefined
  const recent = active ?? events.at(-1)
  const timer = turn && turnDuration(turn, data.updatedAt)
  return <>
    {turn && <div className="overview">
      <div className="line">
        <label className="turn-select">
          Turn {turn.number} <ChevronDown size={14}/>
          <select aria-label="Select turn" value={turn === latest ? '' : turn.id} onChange={e => select(e.target.value)}>
            {[...data.turns].reverse().map(row =>
              <option key={row.id} value={row === latest ? '' : row.id}>
                Turn {row.number} · {statuses[row.status]}{row === latest && ' (latest)'}
              </option>)}
          </select>
        </label>
        <span className={'phase ' + turn.status}><b/>{statuses[turn.status]}</span>
        {timer && <time className="elapsed" aria-label="Turn duration">{timer}</time>}
      </div>
      {recent && <div className="line recent">
        <span>{active ? 'Current' : 'Latest'}</span>
        <span className="clip" title={recent.title}>{recent.title}</span>
      </div>}
    </div>}
    <nav aria-label="Filter events">
      {(Object.keys(filters) as Filter[]).map(key => <button key={key}
        aria-pressed={key === filter} onClick={() => choose(key)}>
        {filters[key]}
        {key === 'issue' && issues > 0 && <sup>{issues}</sup>}
      </button>)}
    </nav>
    <Timeline key={turn?.id + filter} start={turn?.startedAt} events={shown}
      onBrowse={turn === latest ? holdLatest : undefined}
      empty={data.more ? 'Replaying history…' : filter !== 'all' ? 'No events match this filter.' : 'Waiting for the first event…'}/>
  </>
}
