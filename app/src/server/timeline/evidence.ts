import type { Status } from '../../shared/protocol.js'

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

// Only short identifiers from typed fields may leave this module. Never use
// error messages, command parameters, text summaries or generic display names.
export function label(v: unknown) {
  if (typeof v !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._:-]{0,47}$/.test(v)) return ''
  if (/^(sk[-_]|gh[pousr]_|github_pat_|AKIA|xox[bpar]-)|[\da-f]{8}-[\da-f]{4}-|[\da-f]{20}|[\w]{32}/i.test(v)) return ''
  if (/^[A-Z]+_[A-Z0-9_]+$|^eyJ[\w-]+\./.test(v)) return ''
  return v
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

export type Skill = { name: string, action: 'read' | 'script', via: string }
export type Tool = {
  title: string
  skill?: Skill
  ignore?: boolean
  execution?: 'process' | 'script' | 'wait'
  waitCell?: string
}

export function skillName(v: unknown) {
  return label(key(v).replace(/@[a-f0-9]{6,64}$/i, ''))
}

function read(args: Fields, via: string): Skill | undefined {
  if (args.resource != null && args.resource !== 'SKILL.md') return
  return { name: skillName(args.package ?? args.name), action: 'read', via }
}

// Only recognize one direct invocation, with a literal package and no
// arbitrary control flow. In particular, a quoted example isn't an invocation.
function wrapper(code: unknown): Skill | undefined {
  if (typeof code !== 'string' || code.length > 1024) return
  const statements = code.trim().replace(/\s+/g, ' ').replace(/;$/, '').split(/ *; */)
  let expr = statements[0]
  const binding = /^(?:const|let|var) (\w+) ?= ?/.exec(expr)
  if (statements.length > 2) return
  if (statements.length === 2) {
    const print = /^text\((\w+)(?:\.contents)?\)$/.exec(statements[1])
    if (!binding || !print || binding[1] !== print[1]) return
  }
  if (binding) expr = expr.slice(binding[0].length)
  else if (expr.startsWith('text(') && expr.endsWith(')')) expr = expr.slice(5, -1).trim()
  if (expr.startsWith('(') && expr.endsWith(').contents')) expr = expr.slice(1, -10).trim()
  const literal = /^await tools\.skills(?:__|\.)read\( ?\{ ?(?:"package"|'package'|package) ?: ?(["'])([\w.:@-]+)\1 ?(?:, ?(?:"resource"|'resource'|resource) ?: ?(["'])SKILL\.md\3 ?)?\} ?\)$/
  const match = literal.exec(expr)
  if (match) return read({ package: match[2] }, 'tools.skills__read')
}

const programs = new Set(('cat head tail sed grep rg awk find ls git pwd cd npm npx pnpm yarn bun deno ' +
  'python python3 node ruby java go cargo rustc swift swiftc xcodebuild xcrun make cmake gradle mvn ' +
  'sh bash zsh fish curl wget tar zip unzip mkdir cp mv rm chmod wc sort jq diff echo printf').split(' '))

function shell(command: unknown): Tool {
  // Refuse composite commands for skill attestation. A successful pipeline
  // or a successful later command doesn't prove that SKILL.md was read.
  const argv = Array.isArray(command) ? command : []
  const line = typeof command === 'string' ? command :
    /(?:^|\/)(?:ba|z)?sh$/.test(key(argv[0])) && /^-[a-z]*c$/.test(key(argv[1])) ? argv[2] : undefined
  const simple = typeof line === 'string' && line.length <= 4096
  const parts = simple ? line.trim().split(/\s+/) : argv
  const program = key(parts[0]).split('/').pop() ?? ''
  const title = programs.has(program) ? 'Shell · ' + program : 'Shell'
  if (simple && /[;&|<>\n`$()\\#*?]/.test(line)) return { title }
  const operand = (i: number) => key(parts[i]).replace(/^(['"])([^'"]+)\1$/, '$2')
  let index = -1
  if (program === 'cat') index = parts[1] === '--' ? 2 : 1
  if (program === 'head' || program === 'tail') index = parts[1] === '-n' && /^[1-9]\d*$/.test(key(parts[2])) ? 3 : 1
  if (program === 'sed' && parts[1] === '-n' && /^\d+(,\d+)?p$/.test(operand(2))) index = 3
  if (index > 0 && parts.length === index + 1 && /(?:^|\/)SKILL\.md$/.test(operand(index))) {
    const name = skillName(operand(index).match(/(?:^|\/)skills\/(?:\.system\/)?([^/]+)\/SKILL\.md$/)?.[1])
    return { title, skill: { name, action: 'read', via: program + ' SKILL.md' } }
  }
  const file = operand(['python', 'python3', 'node', 'ruby', 'bash', 'sh', 'zsh'].includes(program) ? 1 : 0)
  const script = file.match(/(?:^|\/)skills\/(?:\.system\/)?([^/]+)\/scripts\/[\w.-]+$/)
  if (script && !file.includes('..')) {
    return { title, skill: { name: skillName(script[1]), action: 'script', via: 'Skill scripts' } }
  }
  return { title }
}

export function identify(p: Fields, type: string): Tool | undefined {
  const invocation = fields(p.invocation)
  const tool = key(p.name ?? p.tool ?? invocation.tool)
  const namespace = key(p.namespace)
  const name = namespace && !tool.includes('.') ? namespace + '.' + tool : tool
  const mcp = tool.match(/^mcp__(.+)__(.+)$/)
  const server = key(p.server ?? invocation.server ?? mcp?.[1])
  const method = mcp?.[2] ?? tool
  if (/(?:^|\.)(?:open_pulse|get_pulse_updates)$/.test(method)
      || [p, fields(p.output), fields(p.result)].some(v => fields(v._meta).pulse != null)) {
    return { title: '', ignore: true }
  }
  const args = parse(p.arguments ?? invocation.arguments)
  if (['skills.read', 'skills__read'].includes(name) || (server === 'skills' && method === 'read')) {
    return { title: 'skills.read', skill: read(args, 'skills.read') }
  }
  if (server || type.startsWith('mcptoolcall')) {
    const title = ['MCP', label(server), label(method)].filter(Boolean).join(' · ')
    return { title }
  }
  if (['exec_command', 'shell', 'shell_command', 'functions.exec_command'].includes(name)
    || ['commandexecution', 'localshellcall', 'execcommandbegin', 'execcommandend'].includes(type)) {
    return { ...shell(p.command ?? fields(p.action).command ?? args.cmd ?? args.command), execution: 'process' }
  }
  if (name === 'write_stdin' || name === 'functions.write_stdin') return { title: name, execution: 'process' }
  if (type.startsWith('patchapply') || type === 'filechange' || name === 'apply_patch') return { title: 'File edit' }
  if (type.startsWith('websearch') || name === 'web_search') return { title: 'Web search' }
  if (type.startsWith('toolsearch')) return { title: 'Tool search' }
  if (name === 'functions.exec' || ['exec', 'code_mode'].includes(name)) {
    return { title: 'functions.exec', execution: 'script', skill: wrapper(p.input ?? args.code ?? p.arguments) }
  }
  if (name === 'wait' || name === 'functions.wait') {
    const cell = key(args.cell_id)
    return { title: name, execution: 'wait', waitCell: /^[\w-]{1,64}$/.test(cell) ? cell : undefined }
  }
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
  const failed = rejection.test(text) || script?.[1] === 'failed'
    || !!(p.error || result.Err || result.isError || result.is_error || fields(result.Ok).isError
    || obj.error || obj.isError || obj.is_error) || p.success === false || obj.success === false
    || (exit != null && exit !== 0)
  const running = !!(script?.[2] || process?.[2]) || (isProcess && exit == null && Number.isSafeInteger(obj.session_id))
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
  return { state, read, success, script: !!script, cell: script?.[2] }
}
