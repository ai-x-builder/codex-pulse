// Only scripted loopback Responses API completions, then one held stream per turn.
import { createServer } from 'node:http'
import { once } from 'node:events'

const defaultScript = [
  { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'pwd', login: false }) },
]

export async function startModel(script = defaultScript) {
  const held = []
  let requests = 0
  let leaked = false
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.method !== 'POST') return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    leaked ||= /open_pulse|get_pulse_updates/.test(body)

    const sequence = ++requests
    const id = 'resp_' + sequence
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    function send(type, data) {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    }
    send('response.created', { response: { id, status: 'in_progress' } })
    function complete(item) {
      const empty = item.type === 'message' ? { content: [] } :
        item.type === 'custom_tool_call' ? { input: '' } : { arguments: '' }
      send('response.output_item.added', { output_index: 0, item: { ...item, ...empty, status: 'in_progress' } })
      send('response.output_item.done', { output_index: 0, item })
      send('response.completed', { response: { id, status: 'completed', output: [item] } })
      res.end()
    }
    function tool(item) {
      complete({ status: 'completed', id: 'fc_' + sequence, call_id: 'call_' + sequence, ...item })
    }
    const item = script[sequence - 1]
    if (item) {
      tool(item)
    } else {
      held.push({
        child: Boolean(req.headers['x-codex-parent-thread-id']),
        tool,
        complete: () => complete({
          type: 'message', status: 'completed', role: 'assistant', id: 'msg_' + id,
          content: [{ type: 'output_text', text: 'synthetic-private-answer', annotations: [] }],
        }),
        fail() {
          const error = { type: 'invalid_request_error', code: 'invalid_prompt', message: 'synthetic-private-error' }
          send('response.failed', { response: { id, status: 'failed', error } })
          res.end()
        },
      })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    held,
    get requests() { return requests },
    get leaked() { return leaked },
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
