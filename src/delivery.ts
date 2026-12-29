import { coverage, isCanceled, parseScope } from './dispatch-scope'
import type {
  Acceptance, DailySummary, DashboardSnapshot, DeliveryRecord, DeliverySelection, DispatchTask, FeatureGroup,
  FeatureHubStoredState, MergeCheck, MergeTarget, ProjectOutcome, ReleaseSnapshot
} from './protocol'

export const resultLabels = {
  pending: '待核实', passed: '通过', failed: '未通过', blocked: '阻塞'
}

export function beijingTime(ms: number) {
  return new Date(ms + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ')
}

export function hasReport(task: DispatchTask) {
  const latest = task.attempts[0]
  return !latest?.historical && Boolean(latest?.subject || latest?.body)
}

// A retry, a new task in the same repository or a changed scope needs a fresh decision.
// Changes to the card title, notes and other repositories do not invalidate this one.
function projectBasis(tasks: DispatchTask[]) {
  return JSON.stringify(tasks.map(task => JSON.stringify([
    task.uid, task.revision, task.requirement, parseScope(task.description).scope?.scopeVersion,
    task.attempts[0]?.latestRef || task.attempts[0]?.ref, task.location?.instance, task.location?.branch
  ])).sort())
}

function developmentReport(task: DispatchTask) {
  const body = task.attempts[0]?.body ?? ''
  const checks: string[] = []
  const integration: string[] = []
  for (const match of body.matchAll(/^[ \t]*(开发自测|预发联调)[：:](.*)$/gm)) {
    const values = match[1] === '开发自测' ? checks : integration
    values.push(match[2].trim().replace(/[。！]$/, ''))
  }
  const values = [...checks, ...integration]
  return {
    present: values.length > 0,
    failed: values.includes('失败') || values.includes('未通过'),
    blocked: values.includes('阻塞'),
    passed: checks.length === 1 && checks[0] === '通过',
    integration: integration.length === 1 ? integration[0] : ''
  }
}

function reportResult(task: DispatchTask): ProjectOutcome['result'] {
  const latest = task.attempts[0]
  if (!hasReport(task) || !latest.settled) return 'pending'
  const text = [latest.subject, latest.body].join('\n').trim()
  const verdict = text.split(/\r?\n/).at(-1)?.trim() ?? ''
  const dev = developmentReport(task)
  if (dev.failed || /^[ \t]*验收(?:结论|结果)?[：: \t]*(?:未通过|失败)[。！]?\s*$/m.test(text)) return 'failed'
  if (dev.blocked || /^[ \t]*验收(?:结论|结果)?[：: \t]*阻塞[。！]?\s*$/m.test(text)) return 'blocked'
  if (task.status !== 'done' || latest.state !== 'completed') return 'pending'
  const scope = parseScope(task.description).scope
  if (scope && task.doneMeans && scope.acceptance !== task.doneMeans) return 'pending'
  if (dev.present) {
    if (!dev.passed || text.slice(0, -verdict.length).match(/^[ \t]*验收(?:结论|结果)?[：:]/m)) return 'pending'
    if (dev.integration === '待验证') return /^验收结论[：:][ \t]*待核实[。！]?$/.test(verdict) ? 'partial' : 'pending'
    if (dev.integration !== '通过' && dev.integration !== '无需') return 'pending'
  }
  // Legacy reports often describe local checks and deferred verification in prose.
  const outstanding = /(?:尚需|仍需|待|未)(?:联调|验收|实测|验证|核实|回归|使用|用真实|真机)|未通过|验收失败|验收阻塞/.test(text)
  if (!outstanding && /^验收(?:结论|结果)?[：: \t]*(?:已)?通过[。！]?$/.test(verdict) &&
      !text.slice(0, -verdict.length).match(/^验收(?:结论|结果)?[：:]/m)) return 'passed'
  if (outstanding && /(?:测试|自测|验证|回归)[^。！\n]{0,80}(?:均通过|全部通过|验证通过|测试通过|\d+\/\d+)/.test(text)) {
    return 'partial'
  }
  return 'pending'
}

const developing = '开发任务尚未结束'

// A resumed session may report only where it saved the self-test results.
// This reference must be checked against the feature branch before a manual release.
export function recoveredSelfTest(task: DispatchTask) {
  const latest = task.attempts[0]
  if (!latest?.latestRef || latest.latestRef === latest.ref || latest.historical) return
  const text = latest.subject + '\n' + latest.body
  if (/(?:开发自测|预发联调|验收(?:结论|结果)?)\s*[：:]/.test(text)) return
  if (/未通过|失败|阻塞|待核实|待验证|未完成|(?:未|没|待)自测|自测(?:未|待|没)/.test(text)) return
  const commit = latest.body.match(/自测(?:报告|记录)提交(?:为|[：:])?\s*`?([0-9a-f]{7,64})\b/)?.[1]
  const file = latest.body.match(/\.openclaw\/tasks\/task_[0-9a-f]{12}\/gate-result\.md\b/)?.[0]
  if (!commit || !file) return
  const { scope } = parseScope(task.description)
  if (scope && task.doneMeans && scope.acceptance !== task.doneMeans) return
  return { commit, file }
}

function developmentIssue(task: DispatchTask, manualStaging: boolean) {
  const latest = task.attempts[0]
  if (['needs_you', 'needs-you'].includes(task.status)) return '需要处理分发任务'
  if (['failed', 'blocked'].includes(task.status) || ['failed', 'blocked', 'canceled', 'cancelled'].includes(latest?.state)) {
    return '开发执行失败或中止'
  }
  const result = reportResult(task)
  if (result === 'failed' || result === 'blocked') return '开发或验证未通过'
  if (!latest?.settled || latest.historical || latest.state !== 'completed') return developing
  if (task.status !== 'done') return '开发执行已结束，Bot 尚未结束任务'
  if (task.location?.dispatchRef !== latest.ref) return '分发与工作树不匹配'
  const dev = developmentReport(task)
  if (result === 'passed' || (result === 'partial' && dev.passed && dev.integration === '待验证')) return ''
  if (manualStaging && !dev.present && recoveredSelfTest(task)) return ''
  return '缺少开发自测通过依据'
}

export function deliveryIssue(row: ReturnType<typeof deliveryOverview>['rows'][number], manualTarget?: MergeTarget) {
  if (row.problem) return row.problem
  if (row.result === 'failed' || row.result === 'blocked') return '开发或验证未通过'
  const issues = row.group.map(task => developmentIssue(task, manualTarget === 'release'))
  const issue = issues.find(value => value && value !== developing)
  if (issue) return issue
  if (issues.includes(developing)) return developing
  return ''
}

export function stagingIssue(row: ReturnType<typeof deliveryOverview>['rows'][number]) {
  return deliveryIssue(row) || stagingGitIssue(row)
}

function stagingGitIssue(row: ReturnType<typeof deliveryOverview>['rows'][number]) {
  const staging = row.staging
  if (!row.location?.path || !staging?.remote || !staging.targetCommit || !staging.sourceCommit) {
    return staging?.reason || '待核实分支和需求提交'
  }
  return staging.mergeError || ''
}

export function pendingIntegration(task: DispatchTask, staged: boolean) {
  const latest = task.attempts[0]
  if (!hasReport(task) || !latest.settled || latest.state !== 'completed') return false
  const dev = developmentReport(task)
  if (dev.present) return dev.passed && dev.integration === '待验证'
  return staged && /(?:尚需|仍需|待)(?:预发|真实)?联调/.test(latest.body)
}

export type DeliveryStage = '待开发' | '开发中' | '待预发' | '已预发，待上线' | '已上线' | '受阻'

function projectProgress(row: ReturnType<typeof deliveryOverview>['rows'][number], snapshot: DashboardSnapshot):
    { stage: DeliveryStage; reason?: string } {
  if (productionConfirmed(row)) return { stage: '已上线' }
  if (branchConfirmed(row.staging, 'release')) return { stage: '已预发，待上线' }
  if (row.problem === '缺少分发' && row.group.every(task => task.status === 'planned')) return { stage: '待开发' }
  const issue = deliveryIssue(row, 'release')
  if (issue === developing) return { stage: '开发中' }
  if (issue) return { stage: '受阻', reason: issue }
  const git = row.location && snapshot.workspaces[row.location.workspaceId]?.git
  if (git?.error) return { stage: '受阻', reason: '无法读取工作树改动' }
  const dirty = git && git.dirtyCount > (git.gateReportCount ?? 0)
  if (dirty && row.pin) return { stage: '受阻', reason: '已固定交付提交，工作树仍有未提交改动' }
  if (row.staging?.mergeError) return { stage: '受阻', reason: row.staging.mergeError }
  if (row.group.some(recoveredSelfTest)) {
    return { stage: '待预发', reason: dirty
      ? '手动合入预发时会核对原提交和当前改动的自测报告，再提交改动'
      : '会话恢复后缺少自测结论，手动合入预发时将核对自测报告' }
  }
  if (dirty) return { stage: '待预发', reason: '手动合入时将一并提交工作树改动' }
  const reason = stagingGitIssue(row)
  return reason ? { stage: '受阻', reason } : { stage: '待预发' }
}

export function deliveryProgress(feature: FeatureGroup, tasks: DispatchTask[], snapshot: DashboardSnapshot) {
  const view = deliveryOverview(feature, tasks, snapshot.mergeChecks)
  const projects = new Map(view.rows.map(row => [row.id, projectProgress(row, snapshot)]))
  const stages = [...projects.values()].map(project => project.stage)
  for (const task of tasks) {
    if (isCanceled(task) || task.location?.projectId || parseScope(task.description).scope?.projectId) continue
    stages.push(task.status === 'planned' ? '待开发' : '受阻')
  }
  // Show the least advanced project until all repositories have reached the same environment.
  const order: DeliveryStage[] = ['受阻', '待开发', '开发中', '待预发', '已预发，待上线', '已上线']
  let stage = order.find(value => stages.includes(value))
  if (stage === '待开发' && stages.some(value => value !== '待开发')) stage = '开发中'
  return { stage, projects, merge: view.merge }
}

function automaticAcceptance(group: DispatchTask[], problem: string): Pick<ProjectOutcome, 'result' | 'evidence'> {
  if (problem) return { result: 'pending', evidence: '' }
  const results = group.map(reportResult)
  const result = results.includes('failed') ? 'failed' : results.includes('blocked') ? 'blocked' :
    results.every(value => value === 'passed') ? 'passed' : 'pending'
  const reports = group.filter(hasReport)
  const source = reports.map(task => '#' + task.number).join('、')
  if (result !== 'pending') return { result, evidence: '来自最新回报 ' + source }
  if (reports.length < group.length) return { result, evidence: '等待任务回报' }
  if (group.some(task => task.status !== 'done' || !task.attempts[0].settled ||
      task.attempts[0].state !== 'completed')) return { result, evidence: '任务尚未全部完成' }
  if (results.includes('partial')) return { result: 'partial', evidence: '回报 ' + source + ' 有自测记录，仍有待验证项' }
  return { result, evidence: '回报 ' + source + ' 尚未确认全部验收条件通过' }
}

const targets = {
  master: /^refs\/remotes\/[^/]+\/master$/,
  release: /^refs\/remotes\/[^/]+\/release$/
}

// Old snapshots can contain a single local check against any target, including release.
export function branchConfirmed(check: MergeCheck | undefined, branch: keyof typeof targets) {
  return Boolean(check?.remote && check.confirmed && targets[branch].test(check.target ?? '') &&
    check.sourceCommit && check.targetCommit)
}

export function productionConfirmed(row: ProjectOutcome) {
  return branchConfirmed(row.check, 'master')
}

export function releaseLabel(release: ReleaseSnapshot) {
  return release.projects.length && release.projects.every(productionConfirmed)
    ? '已上线 · 已合入 master' : '历史上线标记 · master 待核实'
}

export function deliveryRevision(rows: ProjectOutcome[]) {
  const commits = rows.map(row => [row.id, row.check?.sourceCommit ?? ''])
  return JSON.stringify(commits.sort(([a], [b]) => a.localeCompare(b)))
}

// A historical merge discovered on sync belongs to its Git date, not today's report.
export function releasedAt(release: ReleaseSnapshot) {
  if (!release.automatic) return release.at
  const times = release.projects.map(row => row.check?.mergedAt ?? 0)
  return times.length && times.every(time => time > 0) ? Math.max(...times) : 0
}

function totals(rows: ProjectOutcome[]) {
  if (!rows.length) return { acceptance: '暂无验收记录', merge: '合入状态待核实' }
  const passed = rows.filter(row => row.result === 'passed').length
  const staged = rows.filter(row => branchConfirmed(row.staging, 'release')).length
  const production = rows.filter(productionConfirmed).length
  const failures = rows.filter(row => row.result === 'failed' || row.result === 'blocked').length
  const partial = rows.filter(row => row.result === 'partial').length
  const acceptance = failures ? '验收异常 ' + failures + '/' + rows.length :
    passed ? '验收通过 ' + passed + '/' + rows.length :
    partial ? '部分验证 ' + partial + '/' + rows.length : '验收待核实'
  const merge = '预发 release ' + staged + '/' + rows.length + ' · 生产 master ' + production + '/' + rows.length
  return { acceptance, merge }
}

export function deliveryOverview(feature: FeatureGroup, tasks: DispatchTask[], checks: MergeCheck[] = []) {
  const range = coverage(tasks)
  const names = new Map(range.scope?.projects.map(p => [p.id, p.name]))
  const groups = new Map<string, DispatchTask[]>()
  let unlocated = 0
  for (const task of tasks) {
    if (isCanceled(task)) continue
    const loc = task.location
    const id = loc?.projectId || parseScope(task.description).scope?.projectId
    if (!id) {
      unlocated++
      continue
    }
    if (!names.has(id)) names.set(id, loc?.project || id)
    const group = groups.get(id) ?? []
    group.push(task)
    groups.set(id, group)
  }
  const rows = Array.from(names, ([id, name]) => {
    const group = groups.get(id) ?? []
    const basis = projectBasis(group)
    const history = feature.delivery?.filter(record => record.projectId === id) ?? []
    const selection: DeliverySelection = {
      featureId: feature.id, projectId: id, basis, lastRecordAt: history[0]?.at ?? 0
    }
    const location = group[0]?.location
    const missing = !group.some(t => t.attempts[0] && !t.attempts[0].historical)
    const uncertain = group.some(t => t.missing || t.conflict || !t.location ||
      !t.attempts[0] || t.attempts[0].historical || t.location.instance !== location?.instance ||
      t.location.branch !== location?.branch)
    // A removed worktree blocks new records but does not invalidate the original
    // acceptance or the pinned commit, which is checked in the main repository.
    const reliable = !range.conflict && !missing && !uncertain
    const problem = range.conflict ? '分发范围有冲突' : missing ? '缺少分发' :
      uncertain || group.some(t => t.problem) ? '分发或工作树待核实' : ''
    const acceptance = history.find(r => r.kind === 'acceptance')
    const lastPin = history.find(r => r.kind === 'pin')
    const current = reliable && acceptance?.basis === basis ? acceptance : undefined
    const pin = reliable && lastPin?.basis === basis ? lastPin : undefined
    const matches = (pin || !problem) ? checks.filter(c => c.featureId === feature.id &&
      c.projectId === id && c.pinnedAt === (pin?.at ?? 0)) : []
    const check = matches.find(c => targets.master.test(c.target ?? ''))
    const staging = matches.find(c => targets.release.test(c.target ?? ''))
    const { result, evidence } = current
      ? { result: current.result, evidence: '人工验收记录 · ' + beijingTime(current.at) }
      : automaticAcceptance(group, problem)
    return {
      id, name, group, location, selection, current, pin, check, staging, problem, result, evidence,
      acceptanceLabel: result === 'partial' ? '部分验证' :
        acceptance && !current && result === 'pending' ? '待复验' : resultLabels[result],
      mergeLabel: branchConfirmed(check, 'master') ? '已上线 · 已合入 master' :
        branchConfirmed(staging, 'release') ? '已预发 · 已合入 release' : '合入状态待核实'
    }
  })
  const qualifier = range.conflict ? '范围冲突' : !range.scope ? '已知项目' : ''
  const scope = [qualifier, unlocated ? unlocated + ' 项任务待定位' : ''].filter(Boolean).join(' · ')
  return { rows, scope, ...totals(rows) }
}

export function deliveryView(feature: FeatureGroup, tasks: DispatchTask[], snapshot?: DashboardSnapshot) {
  if (feature.release) {
    const { projects, scope } = feature.release
    return { rows: projects, scope, releaseIssue: '', ...totals(projects) }
  }
  const view = deliveryOverview(feature, tasks, snapshot?.mergeChecks)
  const rows = view.rows.map((row): ProjectOutcome => {
    const { id, name, result, acceptanceLabel, evidence, mergeLabel, check, staging, problem, location } = row
    if (snapshot?.dispatchError) {
      return { id, name, result: 'pending', acceptanceLabel: '待核实', evidence: '',
        mergeLabel: '合入状态待核实', problem: '分发数据过期' }
    }
    const dirtyCount = location && !problem && snapshot?.workspaces[location.workspaceId]?.git?.dirtyCount
    return { id, name, result, acceptanceLabel, evidence, mergeLabel, problem,
      ...(check ? { check } : {}), ...(staging ? { staging } : {}), ...(dirtyCount ? { dirtyCount } : {}) }
  })
  return { rows, scope: view.scope, releaseIssue: releaseIssue(rows, tasks), ...totals(rows) }
}

function releaseIssue(rows: ProjectOutcome[], tasks: DispatchTask[]) {
  if (!rows.length || tasks.some(task => !isCanceled(task) && !task.location?.projectId)) {
    return '缺少完整的项目分发记录，无法核对 master'
  }
  const pending = rows.filter(row => !productionConfirmed(row))
  if (!pending.length) return ''
  return 'master 合入待核实：' + pending.map(row => row.name).join('、')
}

// Freeze only the checks displayed at release. Later retries, branch moves and
// worktree cleanup must not rewrite this reading or create work for tomorrow.
export function captureRelease(feature: FeatureGroup, tasks: DispatchTask[], snapshot: DashboardSnapshot | undefined,
                               at: number, automatic = false): ReleaseSnapshot | string {
  if (feature.status === 'archived') return '需求已归档'
  if (snapshot?.dispatchError) return '分发同步失败，暂时无法核对上线状态'
  const { rows, scope, releaseIssue } = deliveryView(feature, tasks, snapshot)
  if (releaseIssue) return releaseIssue
  if (automatic) {
    // Manually attached repositories may extend the scope beyond the Bot's project list.
    const extraWorkspace = feature.workspaceIds.some(id => !tasks.some(t => t.location?.workspaceId === id))
    const extraBranch = feature.branchRefs.some(ref => !tasks.some(t =>
      t.location?.projectId === ref.projectId && t.location.branch === ref.branch))
    if (extraWorkspace || extraBranch) return '关联工作树或分支缺少分发记录'
    if (feature.reopenedRevision === deliveryRevision(rows)) return '已撤销本次上线归档'
  }
  return { at, automatic, previousStatus: feature.status, projects: rows, scope, warning: '' }
}

export function selectedProject(state: FeatureHubStoredState, input: DeliverySelection) {
  const feature = state.features.find(f => f.id === input.featureId)
  if (!feature || feature.status === 'archived') throw new Error('请选择未归档的需求')
  const tasks = state.dispatch?.items.filter(t => t.featureId === feature.id) ?? []
  const row = deliveryOverview(feature, tasks).rows.find(row => row.id === input.projectId)
  if (!row || row.selection.basis !== input.basis || row.selection.lastRecordAt !== input.lastRecordAt) {
    throw new Error('任务或交付记录已变化，请刷新看板')
  }
  if (row.problem || !row.location) throw new Error(row.problem || '请先核实项目工作树')
  return { feature, row, location: row.location }
}

export function acceptanceRecord(input: Acceptance): Acceptance {
  if (!Object.hasOwn(resultLabels, input.result) || typeof input.result !== 'string' ||
      typeof input.evidence !== 'string' || typeof input.next !== 'string') {
    throw new Error('验收内容无效')
  }
  const evidence = input.evidence.trim()
  const next = input.next.trim()
  if (!evidence) throw new Error('请填写验收证据或原因')
  if (evidence.length > 2000 || next.length > 300) throw new Error('验收证据或下一步过长')
  return { kind: 'acceptance', result: input.result, evidence, next }
}

export function appendRecord(state: FeatureHubStoredState, feature: FeatureGroup, record: DeliveryRecord) {
  const updated = { ...feature, delivery: [record, ...feature.delivery ?? []], updatedAt: record.at }
  return { ...state, features: state.features.map(f => f.id === feature.id ? updated : f) }
}

// Daily consumers get status, never the task text, evidence, links, paths or conversations.
export function dailySummary(state: FeatureHubStoredState, checks: MergeCheck[], warning = '', now = Date.now(),
                             audience: 'bot' | 'panel' = 'bot') {
  const forPanel = audience === 'panel'
  const date = beijingTime(now).slice(0, 10)
  const today = (at: number) => at > 0 && at <= now && beijingTime(at).startsWith(date)
  const features: DailySummary['features'] = []
  for (const feature of state.features) {
    if (feature.release) {
      if (today(releasedAt(feature.release))) {
        const summary = totals(feature.release.projects)
        if (forPanel) summary.acceptance = ''
        features.push({ id: feature.id, name: feature.name, today: [releaseLabel(feature.release)], ...summary, blockers: [], next: [] })
      }
      continue
    }
    const tasks = state.dispatch?.items.filter(t => t.featureId === feature.id) ?? []
    if (!tasks.length && !feature.delivery?.length) continue
    const view = deliveryOverview(feature, tasks, checks)
    const changes: string[] = []
    const blockers = new Set<string>()
    const next = new Set<string>()
    for (const t of tasks) {
      const label = (t.location?.project || '任务') + ' #' + t.number
      if (!t.missing && today(t.changedAt)) {
        const update = !forPanel && hasReport(t) ? ' 任务更新，已有回报' : ' 任务更新'
        changes.push(label + (isCanceled(t) ? ' 已取消' : update))
      }
      if (isCanceled(t) || t.missing || feature.status === 'archived') continue
      if (['needs_you', 'needs-you', 'failed', 'blocked'].includes(t.status) ||
          (!t.attempts[0]?.historical && t.attempts[0]?.state === 'failed')) blockers.add(label + ' 待处理')
    }
    if (feature.integration && today(feature.integration.startedAt)) {
      changes.push(feature.integration.status === 'sent' ? '已发起跨仓联调' : '联调发送结果待核实')
    }
    for (const record of feature.delivery ?? []) {
      if (forPanel && record.kind === 'acceptance') continue
      if (today(record.at)) changes.push(record.projectName + (record.kind === 'pin'
        ? ' 已固定交付提交' : ' 人工验收' + resultLabels[record.result]))
    }
    if (feature.status === 'archived') {
      if (feature.archivedAt && today(feature.archivedAt)) changes.push('已归档')
      if (!changes.length) continue
    } else if (tasks.some(task => !isCanceled(task))) {
      if (view.scope && view.scope !== '已知项目') next.add('核对分发范围和任务归属')
      if (feature.integration?.status === 'pending') blockers.add('联调发送结果待核实')
      for (const row of view.rows) {
        const label = row.name + ' · '
        if (row.problem) {
          blockers.add(label + row.problem)
          next.add(label + (row.problem === '缺少分发' ? '补齐分发' : '核对分发记录'))
          continue
        }
        const staged = branchConfirmed(row.staging, 'release')
        if (!productionConfirmed(row) && row.group.some(task => pendingIntegration(task, staged))) {
          next.add(label + '预发联调待验证')
        }
        if (forPanel) continue
        if (row.result === 'failed' || row.result === 'blocked') blockers.add(label + '验收' + row.acceptanceLabel)
        if (row.current?.next) next.add(label + row.current.next)
        else if (!row.group.every(hasReport)) next.add(label + '跟进开发回报')
        else if (row.result === 'failed' || row.result === 'blocked') next.add(label + '跟进验收问题')
      }
    }
    const statuses = view.rows.map(row => row.name + ' ' + row.acceptanceLabel)
    features.push({
      id: feature.id, name: feature.name, today: changes, blockers: [...blockers],
      acceptance: forPanel ? '' : [view.acceptance, view.scope, ...statuses].filter(Boolean).join(' · '),
      merge: view.merge, next: [...next]
    })
  }
  return { date, syncedAt: state.dispatch?.syncedAt ?? 0, warning, features }
}
