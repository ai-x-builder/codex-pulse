import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import pkg from '../../../package.json' with { type: 'json' }
import { pluginDir, pluginRoot, repoRoot } from '../../../scripts/paths.mjs'
import { catalog, pluginFiles } from '../../../scripts/verify.mjs'

const slug = 'ai-x-builder/codex-pulse'
const url = 'https://github.com/' + slug + '.git'
const market = 'pulse'
export const pluginId = pkg.name + '@' + market

// Exercise the documented GitHub shorthand against the current build, even
// before it is pushed. Only the disposable CLI environment can see this Git
// configuration. Disallow all network transports, including on a URL mismatch.
export function installMarketplace(codex, env, cwd) {
  const source = join(env.HOME, 'marketplace fixture')
  const gitEnv = { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' }
  const run = (cmd, directory, args) => execFileSync(cmd, args, {
    cwd: directory, env: gitEnv, timeout: 20_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  const git = (...args) => run('git', source, args)
  const plugin = (...args) => JSON.parse(run(codex, cwd, ['plugin', ...args, '--json']))
  mkdirSync(source)
  writeFileSync(join(env.HOME, '.gitconfig'), `[url "${pathToFileURL(source).href}"]
    insteadOf = ${url}
[protocol]
    allow = never
[protocol "file"]
    allow = always
`)
  git('init', '--quiet', '--initial-branch=main')
  cpSync(join(repoRoot, catalog), join(source, catalog))
  cpSync(pluginRoot, join(source, pluginDir), { recursive: true })
  const manifest = join(source, pluginDir, 'plugin.json')
  const current = readFileSync(manifest, 'utf8')
  function revision(contents) {
    writeFileSync(manifest, contents)
    git('add', '--', catalog, pluginDir)
    git('-c', 'user.name=Pulse Test', '-c', 'user.email=pulse@example.invalid', 'commit', '-qm', 'Marketplace fixture')
  }

  // Use an earlier manifest to prove upgrade fetches the next Git revision.
  const previousVersion = '0.1.0'
  revision(JSON.stringify({ ...JSON.parse(current), version: previousVersion }))
  const registered = plugin('marketplace', 'add', slug)
  assert.equal(registered.marketplaceName, market)
  const entry = plugin('marketplace', 'list').marketplaces.find(m => m.name === market)
  assert.equal(entry.marketplaceSource.sourceType, 'git')
  assert.equal(entry.marketplaceSource.source, url)
  assert.equal(plugin('add', pluginId).version, previousVersion)

  revision(current)
  const update = plugin('marketplace', 'upgrade', market)
  assert.deepEqual(update.errors, [])
  const installed = plugin('add', pluginId)
  assert.equal(installed.version, pkg.version)
  assert.equal(installed.installedPath, join(env.CODEX_HOME, 'plugins/cache', market, pkg.name, pkg.version))
  const plugins = plugin('list', '--marketplace', market).installed
  assert.ok(plugins.some(p => p.pluginId === pluginId && p.enabled && p.version === pkg.version))
  for (const file of pluginFiles) {
    assert.ok(readFileSync(join(installed.installedPath, file)).equals(readFileSync(join(pluginRoot, file))), file)
  }
  console.log('✓ GitHub shorthand, install, upgrade and byte comparison of all ' + pluginFiles.length + ' plugin files')
  return () => {
    plugin('remove', pluginId)
    plugin('marketplace', 'remove', market)
    assert.ok(!existsSync(installed.installedPath))
    assert.ok(!plugin('marketplace', 'list').marketplaces.some(m => m.name === market))
    console.log('✓ uninstalled plugin and removed test marketplace')
  }
}
