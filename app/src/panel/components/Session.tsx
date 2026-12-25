import { useCallback, useMemo, useState } from 'react'
import { ArrowDown, ChevronDown, List, ListTree } from 'lucide-react'
import type { Snapshot } from '../feed'
import { statuses, turnDuration } from '../format'
import { headline, project, rowsFor, type Filter } from '../projection'
import { Timeline } from './Timeline'

const filters: Record<Filter, string> = { all: 'All', plugin: 'Plugin', agent: 'Subagents', issue: 'Issues' }

export function Session({ data }: { data: Snapshot }) {
  const [selected, select] = useState('')
  const [filter, choose] = useState<Filter>('all')
  const [detailed, setDetailed] = useState(false)
  const latest = data.turns.at(-1)
  const turn = data.turns.find(t => t.id === selected) ?? latest
  // Hold the current turn while browsing. A new turn cannot steal focus.
  const holdLatest = useCallback((browsing: boolean) => {
    select(browsing ? latest?.id ?? '' : '')
  }, [latest?.id])
  const view = useMemo(() => project(data.events.filter(e => e.turnId === turn?.id)), [data.events, turn?.id])
  const rows = useMemo(() => rowsFor(view, filter, detailed), [view, filter, detailed])
  const { counts, filterCounts, plan } = view
  const active = turn && ['running', 'waiting'].includes(turn.status) ? view.active : undefined
  const recent = active ?? view.latest
  const timer = turn && turnDuration(turn, data.updatedAt)
  const modeLabel = detailed ? 'Switch to compact view' : 'Switch to detailed view'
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
        <button className="mode" onClick={() => setDetailed(value => !value)} aria-label={modeLabel} title={modeLabel}>
          {detailed ? <List size={15}/> : <ListTree size={15}/>}
          <span>{detailed ? 'Detailed' : 'Compact'}</span>
        </button>
      </div>
      {recent && <div className={'line recent' + (active ? ' focused ' + active.status : '')}>
        <span>{active?.status === 'waiting' ? 'Waiting' : active ? 'Current' : 'Latest'}</span>
        <span className="clip" title={headline(recent)}>{headline(recent)}</span>
      </div>}
      <div className="totals" aria-label="Activity counts">
        {Object.entries(counts).map(([state, count]) => count > 0 &&
          <span key={state} className={state}>{count} {state}</span>)}
      </div>
      {plan && <div className="plan line">
        <span>Plan</span>
        <progress aria-label="Plan progress" value={plan.completed} max={plan.total}/>
        <span>{plan.completed} / {plan.total}</span>
      </div>}
      {turn !== latest && latest && <button className="follow" onClick={() => { select(''); choose('all') }}>
        <ArrowDown size={13}/>Follow latest · Turn {latest.number} · {statuses[latest.status]}
      </button>}
    </div>}
    <nav aria-label="Filter events">
      {(Object.keys(filters) as Filter[]).map(key => <button key={key}
        aria-pressed={key === filter} onClick={() => choose(key)}>
        {filters[key]}
        {key !== 'all' && filterCounts[key] > 0 && <sup className={key}>{filterCounts[key]}</sup>}
      </button>)}
    </nav>
    <Timeline key={turn?.id + filter} start={turn?.startedAt} rows={rows} detailed={detailed} now={data.updatedAt}
      onBrowse={turn === latest ? holdLatest : undefined}
      empty={data.more ? 'Replaying history…' : filter !== 'all' ? 'No events match this filter.' : 'Waiting for the first event…'}/>
  </>
}
