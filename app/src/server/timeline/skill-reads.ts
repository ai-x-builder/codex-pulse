import { skillPath, type SkillIdentity } from './identifiers.js'

export type Read = SkillIdentity & { via: string }
type ReadSummary = { single?: Read, reads?: Read[], allRequired?: boolean }

// Accept literal word arguments and a small set of separators. Never split a
// quoted example into commands or interpret shell syntax from a log.
function segments(line: string) {
  const parts: string[][] = [[]]
  // A known home prefix can be ignored without expanding its value.
  line = line.replace(/\$(?:HOME|CODEX_HOME|\{HOME\}|\{CODEX_HOME\})(?=\/)/g, '~')
  const token = /[ \t]+|&&|[;\n]|'[^'\n]*'|"[^"\n$\x60\\]*"|[^\s"';&|<>$\x60()\\#*?{}\[\]]+/y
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
    parts.at(-1)!.push(/^['"]/.test(word) ? word.slice(1, -1) : word)
  }
  if (line.endsWith('&&')) return
  if (!parts.at(-1)!.length) parts.pop()
  if (parts.length) return { parts, required }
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
export function shellReads(line: unknown, argv: unknown[], cwd: unknown): ReadSummary | undefined {
  const parsed = typeof line === 'string'
    ? line.length <= 16_384 && line.includes('SKILL.md') && segments(line.trim())
    : argv.length <= 128 && argv.every((arg): arg is string => typeof arg === 'string') &&
      { parts: [argv], required: true }
  if (!parsed) return
  let dir = typeof cwd === 'string' && cwd.length <= 4096 ? cwd : ''
  const reads: Read[] = []
  const { parts, required } = parsed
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
      if (!/(?:^|\/)SKILL\.md$/.test(path)) continue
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
