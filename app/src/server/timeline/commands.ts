import { createHash } from 'node:crypto'
import { parse, type AnyNode as Node } from 'acorn'
import type { Action } from '../../shared/protocol.js'

// The only thing retained for matching is a digest of an exact literal command.
// This stays inside the reducer and is never included in the view.
export function commandKey(line: unknown) {
  if (typeof line !== 'string' || !line.trim() || line.length > 16_384) return
  return createHash('sha256').update(line).digest('hex')
}

function literalText(node: Node) {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
  if (node.type === 'TaggedTemplateExpression' && !node.quasi.expressions.length &&
      node.tag.type === 'MemberExpression' && !node.tag.computed &&
      node.tag.object.type === 'Identifier' && node.tag.object.name === 'String' &&
      node.tag.property.type === 'Identifier' && node.tag.property.name === 'raw') return node.quasi.quasis[0].value.raw
}

function directTool(expression: Node) {
  if (expression.type !== 'AwaitExpression') return
  const call = expression.argument
  if (call.type !== 'CallExpression' || call.optional || call.arguments.length !== 1) return
  const member = call.callee
  if (member.type !== 'MemberExpression' || member.computed || member.optional ||
      member.object.type !== 'Identifier' || member.object.name !== 'tools' ||
      member.property.type !== 'Identifier') return
  return { method: member.property.name, args: call.arguments[0] }
}

function staticValue(node: Node, constants: Map<string, string>, depth = 0): boolean {
  if (depth > 6) return false
  if (node.type === 'Identifier') return constants.has(node.name)
  if (node.type === 'ArrayExpression') return node.elements.every(v => v && staticValue(v, constants, depth + 1))
  if (node.type === 'ObjectExpression') return node.properties.every(p => p.type === 'Property' &&
    !p.computed && !p.method && p.kind === 'init' && staticValue(p.value, constants, depth + 1))
  return node.type === 'Literal' || literalText(node) != null
}

// Only label direct, statically recognizable operations. These are script
// descriptions, not evidence of a file change or of the inner tool's outcome.
function scriptAction(method: string, args: Node, constants: Map<string, string>): Action | undefined {
  if (method === 'apply_patch') {
    const patch = args.type === 'Identifier' ? constants.get(args.name) : literalText(args)
    if (patch?.trimStart().startsWith('*** Begin Patch') && patch.trimEnd().endsWith('*** End Patch')) return 'Apply patch'
    return
  }
  if (args.type !== 'ObjectExpression') return
  const keys = new Map<string, Node>()
  for (const prop of args.properties) {
    if (prop.type !== 'Property' || prop.computed || prop.method || prop.kind !== 'init') return
    const name = prop.key.type === 'Identifier' ? prop.key.name : literalText(prop.key)
    if (!name || name === '__proto__' || keys.has(name) || !staticValue(prop.value, constants)) return
    keys.set(name, prop.value)
  }
  if (method === 'view_image' && keys.has('path')) return 'Inspect image'
  if (method === 'skills__list') return 'List skills'
  if (method === 'clock__curr_time') return 'Check time'
  if (method === 'write_stdin' && keys.has('session_id')) {
    const input = keys.get('chars')
    const chars = input && literalText(input)
    if (chars != null) return chars === '' ? 'Check process' : 'Send process input'
  }
  if (method === 'web__run') {
    if (keys.has('search_query') || keys.has('image_query') || keys.has('literature_search_query')) return 'Search the web'
    if (keys.has('open') || keys.has('find') || keys.has('click')) return 'Read web pages'
  }
}

function literalCommand(args: Node, constants: Map<string, string>) {
  if (args.type !== 'ObjectExpression') return
  let line: string | undefined
  for (const prop of args.properties) {
    if (prop.type !== 'Property' || prop.kind !== 'init' || prop.computed || prop.method) return
    const name = prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? prop.key.value : null
    if (typeof name !== 'string' || name === '__proto__') return
    const value = prop.value
    const text = value.type === 'Identifier' ? constants.get(value.name) : literalText(value)
    if (value.type !== 'Literal' && text == null) return
    if (name === 'cmd') {
      if (line !== undefined) return
      if (text == null) return
      line = text
    }
  }
  return line
}

// Recognize straight-line calls only. Never run code or search through strings,
// callbacks, branches or arbitrary JS for a possible command.
export function wrapperCommands(code: unknown, describe: (line: string) => Action | undefined) {
  if (typeof code !== 'string' || code.length > 24_576 || !code.includes('tools')) return
  const commands: string[] = []
  let directOutput = false
  let action: Action | undefined
  try {
    const body = parse(code, { ecmaVersion: 2022, sourceType: 'module' }).body
    if (body.length > 16) return
    const variables = new Set<string>()
    // Only these local constants live for the duration of this parse.
    const constants = new Map<string, string>()
    for (const statement of body) {
      let expr: Node
      if (statement.type === 'VariableDeclaration' && statement.declarations.length === 1) {
        const binding = statement.declarations[0]
        if (binding.id.type !== 'Identifier' || !binding.init || ['text', 'tools', 'String'].includes(binding.id.name)) return
        const value = literalText(binding.init)
        if (statement.kind === 'const' && value != null) {
          constants.set(binding.id.name, value)
          continue
        }
        variables.add(binding.id.name)
        expr = binding.init
      } else if (statement.type === 'ExpressionStatement') {
        expr = statement.expression
        if (expr.type === 'CallExpression' && expr.callee.type === 'Identifier' && expr.callee.name === 'text' &&
            expr.arguments.length === 1 && !expr.optional) {
          expr = expr.arguments[0]
          directOutput = body.length === 1
          // Printing only .output retains the command identity but drops
          // the process envelope. Never trust it for a background session.
          if (expr.type === 'MemberExpression' && !expr.computed && !expr.optional &&
              expr.property.type === 'Identifier' && expr.property.name === 'output') {
            expr = expr.object
            directOutput = false
          }
          if (expr.type === 'Identifier' && variables.has(expr.name)) continue
        }
      } else return
      const tool = directTool(expr)
      if (!tool) return
      if (tool.method !== 'exec_command') {
        if (commands.length) return
        const next = scriptAction(tool.method, tool.args, constants)
        if (!next || (action && next !== action)) return
        action = next
        continue
      }
      if (action && !commands.length) return
      const line = literalCommand(tool.args, constants)
      if (!line) return
      const digest = commandKey(line)
      if (!digest) return
      action = commands.length ? undefined : describe(line)
      commands.push(digest)
    }
  } catch { return }
  if (commands.length || action) return { commands, directOutput: directOutput && commands.length === 1, action }
}

type Invocation = NonNullable<ReturnType<typeof wrapperCommands>>
type OpenCommand = {
  keys: string[]
  ambiguous: Set<string>
  // Identical command lines can start different processes before a direct
  // return tells us which one belongs to the wrapper.
  direct?: { key: string, calls: Map<string, string>, inferred?: string }
}

// A code-mode call and its CommandExecution have different IDs on Codex.
// Require a matching literal, the expected host record shape and exactly
// one candidate in this turn. A competing call invalidates the match.
export class CommandLinks {
  private active = new Map<string, OpenCommand>()
  private deferred = new Map<string, { owner: string, key: string }>()

  endTurn() {
    // Stop inferring links from open scripts. A returned process can still
    // receive its CommandExecution in this turn after the turn has ended.
    this.active.clear()
  }

  begin(owner: string, invocation: Invocation) {
    if (this.active.has(owner)) return
    const keys = [...invocation.commands]
    const ambiguous = new Set<string>()
    for (const other of this.active.values()) {
      for (const key of keys) if (other.keys.includes(key)) {
        other.ambiguous.add(key)
        ambiguous.add(key)
      }
    }
    const direct = invocation.directOutput ? { key: keys[0], calls: new Map<string, string>() } : undefined
    this.active.set(owner, { keys, ambiguous, direct })
  }

  awaitingId(key: string, parentId?: string) {
    for (const job of this.deferred.values()) {
      if ((!parentId || parentId === job.owner) && job.key === key) return true
    }
    for (const [owner, pending] of this.active) {
      if ((!parentId || parentId === owner) && pending.direct?.key === key) return true
    }
    return false
  }

  finish(owner: string, processId: string | undefined, registered: boolean) {
    const pending = this.active.get(owner)
    this.active.delete(owner)
    if (!processId || !pending?.direct || pending.ambiguous.size || this.deferred.has(processId)) return
    const { key, calls, inferred } = pending.direct
    const matched = calls.get(processId)
    const create = !matched && !registered
    if (create) this.deferred.set(processId, { owner, key })
    return { create, matched, unlink: matched !== inferred ? inferred : undefined }
  }

  match(key: string, processId: string, call: string, parentId?: string) {
    const deferred = this.deferred.get(processId)
    if (deferred) {
      if (deferred.key !== key || (parentId && deferred.owner !== parentId)) return
      this.deferred.delete(processId)
      return deferred.owner
    }
    for (const [owner, pending] of this.active) {
      if (parentId && parentId !== owner) continue
      if (!parentId && pending.ambiguous.has(key)) return
      if (pending.direct?.key === key && processId) pending.direct.calls.set(processId, call)
      const match = pending.keys.indexOf(key)
      if (match < 0) continue
      pending.keys.splice(match, 1)
      if (pending.direct && !parentId) pending.direct.inferred = call
      return owner
    }
  }
}
