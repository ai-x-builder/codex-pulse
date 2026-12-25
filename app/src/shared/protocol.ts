import { z } from 'zod/v4'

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

// Shared wire format. The only IDs in view data are local aliases.
const status = z.enum(['running', 'completed', 'failed', 'interrupted', 'waiting', 'unknown'])
const timestamp = z.int().min(0).max(8640000000000000)
const count = z.int().nonnegative()
// Cached input and reasoning output are included in their respective totals.
export const tokenUsageSchema = z.object({
  total: count, input: count, output: count, cached: count.optional(), reasoning: count.optional(),
}).refine(u => u.total === u.input + u.output &&
  (u.cached == null || u.cached <= u.input) && (u.reasoning == null || u.reasoning <= u.output))
export type TokenUsage = z.infer<typeof tokenUsageSchema>

const turn = z.object({
  id: z.string(), number: z.int(), status, startedAt: timestamp.optional(),
  endedAt: timestamp.optional(), durationMs: z.number().optional(),
  usage: tokenUsageSchema.optional(),
})
const event = z.object({
  id: z.string(), turnId: z.string(), at: timestamp, title: z.string(), status,
  kind: z.enum(['turn', 'tool', 'skill', 'plugin', 'agent', 'system']),
  phase: z.enum(eventPhases).optional(),
  evidence: z.string().optional(), durationMs: z.number().nonnegative().optional(),
  action: z.enum(actions).optional(), wrapper: z.literal(true).optional(),
  observation: z.literal(true).optional(), // Counted at the parent operation.
  family: z.enum(['shell', 'mcp']).optional(),
  // Turn-local alias for a server and method, independent of plugin attribution.
  mcpMethodId: z.string().regex(/^m[1-9]\d*$/).optional(),
  parentId: z.string().regex(/^e\d+$/).optional(), agentId: z.string().regex(/^a\d+$/).optional(),
  skillName: z.string().regex(/^[a-zA-Z][a-zA-Z0-9._:-]{0,47}$/).optional(),
  pluginName: z.string().regex(/^[a-zA-Z][a-zA-Z0-9._-]{0,47}$/).optional(),
  plan: z.object({ completed: z.int().nonnegative(), total: z.int().positive() })
    .refine(plan => plan.completed <= plan.total).optional(),
}).refine(e => {
  if (e.mcpMethodId && (e.kind !== 'tool' || e.family !== 'mcp' || !e.parentId)) return false
  if (e.phase === 'mcpRequested') return e.observation && e.parentId && e.kind === 'tool' &&
    e.family === 'mcp' && e.status === 'unknown' && !e.wrapper && !e.action
  return !e.observation || (e.kind === 'skill' && !!e.parentId &&
    (e.phase === 'skillReadRequested' || e.phase === 'skillReadConfirmed'))
})
  .refine(e => e.kind === 'plugin' ? e.phase === 'pluginSelected' && !!e.pluginName : e.phase !== 'pluginSelected')
export type Status = z.infer<typeof status>
export type Turn = z.infer<typeof turn>
export type PulseEvent = z.infer<typeof event>
export type Kind = PulseEvent['kind']

// Strip unknown fields at the adapter boundary, including inside rows and plans.
// The panel validates the same delta again as part of the host response.
export const timelineDeltaSchema = z.object({
  reset: z.boolean(), // Discard previous rows before merging by ID.
  more: z.boolean(), // Immediately fetch the next batch.
  turns: z.array(turn),
  events: z.array(event),
  skipped: z.int().nonnegative(), // Cumulative malformed / oversized record count.
})
export type TimelineDelta = z.infer<typeof timelineDeltaSchema>

const problem = z.enum([
  'missing_context', 'conflicting_context', 'invalid_context', 'wrong_session',
  'expired_cursor', 'not_found', 'pending', 'ambiguous', 'unsafe_path', 'invalid_header',
  'invalid_data', 'permission', 'unavailable',
])
export type Problem = z.infer<typeof problem>

export function isRetryable(error: Problem) {
  return ['expired_cursor', 'pending', 'not_found', 'unavailable'].includes(error)
}

export const cursorSchema = z.string().regex(/^[a-zA-Z0-9_-]{32}$/)
export const pulseResultSchema = z.discriminatedUnion('ok', [
  timelineDeltaSchema.extend({
    ok: z.literal(true),
    session: z.string().regex(/^[a-z0-9]{1,16}$/i), // Opaque short alias.
    cursor: cursorSchema,
    updatedAt: timestamp,
  }),
  z.object({ ok: z.literal(false), retryable: z.boolean(), error: problem }),
])
export type PulseResult = z.infer<typeof pulseResultSchema>
