import { normalizeContextPath } from './context'
import { parseScope, scopeProblem } from './dispatch-scope'
import { createFeature } from './store'
import type {
  DispatchAttempt, DispatchBinding, DispatchBoard, DispatchTask,
  FeatureHubStoredState, TaskLocation
} from './protocol'

type JsonObject = Record<string, unknown>
type ReadCommand = (args: string[]) => Promise<JsonObject>
type Workspace = {
  id: string
  kind: string
  branch: string | null
  projectId?: string | null
  project?: string | null
  hostId: string | null
  path: string
}

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function rows(value: unknown): JsonObject[] {
  if (!Array.isArray(value) || !value.every(object)) throw new Error('Orca 返回的数据不完整')
  return value
}

export async function sourceBot(read: ReadCommand, id?: string) {
  const result = await read(['bot', 'list'])
  const bots = rows(result.bots)
  const matches = bots.filter(bot => id ? bot.id === id : bot.name === '需求分发')
  const bot = matches[0]
  if (matches.length !== 1 || !str(bot.id) || !str(bot.name) ||
      bots.some(other => other.id !== bot.id && other.name === bot.name)) {
    throw new Error('无法唯一识别已绑定的「需求分发」Bot，请检查本机 Bot 列表')
  }
  return { botId: str(bot.id), botName: str(bot.name), paused: bot.paused === true }
}

function parseItem(raw: JsonObject, previous?: DispatchTask): DispatchTask {
  if (!str(raw.uid) || typeof raw.number !== 'number' || !str(raw.title)) {
    throw new Error('Bot 任务缺少编号或标题')
  }
  const chat = object(raw.chat) ? raw.chat : {}
  const revision = str(raw.lastEventId) + '/' + String(raw.version ?? '')
  const description = str(raw.description)
  // A reference in a report can be a dependency. Only use explicit identifiers on the item.
  const requirement = str(raw.requirementId).trim() || str(raw.batchId).trim() ||
    description.match(/^\s*(?:需求编号|需求ID|同批标识|requirementId|batchId)[ \t]*[:：=][ \t]*(\S+)[ \t]*$/im)?.[1] || ''
  const { scope } = parseScope(description)
  const links = rows(raw.links ?? []).filter(link => link.kind === 'dispatch' && str(link.ref))
  const attempts = new Map<string, DispatchAttempt>()
  for (const link of links) {
    const ref = str(link.ref)
    const latestRef = str(link.latest) || ref
    const old = previous?.attempts.find(entry => entry.ref === ref)
    const report = object(link.report) ? link.report : {}
    const startedAt = Number(link.startedAt) || old?.startedAt || 0
    attempts.set(ref, {
      ref, latestRef, state: str(link.state), startedAt, dispatchedAt: old?.dispatchedAt,
      treeCreatedBefore: old?.treeCreatedBefore,
      subject: str(report.subject), body: str(report.body), reason: str(link.reason),
      treeId: old?.treeId ?? '', sessionId: old?.sessionId ?? '',
      settled: !!old?.settled && old.latestRef === latestRef && old.startedAt === startedAt &&
        previous?.revision === revision && old.state === link.state
    })
  }
  // A retry can replace the previous link in the list. Keep those reports after the live attempts.
  const history = previous?.attempts.filter(entry => !attempts.has(entry.ref))
    .map(entry => ({ ...entry, historical: true })) ?? []
  const current = [...attempts.values()].sort((a, b) => b.startedAt - a.startedAt)
  return {
    uid: str(raw.uid), number: raw.number, title: str(raw.title), description,
    doneMeans: str(raw.doneMeans), status: str(raw.status), chatId: str(chat.id),
    home: chat.kind === 'home', revision, changedAt: Number(raw.lastActivityAt) || 0,
    requirement: requirement || scope?.requirementId || '', attempts: [...current, ...history],
    featureId: previous?.featureId ?? '', binding: previous?.binding ?? 'auto',
    location: previous?.location ?? null, terminalId: '', problem: ''
  }
}

async function fetchItems(read: ReadCommand, bot: { botId: string; botName: string },
                          previous: DispatchTask[], incremental: boolean) {
  const old = new Map(previous.map(item => [item.uid, item]))
  const items = new Map<string, DispatchTask>()
  const cursors = new Set<string>()
  const watermark = previous[0]?.changedAt ?? 0
  let cursor = ''
  do {
    const args = ['bot', 'item', 'list', '--bot', bot.botName, '--all', '--limit', '50']
    if (cursor) args.push('--cursor', cursor)
    const page = await read(args)
    if (page.botId !== bot.botId) throw new Error('分发 Bot 身份变化，已停止同步')
    const records = rows(page.items)
    for (const raw of records) {
      const item = parseItem(raw, old.get(str(raw.uid)))
      if (!items.has(item.uid)) items.set(item.uid, item)
    }
    cursor = str(page.nextCursor)
    if (cursor && cursors.has(cursor)) throw new Error('任务分页游标重复，请重新刷新')
    cursors.add(cursor)
    if (incremental && records.some(entry => Number(entry.lastActivityAt) < watermark)) break
  } while (cursor)

  for (const item of previous) {
    if (!items.has(item.uid)) {
      // Preserve historical reports, but never silently claim a missing item is current.
      items.set(item.uid, {
        ...item,
        attempts: item.attempts.map(attempt => ({ ...attempt })),
        terminalId: '',
        missing: !incremental || !!item.missing
      })
    }
  }
  return [...items.values()].sort((a, b) => b.changedAt - a.changedAt)
}

function locate(attempt: DispatchAttempt, trees: JsonObject[], workspaces: Workspace[],
                previous: TaskLocation | null): TaskLocation {
  const candidates = trees.filter(tree => tree.id === attempt.treeId)
  const tree = candidates[0]
  if (!attempt.treeId || candidates.length !== 1 || tree.hostId !== 'local' ||
      !object(tree.identity) || tree.identity.executionHostId !== 'local' ||
      !str(tree.identity.key) || !str(tree.repoId) || !str(tree.path) || tree.isMainWorktree) {
    throw new Error('工作树已移除、离线或身份不明确')
  }
  const instance = str(tree.identity.key)
  const path = str(tree.path)
  const branch = str(tree.branch).replace(/^refs\/heads\//, '')
  const createdBefore = attempt.treeCreatedBefore || attempt.dispatchedAt || attempt.startedAt
  if ((previous && (previous.instance !== instance || previous.branch !== branch)) ||
      (createdBefore && Number(tree.createdAt) > createdBefore + 1000)) {
    throw new Error('分支或工作树实例已变化，请核对历史关联')
  }
  const matches = workspaces.filter(ws =>
    ws.kind === 'worktree' && ws.hostId === tree.hostId && ws.projectId === tree.repoId &&
    normalizeContextPath(ws.path) === normalizeContextPath(path) &&
    ws.branch?.replace(/^refs\/heads\//, '') === branch &&
    (ws.id === 'identity:' + instance || ws.id === tree.id))
  if (!branch || matches.length !== 1) throw new Error('宿主工作区与分发记录不一致')
  const ws = matches[0]
  return {
    workspaceId: ws.id, instance, dispatchRef: attempt.ref, projectId: str(tree.repoId),
    project: ws.project || str(tree.repoId), path, branch, baseRef: str(tree.baseRef)
  }
}

// Orca stores dispatch timestamps as UTC, including SQLite's zone-less format.
function dispatchTime(value: unknown) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : 0
  const date = str(value)
  const iso = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(date)
    ? date.replace(' ', 'T') + 'Z' : date
  return Date.parse(iso) || 0
}

async function readWorker(read: ReadCommand, ref: string) {
  const result = await read(['orchestration', 'worker-show', '--dispatch', ref, '--full'])
  const worker = result.worker
  const dispatch = object(result.dispatch) ? result.dispatch : undefined
  if (!object(worker) || worker.dispatchId !== ref || (dispatch && dispatch.id !== ref)) {
    throw new Error('分发记录不匹配')
  }
  const effects = rows(worker.effects ?? [])
  const agent = effects.find(e => e.kind === 'terminal' && e.role === 'agent')
  const createdChild = effects.some(e => e.kind === 'worktree' &&
    e.action === 'created_child' && e.id === worker.worktreeId)
  return {
    treeId: str(worker.worktreeId), sessionId: str(agent?.sessionId), terminal: str(agent?.id),
    dispatchedAt: dispatchTime(dispatch?.dispatchedAt) || dispatchTime(worker.createdAt),
    createdChild, completedAt: dispatchTime(dispatch?.completedAt),
    settled: worker.stage === 'settled',
    failed: worker.stage === 'settled' && !!worker.state && worker.state !== 'succeeded'
  }
}

export async function readDispatchBoard(
  read: ReadCommand, previous: DispatchBoard | undefined, incremental: boolean,
  listWorkspaces: () => Promise<Workspace[]>,
  findTerminal: (workspaceId: string, sessionId: string) => Promise<string>
): Promise<DispatchBoard> {
  const bot = await sourceBot(read, previous?.botId)
  const items = await fetchItems(read, bot, previous?.items ?? [], incremental)
  const jobs = new Map<string, DispatchAttempt[]>()
  for (const item of items) {
    for (const attempt of item.attempts) {
      if (attempt.historical || (attempt.settled && attempt.treeId && attempt.latestRef &&
          attempt.dispatchedAt && attempt.treeCreatedBefore)) continue
      const group = jobs.get(attempt.ref) ?? []
      group.push(attempt)
      jobs.set(attempt.ref, group)
    }
  }
  const failures = new Set<string>()
  const queue = jobs.entries()
  async function resolveWorkers() {
    for (const [ref, attempts] of queue) {
      try {
        const root = await readWorker(read, ref)
        for (const attempt of attempts) {
          const latest = attempt.latestRef && attempt.latestRef !== ref
            ? await readWorker(read, attempt.latestRef) : root
          if (root.treeId !== latest.treeId) throw new Error('追加任务工作树已变化')
          // The Item link keeps its original ref but moves startedAt to the latest run.
          attempt.dispatchedAt = root.dispatchedAt || attempt.dispatchedAt || attempt.startedAt
          // Only the dispatch that created this exact child can account for a later tree.
          attempt.treeCreatedBefore = root.createdChild
            ? root.completedAt || (root.settled ? attempt.dispatchedAt : Date.now())
            : attempt.dispatchedAt
          attempt.treeId = latest.treeId
          attempt.sessionId = latest.sessionId ||
            (latest.terminal && latest.terminal === root.terminal ? root.sessionId : '')
          attempt.settled = latest.settled
          if (latest.failed && attempt.state === 'completed') attempt.state = 'failed'
        }
      } catch {
        failures.add(ref)
      }
    }
  }
  await Promise.all([resolveWorkers(), resolveWorkers(), resolveWorkers()])
  const [inventory, workspaces] = await Promise.all([
    read(['worktree', 'list', '--limit', '10000']), listWorkspaces()
  ])
  if (inventory.truncated) throw new Error('本机工作树清单不完整')
  const trees = rows(inventory.worktrees)
  const priorItems = new Map(previous?.items.map(item => [item.uid, item]))
  for (const item of items) {
    if (item.missing) {
      item.problem = '任务已不可见'
      continue
    }
    const latest = item.attempts[0]
    item.terminalId = ''
    if (!latest || latest.historical) {
      item.problem = '尚无分发记录'
      continue
    }
    if (failures.has(latest.ref)) {
      item.problem = '分发记录读取失败，保留上次定位'
      continue
    }
    try {
      const locatedRef = item.location?.dispatchRef ?? priorItems.get(item.uid)?.attempts[0]?.ref
      item.location = locate(latest, trees, workspaces, locatedRef === latest.ref ? item.location : null)
      item.problem = ''
      if (latest.sessionId) {
        item.terminalId = await findTerminal(item.location.workspaceId, latest.sessionId).catch(() => '')
      }
    } catch (error) {
      item.problem = error instanceof Error ? error.message : '工作树定位失败'
    }
  }
  return { botId: bot.botId, botName: bot.botName, syncedAt: Date.now(), items, managed: previous?.managed ?? [] }
}

// Only remove links the synchronizer added. Manual workspaces and branch references belong to the user.
function reconcileWorkspaces(state: FeatureHubStoredState, board: DispatchBoard): FeatureHubStoredState {
  const managed: DispatchBoard['managed'] = []
  const features = state.features.map(feature => {
    const owned = board.managed.filter(link => link.featureId === feature.id)
    const workspaceIds = feature.workspaceIds.filter(id => !owned.some(link => link.workspaceId === id))
    for (const item of board.items) {
      if (item.featureId !== feature.id || !item.location || item.problem) continue
      const workspaceId = item.location.workspaceId
      if (!workspaceIds.includes(workspaceId)) {
        workspaceIds.push(workspaceId)
        managed.push({ featureId: feature.id, workspaceId })
      }
    }
    return { ...feature, workspaceIds }
  })
  return { ...state, features, dispatch: { ...board, managed } }
}

export function mergeBoard(state: FeatureHubStoredState, board: DispatchBoard): FeatureHubStoredState {
  // Apply the latest user choices inside the worker's write queue, even if a read was in flight.
  const saved = state.dispatch
  if (saved && saved.botId !== board.botId) throw new Error('分发 Bot 已变更')
  const previous = new Map(saved?.items.map(item => [item.uid, item]))
  board.managed = saved?.managed ?? []
  for (const item of board.items) {
    const prior = previous.get(item.uid)
    if (!prior) continue
    item.binding = prior.binding
    item.featureId = prior.featureId
    if (item.binding === 'detached' && prior.conflict) item.conflict = prior.conflict
    if (item.binding !== 'auto') continue
    const branchChanged = prior.location && item.location && !item.problem &&
      prior.location.branch !== item.location.branch
    if (branchChanged || (prior.requirement && prior.requirement !== item.requirement)) {
      item.binding = 'detached'
      item.featureId = ''
      item.conflict = '需求编号或分支已变化，暂未归组'
    }
  }

  // Previously unnumbered tasks may receive conflicting IDs after they were grouped.
  const conflicts = board.items.filter(item => {
    if (!item.featureId || item.binding !== 'auto' || !item.requirement ||
        previous.get(item.uid)?.requirement) return false
    return board.items.some(other => {
      if (!other.featureId || !other.requirement) return false
      const sameCard = other.featureId === item.featureId
      const sameRequirement = other.requirement === item.requirement
      return sameCard !== sameRequirement
    })
  })
  for (const item of conflicts) {
    item.binding = 'detached'
    item.featureId = ''
    item.conflict = '新增需求编号与已有关联冲突，暂未归组'
  }

  // An explicit business key wins. For legacy items require the complete feature/ branch.
  const pending = board.items.filter(item => item.binding === 'auto' && !item.featureId)
  // Include planned Items when checking for same-name batches, even before any worker starts.
  const branches = new Map<DispatchTask, string>()
  for (const task of board.items) {
    if (task.binding === 'ignored' || task.binding === 'detached') continue
    if (task.location) branches.set(task, task.location.branch)
    else {
      const { scope } = parseScope(task.description)
      if (scope) branches.set(task, 'feature/' + scope.name)
    }
  }
  for (const item of pending.reverse()) {
    const { scope, problem } = parseScope(item.description)
    item.conflict = problem || (scope && scopeProblem(item, scope)) || ''
    if (item.conflict) continue
    const location = item.problem ? null : item.location
    if (!location && (!scope || item.missing)) continue
    const branch = branches.get(item) || ''
    const name = branch.startsWith('feature/') ? branch.slice('feature/'.length) : ''
    if (!name && !item.requirement) {
      item.conflict = '缺少需求编号或完整 feature/ 分支'
      continue
    }
    const related = board.items.filter(other => other !== item && branches.get(other) === branch)
    const keys = new Set([item, ...related].map(task => task.requirement).filter(Boolean))
    const sameKey = item.requirement
      ? board.items.filter(other => other.requirement === item.requirement && other.featureId)
      : []
    const candidates = new Set(sameKey.map(other => other.featureId))
    if (location && !candidates.size && keys.size <= 1) {
      for (const other of related) {
        if (other.location && other.featureId) candidates.add(other.featureId)
      }
      for (const feature of state.features) {
        if (feature.workspaceIds.includes(location.workspaceId) ||
            feature.branchRefs.some(ref => ref.branch === branch)) candidates.add(feature.id)
      }
    }
    const feature = state.features.find(f => candidates.has(f.id))
    const replaced = location?.projectId && related.some(({ location: other }) =>
      other && other.projectId === location.projectId && other.instance !== location.instance)
    if (((keys.size > 1 || replaced) && !sameKey.length) || candidates.size > 1 ||
        (feature?.status === 'archived' && (feature.release || !sameKey.length)) ||
        (!feature && state.features.some(f => f.name === name))) {
      item.conflict = '同名需求或编号冲突，暂未归组'
      continue
    }
    if (feature) {
      item.featureId = feature.id
    } else {
      const created = createFeature(state, { name: name || item.title }, item.changedAt || Date.now())
      state = created.state
      item.featureId = created.feature.id
    }
  }
  return reconcileWorkspaces(state, board)
}

export function changeBinding(state: FeatureHubStoredState, change: DispatchBinding): FeatureHubStoredState {
  if (!state.dispatch) throw new Error('任务已变化，请刷新')
  const board = { ...state.dispatch, items: state.dispatch.items.map(item => ({ ...item })) }
  const item = board.items.find(entry => entry.uid === change.uid)
  if (!item) throw new Error('任务已变化，请刷新')
  item.featureId = ''
  if (change.action === 'create') {
    const created = createFeature(state, { name: change.target ?? '' })
    state = created.state
    item.featureId = created.feature.id
    item.binding = 'manual'
  } else if (change.action === 'bind') {
    const target = state.features.find(feature => feature.id === change.target)
    if (!target) throw new Error('请选择一个有效需求')
    item.featureId = target.id
    item.binding = 'manual'
  } else if (change.action === 'ignore') {
    item.binding = 'ignored'
  } else if (change.action === 'detach') {
    item.binding = 'detached'
  } else if (change.action === 'auto') {
    item.binding = 'auto'
  } else {
    throw new Error('无法识别关联操作')
  }
  item.conflict = ''
  return mergeBoard({ ...state, dispatch: board }, board)
}
