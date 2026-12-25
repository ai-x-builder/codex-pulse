import { readFile } from 'node:fs/promises'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server'
import { z } from 'zod'
import { cursorSchema } from '../shared/protocol.js'
import { Pulse } from './session.js'
import type { ActivitySource } from './source.js'

interface PanelRegistration {
  uri: string
  description: string
  extensions: Record<string, unknown>
}

const ui = { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } }
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }

export function registerPulse(server: McpServer, source: ActivitySource, panel: PanelRegistration) {
  const pulse = new Pulse(source)
  const { uri } = panel

  registerAppTool(server, 'open_pulse', {
    title: 'Pulse',
    description: panel.description,
    annotations,
    inputSchema: z.strictObject({}),
    _meta: {
      ...panel.extensions,
      ui: { resourceUri: uri, visibility: ['app'] },
    }
  }, async (_, extra) => ({
    content: [],
    _meta: { pulse: await pulse.query(extra._meta) }
  }))

  registerAppTool(server, 'get_pulse_updates', {
    title: 'Pulse updates',
    description: 'Read changes since the previous Pulse snapshot for this thread.',
    annotations,
    inputSchema: z.strictObject({ cursor: cursorSchema }),
    _meta: { ui: { visibility: ['app'] } }
  }, async ({ cursor }, extra) => ({
    content: [],
    _meta: { pulse: await pulse.query(extra._meta, cursor) }
  }))

  registerAppResource(server, 'Timeline', uri, { _meta: { ui } }, async () => ({
    contents: [{
      uri, mimeType: RESOURCE_MIME_TYPE, _meta: { ui },
      text: await readFile(new URL('./index.html', import.meta.url), 'utf8')
    }]
  }))
}
