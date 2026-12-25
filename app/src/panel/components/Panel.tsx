import { Activity, CircleAlert, Pause, Play } from 'lucide-react'
import { version } from '../../../package.json'
import type { Issue } from '../feed'
import { clock } from '../format'
import { usePulse } from '../hooks/usePulse'
import { Session } from './Session'

const problems: Record<Issue, string> = {
  missing_context: 'Codex did not provide a thread ID. Open Pulse in a local conversation.',
  conflicting_context: 'Codex provided conflicting thread IDs. Reopen Pulse in this thread.',
  invalid_context: 'Pulse could not verify the thread ID. Check that this conversation is local.',
  wrong_session: 'The active thread changed. Reopen Pulse in the thread you want to follow.',
  expired_cursor: 'The session expired. Pulse will reload the timeline.',
  not_found: 'No local log found yet. Check that this conversation is running on this Mac.',
  pending: 'Waiting for Codex to write the first log entry.',
  ambiguous: 'Multiple logs match this thread. Pulse stopped reading to avoid mixing them.',
  unsafe_path: 'Pulse cannot safely open this file. Check the local log directory for links.',
  invalid_header: 'Pulse could not verify that this log belongs to the current thread.',
  permission: 'Access to the local log was denied. Check file permissions and reopen Pulse.',
  unavailable: 'The local log is temporarily unavailable.',
  disconnected: 'Pulse lost its connection to Codex.',
  no_result: 'No timeline received. Reopen Pulse in this thread.',
  unsupported: 'Unexpected response from Codex. Check your plugin and desktop app versions.',
}

export function Panel({ onDispose }: { onDispose: () => void }) {
  const { data, issue, paused, retrying, pause } = usePulse(onDispose)
  const pauseText = paused ? 'Resume updates' : 'Pause updates'
  return <main>
    <header className="line">
      <Activity className="mark" size={19} strokeWidth={2.25}/>
      <h1>Pulse</h1>
      <span className="subtitle">Timeline</span>
      {data && <button aria-label={pauseText} title={pauseText} onClick={() => pause(!paused)}>
        {paused ? <Play size={15}/> : <Pause size={15}/>}
      </button>}
    </header>
    {issue && <div role="status" className={'notice' + (data ? '' : ' empty')}>
      <CircleAlert size={17}/><span>{problems[issue]}{retrying && !paused && !data && ' Retrying automatically.'}</span>
    </div>}
    {data ? <>
      <Session key={data.session} data={data}/>
      <footer className="line">
        <div className="line">
          <span className={'phase ' + (paused || issue ? 'idle' : 'live')}><b/>
            {paused ? 'Updates paused' : issue ? 'Retrying…' : data.more ? 'Replaying history…' : 'Connected'}
          </span>
          <time title="Last updated">{clock.format(data.updatedAt)}</time>
        </div>
        {data.skipped > 0 && <span className="waiting">{data.skipped} {data.skipped === 1 ? 'entry' : 'entries'} skipped</span>}
        <div className="line identity">
          <span className="alias" title="Thread identifier">#{data.session.slice(0, 8)}</span>
          <span className="version" title="Panel version">v{version}</span>
        </div>
      </footer>
    </> : !issue && <div className="empty" role="status"><Activity size={20}/>Connecting to this thread…</div>}
  </main>
}
