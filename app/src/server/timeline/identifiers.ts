// Only short identifiers from typed fields and recognized skill paths may
// leave the reducer. Never use generic display names, text or command lines.
export function label(v: unknown) {
  if (typeof v !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._:-]{0,47}$/.test(v)) return ''
  if (/^(sk[-_]|gh[pousr]_|github_pat_|AKIA|xox[bpar]-)|[\da-f]{8}-[\da-f]{4}-|[\da-f]{20}|[\w]{32}/i.test(v)) return ''
  if (/^[A-Z]+_[A-Z0-9_]+$|^eyJ[\w-]+\./.test(v)) return ''
  return v
}

export function pluginName(id: unknown) {
  if (typeof id !== 'string' || id.length > 256) return
  const match = /^([\w.-]+)(?:@[\w.-]+)?$/.exec(id)
  return label(match?.[1]) || undefined
}

export type SkillIdentity = { name: string, pluginName?: string }

// Validate each component separately. A qualified package may exceed the
// length limit for a single label. Discard package revisions and paths.
export function skillIdentity(value: unknown): SkillIdentity {
  if (typeof value !== 'string' || value.length > 256) return { name: '' }
  const match = /^(?:([\w.-]+):)?([\w.-]+)(?:@[a-f0-9]{6,64})?$/i.exec(value)
  return { name: label(match?.[2]), pluginName: pluginName(match?.[1]) }
}

export function skillPath(path: unknown): SkillIdentity | undefined {
  if (typeof path !== 'string' || path.length > 4096) return
  const match = /(?:^|\/)skills\/(?:\.system\/)?([\w.-]+)\/(?:SKILL\.md|scripts\/[\w.-]+)$/.exec(path)
  if (!match) return
  const root = path.slice(0, match.index)
  const cached = /(?:^|\/)plugins\/cache\/[\w.-]+\/([\w.-]+)\/[\w.-]+$/.exec(root)
  const local = /(?:^|\/)plugins\/([\w.-]+)$/.exec(root)
  return { name: label(match[1]), pluginName: pluginName(cached?.[1] ?? local?.[1]) }
}
