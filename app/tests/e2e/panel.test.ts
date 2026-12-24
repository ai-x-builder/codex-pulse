import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chromium } from 'playwright'
import { pluginRoot } from '../../scripts/paths.mjs'
import type { PulseEvent, PulseResult } from '../../src/shared/protocol.js'

type Rpc = {
  method?: string
  params: {
    protocolVersion: string
    name: string
    arguments: Record<string, unknown>
    _meta?: Record<string, unknown>
  }
  id: number
}
type Host = typeof window & { inbox: Rpc[] }
const input = { method: 'ui/notifications/tool-input', params: { arguments: {} } }
const cancelled = { method: 'ui/notifications/tool-cancelled', params: {} }

// Exercise the shipped HTML and actual MCP Apps SDK in a sandbox. Only the
// surrounding host is simulated. tests/e2e/app-server.mjs verifies real routing.
async function panel(t: TestContext, html?: string, mockClock = false) {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  // Host locale should not change the panel language or its time units.
  const page = await browser.newPage({ locale: 'de-DE', viewport: { width: 358, height: 720 } })
  if (mockClock) await page.clock.install()
  page.setDefaultTimeout(4000)
  const errors: string[] = []
  page.on('console', msg => errors.push(msg.text()))
  page.on('pageerror', err => errors.push(err.message))
  await page.setContent('<style>body{margin:0}iframe{width:100%;height:100vh;border:0;display:block}</style><iframe sandbox="allow-scripts"></iframe>')
  await page.evaluate(html => {
    const frame = document.querySelector('iframe')!
    ;(window as Host).inbox = []
    window.onmessage = event => {
      if (event.source === frame.contentWindow) (window as Host).inbox.push(event.data)
    }
    frame.srcdoc = html
  }, html ?? await readFile(resolve(pluginRoot, 'dist/index.html'), 'utf8'))
  const send = (data: object) => page.evaluate(data => {
    document.querySelector('iframe')!.contentWindow!.postMessage({ jsonrpc: '2.0', ...data }, '*')
  }, data)
  async function next(method?: string) {
    const message = await (await page.waitForFunction(() => (window as Host).inbox.shift())).jsonValue()
    assert.ok(message)
    assert.equal(message.method, method)
    return message
  }
  async function quiet(ms = 1150) {
    await page.waitForTimeout(ms)
    assert.deepEqual(await page.evaluate(() => (window as Host).inbox), [])
  }
  async function enter(result: object) {
    await send(input)
    await send({ method: 'ui/notifications/tool-result', params: result })
  }
  async function reopen() {
    const call = await next('tools/call')
    assert.equal(call.params.name, 'open_pulse')
    assert.deepEqual(call.params.arguments, {})
    return call.id
  }
  const init = await next('ui/initialize')
  await send({ id: init.id, result: {
    protocolVersion: init.params.protocolVersion, hostInfo: { name: 'test', version: '1' },
    hostCapabilities: { serverTools: {} }, hostContext: { theme: 'light' },
  } })
  await next('ui/notifications/initialized')
  const frame = page.frames()[1]!
  assert.equal(await frame.title(), 'Pulse')
  assert.match(await frame.locator('html').getAttribute('lang') ?? '', /^en(?:-|$)/)
  await frame.getByRole('heading', { name: 'Pulse' }).waitFor()
  return { frame, page, send, next, enter, reopen, quiet, errors }
}

test('MCP Apps iframe → bundled stdio tools → incremental local rollout → teardown', async t => {
  const home = await mkdtemp(resolve(tmpdir(), 'pulse-panel-'))
  const client = new Client({ name: 'synthetic-host', version: '1' })
  t.after(async () => {
    await client.close()
    await rm(home, { recursive: true, force: true })
  })
  const threadId = '019b1b20-8d31-7e1b-990c-abcabcabcabc'
  const path = resolve(home, 'sessions/2025/12/20')
  const file = resolve(path, 'rollout-2025-12-20-' + threadId + '.jsonl')
  const row = (type: string, payload: object) => JSON.stringify({ type, payload, timestamp: Date.now() }) + '\n'
  await mkdir(path, { recursive: true })
  await writeFile(file, row('session_meta', { id: threadId }) +
    row('event_msg', { type: 'task_started', turn_id: 'first' }) +
    row('response_item', { type: 'function_call', name: 'exec_command', call_id: 'A', arguments: { cmd: 'git secret-marker' } }))
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve(pluginRoot, 'dist/server.mjs')], env: { CODEX_HOME: home },
  }))
  const resource = await client.readResource({ uri: 'ui://codex-pulse/timeline.html' })
  assert.ok('text' in resource.contents[0]!)
  const p = await panel(t, resource.contents[0]!.text)
  const open = await client.callTool({ name: 'open_pulse', arguments: {}, _meta: { threadId } })
  await p.enter(open)
  await p.frame.locator('ol').getByText('Shell · git').waitFor()
  assert.equal(await p.frame.locator('li').count(), 2)
  assert.equal(await p.frame.locator('.overview .phase').innerText(), 'Running')
  assert.equal(await p.frame.locator('li.turn .meta span').innerText(), 'Started')
  assert.doesNotMatch(await p.frame.locator('main').innerText(), /secret-marker|019b1b20/)
  await appendFile(file,
    row('response_item', { type: 'function_call_output', call_id: 'A', output: 'Exit code: 0' }) +
    row('event_msg', { type: 'task_complete', turn_id: 'first' }) +
    row('event_msg', { type: 'task_started', turn_id: 'second' }))
  const call = await p.next('tools/call')
  assert.equal(call.params.name, 'get_pulse_updates')
  assert.deepEqual(call.params.arguments, { cursor: (open._meta!.pulse as {cursor: string}).cursor })
  assert.deepEqual(Object.keys(call.params._meta ?? {}).filter(k => k !== 'progressToken'), [])
  const result = await client.callTool({ ...call.params, _meta: { threadId } })
  await p.send({ id: call.id, result })
  const turns = p.frame.getByRole('combobox', { name: 'Select turn' })
  await turns.locator('option').filter({ hasText: 'Turn 2 · Running (latest)' }).waitFor({ state: 'attached' })
  assert.equal(await p.frame.locator('li').count(), 1)
  await turns.selectOption('t1')
  await p.frame.locator('ol').getByText('Turn completed').waitFor()
  assert.equal(await p.frame.locator('li').count(), 3)
  assert.equal(await p.frame.locator('.overview .phase').innerText(), 'Completed')
  assert.doesNotMatch(await p.frame.locator('main').innerHTML(), /\p{Script=Han}/u)
  await p.send({ method: 'ui/resource-teardown', params: {}, id: 998 })
  assert.equal((await p.next()).id, 998)
  await p.quiet()
  assert.deepEqual(p.errors, [])
})

function result(pulse: PulseResult) { return { content: [], _meta: { pulse } } }
const startedAt = Date.now() - 60000
const event = (n: number, data: Partial<PulseEvent> = {}): PulseEvent => ({
  id: 'e' + n, turnId: 't1', title: 'Shell · git', at: startedAt + 1000 * n,
  kind: 'tool', status: 'completed', durationMs: 250, evidence: 'Tool call', ...data,
})
function snapshot(session: string, events: PulseEvent[], reset = true) {
  return result({ ok: true, reset, session, more: false, cursor: session.padEnd(32, '0'),
    turns: [{ id: 't1', number: 1, status: 'running', startedAt }], events,
    updatedAt: Date.now(), skipped: 0 })
}

test('English controls and durations, with evidence labels independent of event titles', async t => {
  const p = await panel(t)
  const f = p.frame
  // Give every skill the same neutral title so parsing translated text cannot pass.
  const skill = { kind: 'skill', title: 'review' } as const
  await p.enter(snapshot('alpha', [
    event(0, { kind: 'turn', phase: 'turnStart', title: 'Begin' }),
    event(1, { ...skill, phase: 'skillSelected', status: 'unknown' }),
    event(2, { ...skill, phase: 'skillReadRequested', status: 'running' }),
    event(3, { ...skill, phase: 'skillReadConfirmed' }),
    event(4, { ...skill, phase: 'skillScript', durationMs: 1500 }),
    event(5, { ...skill, phase: 'skillScript', status: 'failed' }),
    event(6, { ...skill, title: 'review · Instructions read', status: 'unknown' }),
    event(7, { kind: 'agent', title: 'Subagent · reviewer', status: 'waiting' }),
  ]))
  await f.getByText('Local log connected', { exact: true }).waitFor()
  assert.match(await f.getByTitle('Last updated').innerText(), /^Updated \d\d:\d\d:\d\d$/)
  assert.equal(await f.getByTitle('Thread identifier').innerText(), '#alpha')
  const pause = f.getByRole('button', { name: 'Pause updates' })
  assert.equal(await pause.getAttribute('title'), 'Pause updates')
  await pause.click()
  assert.equal(await f.getByRole('button', { name: 'Resume updates' }).getAttribute('title'), 'Resume updates')
  const meta = f.locator('summary .meta')
  assert.deepEqual(await meta.locator('span').allInnerTexts(), [
    'Started', 'Selected', 'Unconfirmed', 'Read', 'Script completed', 'Failed', 'Unknown', 'Waiting',
  ])
  assert.match(await meta.nth(3).innerText(), /250\s*ms\b/)
  assert.match(await meta.nth(4).innerText(), /1\.5\s*s\b/)
  assert.ok(await f.getByLabel('Turn duration').isVisible())
  const filters = f.getByRole('navigation', { name: 'Filter events' })
  assert.deepEqual((await filters.getByRole('button').allInnerTexts()).map(label => label.replace(/\s+/g, '')), [
    'All', 'Skills', 'Tools', 'Subagents', 'Issues2',
  ])
  await filters.getByRole('button', { name: 'Subagents' }).click()
  assert.equal(await f.locator('ol li').count(), 1)
  assert.match(await f.locator('summary').innerText(), /Subagent · reviewer/)
  await filters.getByRole('button', { name: 'Tools' }).click()
  await f.getByText('No events match this filter.', { exact: true }).waitFor()
  assert.doesNotMatch(await f.locator('main').innerHTML(), /\p{Script=Han}/u)
  assert.deepEqual(p.errors, [])
})

test('log status, retries and skipped entries use English throughout replay', async t => {
  const p = await panel(t)
  const f = p.frame
  await p.enter(result({ ok: false, error: 'not_found', retryable: true }))
  await f.getByRole('status').filter({ hasText: /No local log found yet.*Retrying automatically/ }).waitFor()
  const batch = (skipped: number, more: boolean) => result({
    ok: true, session: 'alpha', cursor: 'alpha'.padEnd(32, '0'), skipped, more,
    turns: [], events: [], reset: true, updatedAt: Date.now(),
  })
  await p.send({ id: await p.reopen(), result: batch(1, true) })
  const update = await p.next('tools/call')
  assert.equal(update.params.name, 'get_pulse_updates')
  const footer = f.locator('footer')
  assert.match(await footer.innerText(), /Replaying history/)
  assert.match(await footer.innerText(), /1 entry skipped/)
  await p.send({ id: update.id, result: batch(2, false) })
  await f.getByText(/Waiting for the first event/).waitFor()
  assert.match(await footer.innerText(), /2 entries skipped/)
  assert.match(await footer.innerText(), /Local log connected/)
  assert.deepEqual(p.errors, [])
})

test('one poll at a time, stale results ignored, missing context clears and blocks', async t => {
  const p = await panel(t)
  const body = p.frame.locator('main')
  await p.enter(snapshot('alpha', [event(1)]))
  const old = await p.next('tools/call')
  await p.quiet()
  const beta = snapshot('beta', [event(2, { title: 'File edit' })])
  await p.enter(beta)
  await p.frame.getByText(/Connecting to this thread/i).waitFor()
  assert.doesNotMatch(await body.innerText(), /Shell|alpha/)
  await p.quiet(100)
  await p.send({ method: 'ui/notifications/tool-result', params: snapshot('alpha', [event(1)]) })
  await p.send({ id: old.id, result: snapshot('alpha', [event(1)]) })
  await p.send({ id: await p.reopen(), result: beta })
  await p.frame.locator('ol').getByText('File edit').waitFor()
  const update = await p.next('tools/call')
  assert.deepEqual(update.params.arguments, { cursor: 'beta'.padEnd(32, '0') })
  assert.doesNotMatch(await body.innerText(), /Shell|alpha/)
  await p.send({ id: update.id, result: result({ ok: false, error: 'missing_context', retryable: false }) })
  await p.frame.getByText(/did not provide a thread ID/i).waitFor()
  await p.send({ method: 'ui/notifications/tool-result', params: snapshot('beta', [event(1)]) })
  await p.quiet()
  assert.doesNotMatch(await body.innerText(), /Shell|File edit|beta|alpha/)
  assert.deepEqual(p.errors, [])
})

for (const previous of ['cancelled', 'expired', 'pending']) {
  test(`rebind ignores stale notifications when the previous entry is ${previous}`, async t => {
    const p = await panel(t, undefined, true)
    const body = p.frame.locator('main')
    const alpha = { method: 'ui/notifications/tool-result', params: snapshot('alpha', [event(1)]) }
    const beta = snapshot('beta', [event(2, { title: 'File edit' })])
    await p.send(input)
    await p.frame.getByText(/Connecting to this thread/i).waitFor()
    if (previous !== 'pending') {
      if (previous === 'cancelled') await p.send(cancelled)
      else await p.page.clock.fastForward(11000)
      await p.frame.getByText(/No timeline received/i).waitFor()
      await p.send(alpha)
      await p.page.clock.fastForward(2000)
      await p.quiet(100)
      assert.doesNotMatch(await body.innerText(), /Shell|alpha/)
    }
    await p.send(input)
    const id = await p.reopen()
    // Also catch a stale snapshot that gets replaced before the next assertion.
    const displayed = await p.frame.evaluateHandle(() => {
      const sessions = new Set<string>()
      new MutationObserver(() => {
        const alias = document.querySelector('.alias')?.textContent
        if (alias) sessions.add(alias)
      }).observe(document.body, { childList: true, subtree: true, characterData: true })
      return sessions
    })
    // A result can arrive on either side of B's anonymous notification.
    const notification = { method: 'ui/notifications/tool-result', params: beta }
    for (const message of previous === 'pending' ? [notification, alpha] : [alpha, notification]) {
      await p.send(message)
    }
    await p.send(cancelled)
    await p.quiet(100)
    assert.match(await body.innerText(), /Connecting to this thread/i)
    assert.doesNotMatch(await body.innerText(), /Shell|alpha|File edit|beta/)
    await p.send({ id, result: beta })
    await p.frame.locator('ol').getByText('File edit').waitFor()
    await p.send(cancelled)
    await p.send(alpha)
    const update = await p.next('tools/call')
    assert.deepEqual(update.params.arguments, { cursor: 'beta'.padEnd(32, '0') })
    assert.deepEqual(await displayed.evaluate(sessions => [...sessions]), ['#beta'])
    assert.doesNotMatch(await body.innerText(), /Shell|alpha/)
    assert.deepEqual(p.errors, [])
  })
}

test('a superseded open response cannot bind the next entry and teardown stops polling', async t => {
  const p = await panel(t, undefined, true)
  await p.send(input)
  await p.send(input)
  const old = await p.reopen()
  await p.send(input)
  await p.send({ id: old, result: snapshot('alpha', [event(1)]) })
  const current = await p.reopen()
  assert.doesNotMatch(await p.frame.locator('main').innerText(), /Shell|alpha/)
  await p.send({ id: current, result: snapshot('beta', [event(2)]) })
  const update = await p.next('tools/call')
  assert.deepEqual(update.params.arguments, { cursor: 'beta'.padEnd(32, '0') })
  await p.send({ method: 'ui/resource-teardown', params: {}, id: 999 })
  assert.equal((await p.next()).id, 999)
  await p.send({ id: update.id, result: snapshot('beta', [event(3)]) })
  await p.page.clock.fastForward(30000)
  await p.quiet()
  assert.deepEqual(p.errors, [])
})

test('pause freezes an in-flight delta and resumes once with its rotated cursor', async t => {
  const p = await panel(t)
  const f = p.frame
  await p.enter(snapshot('alpha', [event(1, { status: 'running' })]))
  const poll = await p.next('tools/call')
  await f.getByRole('button', { name: 'Pause updates' }).click()
  await f.getByText('Updates paused').waitFor()
  const cursor = 'n'.repeat(32)
  await p.send({ id: poll.id, result: result({
    ok: true, session: 'alpha', cursor, skipped: 1, reset: false, more: true,
    turns: [], events: [event(1, { status: 'failed' }), event(2)], updatedAt: Date.now(),
  }) })
  await p.quiet()
  assert.equal(await f.locator('li').count(), 1)
  assert.equal(await f.locator('li .meta span').innerText(), 'Running')
  assert.equal(await f.locator('sup').count(), 0)
  assert.doesNotMatch(await f.locator('footer').innerText(), /skipped/)
  await f.getByRole('button', { name: 'Resume updates' }).click()
  const next = await p.next('tools/call')
  assert.deepEqual(next.params.arguments, { cursor })
  assert.equal(await f.locator('li').count(), 2)
  assert.equal(await f.locator('sup').innerText(), '1')
  assert.match(await f.locator('footer').innerText(), /1 entry skipped/)
  // Losing the binding must clear the screen even while paused.
  await f.getByRole('button', { name: 'Pause updates' }).click()
  await p.send({ id: next.id, result: snapshot('beta', [event(3)]) })
  await f.getByText(/The active thread changed/i).waitFor()
  assert.doesNotMatch(await f.locator('main').innerText(), /Shell|alpha|beta/)
  assert.deepEqual(p.errors, [])
})

test('scrolling, filters, safe details, narrow dark theme, pause, hide and retry', async t => {
  const p = await panel(t)
  const rows = Array.from({ length: 30 }, (_, i) => event(i))
  rows.push(event(30, { kind: 'skill', phase: 'skillReadRequested', title: 'review · Read requested', status: 'running' }))
  rows.push(event(31, { kind: 'agent', title: 'Subagent · reviewer', status: 'failed' }))
  await p.enter(snapshot('alpha', rows))
  const f = p.frame
  const button = (name: string) => f.getByRole('button', {name, exact: true})
  await button('Pause updates').click()
  const scroll = f.locator('.scroll')
  assert.ok(await scroll.evaluate(el => el.scrollTop > 100))
  await scroll.evaluate(el => el.scrollTop = 20)
  await button('Jump to latest').click()
  assert.ok(await scroll.evaluate(el => el.scrollTop > 100))
  await button('Skills').click()
  assert.equal(await f.locator('li').count(), 1)
  await f.locator('summary').click()
  await f.locator('.detail').waitFor()
  assert.match(await f.locator('summary').innerText(), /Unconfirmed/)
  assert.doesNotMatch(await f.locator('summary').innerText(), /Completed/)
  await p.page.setViewportSize({ width: 266, height: 528 })
  await p.send({ method: 'ui/notifications/host-context-changed', params: { theme: 'dark' } })
  await f.locator('html[data-theme=dark]').waitFor()
  assert.ok(await f.locator('main').evaluate(el => el.scrollWidth === el.clientWidth))
  assert.ok(await f.locator('nav').evaluate(el => el.scrollWidth <= el.clientWidth), 'filters fit at 266px')
  await p.quiet()
  await button('Resume updates').click()
  const first = await p.next('tools/call')
  await p.page.locator('iframe').evaluate(el => el.style.display = 'none')
  await p.send({ id: first.id, error: { code: -32000, message: 'secret-marker' } })
  await p.quiet()
  await p.page.locator('iframe').evaluate(el => el.style.display = 'block')
  const second = await p.next('tools/call')
  await p.send({ id: second.id, result: result({ ok: false, error: 'expired_cursor', retryable: true }) })
  const reopen = await p.next('tools/call')
  assert.equal(reopen.params.name, 'open_pulse')
  assert.deepEqual(reopen.params.arguments, {})
  await p.send({ id: reopen.id, result: snapshot('beta', [event(1)]) })
  await f.getByText(/The active thread changed/i).waitFor()
  assert.doesNotMatch(await f.locator('main').innerText(), /secret-marker|Shell|alpha|beta/)
  assert.deepEqual(p.errors, [])
})

test('history stays still across deltas, repeated IDs and replacement snapshots', async t => {
  const p = await panel(t)
  const rows = Array.from({ length: 125 }, (_, i) => event(i, { title: 'Tool ' + i }))
  await p.enter(snapshot('alpha', rows))
  const f = p.frame
  const scroll = f.locator('.scroll')
  await f.getByRole('button', { name: 'Show earlier events' }).click()
  assert.equal(await f.locator('li').count(), 125)
  await scroll.evaluate(el => el.scrollTop = 100)
  const update = await p.next('tools/call')
  const failed = event(124, { status: 'failed', title: 'Tool error' })
  await p.send({ id: update.id, result: snapshot('alpha', [failed, failed, event(125)], false) })
  await f.locator('li').getByText('Tool error').waitFor({ state: 'attached' })
  assert.equal(await f.locator('li').count(), 126)
  assert.equal(await scroll.evaluate(el => el.scrollTop), 100)
  await f.getByRole('button', { name: 'Jump to latest' }).click()
  assert.equal(await f.locator('li').count(), 100)
  await f.getByRole('button', { name: /Issues/ }).click()
  assert.equal(await f.locator('li').count(), 1)
  const reset = await p.next('tools/call')
  await p.send({ id: reset.id, result: snapshot('alpha', [event(1, { status: 'interrupted' })]) })
  await f.locator('li').getByText('Interrupted').waitFor()
  assert.doesNotMatch(await f.locator('main').innerText(), /Tool error/)
  await p.send(input)
  await p.send({ id: await p.reopen(), result: { content: [{ type: 'text', text: 'secret-marker' }] } })
  await f.getByText(/Unexpected response from Codex/i).waitFor()
  assert.doesNotMatch(await f.locator('main').innerText(), /secret-marker|Shell/)
  assert.deepEqual(p.errors, [])
})

test('browsing holds the turn and expanded rows until the user follows the latest turn again', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  const turns = f.getByRole('combobox', { name: 'Select turn' })
  const scroll = f.locator('.scroll')
  const jump = f.getByRole('button', { name: 'Jump to latest' })
  const arrive = async (number: number) => {
    await p.page.clock.fastForward(1100)
    const update = await p.next('tools/call')
    await p.send({ id: update.id, result: result({
      ok: true, session: 'alpha', cursor: 'alpha'.padEnd(32, '0'), reset: false, more: false,
      turns: [
        { id: 't' + (number - 1), number: number - 1, status: 'completed', startedAt },
        { id: 't' + number, number, status: 'running', startedAt },
      ],
      events: [event(125 + number, { turnId: 't' + number, title: 'Next ' + number })],
      updatedAt: Date.now(), skipped: 0,
    }) })
    await turns.locator('option').filter({ hasText: 'Turn ' + number + ' · Running (latest)' })
      .waitFor({ state: 'attached' })
  }

  await p.enter(snapshot('alpha', Array.from({ length: 125 }, (_, i) => event(i, { title: 'Tool ' + i }))))
  await f.getByRole('button', { name: 'Show earlier events' }).click()
  await scroll.evaluate(el => el.scrollTop = 600)
  await f.getByText('Tool 15', { exact: true }).click()
  await jump.waitFor()
  const top = await scroll.evaluate(el => el.scrollTop)
  await arrive(2)
  assert.equal(await turns.inputValue(), 't1')
  assert.equal(await scroll.evaluate(el => el.scrollTop), top)
  assert.equal(await f.locator('details[open] strong').innerText(), 'Tool 15')

  await jump.click()
  assert.equal(await turns.inputValue(), 't1')
  assert.equal(await f.locator('li').count(), 100)
  await turns.selectOption('')
  await arrive(3)
  await f.locator('li').getByText('Next 3').waitFor()

  await turns.selectOption('t1')
  await scroll.evaluate(el => el.scrollTop = 600)
  await jump.click()
  await f.getByRole('button', { name: 'Tools' }).click()
  await arrive(4)
  assert.equal(await turns.inputValue(), 't1')
  assert.deepEqual(p.errors, [])
})
