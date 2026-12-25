import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import icon from '../../../plugins/codex-pulse/assets/pulse.svg'
import { codexPanel, codexSource } from './adapters/codex/index.js'
import { registerPulse } from './mcp.js'

declare const PULSE_VERSION: string

const server = new McpServer({
  name: 'pulse', title: 'Pulse', version: PULSE_VERSION,
  icons: [{ src: icon, mimeType: 'image/svg+xml', sizes: ['any'] }]
})

registerPulse(server, codexSource(), codexPanel)

// Never echo caller-provided unknown keys, URIs or paths in SDK validation errors.
class PrivateTransport extends StdioServerTransport {
  override send(message: JSONRPCMessage) {
    if ('error' in message) {
      return super.send({ ...message, error: { code: message.error.code, message: 'Pulse request failed' } })
    }
    if ('result' in message && message.result.isError) {
      return super.send({ ...message, result: { isError: true, content: [] } })
    }
    return super.send(message)
  }
}

await server.connect(new PrivateTransport())
