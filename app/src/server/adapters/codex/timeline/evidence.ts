import type { Action, Status } from '../../../../shared/protocol.js'
import { literalKey, wrapperCommands } from './commands.js'
import { label, pluginName, skillIdentity, skillPath } from './identifiers.js'
import { parsedReads, shellReads, type Read } from './skill-reads.js'
import { classify, classifyCompound, parsedAction } from './semantics.js'

export type Fields = Record<string, unknown>
export const fields = (v: unknown): Fields =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {}

// Log discriminants can be snake_case, camelCase or PascalCase.
export const tag = (v: unknown) =>
  typeof v === 'string' && v.length <= 80 ? v.replace(/_/g, '').toLowerCase() : ''

export function key(v: unknown) {
  return typeof v === 'string' && v.length <= 256 ? v : ''
}

export function ms(v: unknown) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v < 8.64e15 ? v : undefined
}

export function duration(p: Fields) {
  const d = fields(p.duration)
  const sec = ms(d.secs), ns = ms(d.nanos)
  return ms(p.duration_ms ?? p.durationMs)
    ?? (sec != null && ns != null ? ms(sec * 1000 + Math.floor(ns / 1e6)) : undefined)
}

function parse(v: unknown): Fields {
  if (typeof v !== 'string') return fields(v)
  if (v.length > 512 * 1024 || !v.trimStart().startsWith('{')) return {}
  try { return fields(JSON.parse(v)) } catch { return {} }
}

export function status(v: unknown): Status {
  switch (tag(v)) {
    case 'inprogress': case 'running': case 'started': case 'pendinginit': return 'running'
    case 'complete': case 'completed': case 'success': case 'succeeded': return 'completed'
    case 'failed': case 'failure': case 'errored': case 'error': case 'declined': return 'failed'
    case 'aborted': case 'interrupted': case 'cancelled': case 'canceled': return 'interrupted'
    case 'waiting': case 'awaitingapproval': return 'waiting'
    default: return 'unknown'
  }
}

type SkillRead = Read & { targetDigest?: string }
export type Skill = SkillRead & {
  action: 'read' | 'script'
  targetForm?: 'omitted' | 'bare' | 'qualified' | 'both'
}
type Observation = SkillRead | { family: 'mcp', title: string, pluginName?: string, mcpMethod?: string }
export type Tool = {
  title: string
  family?: 'shell' | 'mcp'
  mcpMethod?: string
  action?: Action
  signature?: string
  invocation?: ReturnType<typeof wrapperCommands>
  skill?: Skill
  pluginName?: string
  observations?: Observation[]
  allRequired?: boolean
  ignore?: boolean
  execution?: 'process' | 'script' | 'wait'
  waitCell?: string
  pollProcess?: string
}

function read(args: Fields, via: string): Skill | undefined {
  if (args.resource != null && args.resource !== 'SKILL.md') return
  if (!('package' in args) && !('name' in args)) return { name: '', action: 'read', via, targetForm: 'omitted' }
  const target = key(args.package ?? args.name)
  const identity = skillIdentity(target)
  // Compare an allowlisted qualifier separately so a host can supply it
  // later. Filtered qualifiers and revisions stay inside the private key.
  const literal = identity.pluginName ? target.slice(identity.pluginName.length + 1) : target
  const targetDigest = identity.name ? literalKey(literal) : undefined
  return { ...identity, targetDigest, targetForm: identity.pluginName ? 'qualified' : 'bare', action: 'read', via }
}

const programs = new Set(('cat head tail sed grep rg awk find fd ls tree git pwd cd npm npx pnpm yarn bun deno ' +
  'pytest jest vitest tsc ' +
  'python python3 node ruby java go cargo rustc swift swiftc xcodebuild xcrun make cmake gradle mvn ' +
  'sh bash zsh fish curl wget tar zip unzip mkdir cp mv rm chmod wc sort jq diff echo printf').split(' '))

function shell(command: unknown, cwd?: unknown): Tool {
  const argv = Array.isArray(command) ? command : []
  const line = typeof command === 'string' ? command :
    /(?:^|\/)(?:ba|z)?sh$/.test(key(argv[0])) && /^-[a-z]*c$/.test(key(argv[1])) ? argv[2] : undefined
  const signature = literalKey(line)
  const simple = typeof line === 'string' && line.length <= 4096
  // Ignore a literal working-directory prefix, but never infer an outcome
  // from the first half of a pipeline or an arbitrary list of commands.
  const text = simple ? line.trim().replace(/^cd\s+[\w./-]+\s*&&\s*/, '') : ''
  const parts = simple ? text.split(/\s+/) : argv
  const program = key(parts[0]).split('/').pop() ?? ''
  const title = programs.has(program) ? 'Shell · ' + program : 'Shell'
  const reads = shellReads(line, argv, cwd)
  if (reads?.single) return { title, signature, skill: { ...reads.single, action: 'read' } }
  const details = { title, signature, observations: reads?.reads, allRequired: reads?.allRequired }
  if (simple && /[;&|<>\n`$()\\#*?]/.test(text)) {
    return { ...details, action: classifyCompound(text) }
  }
  const operand = (i: number) => key(parts[i]).replace(/^(['"])([^'"]+)\1$/, '$2')
  const file = operand(['python', 'python3', 'node', 'ruby', 'bash', 'sh', 'zsh'].includes(program) ? 1 : 0)
  const script = /\/scripts\/[\w.-]+$/.test(file) && !file.includes('..') && skillPath(file)
  if (script) return { title, signature, skill: { ...script, action: 'script', via: 'Skill scripts' } }
  return { ...details, action: classify(parts) }
}

function mcpTool(server: string, method: string, pluginId: unknown): Tool {
  // Only the codex_apps namespace encodes a connector in the method.
  // For ordinary servers the plugin id must come from the host record.
  const app = server === 'codex_apps' ? /^([\w-]+?)__(.+)$/.exec(method) : null
  const plugin = pluginName(pluginId ?? app?.[1])
  const title = ['MCP', plugin && (server === plugin || app) ? '' : label(server), label(app?.[2] ?? method)]
    .filter(Boolean).join(' · ')
  // Attribution can arrive after the call. Match the typed endpoint, never
  // the display label (which omits the server when it equals the plugin).
  const parts = app ? [label(server), label(app[1]), label(app[2])] : [label(server), label(method)]
  const mcpMethod = parts.every(Boolean) ? JSON.stringify(parts) : undefined
  const action = server === 'cua_repl' && method === 'js' ? 'Computer use' : undefined
  return { title, family: 'mcp', mcpMethod, action, ...(plugin && { pluginName: plugin }) }
}

// App notifications can be standalone named outputs with no request, call
// ID or even turn. Identify them before selecting a turn or pairing a call.
const hostNotices = new Set(['agent.mcp_app_context', 'agent.mcp_app_sessions', 'agent.mcp_app_state'])
const noticeRecords = new Set([
  'functioncall', 'functioncalloutput', 'customtoolcall', 'customtoolcalloutput', 'dynamictoolcall',
])

export function hostPluginId(p: Fields) {
  const invocation = fields(p.invocation)
  return p.pluginId ?? p.plugin_id ?? invocation.pluginId ?? invocation.plugin_id
}

export function identify(p: Fields, type: string): Tool | undefined {
  const invocation = fields(p.invocation)
  const tool = key(p.name ?? p.tool ?? invocation.tool)
  const namespace = key(p.namespace)
  const name = namespace && !tool.includes('.') ? namespace + '.' + tool : tool
  const mcp = name.match(/^mcp__([\w-]+)\.([\w-]+)$/) ?? tool.match(/^mcp__([\w-]+?)__(.+)$/)
  const server = key(p.server ?? invocation.server ?? mcp?.[1])
  const method = mcp?.[2] ?? tool
  if (!server && noticeRecords.has(type) && (p.namespace == null || p.namespace === '' || p.namespace === 'agent')
      && hostNotices.has(name)) {
    return { title: '', ignore: true }
  }
  if (/(?:^|\.)(?:open_pulse|get_pulse_updates)$/.test(method)
      || [p, fields(p.output), fields(p.result)].some(v => fields(v._meta).pulse != null)) {
    return { title: '', ignore: true }
  }
  const args = parse(p.arguments ?? invocation.arguments)
  if (['skills.read', 'skills__read'].includes(name) || (server === 'skills' && method === 'read')) {
    return { title: 'skills.read', skill: read(args, 'skills.read'), pluginName: pluginName(hostPluginId(p)) }
  }
  if (server || type.startsWith('mcptoolcall')) {
    return mcpTool(server, method, hostPluginId(p))
  }
  if (['exec_command', 'shell', 'shell_command', 'functions.exec_command'].includes(name)
    || ['commandexecution', 'localshellcall', 'execcommandbegin', 'execcommandend'].includes(type)) {
    const command = p.command ?? fields(p.action).command ?? args.cmd ?? args.command
    const summary = shell(command, p.cwd ?? args.workdir ?? args.cwd)
    if (type === 'commandexecution' && !summary.skill) {
      const records = p.parsed_cmd ?? p.parsedCmd
      summary.action ??= parsedAction(records)
      if (command == null) summary.observations = parsedReads(records)
    }
    return { ...summary, family: 'shell', execution: 'process' }
  }
  if (name === 'write_stdin' || name === 'functions.write_stdin') {
    const pollProcess = args.chars === '' && Number.isSafeInteger(args.session_id) ? String(args.session_id) : undefined
    return { title: name, execution: 'process', pollProcess,
      action: args.chars === '' ? 'Check process' : typeof args.chars === 'string' ? 'Send process input' : undefined }
  }
  if (type.startsWith('patchapply') || type === 'filechange' || name === 'apply_patch' || name === 'functions.apply_patch') {
    return { title: 'File edit', action: 'Edit files' }
  }
  if (type.startsWith('websearch') || name === 'web_search') return { title: 'Web search' }
  if (type.startsWith('toolsearch')) return { title: 'Tool search' }
  if (name === 'functions.exec' || ['exec', 'code_mode'].includes(name)) {
    const code = p.input ?? args.code ?? p.arguments
    // Both callbacks run in source order after the entire script validates.
    const requested: Observation[] = []
    let shellReadsLeft = 16
    let hidden = false
    const parsed = wrapperCommands(code, (line, workdir) => {
      const summary = shell(line, workdir)
      // Limit inferred file observations separately. A large file list
      // cannot consume the slots for direct calls later in the script.
      const files = summary.skill?.action === 'read' ? [summary.skill] : summary.observations
      if (files && shellReadsLeft) {
        const batch = files.slice(0, shellReadsLeft)
        requested.push(...batch)
        shellReadsLeft -= batch.length
      }
      return summary.action
    }, request => {
      if (typeof request !== 'string') {
        const skill = read(request, 'tools.skills__read')
        if (skill) requested.push(skill)
        return
      }
      const inner = identify({ name: request }, 'functioncall')
      if (inner?.ignore) hidden = true
      if (inner?.family === 'mcp') {
        requested.push({ family: 'mcp', title: inner.title, pluginName: inner.pluginName, mcpMethod: inner.mcpMethod })
      }
    })
    const first = requested[0]
    if (parsed?.mcp && first && 'family' in first) {
      return { ...first, title: 'Script · ' + first.title, execution: 'script' }
    }
    if (parsed?.reads?.length === 1 && !parsed.compound) {
      return { title: 'functions.exec', execution: 'script', skill: read(parsed.reads[0], 'tools.skills__read') }
    }
    const invocation = parsed?.commands.length ? parsed : undefined
    if (hidden && !invocation && !requested.length) return { title: '', ignore: true }
    return { title: 'functions.exec', execution: 'script', invocation,
      observations: parsed && requested.length ? requested : undefined,
      action: invocation ? 'Run script' : parsed?.action ?? 'Run script' }
  }
  if (name === 'wait' || name === 'functions.wait') {
    const cell = key(args.cell_id)
    return { title: name, action: 'Wait for script', execution: 'wait', waitCell: /^[\w-]{1,64}$/.test(cell) ? cell : undefined }
  }
  if (name === 'request_user_input_async' || name === 'functions.request_user_input_async')
    return { title: name, action: 'Request user input' }
  if (name === 'send_message_to_user_async' || name === 'functions.send_message_to_user_async')
    return { title: name, action: 'Send progress update' }
  if (name === 'clock.sleep') return { title: name, action: 'Wait' }
  if (name) return { title: label(name) || 'Tool call' }
}

const scriptHeader = /^Script (completed|failed|terminated|running with cell ID ([\w-]{1,64}))(?:\nWall time [\d.]+ seconds\nOutput:\n)?$/
const processHeader = /^(?:(?:Chunk ID: [\da-f]+\n)?Wall time: [\d.]+ seconds\n)?Process (?:exited with code (-?\d+)|running with session ID (\d+))\b/
const rejection = /^(?:unsupported (?:custom tool )?call: |failed to parse function arguments: |write_stdin failed: |skill package is not available\b)/

// Keep only typed result facts; drop raw arguments, output and error details.
export function result(p: Fields, tool?: Tool) {
  // The host sends a bare header if a script prints nothing. Otherwise
  // only the first input_text describes the script's execution.
  const items = Array.isArray(p.output) ? p.output : []
  const header = fields(items[0]), value = fields(items[1])
  const text = typeof p.output === 'string' ? p.output : ''
  const codeMode = tool?.execution === 'script' || tool?.execution === 'wait'
  const isProcess = tool?.execution === 'process'
  const script = !tool || codeMode ? scriptHeader.exec(key(header.type === 'input_text' ? header.text : text)) : null
  const process = !tool || isProcess ? processHeader.exec(text) : null
  const obj = codeMode && !tool?.skill ? {} : parse(p.output)
  const metadata = fields(obj.metadata)
  const result = fields(p.result)
  const rawCode = p.exit_code ?? p.exitCode ?? obj.exit_code ?? metadata.exit_code
    ?? process?.[1] ?? /^Exit code: (-?\d+)\b/.exec(text)?.[1]
  const exit = typeof rawCode === 'number' ? rawCode :
    typeof rawCode === 'string' && /^-?\d+$/.test(rawCode) ? Number(rawCode) : undefined
  const rejected = rejection.test(text) || script?.[1] === 'failed'
    || !!(p.error || result.Err || result.isError || result.is_error || fields(result.Ok).isError
    || obj.error || obj.isError || obj.is_error)
  const failed = rejected || p.success === false || obj.success === false || (exit != null && exit !== 0)
  // An exit code does not erase the session ID. A poll that names a
  // different process must never supply the original command's outcome.
  const session = isProcess && Number.isSafeInteger(obj.session_id) ? String(obj.session_id) : undefined
  const running = !!(script?.[2] || process?.[2]) || (exit == null && session != null)
  // Only a recognized direct skill wrapper can attest a read with its output.
  const skill = tool?.skill?.via === 'tools.skills__read' && script?.[1] === 'completed'
    && items.length === 2 && value.type === 'input_text' ? parse(value.text) : obj
  const read = (!tool || tool.skill?.action === 'read')
    && !skill.error && !skill.isError && !skill.is_error && skill.success !== false
    && typeof skill.contents === 'string' && skill.contents.length > 0
    && (skill.resource == null || skill.resource === 'SKILL.md')
  const observed = status(p.status)
  const success = p.success === true || obj.success === true || observed === 'completed'
    || exit === 0 || script?.[1] === 'completed'
  const state: Status = failed || observed === 'failed' ? 'failed' :
    script?.[1] === 'terminated' || observed === 'interrupted' ? 'interrupted' :
    running ? 'running' : observed !== 'unknown' ? observed :
    success || read ? 'completed' : 'unknown'
  // Only the direct, unmodified return of a single exec_command can link
  // a process finishing after its code-mode invocation has returned.
  const printed = tool?.invocation?.directOutput && script?.[1] === 'completed'
    && items.length === 2 && value.type === 'input_text' ? parse(value.text) : {}
  const processId = process?.[2] ?? session ??
    (Number.isSafeInteger(printed.session_id) && printed.exit_code == null ? String(printed.session_id) : undefined)
  const processResult = isProcess && !rejected && (obj.session_id == null || session != null)
    && (exit != null || (state === 'running' && processId != null))
  return { state, read, success, script: !!script, cell: script?.[2], processId, processResult }
}
