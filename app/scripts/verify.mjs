// Also used before npm ci. This check only needs Node's built-in modules.
import assert from 'node:assert/strict'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { pluginDir, repoRoot } from './paths.mjs'

export const catalog = '.agents/plugins/marketplace.json'
// The repository check and CLI installation test use the same file list.
export const pluginFiles = [
  'LICENSE', 'assets/pulse.svg', 'dist/index.html', 'dist/licenses/panel.md',
  'dist/licenses/server.txt', 'dist/server.mjs', 'mcp.json', 'plugin.json',
]

export async function verifyDistribution(root) {
  const dir = join(root, pluginDir)
  const json = async path => JSON.parse(await readFile(path, 'utf8'))
  const market = await json(join(root, catalog))
  assert.equal(market.name, 'pulse')
  assert.equal(market.interface.displayName, 'Pulse')
  assert.equal(market.plugins.length, 1)
  const [entry] = market.plugins
  assert.equal(entry.name, 'pulse')
  assert.deepEqual(entry.source, { source: 'local', path: './' + pluginDir })

  // The plugins CLI discovers local plugins by string path before reading the Codex catalog.
  const discovery = await json(join(root, '.plugin/marketplace.json'))
  assert.equal(discovery.name, market.name)
  assert.deepEqual(discovery.plugins, [{ name: entry.name, source: entry.source.path }])

  const plugin = await json(join(dir, 'plugin.json'))
  assert.equal(entry.name, plugin.name)
  assert.equal(plugin.name, pkg.name)
  assert.equal(plugin.version, pkg.version)
  const mcp = await json(join(dir, 'mcp.json'))
  assert.deepEqual(mcp.mcpServers.pulse, {
    type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/dist/server.mjs'],
  })

  // The installed folder is exactly the distributable plugin. No developer
  // files, symlinks, node_modules, old entrypoints or external JS assets.
  const files = []
  for (const path of await readdir(dir, { recursive: true })) {
    if (path.endsWith('.DS_Store')) continue
    const item = await lstat(join(dir, path))
    if (item.isDirectory()) continue
    assert.ok(item.isFile() && item.size, 'Expected a nonempty regular file: ' + path)
    files.push(path)
  }
  assert.deepEqual(files.sort(), pluginFiles)
  for (const file of ['dist/index.html', 'dist/server.mjs', 'mcp.json', 'plugin.json']) {
    const body = await readFile(join(dir, file), 'utf8')
    assert.ok(!body.includes(repoRoot), 'Developer path in ' + file)
    if (file.endsWith('.html')) {
      assert.match(body, /<script\b/)
      assert.doesNotMatch(body, /<script[^>]+\bsrc=|<link[^>]+stylesheet/i)
    }
  }
}
