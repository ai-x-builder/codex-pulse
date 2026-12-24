import { build as bundle } from 'esbuild'
import { build as buildPanel } from 'vite'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import assert from 'node:assert/strict'
import pkg from '../package.json' with { type: 'json' }
import { appRoot, pluginRoot } from './paths.mjs'

const plugin = JSON.parse(await readFile(join(pluginRoot, 'plugin.json'), 'utf8'))
assert.equal(plugin.name, pkg.name)
assert.equal(plugin.version, pkg.version, 'Update plugin.json and package.json together')
const dist = join(pluginRoot, 'dist')
const outfile = relative(appRoot, join(dist, 'server.mjs'))

await buildPanel({ configFile: join(appRoot, 'vite.config.ts') })
const { metafile } = await bundle({
  absWorkingDir: appRoot,
  entryPoints: ['src/server/index.ts'],
  outfile,
  format: 'esm',
  platform: 'node',
  loader: { '.svg': 'dataurl' },
  target: 'node22',
  bundle: true,
  metafile: true,
  minify: true,
  legalComments: 'eof',
  define: { PULSE_VERSION: JSON.stringify(plugin.version) },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }
})

const packages = new Set()
for (const [path, input] of Object.entries(metafile.outputs[outfile].inputs)) {
  if (!input.bytesInOutput) continue
  // esbuild resolves linked or nested dependencies relative to the checkout.
  const dir = path.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]
  if (dir) packages.add(resolve(appRoot, dir))
}
const notices = []
for (const dir of [...packages].sort()) {
  const dep = JSON.parse(await readFile(dir + '/package.json', 'utf8'))
  notices.push(dep.name + ' ' + dep.version + '\n' + await readFile(dir + '/LICENSE', 'utf8'))
}
await mkdir(dist + '/licenses', { recursive: true })
await writeFile(dist + '/licenses/server.txt', notices.join('\n\n'))
console.log('Built ' + plugin.name + ' ' + plugin.version + ' in ' + relative(process.cwd(), dist))
