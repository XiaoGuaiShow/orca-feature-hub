import type { DispatchTask } from './protocol'

type Project = { id: string; name: string }
export type DispatchScope = {
  version: 1
  requirementId: string
  name: string
  links: string[]
  scopeVersion: number
  projects: Project[]
  projectId: string
  pages: string[]
  acceptance: string
  dependencies: string[]
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text)
}

function validScope(value: unknown): value is DispatchScope {
  if (!value || typeof value !== 'object') return false
  const s = value as Partial<DispatchScope>
  return s.version === 1 && text(s.requirementId) && text(s.name) && text(s.projectId) &&
    Number.isSafeInteger(s.scopeVersion) && Number(s.scopeVersion) >= 1 &&
    strings(s.links) && s.links.every(link => /^https?:\/\/\S+$/i.test(link)) &&
    strings(s.pages) && strings(s.dependencies) && text(s.acceptance) &&
    Array.isArray(s.projects) && s.projects.every(p => text(p?.id) && text(p?.name)) &&
    new Set(s.projects.map(p => p.id)).size === s.projects.length &&
    s.projects.some(p => p.id === s.projectId)
}

// Keep the native description as the source of truth, including on a restored snapshot.
export function parseScope(description: string): { scope?: DispatchScope; problem?: string; prose: string } {
  const markers = description.match(/^[ \t]*```orca-dispatch\b/gm)
  if (!markers) return { prose: description }
  const block = /^[ \t]*```orca-dispatch[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/m
  const match = description.match(block)
  if (match && markers.length === 1) {
    try {
      const scope: unknown = JSON.parse(match[1])
      if (validScope(scope)) return { scope, prose: description.replace(block, '').trim() }
    } catch {
      // Retain the malformed block for manual inspection.
    }
  }
  return { problem: '项目清单格式或版本异常', prose: description }
}

export function scopeProblem(item: DispatchTask, scope: DispatchScope) {
  if (item.requirement !== scope.requirementId) return '需求编号与清单不符'
  if (item.location && (item.location.branch !== 'feature/' + scope.name ||
      item.location.projectId !== scope.projectId)) return '工作树项目或分支与清单不符'
  return ''
}

function sharedKey(scope: DispatchScope) {
  const projects = scope.projects.map(p => [p.id, p.name]).sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify([scope.requirementId, scope.name, scope.scopeVersion, projects, [...scope.links].sort()])
}

export function isCanceled(task: DispatchTask) {
  return task.status === 'canceled' || task.status === 'cancelled'
}

export function coverage(tasks: DispatchTask[]) {
  const active = tasks.filter(task => !isCanceled(task))
  const entries = active.map(task => ({ task, ...parseScope(task.description) }))
  const first = entries.find(entry => entry.scope)?.scope
  const problem = entries.find(entry => entry.problem)?.problem ||
    entries.map(({ task, scope }) => scope && scopeProblem(task, scope)).find(Boolean)
  const conflict = first && entries.some(({ scope }) => !scope || sharedKey(scope) !== sharedKey(first))
  if (problem || conflict || new Set(active.map(t => t.requirement).filter(Boolean)).size > 1) {
    return { label: '范围待核实 · ' + (problem || '需求编号、清单或范围版本不一致'), conflict: true }
  }
  if (!first) return { label: '范围待确认', conflict: false }

  const assigned = new Set<string>()
  const uncertain = new Set<string>()
  for (const { task, scope } of entries) {
    const latest = task.attempts[0]
    if (!scope || !latest || latest.historical) continue
    if (task.problem || task.missing || !task.location || task.conflict) uncertain.add(scope.projectId)
    else assigned.add(scope.projectId)
  }
  const remaining = first.projects.filter(p => !assigned.has(p.id))
  const missing = remaining.filter(p => !uncertain.has(p.id))
  const unverified = remaining.filter(p => uncertain.has(p.id))
  let label = '已派 ' + assigned.size + '/' + first.projects.length
  if (missing.length) label += '，缺' + missing.map(p => p.name).join('、')
  if (unverified.length) label += '，待核实' + unverified.map(p => p.name).join('、')
  return { label, scope: first, complete: !remaining.length, conflict: false }
}

export function integrationProjects(tasks: DispatchTask[]) {
  const projects = new Map<string, string>()
  for (const item of tasks) {
    const loc = item.location
    if (!loc?.projectId || item.problem || item.missing || item.conflict || isCanceled(item)) continue
    projects.set(loc.projectId, loc.project)
  }
  return projects
}
