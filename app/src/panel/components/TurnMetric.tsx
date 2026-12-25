import { useEffect, useState } from 'react'
import { ArrowRightLeft, CornerDownRight } from 'lucide-react'
import type { TokenUsage, Turn } from '../../shared/protocol'
import { compactCount, turnDuration } from '../format'

const number = new Intl.NumberFormat('en')

function TokenDetails({ usage, turn }: { usage: TokenUsage, turn: number }) {
  return <div className="token-details" role="tooltip" id="token-details">
    <div className="line"><b>Turn {turn} · Token usage</b><span>Main thread only</span></div>
    <strong>{number.format(usage.total)}</strong>
    {usage.total > 0 && <div className="token-mix" aria-hidden="true">
      <i className="input" style={{ flex: usage.input }}/>
      <i className="output" style={{ flex: usage.output }}/>
    </div>}
    <div className="line"><i className="input"/>Input<b>{number.format(usage.input)}</b></div>
    {usage.cached != null && <div className="line subset">
      <CornerDownRight size={12}/>Cached<span>{number.format(usage.cached)}</span>
    </div>}
    <div className="line"><i className="output"/>Output<b>{number.format(usage.output)}</b></div>
    {usage.reasoning != null && <div className="line subset">
      <CornerDownRight size={12}/>Reasoning<span>{number.format(usage.reasoning)}</span>
    </div>}
  </div>
}

export function TurnMetric({ turn, updatedAt }: { turn: Turn, updatedAt: number }) {
  const [preferUsage, setPreferUsage] = useState(false)
  const [inspect, setInspect] = useState(false)
  const [open, setOpen] = useState(false)
  const timer = turnDuration(turn, updatedAt)
  const { usage } = turn
  const showUsage = usage && (preferUsage || !timer)
  const preview = inspect && showUsage
  useEffect(() => {
    if (!preview) return
    const timeout = window.setTimeout(() => setOpen(true), 350)
    function dismiss(event: KeyboardEvent) {
      if (event.key === 'Escape') setInspect(false)
    }
    document.addEventListener('keydown', dismiss)
    return () => {
      clearTimeout(timeout)
      document.removeEventListener('keydown', dismiss)
      setOpen(false)
    }
  }, [preview, turn.id])

  if (!timer && !usage) return null
  const time = timer && <time aria-label="Turn duration">{timer}</time>
  const label = showUsage ? 'Show turn duration' : 'Show token usage'
  const value = showUsage && <span>{compactCount(usage.total)}</span>
  const description = showUsage ? 'Token usage ' + number.format(usage.total) : timer
  return <div className="turn-metric" onMouseEnter={() => setInspect(true)} onMouseLeave={() => setInspect(false)}
    onFocus={() => setInspect(true)} onBlur={() => setInspect(false)}>
    {usage && timer
      ? <button aria-label={label} title={showUsage ? undefined : label}
          aria-description={description} aria-describedby={open && preview ? 'token-details' : undefined}
          onClick={() => setPreferUsage(prev => !prev)}>
          {value || time}<ArrowRightLeft size={13}/>
        </button>
      : time || <span tabIndex={0} aria-label={description} aria-describedby={open ? 'token-details' : undefined}>{value}</span>}
    {open && preview && <TokenDetails usage={usage} turn={turn.number}/>}
  </div>
}
