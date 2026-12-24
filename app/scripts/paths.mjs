import { dirname, join } from 'node:path'

// Keep installation paths independent of the caller's working directory.
export const appRoot = dirname(import.meta.dirname)
export const repoRoot = dirname(appRoot)
export const pluginDir = 'plugins/codex-pulse'
export const pluginRoot = join(repoRoot, pluginDir)
