import { createHash } from 'node:crypto'
import { parse, type AnyNode as Node } from 'acorn'
import type { Action } from '../../../../shared/protocol.js'

// Exact command lines and Skill targets stay private to the reducer.
export function literalKey(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 16_384) return
  return createHash('sha256').update(value).digest('hex')
}

function literalText(node: Node) {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
  if (node.type === 'TaggedTemplateExpression' && !node.quasi.expressions.length &&
      node.tag.type === 'MemberExpression' && !node.tag.computed &&
      node.tag.object.type === 'Identifier' && node.tag.object.name === 'String' &&
      node.tag.property.type === 'Identifier' && node.tag.property.name === 'raw') return node.quasi.quasis[0].value.raw
}

function constantText(node: Node, { constants }: Scope) {
  return node.type === 'Identifier' ? constants.get(node.name) : literalText(node)
}

function directTool(call: Node) {
  if (call.type !== 'CallExpression' || call.optional || call.arguments.length !== 1) return
  const member = call.callee
  if (member.type !== 'MemberExpression' || member.computed || member.optional ||
      member.property.type !== 'Identifier') return
  const receiver = member.object
  if (receiver.type === 'Identifier' && receiver.name === 'tools') {
    return { method: member.property.name, args: call.arguments[0] }
  }
  if (member.property.name === 'read' && receiver.type === 'MemberExpression' && !receiver.computed &&
      !receiver.optional && receiver.object.type === 'Identifier' && receiver.object.name === 'tools' &&
      receiver.property.type === 'Identifier' && receiver.property.name === 'skills') {
    return { method: 'skills__read', args: call.arguments[0] }
  }
}

function staticValue(node: Node, scope: Scope, depth = 0): boolean {
  if (depth > 6) return false
  if (node.type === 'Identifier') return scope.constants.has(node.name)
  if (node.type === 'ArrayExpression') return node.elements.every(v => v && staticValue(v, scope, depth + 1))
  if (node.type === 'ObjectExpression') return node.properties.every(p => p.type === 'Property' &&
    !p.computed && !p.method && p.kind === 'init' && staticValue(p.value, scope, depth + 1))
  return node.type === 'Literal' || literalText(node) != null || scope.literalNumber(node) != null
}

function staticProperties(args: Node, scope: Scope) {
  if (args.type !== 'ObjectExpression') return
  const keys = new Map<string, Node>()
  for (const prop of args.properties) {
    if (prop.type !== 'Property' || prop.computed || prop.method || prop.kind !== 'init') return
    const name = prop.key.type === 'Identifier' ? prop.key.name : literalText(prop.key)
    if (!name || name === '__proto__' || keys.has(name) || !staticValue(prop.value, scope)) return
    keys.set(name, prop.value)
  }
  return keys
}

type ReadRequest = { package: string, resource?: string }

function readRequest(args: Node, scope: Scope): ReadRequest | undefined {
  const keys = staticProperties(args, scope)
  if (!keys || (keys.has('package') && keys.has('name'))) return
  const target = keys.get('package') ?? keys.get('name')
  if (!target) return
  const name = constantText(target, scope)
  if (!name || name.length > 256) return
  const resource = keys.get('resource')
  if (!resource) return { package: name }
  const file = constantText(resource, scope)
  if (file === 'SKILL.md') return { package: name, resource: file }
}

// Only label direct, statically recognizable operations. These are script
// descriptions, not evidence of a file change or of the inner tool's outcome.
function scriptAction(method: string, args: Node, scope: Scope): Action | undefined {
  if (method === 'apply_patch') {
    const patch = constantText(args, scope)
    if (patch?.trimStart().startsWith('*** Begin Patch') && patch.trimEnd().endsWith('*** End Patch')) return 'Apply patch'
    return
  }
  const keys = staticProperties(args, scope)
  if (!keys) return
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

function literalCommand(args: Node, scope: Scope) {
  if (args.type !== 'ObjectExpression') return
  let line: string | undefined
  let workdir: string | undefined
  for (const prop of args.properties) {
    if (prop.type !== 'Property' || prop.kind !== 'init' || prop.computed || prop.method) return
    const name = prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? prop.key.value : null
    if (typeof name !== 'string' || name === '__proto__') return
    const value = prop.value
    const text = constantText(value, scope)
    if (value.type !== 'Literal' && text == null && scope.literalNumber(value) == null) return
    if (name === 'cmd') {
      if (line !== undefined || text == null) return
      line = text
    } else if (name === 'workdir') {
      if (workdir !== undefined || text == null) return
      workdir = text
    }
  }
  if (line) return { line, workdir }
}

type Invocation = {
  commands: string[]
  directOutput: boolean
  action?: Action
  reads?: ReadRequest[]
  mcp?: string
  compound?: true
}

type CallResult = 'skill' | 'other'
type Result = CallResult | 'text' | { promise: CallResult }
type Scope = {
  constants: Map<string, string>
  lists: Map<string, string[]>
  results: Map<string, Result | Result[]>
  literalNumber(node: Node): number | undefined
  usedPromise?: boolean
}

function bindingName(node: Node | null, scope: Scope) {
  if (node?.type !== 'Identifier') return
  const { name } = node
  if (['text', 'tools', 'String', 'Promise'].includes(name) ||
      scope.constants.has(name) || scope.lists.has(name) || scope.results.has(name)) return
  return name
}

function savedResult(node: Node, scope: Scope) {
  if (node.type === 'Identifier') return scope.results.get(node.name)
  if (node.type !== 'MemberExpression' || !node.computed || node.optional || node.object.type !== 'Identifier') return
  const values = scope.results.get(node.object.name)
  const index = scope.literalNumber(node.property)
  if (Array.isArray(values) && index != null) return values[index]
}

function isHelperCall(node: Node, scope: Scope, printed: boolean) {
  const safe = (arg: Node) => arg.type === 'Identifier' ? arg.name !== 'tools' : staticValue(arg, scope)
  if (printed && safe(node)) return node.type !== 'Identifier' || !scope.results.has(node.name)
  const call = node.type === 'AwaitExpression' ? node.argument : node
  if (call.type !== 'CallExpression') return false
  const { callee } = call
  if (callee.type === 'Identifier') {
    if (!bindingName(callee, scope) || callee.name === 'eval' || callee.name === 'Function') return false
  } else if (callee.type !== 'MemberExpression' || !callee.computed ||
      callee.object.type !== 'Identifier' || callee.object.name !== 'tools' ||
      callee.property.type !== 'Identifier') return false
  return call.arguments.every(safe)
}

function stringList(node: Node, scope: Scope) {
  if (node.type === 'Identifier') return scope.lists.get(node.name)
  if (node.type !== 'ArrayExpression' || !node.elements.length || node.elements.length > 16) return
  const values: string[] = []
  for (const item of node.elements) {
    const value = item && constantText(item, scope)
    if (value == null) return
    values.push(value)
  }
  return values
}

function iteration(scope: Scope, name: string, value: string): Scope {
  return {
    constants: new Map(scope.constants).set(name, value),
    lists: new Map(scope.lists), results: new Map(scope.results),
    literalNumber: scope.literalNumber,
  }
}

function receiver(node: Node, method: string) {
  if (node.type !== 'CallExpression' || node.optional) return
  const member = node.callee
  if (member.type === 'MemberExpression' && !member.computed && !member.optional &&
      member.property.type === 'Identifier' && member.property.name === method) return member.object
}

// Accept only complete, bounded wrappers. The only iterations are over literal
// strings. Never run a callback or search arbitrary code for an apparent call.
export function wrapperCommands(code: unknown,
  describe: (line: string, workdir?: string) => Action | undefined,
  observe?: (value: ReadRequest | string) => void): Invocation | undefined {
  if (typeof code !== 'string' || code.length > 24_576 || !code.includes('tools')) return
  const steps: (ReadRequest | string | { line: string, workdir?: string, digest: string })[] = []
  const directReads: ReadRequest[] = []
  let requestOnly = false
  let compound = false
  let directOutput = false
  let action: Action | undefined
  const maxCalls = 16
  let calls = 0

  function literalNumber(node: Node) {
    if (node.type === 'Literal' && typeof node.value === 'number') return node.value
    if (node.type !== 'UnaryExpression' || (node.operator !== '+' && node.operator !== '-') ||
        node.argument.type !== 'Literal' || typeof node.argument.value !== 'number') return
    // Signed data is allowed for request recognition, never for command matching or confirmation.
    requestOnly = true
    return node.operator === '-' ? -node.argument.value : node.argument.value
  }

  function record(call: Node, scope: Scope, topLevel = false): CallResult | undefined {
    const tool = directTool(call)
    if (!tool || ++calls > maxCalls) return
    const { method, args } = tool
    if (method === 'skills__read') {
      const read = readRequest(args, scope)
      if (!read) return
      steps.push(read)
      if (topLevel) directReads.push(read)
      return 'skill'
    }
    if (method.length <= 256 && /^mcp__[a-zA-Z0-9]\w*__[a-zA-Z0-9]\w*$/.test(method)) {
      if (!staticProperties(args, scope)) return
      steps.push(method)
    } else if (method === 'exec_command') {
      const command = literalCommand(args, scope)
      if (!command) return
      const digest = literalKey(command.line)
      if (!digest) return
      steps.push({ ...command, digest })
    } else {
      const next = scriptAction(method, args, scope)
      if (!next) return
      if (action && next !== action) requestOnly = true
      action = next
    }
    return 'other'
  }

  function resolve(call: Node, scope: Scope, topLevel = false) {
    scope.usedPromise = true
    if (call.type !== 'Identifier') return record(call, scope, topLevel)
    const saved = scope.results.get(call.name)
    if (typeof saved === 'object' && 'promise' in saved) return saved.promise
  }

  // Promise.all accepts an explicit array of promises or a single direct map
  // over known strings. Do not descend into arbitrary callbacks or branches.
  function batch(input: Node, scope: Scope): Result[] | undefined {
    compound = true
    const results: Result[] = []
    if (input.type === 'ArrayExpression') {
      if (!input.elements.length || input.elements.length > 16) return
      for (const element of input.elements) {
        const result = element && resolve(element.type === 'AwaitExpression' ? element.argument : element, scope)
        if (!result) return
        results.push(result)
      }
    } else {
      const source = receiver(input, 'map')
      if (!source || input.type !== 'CallExpression' || input.arguments.length !== 1) return
      const values = stringList(source, scope)
      const fn = input.arguments[0]
      if (!values || fn.type !== 'ArrowFunctionExpression' || fn.params.length !== 1) return
      const name = bindingName(fn.params[0], scope)
      if (!name) return
      const body = fn.body.type === 'BlockStatement' ? fn.body.body : []
      const last = body.at(-1)
      const returns = last?.type === 'ReturnStatement'
      const expr = fn.body.type !== 'BlockStatement' ? fn.body : returns && last.argument
      const prefix = returns ? body.slice(0, -1) : body
      for (const value of values) {
        const local = iteration(scope, name, value)
        if (!statements(prefix, local, true)) return
        if (!expr && !local.usedPromise) return
        const result = expr ? expression(expr, local, 'map') : 'other'
        if (!result || Array.isArray(result)) return
        if (!local.usedPromise) requestOnly = true
        // Promise.all unwraps a returned promise only after the callback has evaluated its projections.
        results.push(typeof result === 'object' ? result.promise : result)
      }
    }
    return results
  }

  function expression(source: Node, scope: Scope, context?: 'map' | 'block'): Result | Result[] | undefined {
    const output = !context && source.type === 'AwaitExpression' ? source.argument : source
    const printed = output.type === 'CallExpression' && !output.optional &&
      output.callee.type === 'Identifier' && output.callee.name === 'text' && output.arguments.length === 1
    if (printed && output !== source) requestOnly = true
    let expr = printed ? output.arguments[0] : source
    if (!context && isHelperCall(expr, scope, printed)) {
      if (++calls > maxCalls) return
      requestOnly = true
      return source.type === 'AwaitExpression' ? 'other' : { promise: 'other' }
    }
    // A projected value can never attest a process ID. A partial skill
    // response may establish a request, but never a confirmed read.
    const slice = receiver(expr, 'slice')
    if (slice && expr.type === 'CallExpression') {
      if (expr.arguments.length > 2 || !expr.arguments.every(arg => Number.isSafeInteger(literalNumber(arg)))) return
      expr = slice
      compound = true
    }
    let field: string | undefined
    if (expr.type === 'MemberExpression' && !expr.computed && !expr.optional && expr.property.type === 'Identifier') {
      field = expr.property.name
      if (field === 'next_cursor') compound = true
      else if (field !== 'contents' && !(printed && field === 'output')) return
      expr = expr.object
    }
    let value: Result | Result[] | undefined
    if (expr.type === 'Identifier' || expr.type === 'MemberExpression') {
      if (!printed) requestOnly = true
      value = savedResult(expr, scope)
    } else if (expr.type === 'AwaitExpression') {
      const call = expr.argument
      const owner = receiver(call, 'all')
      if (!context && owner?.type === 'Identifier' && owner.name === 'Promise' &&
          call.type === 'CallExpression' && call.arguments.length === 1) {
        value = batch(call.arguments[0], scope)
      } else {
        value = resolve(call, scope, !context)
        directOutput = printed && !field && !slice
      }
    } else if (context === 'map' && !printed) {
      value = resolve(expr, scope)
    } else if (!context) {
      const promise = record(expr, scope, true)
      if (!promise) return
      requestOnly = true
      value = { promise }
    }
    if (field && typeof value === 'object' && 'promise' in value) return
    if (!value || ((field === 'contents' || field === 'next_cursor') && value !== 'skill')) return
    if (slice && !field && value !== 'text') return
    return field ? 'text' : value
  }

  function statements(body: Node[], scope: Scope, nested = false): boolean {
    if (body.length > 16) return false
    const context = nested ? 'block' : undefined
    for (const statement of body) {
      if (statement.type === 'EmptyStatement' && !nested) {
        requestOnly = true
        continue
      }
      if (statement.type === 'ForOfStatement' && !nested && !statement.await) {
        const { left, right, body } = statement
        if (left.type !== 'VariableDeclaration' || left.kind !== 'const' || left.declarations.length !== 1) return false
        const name = bindingName(left.declarations[0].id, scope)
        const values = stringList(right, scope)
        if (!name || !values) return false
        compound = true
        for (const value of values) {
          if (!statements(body.type === 'BlockStatement' ? body.body : [body], iteration(scope, name, value), true)) return false
        }
        continue
      }
      if (statement.type === 'ExpressionStatement') {
        if (!expression(statement.expression, scope, context)) return false
        continue
      }
      if (statement.type !== 'VariableDeclaration' || statement.declarations.length !== 1) return false
      const { id, init } = statement.declarations[0]
      if (!init) return false
      if (id.type === 'ArrayPattern') {
        const values = expression(init, scope, context)
        if (!Array.isArray(values) || id.elements.length > values.length) return false
        for (const [index, element] of id.elements.entries()) {
          const name = bindingName(element, scope)
          if (!name) return false
          scope.results.set(name, values[index])
        }
      } else {
        const name = bindingName(id, scope)
        if (!name) return false
        const value = statement.kind === 'const' ? literalText(init) : undefined
        const list = statement.kind === 'const' ? stringList(init, scope) : undefined
        if (value != null) scope.constants.set(name, value)
        else if (list) scope.lists.set(name, list)
        else {
          const result = expression(init, scope, context)
          if (!result) return false
          scope.results.set(name, result)
        }
      }
    }
    return true
  }

  try {
    const body = parse(code, { ecmaVersion: 2022, sourceType: 'module' }).body
    if (!statements(body, { constants: new Map(), lists: new Map(), results: new Map(), literalNumber })) return
    directOutput &&= body.length === 1 && body[0].type === 'ExpressionStatement'
  } catch { return }
  // Helpers can change batch inputs. Keep only direct requests and never
  // use a mixed script's result to confirm an individual read.
  if (requestOnly || (action && steps.length)) {
    if (!directReads.length) return
    for (const read of directReads) observe?.(read)
    return { commands: [], directOutput: false, compound: true }
  }
  // Only expose observations once the whole wrapper passes validation.
  // Calls to the two visitors preserve the original interleaving.
  const commands: string[] = []
  let mcp: string | undefined
  for (const step of steps) {
    if (typeof step === 'string') {
      mcp = step
      observe?.(step)
    } else if ('package' in step) {
      observe?.(step)
    } else {
      const summary = describe(step.line, step.workdir)
      action = commands.length ? undefined : summary
      commands.push(step.digest)
    }
  }
  if (steps.length && (compound || (mcp && steps.length > 1) || (directReads.length && commands.length))) {
    return { commands, directOutput: false, compound: true }
  }
  if (directReads.length) return { commands, directOutput: false, reads: directReads }
  if (mcp) return { commands, directOutput: false, mcp }
  if (commands.length || action) return { commands, directOutput: directOutput && commands.length === 1, action }
}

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
