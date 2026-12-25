import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chromium } from 'playwright'
import { version } from '../../package.json'
import { pluginRoot } from '../../scripts/paths.mjs'
import type { PulseEvent, PulseResult, TokenUsage } from '../../src/shared/protocol.js'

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
  const page = await browser.newPage({ locale: 'de-DE', viewport: { width: 358, height: 720 },
    deviceScaleFactor: process.env.PULSE_PREVIEWS === '1' ? 2 : 1 })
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
    row('response_item', { type: 'function_call_output', namespace: 'agent', name: 'mcp_app_context', output: 'secret-marker' }) +
    row('event_msg', { type: 'task_started', turn_id: 'first' }) +
    ['mcp_app_context', 'mcp_app_sessions', 'mcp_app_state'].map(name =>
      row('response_item', { type: 'function_call', namespace: 'agent', name, call_id: name }) +
      row('response_item', { type: 'function_call_output', call_id: name, output: 'secret-marker' })
    ).join('') +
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
  assert.equal(await p.frame.getByTitle('Panel version').innerText(), 'v' + version)
  assert.doesNotMatch(await p.frame.locator('main').innerText(), /mcp_app_|unknown/i)
  assert.equal(await p.frame.locator('li').count(), 2)
  assert.equal(await p.frame.locator('.overview .phase').innerText(), 'Running')
  assert.doesNotMatch(await p.frame.locator('.overview').innerText(), /Current|Shell · git/)
  assert.equal(await p.frame.locator('li.turn .meta span').innerText(), 'Started')
  assert.doesNotMatch(await p.frame.locator('main').innerText(), /secret-marker|019b1b20/)
  await appendFile(file,
    row('response_item', { type: 'custom_tool_call_output', name: 'agent.mcp_app_sessions', call_id: 'note', output: 'secret-marker' }) +
    row('response_item', { type: 'function_call_output', call_id: 'A', output: 'Exit code: 0' }) +
    row('event_msg', { type: 'task_complete', turn_id: 'first' }) +
    row('event_msg', { type: 'task_started', turn_id: 'second' }) +
    row('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [
      { type: 'mention', path: 'plugin://docs@secret-marker', name: 'secret-marker' },
    ] } }) +
    row('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'B',
      command: ['/bin/zsh', '-lc', 'cat /secret-marker/plugins/docs/skills/check/SKILL.md /skills/lint/SKILL.md'],
      exit_code: 0 } }) +
    row('event_msg', { type: 'item_completed', item: { type: 'McpToolCall', id: 'C', server: 'docs',
      tool: 'lookup', pluginId: 'docs@secret-marker', status: 'completed' } }) +
    row('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'batch',
      input: 'text(await Promise.all([tools.skills__read({package:"build:check"}), ' +
        'tools.mcp__docs__find({query:"secret-marker"})]))' }) +
    row('response_item', { type: 'custom_tool_call_output', call_id: 'batch', output: 'Script completed' }) +
    row('response_item', { type: 'function_call_output', namespace: 'agent', name: 'mcp_app_state', output: 'secret-marker' }))
  const call = await p.next('tools/call')
  assert.equal(call.params.name, 'get_pulse_updates')
  assert.deepEqual(call.params.arguments, { cursor: (open._meta!.pulse as {cursor: string}).cursor })
  assert.deepEqual(Object.keys(call.params._meta ?? {}).filter(k => k !== 'progressToken'), [])
  const result = await client.callTool({ ...call.params, _meta: { threadId } })
  await p.send({ id: call.id, result })
  const turns = p.frame.getByRole('combobox', { name: 'Select turn' })
  await turns.locator('option').filter({ hasText: 'Turn 2 · Running (latest)' }).waitFor({ state: 'attached' })
  assert.equal(await turns.locator('option').count(), 2)
  assert.doesNotMatch(await p.frame.locator('main').innerText(), /mcp_app_|unknown|secret-marker/i)
  assert.doesNotMatch(JSON.stringify(result._meta), /secret-marker/)
  assert.equal(await p.frame.getByLabel('Activity counts').innerText(), '3 completed')
  const plugin = p.frame.getByRole('button', { name: 'Plugin 6', exact: true })
  await plugin.click()
  assert.deepEqual(await p.frame.locator('summary strong').allInnerTexts(), [
    'docs · Selected by user', 'docs:check · Instructions read', 'lint · Instructions read', 'docs · lookup',
    'build:check · Read requested', 'docs · find · Requested',
  ])
  assert.deepEqual(await p.frame.locator('.activity-badge').allInnerTexts(), ['Plugin', 'Skill', 'Skill', 'MCP', 'Skill', 'MCP'])
  await p.frame.getByRole('button', { name: 'Switch to detailed view' }).click()
  assert.equal(await p.frame.locator('li.tool .meta span').last().innerText(), 'Unconfirmed')
  await p.frame.locator('li.tool summary').last().click()
  await p.frame.getByText('The log does not confirm the outcome of this call.').waitFor()
  assert.equal(await p.frame.getByLabel('Activity counts').innerText(), '3 completed')
  await appendFile(file, row('event_msg', { type: 'item_completed', item: { type: 'McpToolCall',
    id: 'D', parent_call_id: 'batch', server: 'docs', tool: 'find', pluginId: 'docs@secret-marker', status: 'failed' } }))
  const next = await p.next('tools/call')
  const update = await client.callTool({ ...next.params, _meta: { threadId } })
  assert.doesNotMatch(JSON.stringify(update._meta), /secret-marker/)
  await p.send({ id: next.id, result: update })
  await p.frame.locator('li.tool .meta').getByText('Failed').waitFor()
  assert.deepEqual(await p.frame.locator('li.tool summary strong').allInnerTexts(), ['docs · lookup', 'docs · find'])
  assert.ok(await plugin.isVisible(), 'a confirmed MCP call replaces its request without increasing the count')
  assert.deepEqual(await p.frame.getByLabel('Activity counts').locator('span').allInnerTexts(), ['2 completed', '1 failed'])
  await p.frame.getByRole('button', { name: 'All', exact: true }).click()
  await turns.selectOption('t1')
  await p.frame.locator('ol').getByText('Turn completed').waitFor()
  assert.equal(await p.frame.locator('li').count(), 3)
  assert.equal(await p.frame.locator('.overview .phase').innerText(), 'Completed')
  assert.doesNotMatch(await p.frame.locator('.overview').innerText(), /Latest|Shell · git/)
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
function snapshot(session: string, events: PulseEvent[], reset = true, usage?: TokenUsage) {
  return result({ ok: true, reset, session, more: false, cursor: session.padEnd(32, '0'),
    turns: [{ id: 't1', number: 1, status: 'running', startedAt, usage }], events,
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
  const footer = f.locator('footer')
  await footer.getByText('Connected', { exact: true }).waitFor()
  assert.match(await footer.getByTitle('Last updated').innerText(), /^\d\d:\d\d:\d\d$/)
  assert.ok(await f.locator('header time[aria-label="Turn duration"]').isVisible())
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
  const filters = f.getByRole('navigation', { name: 'Filter events' })
  assert.deepEqual((await filters.getByRole('button').allInnerTexts()).map(label => label.replace(/\s+/g, '')), [
    'All', 'Plugin6', 'Subagents1', 'Issues2',
  ])
  await filters.getByRole('button', { name: 'Plugin' }).press('Tab')
  await p.page.keyboard.press('Enter')
  assert.equal(await f.locator('ol li').count(), 1)
  assert.match(await f.locator('summary').innerText(), /Subagent · reviewer/)
  assert.doesNotMatch(await f.locator('main').innerHTML(), /\p{Script=Han}/u)
  assert.deepEqual(p.errors, [])
})

test('turn duration and token usage share a stable header control across views and turns', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  const button = (name: string) => f.getByRole('button', { name, exact: true })
  const showUsage = button('Show token usage')
  const showDuration = button('Show turn duration')
  const tooltip = f.getByRole('tooltip')
  const turns = f.getByLabel('Select turn')
  await p.page.setViewportSize({ width: 266, height: 550 })
  await p.enter(result({
    ok: true, session: 'alpha', cursor: 'a'.repeat(32), skipped: 0, more: false, reset: true,
    turns: [
      { id: 't1', number: 1, status: 'completed', durationMs: 9000 },
      { id: 't2', number: 2, status: 'completed', durationMs: 24000,
        usage: { total: 925, input: 800, output: 125 } },
      { id: 't3', number: 3, status: 'running', startedAt,
        usage: { total: 126400, input: 118200, output: 8200, cached: 96500, reasoning: 5100 } },
    ],
    events: [event(1, { turnId: 't3' })], updatedAt: startedAt + 60000,
  }))
  assert.equal(await showUsage.getByLabel('Turn duration').innerText(), '1m 00s')
  await p.page.clock.fastForward(1100)
  const poll = await p.next('tools/call')
  const pause = button('Pause updates')
  const before = await pause.boundingBox()
  const timer = await showUsage.boundingBox()
  assert.ok(before && timer && before.x + before.width <= timer.x)
  await showUsage.click()
  assert.equal(await showDuration.innerText(), '126.4k')
  assert.deepEqual(await pause.boundingBox(), before)
  assert.deepEqual(await showDuration.boundingBox(), timer)
  await pause.click()
  await f.getByText('Updates paused').waitFor()
  await tooltip.waitFor({ state: 'hidden' })
  await showDuration.hover()
  await p.page.clock.fastForward(500)
  await tooltip.waitFor()
  const details = await tooltip.innerText()
  for (const label of ['Main thread only', 'Input', '118,200', 'Cached', '96,500', 'Output', '8,200', 'Reasoning', '5,100']) {
    assert.ok(details.includes(label), label)
  }
  assert.ok(await tooltip.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth
  }))
  assert.ok(await f.locator('main,header').evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth)))
  await f.getByRole('heading', { name: 'Pulse' }).hover()
  await tooltip.waitFor({ state: 'hidden' })
  await button('Switch to detailed view').click()
  await button('Issues').click()
  await f.getByText('No events match this filter.').waitFor()
  assert.equal(await showDuration.innerText(), '126.4k')
  await turns.selectOption('t1')
  assert.equal(await f.getByLabel('Turn duration').innerText(), '9s')
  assert.equal(await showUsage.count() + await showDuration.count(), 0)
  await turns.selectOption('t2')
  assert.equal(await showDuration.innerText(), '925')
  await showDuration.press('Enter')
  assert.equal(await showUsage.getByLabel('Turn duration').innerText(), '24s')
  await showUsage.press('Space')
  assert.equal(await showDuration.innerText(), '925')
  await button('Resume updates').press('Tab')
  await p.page.clock.fastForward(500)
  await tooltip.waitFor()
  assert.doesNotMatch(await tooltip.innerText(), /Cached|Reasoning|118,200/)
  await p.page.keyboard.press('Escape')
  await tooltip.waitFor({ state: 'hidden' })
  await p.page.keyboard.press('Tab')
  await p.page.keyboard.press('Shift+Tab')
  await p.page.clock.fastForward(500)
  await tooltip.waitFor()

  await p.send(input)
  await p.send({ id: poll.id, result: snapshot('alpha', []) })
  await p.send({ id: await p.reopen(), result: snapshot('beta', [event(1)]) })
  await f.getByText('#beta').waitFor()
  assert.equal(await tooltip.count(), 0)
  assert.doesNotMatch(await f.locator('header').innerText(), /925|126\.4k/)
  assert.deepEqual(p.errors, [])
})

test('Plugin distinguishes plugins, skills and MCP calls in both modes and themes', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  const button = (name: string) => f.getByRole('button', { name, exact: true })
  const titles = () => f.locator('summary strong').allInnerTexts()
  const read = { kind: 'skill', skillName: 'check', title: 'check · Instructions read', phase: 'skillReadConfirmed' } as const
  await p.enter(snapshot('alpha', [
    event(1, { kind: 'plugin', pluginName: 'docs', phase: 'pluginSelected', title: 'Selected by user',
      status: 'unknown', durationMs: undefined }),
    event(2, { title: 'Shell · cat', action: 'Read files', family: 'shell' }),
    event(3, { ...read, pluginName: 'docs', observation: true, parentId: 'e2' }),
    event(4, { ...read, pluginName: 'review', observation: true, parentId: 'e2' }),
    event(5, read),
    event(6, { title: 'MCP · local · inspect', family: 'mcp' }),
    event(7, { title: 'MCP · search_api_reference', pluginName: 'documentation-service',
      family: 'mcp', wrapper: true, status: 'failed' }),
  ]))
  await f.locator('summary').getByText('documentation-service · MCP · search_api_reference').waitFor()
  assert.doesNotMatch(await f.locator('.overview').innerText(), /Latest|search_api_reference/)
  const counts = f.getByLabel('Activity counts').locator('span')
  const selection = 'docs · Selected by user'
  const skills = ['docs:check · Instructions read', 'review:check · Instructions read']
  const tool = 'documentation-service · MCP · search_api_reference'
  const local = 'MCP · local · inspect'
  const badges = f.locator('.activity-badge')
  const checkPlugin = async () => {
    assert.deepEqual(await titles(), [selection, ...skills, read.title, 'local · inspect', 'documentation-service · search_api_reference'])
    assert.deepEqual(await badges.allInnerTexts(), ['Plugin', 'Skill', 'Skill', 'Skill', 'MCP', 'MCP'])
    const colors = await badges.evaluateAll(els => els.map(el => getComputedStyle(el).color))
    assert.equal(new Set(colors).size, 3)
    assert.equal(colors[1], colors[3])
    assert.equal(colors[4], colors[5])
  }
  assert.deepEqual(await titles(), [selection, 'Read files', ...skills, read.title, local, tool])
  assert.equal(await badges.count(), 0)
  await button('Plugin 6').click()
  await checkPlugin()
  await f.locator('li.plugin summary').click()
  await f.getByText('Selection alone does not confirm that the plugin ran.').waitFor()
  assert.equal(await f.locator('li.plugin .meta span').innerText(), 'Selected')
  await p.page.setViewportSize({ width: 266, height: 610 })
  const fits = async () => assert.ok(await f.locator('main,nav,.scroll,summary').evaluateAll(
    els => els.every(el => el.scrollWidth <= el.clientWidth)))
  await fits()
  await button('All').click()
  assert.deepEqual(await f.locator('li.tool summary strong').allInnerTexts(), ['Read files', local, tool])
  assert.equal(await badges.count(), 0)
  await p.send({ method: 'ui/notifications/host-context-changed', params: { theme: 'dark' } })
  await f.locator('html[data-theme=dark]').waitFor()
  await button('Switch to detailed view').click()
  await button('Plugin 6').click()
  await checkPlugin()
  await f.locator('li.tool summary').last().click()
  await f.getByText(/This status describes the wrapper script/).waitFor()
  await fits()
  assert.deepEqual(await counts.allInnerTexts(), ['3 completed', '1 failed'])
  assert.deepEqual(p.errors, [])
})

test('Plugin counts a linked MCP script only while the current view shows it', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  const script = event(1, { title: 'Script · MCP · search', family: 'mcp', pluginName: 'docs', wrapper: true })
  await p.enter(snapshot('alpha', [
    { ...script, status: 'running', durationMs: undefined },
    event(2, { title: 'MCP · search', family: 'mcp', pluginName: 'docs', parentId: script.id }),
  ]))
  await f.getByRole('button', { name: 'Plugin 2', exact: true }).click()
  await f.getByRole('button', { name: 'Switch to detailed view' }).click()
  const counts = f.getByLabel('Activity counts')
  const check = async (titles: string[]) => {
    assert.deepEqual(await f.locator('summary strong').allInnerTexts(), titles)
    assert.equal(await f.locator('nav sup.plugin').innerText(), String(titles.length))
  }
  const both = ['docs · Script · search', 'docs · search']
  await check(both)
  await counts.getByText('1 running').waitFor()
  await p.page.clock.fastForward(1100)
  const poll = await p.next('tools/call')
  await p.send({ id: poll.id, result: snapshot('alpha', [script], false) })
  await counts.getByText('1 running').waitFor({ state: 'hidden' })
  await check(both)
  assert.equal(await counts.innerText(), '1 completed')
  await f.getByRole('button', { name: 'Switch to compact view' }).click()
  await check(['docs · search'])
  assert.equal(await counts.innerText(), '1 completed')
  await f.getByRole('button', { name: 'Switch to detailed view' }).click()
  await check(both)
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
  assert.ok(await footer.getByText('Connected', { exact: true }).isVisible())
  assert.deepEqual(p.errors, [])
})

test('invalid data stops polling until reopened while temporary read failures retry', async t => {
  const p = await panel(t, undefined, true)
  const stopped = p.frame.getByRole('status').filter({ hasText: /timeline data is invalid/ })
  async function expectStopped() {
    await stopped.waitFor()
    assert.doesNotMatch(await p.frame.locator('main').innerText(), /Retrying|Shell|alpha/)
    await p.page.clock.fastForward(30_000)
    await p.quiet(50)
  }

  await p.enter(result({ ok: false, error: 'invalid_data', retryable: false }))
  await expectStopped()
  await p.send(input)
  await p.send({ id: await p.reopen(), result: result({ ok: false, error: 'unavailable', retryable: true }) })
  await p.frame.getByText(/temporarily unavailable.*Retrying automatically/).waitFor()
  await p.page.clock.fastForward(1100)
  await p.send({ id: await p.reopen(), result: snapshot('alpha', [event(1)]) })
  await p.frame.locator('ol').getByText('Shell · git').waitFor()
  await p.page.clock.fastForward(1100)
  const poll = await p.next('tools/call')
  assert.equal(poll.params.name, 'get_pulse_updates')
  // Even a contradictory retry flag must not restart a rejected batch.
  await p.send({ id: poll.id, result: result({ ok: false, error: 'invalid_data', retryable: true }) })
  await expectStopped()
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
  await p.enter(snapshot('alpha', [event(1, { status: 'running' })], true,
    { total: 99900, input: 90000, output: 9900 }))
  await f.getByRole('button', { name: 'Show token usage' }).click()
  const count = f.getByRole('button', { name: 'Show turn duration' })
  const poll = await p.next('tools/call')
  const updated = f.locator('footer').getByTitle('Last updated')
  const before = await updated.innerText()
  await f.getByRole('button', { name: 'Pause updates' }).click()
  await f.getByText('Updates paused').waitFor()
  const cursor = 'n'.repeat(32)
  await p.send({ id: poll.id, result: result({
    ok: true, session: 'alpha', cursor, skipped: 1, reset: false, more: true,
    turns: [{ id: 't1', number: 1, status: 'running', startedAt,
      usage: { total: 1200000, input: 1100000, output: 100000 } }],
    events: [event(1, { status: 'failed' }), event(2)], updatedAt: Date.now() + 5000,
  }) })
  await p.quiet()
  assert.equal(await f.locator('li').count(), 1)
  assert.equal(await f.locator('li .meta span').innerText(), 'Running')
  assert.equal(await f.locator('sup').count(), 0)
  assert.equal(await updated.innerText(), before)
  assert.equal(await count.innerText(), '99.9k')
  assert.doesNotMatch(await f.locator('footer').innerText(), /skipped/)
  await f.getByRole('button', { name: 'Resume updates' }).click()
  const next = await p.next('tools/call')
  assert.deepEqual(next.params.arguments, { cursor })
  assert.equal(await f.locator('li').count(), 2)
  assert.equal(await f.locator('sup').innerText(), '1')
  assert.notEqual(await updated.innerText(), before)
  assert.equal(await count.innerText(), '1.2M')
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
  const rows = Array.from({ length: 30 }, (_, i) => event(i, { title: 'Tool ' + i }))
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
  await button('Plugin 1').click()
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
  assert.ok(await f.locator('footer').evaluate(el => el.scrollWidth <= el.clientWidth), 'footer fits at 266px')
  const tops = await f.locator('nav button').evaluateAll(buttons => buttons.map(b => b.getBoundingClientRect().top))
  assert.equal(new Set(tops).size, 1, 'filters stay on one line at 266px')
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
  await f.locator('li').getByText('Interrupted', { exact: true }).waitFor()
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
  await f.getByRole('button', { name: 'Plugin' }).click()
  await f.getByText('No events match this filter.', { exact: true }).waitFor()
  await arrive(4)
  assert.equal(await turns.inputValue(), 't1')
  assert.deepEqual(p.errors, [])
})

test('compact follows the newest child across pages and returns to it from history', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  const earlier = f.getByRole('button', { name: 'Show earlier events' })
  const jump = f.getByRole('button', { name: 'Jump to latest' })
  const agent = { kind: 'agent', agentId: 'a1', title: 'Subagent · tester' } as const
  const skill = { kind: 'skill', skillName: 'lint', title: 'lint' } as const
  const middle = Array.from({ length: 101 }, (_, i) => event(i + 1, { title: 'Tool ' + i }))
  for (const [start, end, label] of [
    [event(0, agent), event(102, { ...agent, status: 'running' }), 'Follow-up 1'],
    [event(0, skill), event(102, { ...skill, title: 'lint failed', status: 'failed' }), 'lint failed'],
    [event(0), event(102, { ...agent, parentId: 'e0' }), 'Subagent · tester'],
  ] as const) {
    const data = snapshot('alpha', [start, ...middle, end])
    if (start.kind === 'agent') await p.enter(data)
    else {
      await p.page.clock.fastForward(1100)
      await p.send({ id: (await p.next('tools/call')).id, result: data })
    }
    const latest = f.locator('summary strong').filter({ hasText: label })
    const inView = () => latest.evaluate(el => {
      const rect = el.getBoundingClientRect()
      const pane = el.closest('.scroll')!.getBoundingClientRect()
      return rect.top >= pane.top && rect.bottom <= pane.bottom
    })
    await latest.waitFor()
    assert.ok(await inView(), label)
    await f.locator('.scroll > ol > li').last().getByRole('button').click()
    assert.equal(await latest.count(), 0)
    await earlier.click()
    await f.locator('.scroll').evaluate(el => el.scrollTop = 50)
    await jump.click()
    await jump.waitFor({ state: 'hidden' })
    assert.ok(await inView(), label)
    assert.equal(await f.locator('.scroll > ol > li').count(), 100)
  }
  assert.deepEqual(p.errors, [])
})

test('expanded compact issues retain offset and duration across the narrow breakpoint', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  const states = ['failed', 'interrupted', 'waiting', 'completed'] as const
  await p.enter(snapshot('alpha', states.map((status, i) =>
    event(i + 1, { status, durationMs: 4300, title: 'Task ' + i }))))
  for (const state of states) await f.locator('summary:has(.node.' + state + ')').press('Enter')
  for (const width of [266, 315, 316, 440]) {
    await p.page.setViewportSize({ width, height: 720 })
    const rows = f.locator('details[open]')
    assert.equal(await rows.count(), states.length)
    for (const [i, row] of (await rows.allInnerTexts()).entries()) {
      assert.ok(row.includes('+00:0' + (i + 1)), row)
      assert.equal(row.split('4.3 s').length, 2, width + 'px ' + row)
    }
    assert.ok(await f.locator('.scroll, summary').evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth)))
  }
  assert.deepEqual(p.errors, [])
})

test('compact actions, agent tree, issue drilldown and a stable turn overview in both views', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  const rows = [
    event(0, { kind: 'turn', phase: 'turnStart', title: 'Turn started', durationMs: undefined }),
    event(1, { title: 'functions.exec', action: 'Run script', wrapper: true, durationMs: 449 }),
    event(2, { title: 'Shell · ls', action: 'List files', durationMs: 418, parentId: 'e1' }),
    event(3, { title: 'Shell · npm', action: 'Install dependencies', durationMs: 12_400 }),
    event(16, { title: 'Shell · npm', action: 'Build project', durationMs: 2100 }),
    event(19, { title: 'review · Instructions read', phase: 'skillReadConfirmed', kind: 'skill', skillName: 'review' }),
    event(20, { title: 'Subagent · timeline', agentId: 'a1', kind: 'agent', durationMs: 14_200 }),
    event(21, { title: 'Subagent · panel', agentId: 'a2', kind: 'agent', status: 'running', durationMs: undefined }),
    event(22, { title: 'Subagent · integration', agentId: 'a3', kind: 'agent', durationMs: 28_700 }),
    event(24, { title: 'functions.exec', action: 'Run script', wrapper: true }),
    event(25, { title: 'Shell · npm', action: 'Run type check', status: 'failed', durationMs: 1200, parentId: 'e24' }),
    event(27, { title: 'File edit', action: 'Edit files', durationMs: 385 }),
    event(33, { title: 'Shell · npm', action: 'Run unit tests', durationMs: 19_200 }),
    event(53, { title: 'Shell · npm', action: 'Run integration tests', status: 'running', durationMs: undefined }),
    event(54, { title: 'Plan progress · 3/5', kind: 'system', plan: { completed: 3, total: 5 },
      status: 'running', durationMs: undefined }),
  ]
  await p.enter(snapshot('alpha', rows))
  await f.locator('summary').getByText('Run integration tests').waitFor()
  assert.doesNotMatch(await f.locator('.overview').innerText(), /Current|Run integration tests/)
  const counts = f.getByLabel('Activity counts')
  assert.deepEqual(await counts.locator('span').allInnerTexts(), ['8 completed', '2 running', '1 failed'])
  assert.equal(await f.getByRole('progressbar').getAttribute('max'), '5')
  assert.equal(await f.locator('li.tool').count(), 7)
  assert.equal(await f.locator('li.group.agent ol li').count(), 3)
  assert.match(await f.locator('li.group.agent .branch').innerText(), /2\/3 done/)
  assert.equal(await f.locator('ol').first().getByText('Plan progress · 3/5').count(), 0)
  assert.doesNotMatch(await f.locator('ol').first().innerText(), /functions\.exec|Shell/)
  const tree = f.getByRole('button', { name: /Subagents.*2\/3/ })
  if (process.env.PULSE_PREVIEWS === '1') {
    await mkdir('dist', { recursive: true })
    await p.page.setViewportSize({ width: 372, height: 753 })
    for (const theme of ['light', 'dark']) {
      await p.send({ method: 'ui/notifications/host-context-changed', params: { theme } })
      await f.locator('html[data-theme=' + theme + ']').waitFor()
      await p.page.screenshot({ path: 'dist/preview-' + theme + '.png' })
    }
  }
  await tree.click()
  await f.locator('li.tool').getByText('Run type check').click()
  await f.getByText(/Via functions.exec/).first().waitFor({ state: 'attached' })
  const opened = f.locator('li.tool details[open]')
  assert.match(await opened.innerText(), /Via functions.exec · Completed/)
  await p.page.clock.fastForward(1100)
  const poll = await p.next('tools/call')
  const delta = snapshot('alpha', [{ ...rows[7], status: 'completed', durationMs: 40_000 }], false)
  await p.send({ id: poll.id, result: delta })
  await f.getByText('3/3 done').waitFor()
  assert.equal(await f.locator('.branch').getAttribute('aria-expanded'), 'false')
  assert.match(await opened.innerText(), /Run type check/)
  const saved = await counts.innerText()
  await f.getByRole('button', { name: 'Switch to detailed view' }).click()
  assert.equal(await f.locator('li.tool').count(), 9)
  assert.equal(await f.locator('summary').getByText('functions.exec').count(), 2)
  assert.doesNotMatch(await f.locator('.overview').innerText(), /Current|Run integration tests/)
  assert.equal(await counts.innerText(), saved)
  await f.getByRole('button', { name: 'Switch to compact view' }).click()
  await f.getByRole('button', { name: /Issues/ }).click()
  assert.equal(await f.locator('ol li').count(), 1)
  assert.match(await f.locator('summary').innerText(), /Run type check/)
  assert.equal(await counts.innerText(), saved)
  assert.deepEqual(p.errors, [])
})

test('nested skills, follow-up intervals, history notice and narrow width', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  await p.page.setViewportSize({ width: 266, height: 550 })
  const agent = { kind: 'agent', agentId: 'a1', title: 'Subagent · review' } as const
  const skill = { kind: 'skill', skillName: 'lint', title: 'lint' } as const
  await p.enter(snapshot('alpha', [
    event(1, { ...skill, phase: 'skillSelected', status: 'unknown' }),
    event(2, { ...skill, phase: 'skillReadConfirmed' }),
    event(3, agent), event(4, { ...agent, status: 'failed' }),
    event(5, { status: 'waiting', title: 'Waiting for approval', durationMs: undefined }),
    event(6, { status: 'running', title: 'Run script', durationMs: undefined }),
  ]))
  await f.locator('summary').getByText('Waiting for approval').waitFor()
  assert.doesNotMatch(await f.locator('.overview').innerText(), /Waiting for approval/)
  assert.equal(await f.getByLabel('Activity counts').locator('.waiting').innerText(), '1 waiting')
  assert.equal(await f.getByRole('progressbar').count(), 0)
  assert.equal(await f.locator('.group.skill li').count(), 2)
  assert.match(await f.locator('.group.agent').innerText(), /Follow-up 1/)
  const filters = f.getByRole('navigation', { name: 'Filter events' })
  assert.ok(await filters.getByRole('button', { name: 'Subagents 2', exact: true }).isVisible())
  assert.ok(await f.locator('main,nav,.scroll').evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth)))
  await p.page.clock.fastForward(1100)
  const update = await p.next('tools/call')
  await p.send({ id: update.id, result: result({
    ok: true, session: 'alpha', cursor: 'alpha'.padEnd(32, '0'), reset: false, more: false,
    turns: [{ id: 't2', number: 2, status: 'running', startedAt }],
    events: [event(7, { turnId: 't2', action: 'Run tests' })], updatedAt: Date.now(), skipped: 0,
  }) })
  await f.locator('summary').getByText('Run tests').waitFor()
  assert.deepEqual(await filters.getByRole('button').allInnerTexts(), ['All', 'Plugin', 'Subagents', 'Issues'])
  await f.getByLabel('Select turn').selectOption('t1')
  await filters.getByRole('button', { name: 'Plugin 2', exact: true }).click()
  assert.equal(await f.locator('.group.skill .branch .activity-badge').innerText(), 'Skill')
  await f.getByRole('button', { name: /Follow latest.*Turn 2/ }).click()
  await f.locator('summary').getByText('Run tests').waitFor()
  assert.deepEqual(p.errors, [])
})

test('invalid semantic labels and impossible plans never render', async t => {
  const p = await panel(t)
  const mixed = snapshot('alpha', [event(3, { action: 'Run tests' })])
  await p.enter(mixed)
  const call = await p.next('tools/call')
  await p.send({ id: call.id, result: snapshot('alpha', [
    event(1, { plan: { completed: 9, total: 2 }, title: 'private-marker' }),
  ], false) })
  await p.frame.getByText(/Unexpected response/).waitFor()
  assert.doesNotMatch(await p.frame.locator('main').innerText(), /private-marker|Run tests/)
  await p.send(input)
  await p.send({ id: await p.reopen(), result: snapshot('alpha', [
    event(1, { action: 'private-marker' as PulseEvent['action'] }),
  ]) })
  await p.frame.getByText(/Unexpected response/).waitFor()
  assert.doesNotMatch(await p.frame.locator('main').innerText(), /private-marker/)
  for (const invalid of [
    { pluginName: '/private-marker' }, { observation: true },
    { mcpMethodId: 'm1', family: 'shell', parentId: 'e2' },
    { mcpMethodId: 'private-marker', family: 'mcp', parentId: 'e2' },
    { family: 'mcp', phase: 'mcpRequested', observation: true, parentId: 'e2', status: 'completed' },
    { family: 'mcp', phase: 'mcpRequested', observation: true, status: 'unknown' },
    { family: 'shell', phase: 'mcpRequested', observation: true, parentId: 'e2', status: 'unknown' },
  ] as const) {
    await p.send(input)
    await p.send({ id: await p.reopen(), result: snapshot('alpha', [event(1, { title: 'private-marker', ...invalid })]) })
    await p.frame.getByText(/Unexpected response/).waitFor()
    assert.doesNotMatch(await p.frame.locator('main').innerText(), /private-marker/)
  }
  assert.deepEqual(p.errors, [])
})

test('successful repeats stay expandable while polling and never hide a failure or active command', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  const uiCall = (n: number, patch: Partial<PulseEvent> = {}) => event(n, {
    title: 'MCP · cua_repl · js', family: 'mcp', action: 'Computer use', durationMs: n * 19, ...patch,
  })
  const actions = Array.from({ length: 10 }, (_, n) => uiCall(n + 1))
  await p.enter(snapshot('alpha', actions))
  const run = f.getByRole('button', { name: /Computer use.*10 calls/ })
  await run.waitFor()
  assert.equal(await run.getAttribute('aria-expanded'), 'false')
  assert.equal(await f.locator('li.tool').count(), 1)
  await run.click()
  assert.equal(await f.locator('li.tool summary').count(), 10)
  await f.locator('li.tool summary').nth(1).click()
  const opened = f.locator('li.tool details[open]')
  assert.match(await opened.innerText(), /MCP · cua_repl · js/)
  await p.page.clock.fastForward(1100)
  const update = await p.next('tools/call')
  await p.send({ id: update.id, result: snapshot('alpha', [
    uiCall(11), uiCall(12, { status: 'failed' }), uiCall(13, { status: 'running', durationMs: undefined }),
  ], false) })
  const more = f.getByRole('button', { name: /Computer use.*11 calls/ })
  await more.waitFor()
  assert.equal(await more.getAttribute('aria-expanded'), 'true')
  assert.match(await opened.innerText(), /38 ms/)
  await more.click()
  assert.equal(await f.locator('li.tool').count(), 3)
  assert.equal(await f.locator('summary .node.failed').count(), 1)
  assert.equal(await f.locator('summary .node.running').count(), 1)
  const counts = f.getByLabel('Activity counts')
  assert.deepEqual(await counts.locator('span').allInnerTexts(), ['11 completed', '1 running', '1 failed'])
  await f.getByRole('button', { name: 'Switch to detailed view' }).click()
  assert.equal(await f.locator('li.tool').count(), 13)
  assert.deepEqual(await counts.locator('span').allInnerTexts(), ['11 completed', '1 running', '1 failed'])
  await f.getByRole('button', { name: /Issues/ }).click()
  assert.equal(await f.locator('li.tool').count(), 1)
  assert.deepEqual(p.errors, [])
})

test('compact keeps the next click target stable when hovering a completed skill', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  await p.page.setViewportSize({ width: 296, height: 552 })
  await p.enter(snapshot('alpha', [
    event(1, { kind: 'skill', pluginName: 'report', skillName: 'check', phase: 'skillReadConfirmed',
      title: 'check · Instructions read', durationMs: 0 }),
    event(2, { action: 'Run unit tests', status: 'running', durationMs: undefined }),
  ]))
  const skill = f.locator('li.skill summary')
  const next = f.locator('li.tool summary')
  const weight = () => skill.locator('strong').evaluate(el => getComputedStyle(el).fontWeight)
  const initial = await weight()
  const target = await next.boundingBox()
  assert.ok(target)
  await skill.hover()
  assert.deepEqual(await next.boundingBox(), target)
  assert.equal(await weight(), initial)
  await p.page.mouse.click(target.x + target.width / 2, target.y + target.height / 2)
  assert.equal(await f.locator('details[open] strong').innerText(), 'Run unit tests')
  assert.deepEqual(p.errors, [])
})

test('compact reveals short successful timings and row arrows on hover, focus and expansion', async t => {
  const p = await panel(t)
  const f = p.frame
  await p.page.emulateMedia({ reducedMotion: 'reduce' })
  await p.enter(snapshot('alpha', [
    event(1, { title: 'Shell · ls', durationMs: 1 }),
    event(2, { title: 'Shell · cat', durationMs: 0 }),
    event(3, { title: 'Shell · git', status: 'failed', durationMs: 0 }),
    event(4, { action: 'Edit files' }), event(5, { action: 'Edit files' }),
  ]))
  const row = f.locator('summary').filter({ hasText: 'Shell · cat' })
  const opacity = (elements = row.locator('.meta time, .arrow')) =>
    elements.evaluateAll(els => els.map(el => getComputedStyle(el).opacity))
  await row.waitFor()
  assert.equal(await row.locator('.meta time').innerText(), '<1 ms')
  assert.deepEqual(await opacity(), ['0', '0'])
  assert.deepEqual(await opacity(f.locator('summary .meta time')), ['1', '0', '1'])
  assert.deepEqual(await opacity(f.locator('.branch > svg')), ['1'])
  const bounds = await row.boundingBox()
  await row.hover()
  assert.deepEqual(await opacity(), ['1', '1'])
  assert.deepEqual(await row.boundingBox(), bounds)
  await f.locator('header').hover()
  assert.deepEqual(await opacity(), ['0', '0'])
  await f.locator('summary').first().press('Tab')
  assert.deepEqual(await opacity(), ['1', '1'])
  await row.press('Enter')
  await row.press('Tab')
  assert.deepEqual(await opacity(), ['1', '1'])
  await row.press('Enter')
  await f.getByRole('button', { name: 'Switch to detailed view' }).click()
  assert.deepEqual(await opacity(), ['1', '1'])
  assert.deepEqual(p.errors, [])
})

test('compact group times follow the newest event even when a nested update arrives while collapsed', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  await p.page.setViewportSize({ width: 440, height: 720 })
  const skill = { kind: 'skill', skillName: 'review', title: 'review · Instructions read' } as const
  const agent = { kind: 'agent', title: 'Subagent · reviewer' } as const
  await p.enter(snapshot('alpha', [
    event(1, { ...agent, agentId: 'a1' }), event(2, skill),
    event(3, { ...agent, agentId: 'a2' }), event(4, skill),
  ]))
  const groups = f.locator('.branch')
  const agents = f.locator('.group.agent > .branch')
  await agents.waitFor()
  assert.deepEqual(await groups.locator('.group-when time').allInnerTexts(), ['+00:03', '+00:04'])
  assert.equal(await groups.locator('.offset').count(), 0)
  await agents.click()
  await p.page.clock.fastForward(1100)
  const poll = await p.next('tools/call')
  await p.send({ id: poll.id, result: snapshot('alpha', [
    event(5, { ...agent, agentId: 'a3', parentId: 'e1', status: 'running', durationMs: undefined }),
  ], false) })
  await f.getByRole('button', { name: /Subagents.*Latest\s*\+00:05.*2\/3 done/ }).waitFor()
  assert.equal(await agents.getAttribute('aria-expanded'), 'false')
  assert.deepEqual(await groups.locator('.group-when time').allInnerTexts(), ['+00:04', '+00:05'])
  await agents.click()
  assert.deepEqual(await f.locator('.group.agent summary .offset').allInnerTexts(), ['+00:03', '+00:01', '+00:05'])
  assert.equal(await agents.locator('.group-when').isVisible(), true)
  await p.page.setViewportSize({ width: 439, height: 720 })
  assert.equal(await agents.locator('.group-when').isVisible(), false)
  await f.getByRole('button', { name: 'Switch to detailed view' }).click()
  assert.equal(await f.locator('.group-when').count(), 0)
  assert.deepEqual(await f.locator('summary > time').allInnerTexts(), ['+00:01', '+00:02', '+00:03', '+00:04', '+00:05'])
  assert.deepEqual(p.errors, [])
})

test('compact timestamps use wide space and collapse on narrow screens with long titles', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  await p.page.setViewportSize({ width: 577, height: 903 })
  const rows = [
    event(0, { kind: 'turn', phase: 'turnStart', title: 'Turn started', durationMs: undefined }),
    event(1, { title: 'Shell · ls', action: 'Inspect workspace', family: 'shell', durationMs: 418 }),
    event(3, { title: 'Shell · npm', action: 'Install dependencies', family: 'shell', durationMs: 12_400 }),
    event(16, { title: 'Shell · npm', action: 'Build project', family: 'shell', durationMs: 2100 }),
    event(19, { title: 'review · Instructions read', phase: 'skillReadConfirmed', kind: 'skill', skillName: 'review' }),
    event(20, { title: 'Subagent · timeline', agentId: 'a1', kind: 'agent', durationMs: 14_200 }),
    event(21, { title: 'Subagent · panel', agentId: 'a2', kind: 'agent', status: 'running', durationMs: undefined }),
    event(22, { title: 'Subagent · integration', agentId: 'a3', kind: 'agent', durationMs: 28_700 }),
    ...Array.from({ length: 10 }, (_, i) => event(i + 23, {
      title: 'MCP · cua_repl · js', family: 'mcp', action: 'Computer use', durationMs: 124 + i,
    })),
    event(33, { title: 'Shell · npm', action: 'Run type check', status: 'failed', durationMs: 1200 }),
    event(35, { title: 'File edit', action: 'Edit files', durationMs: 385 }),
    event(351, { at: startedAt + 35_650, title: 'File edit', action: 'Edit files', durationMs: 123 }),
    event(36, { title: 'Shell · git', action: 'Inspect changes', durationMs: 0 }),
    event(37, { title: 'Shell · npm', action: 'Run unit tests', durationMs: 13_100 }),
    event(52, { title: 'Shell · npm', action: 'Run integration tests', status: 'running', durationMs: undefined }),
    event(54, { title: 'Plan progress · 3/5', kind: 'system', plan: { completed: 3, total: 5 },
      status: 'running', durationMs: undefined }),
  ]
  const usage = { total: 126400, input: 118200, output: 8200, cached: 96500, reasoning: 5100 }
  await p.enter(snapshot('alpha', rows, true, usage))
  await f.locator('summary').getByText('Run integration tests').waitFor()
  assert.equal(await f.locator('li.tool.group').count(), 2)
  assert.equal(await f.locator('summary .offset').first().isVisible(), true)
  assert.deepEqual(await f.locator('li.tool.group .group-when time').allInnerTexts(), ['+00:32', '+00:35'])
  assert.equal(await f.getByText('<1 ms', { exact: true }).evaluate(el => getComputedStyle(el).opacity), '0')
  const fits = async () => assert.ok(await f.locator('main,nav,.scroll,.branch,summary').evaluateAll(
    els => els.every(el => el.scrollWidth <= el.clientWidth)))
  await fits()
  if (process.env.PULSE_PREVIEWS === '1') {
    await mkdir('dist', { recursive: true })
    for (const [width, height] of [[754, 1034], [577, 903], [372, 824]]) {
      await p.page.setViewportSize({ width, height })
      for (const theme of ['light', 'dark']) {
        await p.send({ method: 'ui/notifications/host-context-changed', params: { theme } })
        await f.locator('html[data-theme=' + theme + ']').waitFor()
        await p.page.screenshot({ path: 'dist/compact-' + width + '-' + theme + '.png' })
      }
    }
    await p.page.setViewportSize({ width: 340, height: 824 })
    await f.getByRole('button', { name: 'Show token usage' }).click()
    await f.getByRole('heading', { name: 'Pulse' }).hover()
    await p.page.screenshot({ path: 'dist/usage.png' })
    await f.getByRole('button', { name: 'Show turn duration' }).hover()
    await f.getByRole('tooltip').waitFor()
    await p.page.screenshot({ path: 'dist/usage-details.png' })
    await f.getByRole('button', { name: 'Show turn duration' }).click()
  }
  await p.page.setViewportSize({ width: 266, height: 540 })
  assert.equal(await f.locator('summary .offset').first().isVisible(), false)
  await fits()
  await p.page.clock.fastForward(1100)
  const poll = await p.next('tools/call')
  const long = Array.from({ length: 3 }, (_, i) => event(i + 55, { title: 'MCP · documentation · locate_external_reference' }))
  await p.send({ id: poll.id, result: snapshot('alpha', long, false) })
  await f.getByRole('button', { name: /locate_external_reference/ }).click()
  await fits()
  assert.deepEqual(p.errors, [])
})

test('an edit pair folds on completion, retains evidence and separates again after a late failure', async t => {
  const p = await panel(t, undefined, true)
  const f = p.frame
  const edit = (id: number, status: PulseEvent['status']) => event(id, {
    title: 'File edit', action: 'Edit files', status, durationMs: status === 'running' ? undefined : id * 71,
  })
  const push = async (entries: PulseEvent[]) => {
    await p.page.clock.fastForward(1100)
    const poll = await p.next('tools/call')
    await p.send({ id: poll.id, result: snapshot('alpha', entries, false) })
  }
  await p.enter(snapshot('alpha', [
    edit(1, 'completed'), edit(2, 'running'),
    event(3, { title: 'request_user_input_async', action: 'Request user input', status: 'unknown' }),
  ]))
  const group = f.getByRole('button', { name: /Edit files.*2 edits/ })
  await f.locator('summary .node.running').waitFor()
  assert.equal(await group.count(), 0)
  await push([edit(2, 'completed'), edit(2, 'completed')])
  await group.waitFor()
  assert.equal(await group.getAttribute('aria-expanded'), 'false')
  const overview = f.getByLabel('Activity counts')
  assert.deepEqual(await overview.locator('span').allInnerTexts(), ['2 completed', '1 unknown'])
  await group.click()
  const members = f.locator('li.group.tool ol summary')
  assert.equal(await members.count(), 2)
  assert.deepEqual(await members.locator('.meta time').allInnerTexts(), ['71 ms', '142 ms'])
  await members.first().click()
  await f.getByText('File edit · Tool call', { exact: true }).first().waitFor()
  await f.locator('summary').getByText('Request user input').click()
  await f.getByText('The log does not confirm the outcome of this call.').waitFor()
  await f.getByRole('button', { name: 'Switch to detailed view' }).click()
  assert.equal(await f.locator('li.tool summary').count(), 3)
  await f.getByRole('button', { name: 'Switch to compact view' }).click()
  await group.waitFor()
  await push([edit(2, 'failed'), event(4, { title: 'Shell · npm', action: 'Check types and run tests' })])
  await f.locator('summary .node.failed').waitFor()
  assert.equal(await group.count(), 0)
  await f.locator('summary').getByText('Check types and run tests').waitFor()
  await f.getByRole('button', { name: /Issues/ }).click()
  assert.equal(await f.locator('li.tool').count(), 1)
  assert.match(await f.locator('summary').innerText(), /Edit files/)
  assert.deepEqual(p.errors, [])
})
