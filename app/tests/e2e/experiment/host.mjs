import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import pkg from '../../../package.json' with { type: 'json' }
import { pluginRoot } from '../../../scripts/paths.mjs'
import { startModel } from './model.mjs'
import { installMarketplace, pluginId } from './marketplace.mjs'

const codex = process.env.CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH ||
  ['/Applications/ChatGPT.app', '/Applications/Codex.app']
    .map(app => app + '/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex')
    .find(existsSync) || 'codex'
const bundle = resolve(process.env.PULSE_SERVER || join(pluginRoot, 'dist/server.mjs'))
const probe = join(import.meta.dirname, 'probe.mjs')

function appServer(env, cwd) {
  const child = spawn(codex, ['app-server', '--stdio'], {
    env, cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const pending = new Map()
  const closed = once(child, 'close').catch(() => {}).then(() => {
    for (const respond of pending.values()) respond({ error: { code: 'app-server exited' } })
  })
  child.stdin.on('error', () => {}) // A failed spawn or closed pipe is reported by close().
  let id = 0
  const write = data => child.stdin.write(JSON.stringify(data) + '\n')
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line)
    pending.get(msg.id)?.(msg)
  })
  async function call(method, params) {
    if (!child.stdin.writable) throw new Error('Codex app-server unavailable')
    const request = ++id
    let timeout
    try {
      const msg = await new Promise((resolve, reject) => {
        pending.set(request, resolve)
        timeout = setTimeout(() => reject(new Error(`${method} timed out`)), 15_000)
        write({ id: request, method, params })
      })
      if (msg.error) throw new Error(`${method} failed (RPC ${msg.error.code})`)
      return msg.result
    } finally {
      clearTimeout(timeout)
      pending.delete(request)
    }
  }
  async function close() {
    child.stdin.end()
    const kill = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }, 2500)
    await closed
    clearTimeout(kill)
  }
  return { write, call, close }
}

export async function waitFor(description, check) {
  const deadline = Date.now() + 12_000
  do {
    if (await check()) return
    await delay(60)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + description)
}

export async function runExperiment(test, { script, features = [], marketplace = false } = {}) {
  if (!marketplace) assert.ok(existsSync(bundle), 'Missing server bundle. Run npm run build first.')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pulse-host-')))
  const home = join(root, process.env.PULSE_CUSTOM_HOME === '1' ? 'custom-codex' : '.codex')
  const cwd = join(root, 'workspace')
  // Codex won't create its command helpers when CODEX_HOME is inside TMPDIR.
  const tmp = join(root, 'tmp')
  const trace = join(root, 'bindings.jsonl')
  // No credentials, ambient thread IDs, API overrides or user config in the child.
  const env = { HOME: root, CODEX_HOME: home, PATH: process.env.PATH, SHELL: '/bin/sh', TMPDIR: tmp }
  let model
  let host
  // The host has its own process group. Reap it even if a test is cancelled.
  let cleaning
  function cleanup() {
    return cleaning ??= (async () => {
      model?.close()
      await host?.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    })()
  }
  async function stop(signal) {
    await cleanup()
    process.exit(signal === 'SIGINT' ? 130 : 143)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    mkdirSync(home)
    mkdirSync(cwd)
    mkdirSync(tmp)
    model = await startModel(script)
    writeFileSync(join(home, 'config.toml'), `
model = "gpt-5.4"
model_provider = "fixture"
[features]
${features.map(key => key + ' = true').join('\n')}
[model_providers.fixture]
name = "fixture"
base_url = "${model.url}"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
` + (marketplace ? '' : `
[mcp_servers.pulse]
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify([probe, bundle, trace])}
env_vars = ["CODEX_HOME"]
`))
    const uninstall = marketplace ? installMarketplace(codex, env, cwd) : undefined
    host = appServer(env, cwd)
    const { call } = host
    const init = await call('initialize', {
      clientInfo: { name: 'pulse_integration', version: pkg.version },
      capabilities: { experimentalApi: true },
    })
    assert.ok(realpathSync(init.codexHome) === home, 'Expected a disposable Codex home')
    host.write({ method: 'initialized', params: {} })
    console.log('App Server', init.userAgent.split(' ')[0], marketplace ? '(installed plugin)' : '(stdio probe)')

    await test({ call, model, cwd, home, marketplace, pluginId, trace, root })
    await host.close()
    host = undefined
    uninstall?.()
  } finally {
    await cleanup()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
