import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultExecGit, isLocalHost, runBoundedPool, untrackedGateReport } from './git'
import { deliveryOverview } from './delivery'
import { validReviewUrl } from './store'
import type { DeliveryPin, DeliveryRecord, DispatchTask, FeatureGroup, MergeCheck, MergeTarget, ProjectSnapshot } from './protocol'

const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function git(path: string, ...args: string[]) {
  return defaultExecGit(['--no-replace-objects', ...args], path, 3000)
}

export type ReleaseMergeResult = {
  status: 'merged' | 'already-merged' | 'skipped' | 'failed'
  sourceCommit: string
  targetCommit?: string
  reason: string
}

function validBranchName(branch: string) {
  return branch.startsWith('feature/') && branch.length <= 512 &&
    !branch.startsWith('-') && !/[\s~^:?*\[\\\x00-\x1f]/.test(branch) &&
    !branch.includes('..') && !branch.includes('@{') && !branch.endsWith('/')
}

async function cleanDelivery(path: string, branch: string, source: string) {
  const { stdout } = await git(path, 'status', '--porcelain=v2', '--branch', '--untracked-files=all')
  const lines = stdout.split(/\r?\n/).filter(Boolean)
  return lines.includes('# branch.head ' + branch) && lines.includes('# branch.oid ' + source) &&
    lines.every(line => line.startsWith('# ') || untrackedGateReport(line))
}

async function commitDelivery(path: string, branch: string, source: string, message: string,
                              isCurrent: () => Promise<boolean>) {
  const head = (await git(path, 'symbolic-ref', '--short', 'HEAD')).stdout.trim()
  if (head !== branch || (await deliveryHead(path, branch)).commit !== source || !await isCurrent()) {
    throw new Error('需求分支或分发任务已变化')
  }
  const entries = (await git(path, 'status', '--porcelain=v1', '-z', '--untracked-files=all')).stdout.split('\0')
  const exclusions: string[] = []
  let dirty = false
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (!entry) continue
    if (untrackedGateReport(entry)) {
      exclusions.push(':(exclude,literal)' + entry.slice(3))
      continue
    }
    const status = entry.slice(0, 2)
    if (status.includes('U') || status === 'AA' || status === 'DD') throw new Error('需求工作树存在未解决冲突')
    dirty = true
    if (/[RC]/.test(status)) index++
  }
  if (!dirty) return source
  await defaultExecGit(['add', '--all', '--', '.', ...exclusions], path, 30000)
  if ((await git(path, 'symbolic-ref', '--short', 'HEAD')).stdout.trim() !== branch ||
      (await deliveryHead(path, branch)).commit !== source || !await isCurrent()) {
    throw new Error('提交前需求分支或分发任务已变化')
  }
  await defaultExecGit(['commit', '-m', message], path, 120000)
  const committed = (await deliveryHead(path, branch)).commit
  if (!await cleanDelivery(path, branch, committed) || !await isCurrent()) {
    throw new Error('提交后需求工作树或分发任务已变化')
  }
  return committed
}

/**
 * Merge one clean feature branch into a selected remote environment branch.
 * The caller must explicitly provide the target so background jobs can remain release-only.
 */
export async function mergeIntoTarget(path: string, branch: string, check: MergeCheck, targetBranch: MergeTarget,
                                      isCurrent: () => Promise<boolean>,
                                      delivery?: { message: string; pinned: boolean; startedAt: number }): Promise<ReleaseMergeResult> {
  let source = check.sourceCommit ?? ''
  const target = check.targetCommit
  const remote = check.target?.match(new RegExp('^refs/remotes/([a-zA-Z0-9_][\\w.-]*)/' + targetBranch + '$'))?.[1]
  if (!['release', 'master'].includes(targetBranch) || !validBranchName(branch) ||
      !check.remote || !remote || !fullSha.test(target) || !fullSha.test(source)) {
    return { status: 'skipped', sourceCommit: source, reason: '无法核实需求提交或远端 ' + targetBranch + ' 分支' }
  }
  const run = (args: string[], cwd: string) => defaultExecGit(['--no-replace-objects', ...args], cwd, 30000,
    { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' })
  let parent = ''
  let worktree = ''
  try {
    await run(['remote', 'get-url', remote], path)
    await run(['fetch', '--no-write-fetch-head', '--no-tags', '--no-prune', '--no-recurse-submodules',
      '--refmap=', remote, 'refs/heads/' + targetBranch], path)
    if (delivery && !delivery.pinned) {
      if (!delivery.startedAt) {
        return { status: 'skipped', sourceCommit: source, reason: '缺少分发时间，无法核实需求提交' }
      }
      try {
        source = await commitDelivery(path, branch, source, delivery.message, isCurrent)
      } catch {
        return { status: 'failed', sourceCommit: source, reason: '提交失败，请检查未解决冲突、Git 配置和提交检查结果' }
      }
      if (!await hasTaskCommit(path, branch, source, delivery.startedAt)) {
        return { status: 'skipped', sourceCommit: source, reason: '无法确认分支最新提交来自本次分发' }
      }
    }
    if (!await cleanDelivery(path, branch, source) || !await isCurrent()) {
      return { status: 'skipped', sourceCommit: source, reason: '需求分支或任务已变化，或工作树有未提交改动' }
    }
    if (delivery) {
      try {
        await run(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', remote,
          source + ':refs/heads/' + branch], path)
      } catch {
        return { status: 'failed', sourceCommit: source, reason: '推送需求分支失败，请检查远端权限或分支分歧后重试' }
      }
    }
    if (await contains(path, source, target)) {
      return { status: 'already-merged', sourceCommit: source, targetCommit: target,
        reason: targetBranch + ' 已包含需求提交' }
    }

    parent = await mkdtemp(join(tmpdir(), 'orca-' + targetBranch + '-'))
    worktree = join(parent, 'merge')
    await run(['worktree', 'add', '--detach', worktree, target], path)
    try {
      await run(['merge', '--no-ff', '--no-edit', source], worktree)
    } catch {
      return { status: 'failed', sourceCommit: source, targetCommit: target,
        reason: targetBranch + ' 合并失败，请检查冲突和 Git 配置' }
    }
    const merged = (await git(worktree, 'rev-parse', 'HEAD')).stdout.trim()
    if (!await cleanDelivery(path, branch, source) || !await isCurrent()) {
      return { status: 'skipped', sourceCommit: source, reason: '分发任务或需求工作树已变化' }
    }
    try {
      await run(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', remote,
        'HEAD:refs/heads/' + targetBranch], worktree)
    } catch {
      return { status: 'failed', sourceCommit: source, targetCommit: target,
        reason: '推送 ' + targetBranch + ' 失败，将在下次同步时重新核对' }
    }
    return { status: 'merged', sourceCommit: source, targetCommit: merged,
      reason: '已合入 ' + targetBranch }
  } catch {
    return { status: 'failed', sourceCommit: source, targetCommit: target,
      reason: '无法核实工作树或读取远端 ' + targetBranch }
  } finally {
    if (worktree) await run(['worktree', 'remove', '--force', worktree], path).catch(() => undefined)
    if (parent) await rm(parent, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function mergeIntoRelease(path: string, branch: string, staging: MergeCheck,
                                 isCurrent: () => Promise<boolean>): Promise<ReleaseMergeResult> {
  return mergeIntoTarget(path, branch, staging, 'release', isCurrent)
}

export function localRepo(projects: ProjectSnapshot[], projectId: string) {
  const project = projects.find(p => p.id === projectId && p.kind === 'git' && isLocalHost(p.hostId))
  if (!project?.path) throw new Error('本机项目不可用')
  return project.path
}

// Keep the namespace as part of the pin. Never let Git resolve a tag, HEAD, a revision
// expression, or a different remote with the same short name on a subsequent refresh.
async function resolveBranch(path: string, name: string) {
  if (!name || name.length > 512 || name.startsWith('-') || /[\s~^:?*\[\\\x00-\x1f]/.test(name) ||
      name.includes('..') || name.includes('@{') || name.endsWith('/HEAD')) {
    throw new Error('请填写有效的目标分支，如 master 或 origin/master')
  }
  const refs = name.startsWith('refs/') ? [name] : ['refs/heads/' + name, 'refs/remotes/' + name]
  if (refs.some(ref => !/^refs\/(heads|remotes)\/.+/.test(ref))) throw new Error('仅支持本地分支或远程跟踪分支')
  const { stdout } = await git(path, 'for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', ...refs)
  const matches = stdout.split(/\r?\n/).map(line => line.split('\t')).filter(([ref]) => refs.includes(ref))
  if (matches.length > 1) throw new Error('目标重名，请填写完整的 refs/heads/ 或 refs/remotes/ 分支名')
  const [ref, commit, alias] = matches[0] ?? []
  if (!fullSha.test(commit) || alias) throw new Error('本地找不到该分支或分支为别名，请核对分支名')
  return { ref, commit }
}

export async function deliveryHead(path: string, branch: string) {
  const { commit } = await resolveBranch(path, 'refs/heads/' + branch)
  return { branch, commit }
}

export async function deliveryTarget(path: string, branch: string, baseRef: string, target: MergeTarget): Promise<MergeCheck> {
  const remote = baseRemote(baseRef)
  if (!remote) throw new Error('无法从需求工作树基线确定远端')
  const { commit } = await deliveryHead(path, branch)
  const check = (await inspectRemote(path, remote, commit)).find(check => check.target?.endsWith('/' + target))
  if (!check || !fullSha.test(check.targetCommit) || check.mergeError) throw new Error('无法核实远端 ' + target + ' 分支')
  return { ...check, featureId: '', projectId: '', pinnedAt: 0, sourceCommit: commit }
}

async function contains(path: string, commit: string, target: string) {
  try {
    await git(path, 'merge-base', '--is-ancestor', commit, target)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 1) return false
    throw error
  }
}

export async function verifyPin(path: string, branch: string, input: DeliveryPin) {
  if (typeof input.commit !== 'string' || typeof input.target !== 'string' || typeof input.reviewUrl !== 'string') {
    throw new Error('交付记录无效')
  }
  const commit = input.commit.trim().toLowerCase()
  if (!fullSha.test(commit)) throw new Error('请读取分支提交或填写完整的交付 SHA')
  const reviewUrl = input.reviewUrl.trim()
  if (!validReviewUrl(reviewUrl)) throw new Error('请填写有效的 MR / PR 地址（最多 1000 字）')
  const { ref } = await resolveBranch(path, input.target.trim())
  if (ref === 'refs/heads/' + branch || ref.replace(/^refs\/remotes\/[^/]+\//, '') === branch) {
    throw new Error('请选择与交付分支不同的目标分支')
  }
  const source = await deliveryHead(path, branch)
  if (commit.length !== source.commit.length ||
      (commit !== source.commit && !await contains(path, commit, source.commit))) {
    throw new Error('该提交不在交付分支历史中')
  }
  return { kind: 'pin' as const, commit, target: ref, branch, reviewUrl }
}

type Pin = Extract<DeliveryRecord, { kind: 'pin' }>

type MergeJob = {
  featureId: string
  projectId: string
  branch: string
  target: string
  startedAt: number
  pin?: Pin
}

const environments = ['master', 'release'] as const
type BranchCheck = Pick<MergeCheck, 'target' | 'targetCommit' | 'confirmed' | 'reason' | 'checkedAt' | 'remote' | 'mergedAt' | 'mergeError'>
export type MergeCache = Map<string, { at: number; result: Promise<BranchCheck[]> }>

function baseRemote(ref: string) {
  const match = ref.match(/^(?:refs\/remotes\/)?([a-zA-Z0-9_][\w.-]*)\/(?:master|main|release)$/)
  if (match) return match[1]
  return /^(?:refs\/heads\/)?(?:master|main|release)$/.test(ref) ? 'origin' : ''
}

async function checkHistory(path: string, name: string, source: string, tip: string) {
  const confirmed = await contains(path, source, tip)
  if (!confirmed || (name !== 'master' && name !== 'release')) return { confirmed }
  // The oldest first-parent commit containing the delivery is the branch merge.
  // Include the source itself for fast-forward merges. A missing date is not a failed merge.
  try {
    const { stdout } = await git(path, 'log', '--format=%ct', '--first-parent',
      '--ancestry-path=' + source, source + '^..' + tip, '--')
    const mergedAt = Number(stdout.trim().split(/\r?\n/).at(-1)) * 1000
    if (Number.isSafeInteger(mergedAt) && mergedAt > 0 && mergedAt <= Date.now()) return { confirmed, mergedAt }
  } catch {
    // The local history may be shallow or the source may be a root commit.
  }
  return { confirmed }
}

// A remote tip can be newer than the checkout. Borrow existing objects and fetch
// into a disposable bare repo so neither FETCH_HEAD nor tracking refs are changed.
async function checkNewTip(path: string, url: string, branch: string, source: string, tip: string) {
  const { stdout } = await git(path, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
  const dir = await mkdtemp(join(tmpdir(), 'orca-merge-'))
  try {
    const format = source.length === 64 ? 'sha256' : 'sha1'
    await git(dir, 'init', '--bare', '--quiet', '--object-format=' + format)
    await writeFile(join(dir, 'objects', 'info', 'alternates'), stdout.trim() + '\n')
    await defaultExecGit([
      '--config-env=remote.audit.url=ORCA_AUDIT_URL', 'fetch', '--quiet', '--no-tags',
      '--no-auto-maintenance', '--no-recurse-submodules', 'audit', 'refs/heads/' + branch
    ], dir, 15000, { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ORCA_AUDIT_URL: url })
    return await checkHistory(dir, branch, source, tip)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function inspectRemote(path: string, remote: string, source: string): Promise<BranchCheck[]> {
  // Only query a configured remote. A missing remote name must not become a path or a URL.
  const url = (await git(path, 'remote', 'get-url', remote)).stdout.trim()
  if (!url) throw new Error('远端地址不可用')
  const { stdout } = await defaultExecGit([
    'ls-remote', '--heads', '--', remote, ...environments.map(name => 'refs/heads/' + name)
  ], path, 10000, { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' })
  const checkedAt = Date.now()
  const refs = stdout.split(/\r?\n/).map(line => line.split('\t'))
  const results: BranchCheck[] = []
  for (const name of environments) {
    const target = 'refs/remotes/' + remote + '/' + name
    const targetCommit = refs.find(([, ref]) => ref === 'refs/heads/' + name)?.[0] ?? ''
    let reason = '远端缺少 ' + name + ' 分支'
    let history: Pick<BranchCheck, 'confirmed' | 'mergedAt'> = { confirmed: false }
    if (fullSha.test(targetCommit)) {
      try {
        history = await checkHistory(path, name, source, targetCommit)
          .catch(() => checkNewTip(path, url, name, source, targetCommit))
        reason = history.confirmed ? '已包含需求提交' : '未包含需求提交，压缩合并或挑拣提交需另行核实'
      } catch {
        reason = '无法核实远端提交历史'
        results.push({ target, targetCommit, checkedAt, remote: true, confirmed: false, reason, mergeError: reason })
        continue
      }
    }
    results.push({ target, targetCommit, checkedAt, remote: true, ...history, reason })
  }
  return results
}

async function inspectJob(job: MergeJob, projects: ProjectSnapshot[], cache: MergeCache): Promise<MergeCheck[]> {
  const { featureId, projectId, branch, target, startedAt, pin } = job
  const info = { featureId, projectId, pinnedAt: pin?.at ?? 0 }
  const remote = baseRemote(target)
  let sourceCommit = pin?.commit ?? ''
  let reason = '无法核实本地仓库或需求提交'
  try {
    const path = localRepo(projects, projectId)
    if (!pin) sourceCommit = (await deliveryHead(path, branch)).commit
    if (pin && !remote) {
      const resolved = await resolveBranch(path, pin.target)
      const merged = await contains(path, sourceCommit, resolved.commit)
      const confirmed = merged && Boolean(pin.reviewUrl)
      return [{ ...info, target: resolved.ref, targetCommit: resolved.commit, sourceCommit,
        checkedAt: Date.now(), confirmed, reason: !merged ? '本地目标未包含该提交，可能存在压缩合并或挑拣提交' :
          confirmed ? '本地目标包含交付提交，已关联 MR / PR' : '目标已包含提交，缺少 MR / PR 记录' }]
    }
    if (!remote) {
      reason = '无法从工作树基线确定远端'
    } else if (!pin && !await hasTaskCommit(path, branch, sourceCommit, startedAt)) {
      reason = '无法确认分支最新提交来自本次分发'
    } else {
      reason = '远端分支读取失败，请检查网络和 Git 访问权限'
      const key = JSON.stringify([path, remote, sourceCommit])
      let entry = cache.get(key)
      if (!entry) {
        entry = { at: Date.now(), result: inspectRemote(path, remote, sourceCommit) }
        cache.set(key, entry)
      }
      const results = await entry.result
      return results.map(result => ({ ...info, sourceCommit, ...result }))
    }
  } catch {
    // Do not forward Git errors containing repository URLs or credentials to the panel.
  }
  const targets = remote ? environments.map(name => 'refs/remotes/' + remote + '/' + name) : [pin?.target ?? target]
  return targets.map(ref => ({ ...info, sourceCommit, target: ref, targetCommit: '',
    checkedAt: Date.now(), confirmed: false, reason }))
}

// A newly created branch already points into the base history. Require evidence of
// a commit on this branch since dispatch before interpreting ancestry as a merge.
async function hasTaskCommit(path: string, branch: string, head: string, startedAt: number) {
  if (!startedAt) return false
  const { stdout } = await git(path, 'reflog', 'show', '-1', '--date=unix',
    '--format=%H%x09%gD%x09%gs', 'refs/heads/' + branch, '--')
  const [commit, selector, action] = stdout.trimEnd().split('\t')
  const seconds = Number(selector?.match(/@\{(\d+)\}$/)?.[1])
  const since = Math.floor(startedAt / 1000)
  if (commit !== head || !(seconds >= since)) return false
  if (/^(?:commit(?: \(amend\))?|cherry-pick):/.test(action)) return true
  // A worker can commit on detached HEAD, then fast-forward the feature to that exact SHA.
  if (action !== 'merge ' + head + ': Fast-forward') return false
  const timestamp = await git(path, 'show', '-s', '--format=%ct', head, '--')
  return Number(timestamp.stdout.trim()) >= since
}

export function dispatchStartedAt(tasks: DispatchTask[]) {
  let latest = 0
  for (const task of tasks) {
    const attempt = task.attempts[0]
    const time = attempt?.dispatchedAt || attempt?.startedAt
    if (!time) return 0
    latest = Math.max(latest, time)
  }
  return latest
}

export async function inspectMerges(features: FeatureGroup[], projects: ProjectSnapshot[], tasks: DispatchTask[] = [],
                                    cache: MergeCache = new Map()) {
  for (const [key, entry] of cache) {
    if (Date.now() - entry.at >= 60000) cache.delete(key)
  }
  const jobs: MergeJob[] = []
  for (const feature of features) {
    if (feature.release) continue
    const assigned = tasks.filter(task => task.featureId === feature.id)
    const { rows } = deliveryOverview(feature, assigned)
    for (const row of rows) {
      if (row.pin || row.problem || !row.location || feature.status === 'archived') continue
      const { branch, baseRef } = row.location
      const startedAt = dispatchStartedAt(row.group)
      if (!branch.startsWith('feature/') || !baseRef || !startedAt || row.group.some(task =>
        task.location?.baseRef !== baseRef || task.location.projectId !== row.id ||
        task.location.dispatchRef !== task.attempts[0].ref)) continue
      jobs.push({ featureId: feature.id, projectId: row.id, branch, target: baseRef, startedAt })
    }
    const seen = new Set<string>()
    for (const record of feature.delivery ?? []) {
      if (record.kind !== 'pin' || seen.has(record.projectId)) continue
      seen.add(record.projectId)
      const row = rows.find(row => row.pin === record)
      if (assigned.length && !row) continue
      jobs.push({ featureId: feature.id, projectId: record.projectId, branch: record.branch,
        target: row ? row.location?.baseRef || record.target : '', startedAt: 0, pin: record })
    }
  }
  const checks: MergeCheck[] = []
  await runBoundedPool(jobs, 4, async job => {
    checks.push(...await inspectJob(job, projects, cache))
  })
  return checks
}
