// Shared wire format. The only IDs in view data are local aliases.
export type Status = 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting' | 'unknown'
export type Kind = 'turn' | 'tool' | 'skill' | 'plugin' | 'agent' | 'system'
// These labels are the only operation names inferred from command arguments.
export const actions = [
  'List files', 'Show working directory', 'Read file', 'Search code', 'Find files',
  'Inspect changes', 'Check Git status', 'Read commit history', 'Stage changes', 'Commit changes',
  'Install dependencies', 'Build project', 'Run tests', 'Run unit tests', 'Run integration tests',
  'Run end-to-end tests', 'Run type check', 'Run lint', 'Run checks', 'Create package',
  'Edit files', 'Run script', 'Wait for script', 'Check process', 'Send process input',
  'Inspect workspace', 'Read files', 'Run Node.js script', 'Run Python script', 'Run shell script',
  'Computer use', 'Request user input', 'Send progress update', 'Wait', 'Inspect image', 'List skills',
  'Apply patch', 'Check time', 'Search the web', 'Read web pages',
  'Build UI', 'Build server', 'Test App Server', 'Test panel bridge', 'Test marketplace', 'Test lifecycle',
  'Check types and run tests', 'Check types and build', 'Build and run tests', 'Build and run checks',
  'Verify and package', 'Install dependencies and build', 'Install dependencies and verify',
  'Check dependencies', 'Update dependencies', 'Remove dependencies', 'Run npm script',
] as const
export type Action = typeof actions[number]
// The panel uses these markers to distinguish a read from a completed skill,
// and a start record from a completed turn, independently of the display text.
export const eventPhases = [
  'turnStart', 'pluginSelected', 'skillSelected', 'skillReadRequested', 'skillReadConfirmed', 'skillScript', 'mcpRequested',
] as const
export interface PulseEvent {
  id: string
  turnId: string
  at: number // Unix ms
  kind: Kind
  status: Status
  title: string
  phase?: typeof eventPhases[number]
  durationMs?: number
  evidence?: string
  action?: Action
  family?: 'shell' | 'mcp'
  mcpMethodId?: string // Turn-local alias for a linked server and method, independent of plugin attribution.
  wrapper?: true
  agentId?: string
  skillName?: string
  pluginName?: string
  observation?: true // A skill read or MCP request counted only at the parent operation.
  plan?: { completed: number, total: number }
  parentId?: string
}
export interface Turn {
  id: string
  number: number
  status: Status
  startedAt?: number
  endedAt?: number
  durationMs?: number
}
export type Problem = 'missing_context' | 'conflicting_context' | 'invalid_context' | 'wrong_session'
  | 'expired_cursor' | 'not_found' | 'pending' | 'ambiguous' | 'unsafe_path'
  | 'invalid_header' | 'permission' | 'unavailable'
export type PulseResult = {
  ok: true
  session: string // opaque short alias
  cursor: string
  reset: boolean // discard previous rows before merging by id
  more: boolean // immediately fetch next batch
  turns: Turn[]
  events: PulseEvent[]
  updatedAt: number
  skipped: number // cumulative malformed / oversized record count
} | {
  ok: false
  error: Problem
  retryable: boolean
}
