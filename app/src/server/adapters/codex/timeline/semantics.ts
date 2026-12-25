import type { Action } from '../../../../shared/protocol.js'

// Match literal program/subcommand pairs. Never format an argument as a label.
const scripts = new Map<string, Action>([
  ['test', 'Run tests'], ['test:unit', 'Run unit tests'], ['test:integration', 'Run integration tests'],
  ['test:e2e', 'Run end-to-end tests'], ['build', 'Build project'], ['typecheck', 'Run type check'],
  ['type-check', 'Run type check'], ['lint', 'Run lint'], ['verify', 'Run checks'], ['package', 'Create package'],
  ['build:ui', 'Build UI'], ['build:panel', 'Build UI'], ['build:server', 'Build server'],
  ['test:app-server', 'Test App Server'], ['test:bridge', 'Test panel bridge'],
  ['test:repository', 'Test marketplace'], ['test:lifecycle', 'Test lifecycle'],
])
const git = new Map<string, Action>([
  ['status', 'Check Git status'], ['diff', 'Inspect changes'], ['show', 'Inspect changes'],
  ['log', 'Read commit history'], ['add', 'Stage changes'], ['commit', 'Commit changes'],
])

// Skip only flags whose arity is known. A workspace name must never be
// mistaken for a script, and an arbitrary script name stays off the wire.
function packageAction(program: string, parts: unknown[]): Action | undefined {
  let i = 1
  const skipOptions = () => {
    while (i < parts.length) {
      const word = parts[i]
      if (typeof word !== 'string' || !word.startsWith('-')) break
      if (/^(?:--silent|-s|--workspaces|--if-present|--no-audit|--no-fund|--(?:prefix|workspace|dir|cwd)=.+)$/.test(word)) i++
      else if (/^(?:--prefix|--workspace|-w|--cwd|--dir|-C)$/.test(word) &&
          typeof parts[i + 1] === 'string' && /^[\w@./-]+$/.test(String(parts[i + 1]))) i += 2
      else break
    }
  }
  skipOptions()
  const sub = parts[i++]
  if (sub === 'install' || sub === 'i' || sub === 'ci' && program === 'npm') return 'Install dependencies'
  if (sub === 'run' || sub === 'run-script') {
    skipOptions()
    const script = parts[i]
    if (typeof script !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:_.-]*$/.test(script)) return
    return scripts.get(script) ?? (program === 'npm' ? 'Run npm script' : undefined)
  }
  if (sub === 'test' || sub === 't' && program === 'npm') return 'Run tests'
  if (program === 'pnpm' || program === 'yarn') return typeof sub === 'string' ? scripts.get(sub) : undefined
  if (program !== 'npm') return
  if (sub === 'ls' || sub === 'list' || sub === 'outdated' || sub === 'audit' && parts[i] !== 'fix') return 'Check dependencies'
  if (sub === 'update') return 'Update dependencies'
  if (sub === 'uninstall' || sub === 'remove') return 'Remove dependencies'
  if (sub === 'pack') return 'Create package'
}

export function classify(parts: unknown[]): Action | undefined {
  const [raw, sub, arg] = parts
  if (typeof raw !== 'string') return
  if (parts.includes('--help') || parts.includes('--version') || parts.includes('--dry-run')) return
  const program = raw.split('/').pop()
  switch (program) {
    case 'pwd': return 'Show working directory'
    case 'ls': case 'tree': return 'List files'
    case 'find': case 'fd': return 'Find files'
    case 'cat': case 'head': case 'tail': return sub != null ? 'Read file' : undefined
    case 'rg': return parts.includes('--files') ? 'List files' : 'Search code'
    case 'grep': return 'Search code'
    case 'git': return typeof sub === 'string' ? git.get(sub) : undefined
    case 'npm': case 'pnpm': case 'yarn': case 'bun': return packageAction(program, parts)
    case 'sed':
      return sub === '-n' && typeof arg === 'string' && /^['"]?\d+(,\d+)?p['"]?$/.test(arg) ? 'Read file' : undefined
    case 'node':
      if (sub === '--test' || (sub === '--import' && typeof arg === 'string' && parts[3] === '--test')) return 'Run tests'
      return typeof sub === 'string' && (!sub.startsWith('-') || ['-e', '--eval', '-'].includes(sub))
        ? 'Run Node.js script' : undefined
    case 'pytest': case 'jest': case 'vitest': return 'Run tests'
    case 'python': case 'python3':
      if (sub === '-m' && arg === 'pytest') return 'Run tests'
      return typeof sub === 'string' && (!sub.startsWith('-') || ['-c', '-'].includes(sub))
        ? 'Run Python script' : undefined
    case 'bash': case 'sh': case 'zsh':
      return typeof sub === 'string' && !sub.startsWith('-') ? 'Run shell script' : undefined
    case 'tsc': return parts.includes('--noEmit') ? 'Run type check' : undefined
    case 'cargo': case 'go': case 'swift':
      if (sub === 'test') return 'Run tests'
      if (sub === 'build') return 'Build project'
  }
}

const inspection = new Set<Action>([
  'List files', 'Show working directory', 'Read file', 'Search code', 'Find files',
  'Inspect changes', 'Check Git status', 'Read commit history',
])

// Name the requested sequence as a whole, never invent per-step results.
const workflows = new Map<string, Action>([
  ['Install dependencies|Build project', 'Install dependencies and build'],
  ['Install dependencies|Run checks', 'Install dependencies and verify'],
  ['Run type check|Build project', 'Check types and build'],
  ['Run type check|Run tests', 'Check types and run tests'],
  ['Run type check|Build project|Run tests', 'Build and run checks'],
  ['Build project|Run tests', 'Build and run tests'],
  ['Run checks|Create package', 'Verify and package'],
])
const testSteps = new Set<Action>([
  'Run unit tests', 'Run integration tests', 'Run end-to-end tests', 'Test App Server',
  'Test panel bridge', 'Test marketplace', 'Test lifecycle',
])

function inspectionLabel(steps: Set<Action>, count: number): Action | undefined {
  if (steps.size > 1) return 'Inspect workspace'
  if (steps.has('Read file') && count > 1) return 'Read files'
  return steps.values().next().value
}

// Codex's structured descriptions can disambiguate quoted paths and complex
// searches. Never use their cmd, path, query or file fields as display text.
export function parsedAction(records: unknown): Action | undefined {
  if (!Array.isArray(records) || !records.length || records.length > 32) return
  const steps = new Set<Action>()
  for (const record of records) {
    switch (record?.type) {
      case 'read': steps.add('Read file'); break
      case 'list_files': case 'listFiles': steps.add('List files'); break
      case 'search': steps.add('Search code'); break
      default: return
    }
  }
  return inspectionLabel(steps, records.length)
}

// A multi-command inspection is a single observed shell operation. Never
// claim that each individual command succeeded or that a skill was read.
export function classifyCompound(text: string): Action | undefined {
  const heredoc = /^(?:\/[\w./-]+\/)?(node|python3?|bash|sh|zsh)(?:[ \t]+[-\w=]+)*[ \t]*<<[ \t]*(['"]?)(\w+)\2[ \t]*\n/.exec(text)
  if (heredoc) {
    const lines = text.split('\n')
    if (lines.indexOf(heredoc[3]) !== lines.length - 1) return
    return heredoc[1] === 'node' ? 'Run Node.js script' :
      heredoc[1].startsWith('python') ? 'Run Python script' : 'Run shell script'
  }
  // Deliberately exclude substitutions, redirections, conditionals and
  // operators inside strings. Only a bounded set of inspection commands
  // can supply a combined label.
  const simple = text.replace(/'[^'\n]*'|"[^"\n$`\\]*"/g, 'ARG')
  if (/['"<>$`()\\#{}]|\|\|/.test(simple)) return
  if (simple.includes('&&') && !/[;|\n]/.test(simple)) {
    const chain = simple.split('&&')
    if (chain.length > 16 || chain.some(segment => segment.includes('&'))) return
    const steps = chain.map(segment => classify(segment.trim().split(/\s+/)))
    const workflow = workflows.get(steps.map(step => step && testSteps.has(step) ? 'Run tests' : step).join('|'))
    if (workflow) return workflow
  }
  const segments = simple.split(/\s*(?:&&|;|\n|\|)\s*/)
  if (segments.length > 16 || segments.some(s => !s || s.includes('&'))) return
  const steps = new Set<Action>()
  for (const segment of segments) {
    const action = classify(segment.split(/\s+/))
    if (!action || !inspection.has(action)) return
    steps.add(action)
  }
  return inspectionLabel(steps, segments.length)
}
