// CI runs the CLI checks before npm ci. The full suite also mounts the
// installed plugin in Chromium with a nonstandard CODEX_HOME.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pluginRoot, repoRoot } from '../../scripts/paths.mjs'
import { verifyDistribution } from '../../scripts/verify.mjs'

await verifyDistribution(repoRoot)
const manifest = JSON.parse(await readFile(join(pluginRoot, 'plugin.json'), 'utf8'))
const listing = manifest.extensions['com.openai'].interface
assert.equal(listing.displayName, 'Codex Pulse')
for (const text of [manifest.description, listing.shortDescription]) {
  assert.match(text, /\bCodex\b/)
  assert.doesNotMatch(text, /\p{Script=Han}/u)
}
assert.ok((await readFile(join(repoRoot, 'LICENSE'))).equals(await readFile(join(pluginRoot, 'LICENSE'))))

for (const mode of process.argv.includes('--with-panel') ? ['0', '1'] : ['0']) {
  execFileSync(process.execPath, [join(import.meta.dirname, 'app-server.mjs'), '--marketplace'], {
    env: { ...process.env, PULSE_CUSTOM_HOME: mode, PULSE_UI_TEST: mode },
    timeout: 90_000, stdio: 'inherit',
  })
}
