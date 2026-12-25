// Exercise the real SDK on both sides of the iframe, backed by the actual CLI.
// Only the desktop window / tab manager and the model responses are simulated.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { chromium } from 'playwright'
import { appRoot } from '../../../scripts/paths.mjs'

export async function verifyPanel({ html, call, server, a, b, verify }) {
  const { outputFiles } = await build({
    stdin: {
      contents: 'export { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge"',
      resolveDir: appRoot,
    },
    globalName: 'sdk', format: 'iife', bundle: true, write: false,
  })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 620 }, offline: true })
    page.setDefaultTimeout(5000)
    await page.addScriptTag({ content: outputFiles[0].text })
    const polls = [0, 0]
    const routes = [a, b]
    const errors = []
    page.on('pageerror', () => errors.push('page error'))
    await page.exposeFunction('hostCall', async (index, name, args) => {
      const t = routes[index]
      try {
        assert.ok(t)
        if (name === 'open_pulse') {
          assert.ok(index === 0 && t === b, 'Unexpected rebind')
          assert.deepEqual(args, {})
        } else {
          assert.equal(name, 'get_pulse_updates')
          assert.deepEqual(Object.keys(args), ['cursor'])
        }
        polls[index]++
        const result = await call('mcpServer/tool/call', {
          threadId: t.threadId, server, tool: name, arguments: args,
        })
        assert.equal(result._meta.pulse.session, t.session)
        return result
      } catch {
        errors.push('invalid UI request or missing session')
        throw new Error('Refresh failed')
      }
    })
    async function mount(t, index) {
      const result = await call('mcpServer/tool/call', {
        threadId: t.threadId, server, tool: 'open_pulse', arguments: {},
      })
      await page.evaluate(async ({ html, result, index }) => {
        const frame = document.createElement('iframe')
        frame.sandbox = 'allow-scripts'
        frame.id = 'tab' + index
        frame.style.cssText = 'width:344px;height:600px;border:none'
        document.body.append(frame)
        const bridge = new window.sdk.AppBridge(null, { name: 'fixture', version: '1' },
          { serverTools: {} }, { hostContext: { theme: index ? 'dark' : 'light' } })
        if (index === 0) window.initialResult = result
        bridge.oncalltool = ({ name, arguments: args }) => window.hostCall(index, name, args)
        bridge.oninitialized = async () => {
          await bridge.sendToolInput({ arguments: {} })
          await bridge.sendToolResult(result)
        }
        await bridge.connect(new window.sdk.PostMessageTransport(frame.contentWindow, frame.contentWindow))
        window['bridge' + index] = bridge
        frame.srcdoc = html
      }, { html, result, index })
      const panel = page.frameLocator('#tab' + index)
      await panel.getByText('#' + t.session.slice(0, 8), { exact: true }).waitFor()
      return panel
    }

    const A = await mount(a, 0)
    const B = await mount(b, 1)
    await A.locator('li.tool').getByText('Show working directory').waitFor()
    assert.equal(await B.locator('li.tool').count(), 0)
    for (const t of [a, b]) await verify(t, 'inProgress')
    for (const [i, panel, t] of [[0, A, a], [1, B, b]]) {
      const start = performance.now()
      t.release()
      await panel.locator('.overview .phase.completed').waitFor()
      const latency = Math.round(performance.now() - start)
      assert.ok(polls[i] > 0)
      console.log('✓ ' + t.label + ' completed in SDK iframe after ' + latency + ' ms')
      await verify(t, 'completed')
      if (t === a) {
        await B.locator('.overview .phase.running').waitFor()
        await verify(b, 'inProgress')
        // Reuse the first iframe for B. The anonymous notification still
        // carries A, so only an independently routed RPC can supply B.
        routes[0] = b
        await page.evaluate(async () => {
          await window.bridge0.sendToolInput({ arguments: {} })
          await window.bridge0.sendToolResult(window.initialResult)
        })
        await A.getByText('#' + b.session.slice(0, 8), { exact: true }).waitFor()
        await A.locator('.overview .phase.running').waitFor()
        assert.equal(await A.locator('li.tool').count(), 0)
        await verify(b, 'inProgress')
        console.log('✓ Reused SDK panel confirmed B through open_pulse despite a stale A notification')
      }
      await page.evaluate(i => window['bridge' + i].teardownResource({}, { timeout: 2000 }), i)
    }
    const after = [...polls]
    await delay(1200)
    assert.deepEqual(polls, after)
    assert.deepEqual(errors, [])
    console.log('✓ real AppBridge → App Server → Pulse, two bound panels, no polling after teardown')
  } finally {
    await browser.close()
  }
}
