import { homedir } from 'node:os'
import { join } from 'node:path'
import { OpenAIUiToolMetadataSchema } from '@openai/mcp-extensions'
import { SourceError, type ActivitySource } from '../../source.js'
import { Rollout } from './rollout.js'

export const codexPanel = {
  uri: 'ui://codex-pulse/timeline.html',
  description: 'Open the read-only timeline for this Codex thread.',
  extensions: {
    'openai/ui': OpenAIUiToolMetadataSchema.parse({ entrypoints: [{ type: 'thread' }] }),
  },
}

// Portable mcp.json does not allow env_vars. On local Codex installs the
// verified plugin cache is under the host's (possibly custom) CODEX_HOME.
function codexHome() {
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME
  const root = join(import.meta.dirname, '..')
  if (root === process.env.PLUGIN_ROOT &&
      /\/plugins\/cache\/pulse\/pulse\/[^/]+$/.test(root)) {
    return join(root, '../../../../..')
  }
  return join(homedir(), '.codex')
}

function threadId(meta?: Record<string, unknown>): string {
  const a = meta?.threadId
  const b = meta?.thread_id
  if (a === undefined && b === undefined) throw new SourceError('missing_context')
  if (a !== undefined && b !== undefined && a !== b) throw new SourceError('conflicting_context')
  const id = a === undefined ? b : a
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new SourceError('invalid_context')
  }
  return id.toLowerCase()
}

export function codexSource(home = codexHome()): ActivitySource {
  return {
    bind(meta) {
      const key = threadId(meta)
      return { key, open: () => new Rollout(home, key) }
    },
  }
}
