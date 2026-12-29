import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { defaultExecGit } from './git'

// A template opening tag may have been wrapped across lines while the other
// side added an attribute. Keep the new layout and use its indentation.
function addAttribute(base: string, added: string, edited: string) {
  const match = added.match(/^([ \t]*<[\w.-]+)\s+(([\w-]+)=(?:"[^"\r\n]*"|'[^'\r\n]*'))(?=\s)/)
  if (!match) return
  const [prefix, tag, attribute, name] = match
  if (tag + added.slice(prefix.length) !== base || !edited.startsWith(tag)) return
  const rest = edited.slice(tag.length)
  const indent = rest.match(/^\s+/)?.[0]
  const opening = rest.match(/^(?:"[^"]*"|'[^']*'|[^"'>])*>/)?.[0]
  if (!indent || !opening || /\sv-bind(?:\s|=)/.test(opening)) return
  const names = Array.from(opening.matchAll(/\s+(?:v-bind:|:)?([\w-]+)(?=[\s=/>])/g), item => item[1])
  if (names.some(key => key.toLowerCase() === name.toLowerCase())) return
  return tag + indent + attribute + rest
}

// Keep literals and identifiers whole. Two edits are independent only when a
// common separator survives between their ranges in the original text.
function tokens(text: string) {
  return text.match(/"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\\r\n])*`|[\p{L}\p{N}_$.]+|[ \t]+|\r?\n|[\s\S]/gu) ?? []
}

function change(base: string[], side: string[]) {
  let start = 0
  while (start < base.length && base[start] === side[start]) start++
  let end = base.length
  let tail = side.length
  while (end > start && tail > start && base[end - 1] === side[tail - 1]) {
    end--
    tail--
  }
  return { start, end, replacement: side.slice(start, tail) }
}

// Different token ranges can still introduce the same binding or object key.
function declaredNames(text: string) {
  const names = new Set<string>()
  const declarations = /\b(?:const|let|var|class|function|import)\s+([\p{L}_$][\p{L}\p{N}_$]*)|(?:^|[,{])[ \t]*['"]?([\p{L}\p{N}_$.-]+)['"]?\s*:/gmu
  for (const match of text.matchAll(declarations)) names.add(match[1] ?? match[2])
  return names
}

// Git treats two insertions at the same line as a conflict. Join only
// complete, independent entries whose names are unique on both sides.
function mergeInsertions(file: string, target: string, source: string) {
  const json = /\.json$/i.test(file)
  if (!json && !/\.[cm]?[jt]sx?$/i.test(file)) return
  const lines = (target + source).trimEnd().split(/\r?\n/)
  const names = new Set<string>()
  for (const line of lines) {
    const entry = json
      ? line.match(/^\s*"([^"\\]+)"\s*:\s*"(?:\\.|[^"\\])*",?\s*$/)
      : line.match(/^\s*import\s+([a-zA-Z_$][\w$]*)\s+from\s+(['"])[^'"]+\2;?\s*$/)
    if (!entry || names.has(entry[1])) return
    names.add(entry[1])
  }
  if (json && !target.trimEnd().endsWith(',')) {
    return target.replace(/(\r?\n)$/, ',$1') + source
  }
  return target + source
}

function mergeBlock(file: string, base: string, target: string, source: string) {
  if (target === source || source === base) return target
  if (target === base) return source
  if (!target || !source) return
  if (!base) return mergeInsertions(file, target, source)
  if (/\.(?:vue|html?|svelte|jsx|tsx|xml)$/i.test(file)) {
    const combined = addAttribute(base, target, source) ?? addAttribute(base, source, target)
    if (combined) return combined
  }
  const original = tokens(base)
  const [first, second] = [change(original, tokens(target)), change(original, tokens(source))]
    .sort((a, b) => a.start - b.start)
  const gap = original.slice(first.end, second.start)
  if (!gap.some(token => token === ',' || token === ';' || token.endsWith('\n'))) return
  if (/\.(?:[cm]?[jt]sx?|vue|svelte|html?)$/i.test(file)) {
    const existing = declaredNames(base)
    const ours = declaredNames(target)
    for (const name of declaredNames(source)) {
      if (!existing.has(name) && ours.has(name)) return
    }
  }
  return [...original.slice(0, first.start), ...first.replacement, ...gap,
    ...second.replacement, ...original.slice(second.end)].join('')
}

// JSON.parse silently drops duplicate keys. Compare the number of keys it
// visits with the number written, including nested objects and escaped names.
function validJson(text: string) {
  let keys = 0
  for (const match of text.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?/g)) {
    if (match[1]) keys++
  }
  try {
    JSON.parse(text.replace(/^\uFEFF/, ''), function (_key, value) {
      if (value && typeof value === 'object' && !Array.isArray(value)) keys -= Object.keys(value).length
      return value
    })
    return keys === 0
  } catch {
    return false
  }
}

// Only replace complete diff3 blocks. Git's automatically merged context stays
// byte-for-byte intact, including the file's line endings and final newline.
export function resolveConflictText(file: string, text: string, source: string) {
  if (/[\0\uFFFD]/.test(text)) return
  const markers = Array.from(text.matchAll(/^(?:<{7}|\|{7}|={7}|>{7}).*(?:\r?\n|$)/gm))
  if (!markers.length || markers.length % 4) return
  const parts: string[] = []
  let offset = 0
  for (let index = 0; index < markers.length; index += 4) {
    const [start, ancestor, middle, end] = markers.slice(index, index + 4)
    if (start[0].trimEnd() !== '<<<<<<< HEAD' || !ancestor[0].startsWith('||||||| ') ||
        middle[0].trimEnd() !== '=======' || end[0].trimEnd() !== '>>>>>>> ' + source) return
    const base = text.slice(ancestor.index! + ancestor[0].length, middle.index)
    const ours = text.slice(start.index! + start[0].length, ancestor.index)
    const theirs = text.slice(middle.index! + middle[0].length, end.index)
    const merged = mergeBlock(file, base, ours, theirs)
    if (merged === undefined) return
    parts.push(text.slice(offset, start.index), merged)
    offset = end.index! + end[0].length
  }
  parts.push(text.slice(offset))
  const result = parts.join('')
  if (/^(?:<{7}|\|{7}|={7}|>{7})/m.test(result)) return
  if (/\.json$/i.test(file) && !validJson(result)) return
  return result
}

export async function resolveMergeConflicts(worktree: string, source: string) {
  const git = (...args: string[]) => defaultExecGit(['--no-replace-objects', ...args], worktree, 30000)
  const { stdout } = await git('ls-files', '--unmerged', '-z')
  if (!stdout || (await git('rev-parse', 'MERGE_HEAD')).stdout.trim() !== source) return []
  const stages = new Map<string, string[]>()
  for (const entry of stdout.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    const file = entry.slice(tab + 1)
    const [mode, , stage] = entry.slice(0, tab).split(' ')
    const versions = stages.get(file) ?? []
    versions.push(mode + ':' + stage)
    stages.set(file, versions)
  }

  const root = await realpath(worktree)
  const resolved: string[] = []
  for (const [file, versions] of stages) {
    // Resolve only regular three-way content conflicts, never path or mode changes.
    if (!/^(100644|100755):1,\1:2,\1:3$/.test(versions.join(','))) continue
    const path = resolve(root, file)
    if (!path.startsWith(root + sep) || await realpath(path) !== path) continue
    const info = await lstat(path)
    if (!info.isFile() || info.size > 1024 * 1024) continue
    const merged = resolveConflictText(file, await readFile(path, 'utf8'), source)
    if (merged === undefined) continue
    await writeFile(path, merged)
    await git('--literal-pathspecs', 'add', '--', file)
    resolved.push(file)
  }
  return resolved
}
