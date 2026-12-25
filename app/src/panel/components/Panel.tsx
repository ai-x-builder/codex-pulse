import { useState } from 'react'
import { Activity, CircleAlert, Pause, Play } from 'lucide-react'
import { version } from '../../../package.json'
import type { Issue } from '../feed'
import { clock } from '../format'
import { usePulse } from '../hooks/usePulse'
import { Session } from './Session'
import { TurnMetric } from './TurnMetric'

interface PanelProps {
  messages: Record<Issue | 'connecting' | 'identifier', string>
  onDispose: () => void
}

export function Panel({ messages, onDispose }: PanelProps) {
  const feed = usePulse(onDispose)
  return <PanelView key={feed.data?.session} messages={messages} feed={feed}/>
}

function PanelView({ messages, feed }: { messages: PanelProps['messages'], feed: ReturnType<typeof usePulse> }) {
  const { data, issue, paused, retrying, pause } = feed
  const [selected, select] = useState('')
  const turn = data?.turns.find(t => t.id === selected) ?? data?.turns.at(-1)
  const pauseText = paused ? 'Resume updates' : 'Pause updates'
  return <main>
    <header className="line">
      <Activity className="mark" size={19} strokeWidth={2.25}/>
      <h1>Pulse</h1>
      <span className="subtitle">Timeline</span>
      {data && <button className="pause" aria-label={pauseText} title={pauseText} onClick={() => pause(!paused)}>
        {paused ? <Play size={15}/> : <Pause size={15}/>}
      </button>}
      {data && turn && <TurnMetric turn={turn} updatedAt={data.updatedAt}/>}
    </header>
    {issue && <div role="status" className={'notice' + (data ? '' : ' empty')}>
      <CircleAlert size={17}/><span>{messages[issue]}{retrying && !paused && !data && ' Retrying automatically.'}</span>
    </div>}
    {data ? <>
      <Session data={data} turn={turn} select={select}/>
      <footer className="line">
        <div className="line">
          <span className={'phase ' + (paused || issue ? 'idle' : 'live')}><b/>
            {paused ? 'Updates paused' : issue ? 'Retrying…' : data.more ? 'Replaying history…' : 'Connected'}
          </span>
          <time title="Last updated">{clock.format(data.updatedAt)}</time>
        </div>
        {data.skipped > 0 && <span className="waiting">{data.skipped} {data.skipped === 1 ? 'entry' : 'entries'} skipped</span>}
        <div className="line identity">
          <span className="alias" title={messages.identifier}>#{data.session.slice(0, 8)}</span>
          <span className="version" title="Panel version">v{version}</span>
        </div>
      </footer>
    </> : !issue && <div className="empty" role="status"><Activity size={20}/>{messages.connecting}</div>}
  </main>
}
