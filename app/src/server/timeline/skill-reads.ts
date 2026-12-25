import { skillPath, type SkillIdentity } from './identifiers.js'

export type Read = SkillIdentity & { via: string }
type ReadSummary = { single?: Read, reads?: Read[], allRequired?: boolean }

// One unquoted list of literal path alternatives. A shell may disable
// expansion, so even a zero exit code cannot confirm these reads.
function alternatives(word: string) {
  const match = /^([\w./~-]*)\{([\w./-]+(?:,[\w./-]+){1,15})\}([\w./-]*)$/.exec(word)
  if (!match) return
  const paths = match[2].split(',').map(part => match[1] + part + match[3])
  if (paths.every(path => path.length <= 4096 && path.endsWith('/SKILL.md') &&
      !/(?:^|\/)\.\.?(?:\/|$)|\/\//.test(path.replace(/^\.\//, '')))) return paths
}

// Accept literal word arguments and a small set of separators. Never split a
// quoted example into commands or interpret shell syntax from a log.
function segments(line: string) {
  const parts: string[][] = [[]]
  // A known home prefix can be ignored without expanding its value.
  line = line.replace(/\$(?:HOME|CODEX_HOME|\{HOME\}|\{CODEX_HOME\})(?=\/)/g, '~')
  const token = /[ \t]+|&&|[;\n]|'[^'\n]*'|"[^"\n$\x60\\]*"|[^\s"';&|<>$\x60()\\#*?\[\]]+/y
  let required = true
  for (let i = 0; i < line.length;) {
    token.lastIndex = i
    const word = token.exec(line)?.[0]
    if (!word) return
    i = token.lastIndex
    if (/^[ \t]/.test(word)) continue
    if (word === ';' || word === '\n' || word === '&&') {
      if (word !== '&&') required = false
      if (!parts.at(-1)!.length) {
        if (word === '\n') continue
        return
      }
      if (parts.length >= 16) return
      parts.push([])
      continue
    }
    if (i < line.length && !/[ \t;&\n]/.test(line[i])) return
    const words = parts.at(-1)!
    if (/[{}]/.test(word) && !/^['"]/.test(word)) {
      const paths = words.length && alternatives(word)
      if (!paths) return
      words.push(...paths)
      required = false
    } else words.push(/^['"]/.test(word) ? word.slice(1, -1) : word)
  }
  if (line.endsWith('&&')) return
  if (!parts.at(-1)!.length) parts.pop()
  if (parts.length) return { parts, required }
}

// Recover independent commands when a neighbouring command has syntax
// outside the literal grammar. Never look for reads inside substitutions,
// quoted examples or comments. Reject compound control flow and heredocs.
function independent(line: string) {
  if (line.includes('\\\n')) return
  const control = /(?:if|then|elif|else|fi|case|esac|for|while|until|do|done|select|repeat|function|[{}]|\[\[|\]\])(?=$|[\s;&|<>])/y
  const qualifier = /\((?:N[./]?|[./])\)(?=$|[\s;&|<>])/y
  const chunks: string[] = []
  const stack: string[] = []
  let start = 0
  for (let i = 0; i <= line.length; i++) {
    const char = line[i], next = line[i + 1], close = stack.at(-1)
    if (char && char === close) { stack.pop(); continue }
    if (close === "'") continue
    if (char === '\\') { i++; continue }
    if (char === '$' && (next === '(' || next === '{')) {
      if (stack.length >= 8) return
      stack.push(next === '(' ? ')' : '}')
      i++
      continue
    }
    if (char === '\x60') return
    if (close === '"') continue
    if (char === '"' || char === "'") {
      if (char === "'" && line[i - 1] === '$') return
      stack.push(char)
      continue
    }
    // Skip only simple zsh glob qualifiers. The glob still disqualifies
    // this entire chunk from the literal reader grammar.
    if (char === '(' && !close && /[*?}\]]/.test(line[i - 1]) && line[i - 2] !== '\\') {
      qualifier.lastIndex = i
      if (!qualifier.test(line)) return
      i = qualifier.lastIndex - 1
      continue
    }
    if (char === '(' || char === ')' || (char === '<' && next === '<')) return
    const boundary = !i || /[\s;&|]/.test(line[i - 1])
    const comment = char === '#' && boundary
    if (close) {
      if (comment || char === '}' || char === '{') return
      continue
    }
    control.lastIndex = i
    if (boundary && control.test(line)) return
    if (char && char !== ';' && char !== '\n' && !comment) continue
    const chunk = line.slice(start, i).trim()
    if (/[|&]$/.test(chunk)) return
    if (chunk) chunks.push(chunk)
    if (chunks.length > 16) return
    if (comment) {
      const end = line.indexOf('\n', i)
      i = end < 0 ? line.length : end
    }
    start = i + 1
  }
  if (!stack.length) return chunks
}

function files(program: string, words: string[]) {
  let i = 1
  if (program === 'cat') {
    while (/^-[benstuvET]+$/.test(words[i])) i++
  } else if (program === 'head' || program === 'tail') {
    if (/^-[nc]$/.test(words[i]) && /^[1-9]\d*$/.test(words[i + 1])) i += 2
    else if (/^-[nc]?[1-9]\d*$/.test(words[i])) i++
  } else if (program === 'sed' && words[i] === '-n') {
    i++
    if (words[i] === '-e') i++
    if (!/^\d+(?:,(?:\d+|\$))?p$/.test(words[i++])) return
  } else return
  if (words[i] === '--') i++
  else if (words.slice(i).some(word => word.startsWith('-'))) return
  return words.slice(i)
}

const companion = new Set(['pwd', 'ls', 'tree', 'find', 'rg', 'grep', 'git', 'wc', 'echo', 'printf'])

// Only an exact single read can replace the shell row. Keep the command and
// its outcome for a list, with one observation per named skill. A successful
// final command after ";" or a newline cannot attest the preceding reads.
function summarize({ parts, required }: { parts: string[][], required: boolean }, cwd: unknown): ReadSummary | undefined {
  let dir = typeof cwd === 'string' && cwd.length <= 4096 ? cwd : ''
  const reads: Read[] = []
  for (const [index, words] of parts.entries()) {
    const program = words[0]?.split('/').pop() ?? ''
    if (program === 'cd' && words.length === 2 && index === 0) {
      dir = required ? words[1] : ''
      continue
    }
    if (companion.has(program)) continue
    const paths = files(program, words)
    if (!paths?.length) return
    for (const path of paths) {
      if (!/(?:^|\/)SKILL\.md$/.test(path) || /[{}]/.test(path)) continue
      const full = dir && !/^(?:\/|~)/.test(path) ? dir + '/' + path.replace(/^\.\//, '') : path
      const read = { name: '', ...skillPath(full), via: program + ' SKILL.md' }
      if (paths.length === 1 && (parts.length === 1 || (required && parts.length === 2 && parts[0][0] === 'cd'))) {
        return { single: read }
      }
      if (read.name) reads.push(read)
      if (reads.length > 16) return
    }
  }
  if (reads.length) return { reads, allRequired: required }
}

export function shellReads(line: unknown, argv: unknown[], cwd: unknown): ReadSummary | undefined {
  if (typeof line !== 'string') {
    if (argv.length <= 128 && argv.every((arg): arg is string => typeof arg === 'string')) {
      return summarize({ parts: [argv], required: true }, cwd)
    }
    return
  }
  if (line.length > 16_384 || !line.includes('SKILL.md')) return
  const parsed = segments(line.trim())
  const exact = parsed && summarize(parsed, cwd)
  if (exact) return exact
  const reads: Read[] = []
  for (const [index, chunk] of (independent(line) ?? []).entries()) {
    if (!chunk.includes('SKILL.md')) continue
    const part = segments(chunk)
    // An unknown previous command may have changed the working directory.
    const summary = part && summarize(part, index === 0 ? cwd : undefined)
    if (summary?.single?.name) reads.push(summary.single)
    if (summary?.reads) reads.push(...summary.reads)
    if (reads.length > 16) return
  }
  if (reads.length) return { reads, allRequired: false }
}

// Structured read records can survive when the host omits the command.
// They do not, by themselves, establish the outcome of each read.
export function parsedReads(records: unknown): Read[] | undefined {
  if (!Array.isArray(records) || records.length > 16) return
  const reads: Read[] = []
  for (const record of records) {
    if (record?.type !== 'read' || typeof record.path !== 'string' || !record.path.endsWith('/SKILL.md')) continue
    const skill = skillPath(record.path)
    if (skill?.name) reads.push({ ...skill, via: 'Command read record' })
  }
  if (reads.length) return reads
}
