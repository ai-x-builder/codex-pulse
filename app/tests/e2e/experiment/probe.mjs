// Passive stdio tap, used only by the isolated direct-server experiment.
// Forward the original bytes. Record neither raw thread IDs nor request bodies.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [, , target, trace] = process.argv
const mcp = spawn(process.execPath, [target], { stdio: ['pipe', 'inherit', 'inherit'] })
createInterface({ input: process.stdin }).on('line', (line) => {
  const { method, params } = JSON.parse(line)
  if (method !== 'tools/call') return
  const id = params._meta?.threadId
  appendFileSync(trace, JSON.stringify({
    tool: params.name,
    fields: Object.keys(params.arguments ?? {}),
    threadIdHash: typeof id === 'string' ? createHash('sha256').update(id).digest('hex') : null,
    envThreadId: process.env.CODEX_THREAD_ID !== undefined,
  }) + '\n')
})
process.stdin.pipe(mcp.stdin)
mcp.on('exit', (code) => process.exit(code ?? 1))
