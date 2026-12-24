import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server'
import { OpenAIUiToolMetadataSchema } from '@openai/mcp-extensions'
import { z } from 'zod'
import icon from '../../../plugins/codex-pulse/assets/pulse.svg'
import { Pulse } from './session.js'

declare const PULSE_VERSION: string
const uri = 'ui://codex-pulse/timeline.html'
const ui = { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } }
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
// Portable mcp.json does not allow env_vars. On local Codex installs the
// verified plugin cache is under the host's (possibly custom) CODEX_HOME.
function codexHome() {
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME
  const root = join(import.meta.dirname, '..')
  if (root === process.env.PLUGIN_ROOT &&
      /\/plugins\/cache\/pulse-local\/codex-pulse\/[^/]+$/.test(root)) {
    return join(root, '../../../../..')
  }
  return join(homedir(), '.codex')
}

const source = new Pulse(codexHome())
const server = new McpServer({
  name: 'codex-pulse', title: 'Pulse', version: PULSE_VERSION,
  icons: [{ src: icon, mimeType: 'image/svg+xml', sizes: ['any'] }]
})

registerAppTool(server, 'open_pulse', {
  title: 'Pulse',
  description: 'Open the read-only timeline for this Codex thread.',
  annotations,
  inputSchema: z.strictObject({}),
  _meta: {
    ui: { resourceUri: uri, visibility: ['app'] },
    'openai/ui': OpenAIUiToolMetadataSchema.parse({ entrypoints: [{ type: 'thread' }] })
  }
}, async (_, extra) => ({
  content: [],
  _meta: { pulse: await source.query(extra._meta) }
}))

registerAppTool(server, 'get_pulse_updates', {
  title: 'Pulse updates',
  description: 'Read changes since the previous Pulse snapshot for this thread.',
  annotations,
  inputSchema: z.strictObject({ cursor: z.string().regex(/^[a-zA-Z0-9_-]{32}$/) }),
  _meta: { ui: { visibility: ['app'] } }
}, async ({ cursor }, extra) => ({
  content: [],
  _meta: { pulse: await source.query(extra._meta, cursor) }
}))

registerAppResource(server, 'Timeline', uri, { _meta: { ui } }, async () => ({
  contents: [{
    uri, mimeType: RESOURCE_MIME_TYPE, _meta: { ui },
    text: await readFile(new URL('./index.html', import.meta.url), 'utf8')
  }]
}))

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
