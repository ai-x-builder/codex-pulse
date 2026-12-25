import { tokenUsageSchema, type TokenUsage } from '../../../../shared/protocol.js'
import { fields, type Fields } from './evidence.js'

function snapshot(value: unknown) {
  const p = fields(value)
  return tokenUsageSchema.safeParse({
    total: p.total_tokens, input: p.input_tokens, output: p.output_tokens,
    ...(p.cached_input_tokens != null && { cached: p.cached_input_tokens }),
    ...(p.reasoning_output_tokens != null && { reasoning: p.reasoning_output_tokens }),
  }).data
}

function difference(a: TokenUsage, b: TokenUsage) {
  return tokenUsageSchema.safeParse({
    total: a.total - b.total, input: a.input - b.input, output: a.output - b.output,
    ...(a.cached != null && b.cached != null && { cached: a.cached - b.cached }),
    ...(a.reasoning != null && b.reasoning != null && { reasoning: a.reasoning - b.reasoning }),
  }).data
}

// A reader starts at the beginning of one log. Inheritance or a gap in
// the records invalidates the zero baseline, as does a counter rollback.
export class TokenCounts {
  private latest?: TokenUsage = { total: 0, input: 0, output: 0, cached: 0, reasoning: 0 }
  private baseline?: TokenUsage
  private needsConfirmation = false

  begin(continuous: boolean) {
    // After a turn without a fresh count, require the next request to
    // confirm that the previous baseline still applies.
    this.needsConfirmation = !this.latest
    this.baseline = continuous ? this.latest ?? this.baseline : undefined
    this.latest = undefined
  }

  observe(info: Fields, inTurn: boolean) {
    const current = snapshot(info.total_token_usage)
    const previous = this.latest ?? this.baseline
    // A late record from another turn can advance the thread counters.
    // Keep that baseline for the next turn, but don't attribute the increase.
    if (!inTurn) {
      if (current && (!previous || current.total > previous.total)) {
        this.baseline = undefined
        this.latest = current
      }
    } else if (!current) {
      this.begin(false)
    } else {
      const delta = previous && difference(current, previous)
      if (previous && !delta) {
        this.begin(false)
        return
      }
      if (delta?.total && this.baseline && (this.needsConfirmation || info.last_token_usage != null)) {
        const last = snapshot(info.last_token_usage)
        if (last?.input !== delta.input || last.output !== delta.output) this.baseline = undefined
      }
      if (previous?.total !== current.total) {
        this.latest = current
        this.needsConfirmation = false
      }
    }
    if (this.latest && this.baseline) return difference(this.latest, this.baseline)
  }
}
