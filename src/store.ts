// Persistent state schema and feature CRUD helpers.
import type { JsonValue, StorageApi } from 'orca/host'
import type {
  CrossSurface,
  DeliveryRecord,
  DispatchBoard,
  FeatureBranchRef,
  FeatureCrossAgent,
  FeatureGroup,
  IntegrationReceipt,
  FeatureHubStoredState,
  FeatureStatus,
  FocusProjectSnapshot,
  FocusState,
  ReleaseSnapshot,
  MrLink
} from './protocol'
import { branchConfirmed, deliveryRevision, productionConfirmed, resultLabels } from './delivery'

export const STORAGE_KEY = 'featureHubState'
export const STORAGE_VERSION = 1 as const

const VALID_STATUSES: ReadonlySet<string> = new Set<FeatureStatus>([
  'in-progress',
  'testing',
  'merging',
  'archived'
])

export function createEmptyState(): FeatureHubStoredState {
  return {
    version: STORAGE_VERSION,
    features: [],
    focus: null
  }
}

export function generateId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}_${Date.now().toString(36)}_${rand}`
}

export function branchRefKey(projectId: string, branch: string): string {
  return `${projectId}::${branch}`
}

export function deriveWorktreeName(branch: string): string {
  const cleaned = branch
    .trim()
    .replace(/^refs\/heads\//i, '')
    .replace(/[\\/\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  if (!cleaned) return 'worktree'
  if (cleaned.endsWith('-wt')) return `${cleaned}2`
  return `${cleaned}-wt`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of values) {
    if (typeof item === 'string' && item.trim().length > 0 && !seen.has(item)) {
      seen.add(item)
      result.push(item)
    }
  }
  return result
}

export function dedupeBranchRefs(refs: readonly FeatureBranchRef[]): FeatureBranchRef[] {
  const seen = new Set<string>()
  const result: FeatureBranchRef[] = []
  for (const ref of refs) {
    if (!ref || typeof ref.projectId !== 'string' || typeof ref.branch !== 'string') continue
    const projectId = ref.projectId.trim()
    const branch = ref.branch.trim().replace(/^refs\/heads\//i, '')
    if (!projectId || !branch) continue
    const key = branchRefKey(projectId, branch)
    if (!seen.has(key)) {
      seen.add(key)
      result.push({ projectId, branch })
    }
  }
  return result
}

function normalizeBranchRefs(raw: unknown): FeatureBranchRef[] {
  if (!Array.isArray(raw)) return []
  const refs: FeatureBranchRef[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (typeof item.projectId !== 'string' || typeof item.branch !== 'string') continue
    refs.push({ projectId: item.projectId, branch: item.branch })
  }
  return dedupeBranchRefs(refs)
}

function normalizeMrLinks(raw: unknown): MrLink[] {
  if (!Array.isArray(raw)) return []
  const links: MrLink[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const url = typeof item.url === 'string' ? item.url.trim() : ''
    if (!url) continue
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : generateId('mr')
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : url
    links.push({ id, label, url })
  }
  return links
}

function normalizeCrossAgent(raw: unknown): FeatureCrossAgent | null {
  if (!isRecord(raw)) return null
  const workspaceId = typeof raw.workspaceId === 'string' && raw.workspaceId.trim() ? raw.workspaceId.trim() : null
  const agent = typeof raw.agent === 'string' && raw.agent.trim() ? raw.agent.trim() : null
  if ((!workspaceId && raw.surface !== 'bot') || !agent) return null
  const terminalId =
    typeof raw.terminalId === 'string' && raw.terminalId.trim() ? raw.terminalId.trim() : null
  const launchedAt =
    typeof raw.launchedAt === 'number' && Number.isFinite(raw.launchedAt) ? raw.launchedAt : Date.now()
  const hostWorkspaceName =
    typeof raw.hostWorkspaceName === 'string' && raw.hostWorkspaceName.trim()
      ? raw.hostWorkspaceName.trim()
      : workspaceId ?? agent
  const contextFilePath =
    typeof raw.contextFilePath === 'string' && raw.contextFilePath.trim()
      ? raw.contextFilePath.trim()
      : null
  const surface: CrossSurface =
    raw.surface === 'bot' || raw.surface === 'chat' || raw.surface === 'terminal' ? raw.surface : 'terminal'
  const sessionId =
    typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : null
  return {
    workspaceId: workspaceId ?? '',
    ...(surface === 'bot' ? {
      botName: typeof raw.botName === 'string' ? raw.botName.trim() : null,
      chatId: typeof raw.chatId === 'string' ? raw.chatId.trim() : null
    } : {}),
    terminalId,
    agent,
    launchedAt,
    hostWorkspaceName,
    contextFilePath,
    surface,
    sessionId
  }
}

function validReceipt(value: unknown): value is IntegrationReceipt {
  return hasStrings(value, ['token', 'botId', 'chatId', 'subject']) &&
    !!value.token && !!value.botId && typeof value.startedAt === 'number' &&
    (value.requestId === undefined || typeof value.requestId === 'string') &&
    (value.previousChatIds === undefined || (Array.isArray(value.previousChatIds) &&
      value.previousChatIds.every(id => typeof id === 'string'))) &&
    (value.status === 'pending' || value.status === 'sent')
}

export function validReviewUrl(url: string): boolean {
  if (!url) return true
  if (url.length > 1000 || !/^https?:\/\/\S+$/i.test(url)) return false
  try {
    validateExternalUrl(url)
    return true
  } catch {
    return false
  }
}

function validRecord(value: unknown): value is DeliveryRecord {
  if (!hasStrings(value, ['projectId', 'projectName', 'basis']) || !value.projectId ||
      !value.basis || !Number.isSafeInteger(value.at) || Number(value.at) <= 0) return false
  if (value.kind === 'acceptance') {
    return typeof value.result === 'string' && Object.hasOwn(resultLabels, value.result) &&
      typeof value.evidence === 'string' && Boolean(value.evidence.trim()) && typeof value.next === 'string'
  }
  return value.kind === 'pin' && typeof value.branch === 'string' && value.branch.length > 0 &&
    typeof value.commit === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.commit) &&
    typeof value.target === 'string' && /^refs\/(heads|remotes)\//.test(value.target) &&
    typeof value.reviewUrl === 'string' && validReviewUrl(value.reviewUrl)
}

function validRelease(value: unknown, featureId: string): value is ReleaseSnapshot {
  if (!hasStrings(value, ['scope', 'warning']) || !Number.isSafeInteger(value.at) ||
      (value.automatic !== undefined && typeof value.automatic !== 'boolean') ||
      typeof value.previousStatus !== 'string' || value.previousStatus === 'archived' ||
      !VALID_STATUSES.has(value.previousStatus) ||
      Number(value.at) <= 0 || Number(value.at) > 8640000000000000 - 8 * 3600000 ||
      !Array.isArray(value.projects)) return false
  return value.projects.every(row => {
    if (!hasStrings(row, ['id', 'name', 'result', 'acceptanceLabel', 'mergeLabel', 'evidence', 'problem']) ||
        (row.dirtyCount !== undefined && (!Number.isSafeInteger(row.dirtyCount) || Number(row.dirtyCount) < 0)) ||
        (row.result !== 'partial' && !Object.hasOwn(resultLabels, String(row.result)))) return false
    return [row.check, row.staging].every(check => check === undefined || (hasStrings(check, ['targetCommit', 'reason']) &&
      check.featureId === featureId && check.projectId === row.id && typeof check.confirmed === 'boolean' &&
      Number.isSafeInteger(check.pinnedAt) && Number.isSafeInteger(check.checkedAt) &&
      (check.remote === undefined || typeof check.remote === 'boolean') &&
      (check.mergedAt === undefined || (Number.isSafeInteger(check.mergedAt) && Number(check.mergedAt) > 0 &&
        Number(check.mergedAt) <= 8640000000000000 - 8 * 3600000)) &&
      (check.target === undefined || typeof check.target === 'string') &&
      (check.sourceCommit === undefined || typeof check.sourceCommit === 'string')))
  })
}

function normalizeFeature(raw: unknown): FeatureGroup | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null
  if (!id || !name) return null
  let status: FeatureStatus =
    typeof raw.status === 'string' && VALID_STATUSES.has(raw.status)
      ? (raw.status as FeatureStatus)
      : 'in-progress'
  const release = status === 'archived' && validRelease(raw.release, id) ? raw.release : undefined
  // Repair staging-only auto-archives without recording a user undo. The same
  // commits must still be eligible for automatic archival once they reach master.
  if (release?.automatic && release.projects.length &&
      release.projects.every(row => branchConfirmed(row.staging, 'release')) &&
      !release.projects.every(productionConfirmed)) {
    status = release.previousStatus
  }
  const notes = typeof raw.notes === 'string' ? raw.notes : ''
  const workspaceIds = Array.isArray(raw.workspaceIds)
    ? dedupeStrings(raw.workspaceIds.filter((x): x is string => typeof x === 'string'))
    : []
  const branchRefs = normalizeBranchRefs(raw.branchRefs)
  const mrLinks = normalizeMrLinks(raw.mrLinks)
  const crossAgent = normalizeCrossAgent(raw.crossAgent)
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt
  return {
    id,
    name,
    status,
    notes,
    mrLinks,
    workspaceIds,
    branchRefs,
    crossAgent,
    ...(validReceipt(raw.integration) ? { integration: raw.integration } : {}),
    ...(Array.isArray(raw.delivery) ? { delivery: raw.delivery.filter(validRecord) } : {}),
    ...(status === 'archived' && release ? { release } : {}),
    ...(status !== 'archived' && typeof raw.reopenedRevision === 'string'
      ? { reopenedRevision: raw.reopenedRevision } : {}),
    ...(status === 'archived' && typeof raw.archivedAt === 'number' && Number.isSafeInteger(raw.archivedAt)
      ? { archivedAt: raw.archivedAt } : {}),
    createdAt,
    updatedAt
  }
}

function normalizeFocus(raw: unknown): FocusState | null {
  if (!isRecord(raw)) return null
  const featureId = typeof raw.featureId === 'string' && raw.featureId.trim() ? raw.featureId.trim() : null
  if (!featureId || !isRecord(raw.snapshot)) return null
  const snapshot: Record<string, FocusProjectSnapshot> = {}
  for (const [projectId, entry] of Object.entries(raw.snapshot)) {
    if (!projectId || !isRecord(entry)) continue
    if (typeof entry.hidden !== 'boolean') continue
    const hostId =
      typeof entry.hostId === 'string' ? entry.hostId : entry.hostId === null ? null : undefined
    snapshot[projectId] = hostId !== undefined ? { hostId, hidden: entry.hidden } : { hidden: entry.hidden }
  }
  return { featureId, snapshot }
}

function hasStrings(row: unknown, fields: string[]): row is Record<string, unknown> {
  return isRecord(row) && fields.every(field => typeof row[field] === 'string')
}

function validDispatch(value: unknown): value is DispatchBoard {
  if (!hasStrings(value, ['botId', 'botName']) || typeof value.syncedAt !== 'number' ||
      !Array.isArray(value.items) || !Array.isArray(value.managed)) return false
  if (!value.managed.every(row => hasStrings(row, ['featureId', 'workspaceId']))) return false
  return value.items.every(item => {
    if (!hasStrings(item, ['uid', 'title', 'description', 'doneMeans', 'status', 'chatId', 'revision',
      'requirement', 'problem', 'terminalId', 'featureId', 'binding'])) return false
    if (typeof item.number !== 'number' || typeof item.home !== 'boolean' || typeof item.changedAt !== 'number' ||
        !['auto', 'manual', 'ignored', 'detached'].includes(String(item.binding))) return false
    if (item.location !== null) {
      const loc = item.location
      if (!hasStrings(loc, ['workspaceId', 'instance', 'project', 'branch', 'path']) ||
          (loc.projectId !== undefined && typeof loc.projectId !== 'string') ||
          (loc.baseRef !== undefined && typeof loc.baseRef !== 'string') ||
          (loc.dispatchRef !== undefined && typeof loc.dispatchRef !== 'string')) return false
    }
    return (item.missing === undefined || typeof item.missing === 'boolean') &&
      (item.conflict === undefined || typeof item.conflict === 'string') &&
      Array.isArray(item.attempts) && item.attempts.every(attempt =>
        hasStrings(attempt, ['ref', 'state', 'subject', 'body', 'reason', 'treeId', 'sessionId']) &&
        (attempt.latestRef === undefined || typeof attempt.latestRef === 'string') &&
        (attempt.dispatchedAt === undefined || typeof attempt.dispatchedAt === 'number') &&
        (attempt.treeCreatedBefore === undefined || typeof attempt.treeCreatedBefore === 'number') &&
        typeof attempt.startedAt === 'number' && typeof attempt.settled === 'boolean' &&
        (attempt.historical === undefined || typeof attempt.historical === 'boolean'))
  })
}

export function normalizeStoredState(raw: unknown): FeatureHubStoredState {
  if (!isRecord(raw)) return createEmptyState()
  const features: FeatureGroup[] = []
  const seenIds = new Set<string>()
  if (Array.isArray(raw.features)) {
    for (const item of raw.features) {
      const normalized = normalizeFeature(item)
      if (normalized && !seenIds.has(normalized.id)) {
        seenIds.add(normalized.id)
        features.push(normalized)
      }
    }
  }
  const focus = normalizeFocus(raw.focus)
  return {
    ...(validDispatch(raw.dispatch) ? { dispatch: raw.dispatch } : {}),
    version: STORAGE_VERSION,
    features,
    focus
  }
}

export async function loadState(storage: Pick<StorageApi, 'get'>): Promise<FeatureHubStoredState> {
  const raw = await storage.get(STORAGE_KEY)
  return normalizeStoredState(raw)
}

export async function saveState(
  storage: Pick<StorageApi, 'set'>,
  state: FeatureHubStoredState
): Promise<void> {
  await storage.set(STORAGE_KEY, state as unknown as JsonValue)
}

export function validateExternalUrl(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) {
    throw new Error('链接地址不能为空')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('请输入有效的 http:// 或 https:// 链接地址')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// 链接地址')
  }
  return trimmed
}

export function createFeature(
  state: FeatureHubStoredState,
  input: {
    name: string
    status?: FeatureStatus
    notes?: string
    workspaceIds?: string[]
    branchRefs?: FeatureBranchRef[]
    mrLinks?: { label: string; url: string }[]
  },
  now = Date.now()
): { state: FeatureHubStoredState; feature: FeatureGroup } {
  const name = input.name.trim()
  if (!name) {
    throw new Error('需求名称不能为空')
  }
  const status: FeatureStatus =
    input.status && VALID_STATUSES.has(input.status) ? input.status : 'in-progress'
  const mrLinks: MrLink[] = (input.mrLinks ?? []).map((item) => {
    const url = validateExternalUrl(item.url)
    return {
      id: generateId('mr'),
      label: item.label.trim() || url,
      url
    }
  })
  const feature: FeatureGroup = {
    id: generateId('feat'),
    name,
    status,
    ...(status === 'archived' ? { archivedAt: now } : {}),
    notes: (input.notes ?? '').trim(),
    mrLinks,
    workspaceIds: dedupeStrings(input.workspaceIds ?? []),
    branchRefs: dedupeBranchRefs(input.branchRefs ?? []),
    crossAgent: null,
    createdAt: now,
    updatedAt: now
  }
  return {
    state: {
      ...state,
      features: [feature, ...state.features]
    },
    feature
  }
}

export function updateFeature(
  state: FeatureHubStoredState,
  input: {
    id: string
    name?: string
    status?: FeatureStatus
    notes?: string
  },
  now = Date.now()
): { state: FeatureHubStoredState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === input.id)
  if (idx === -1) {
    throw new Error(`未找到需求: ${input.id}`)
  }
  const prev = state.features[idx]
  const nextName = input.name !== undefined ? input.name.trim() : prev.name
  if (!nextName) {
    throw new Error('需求名称不能为空')
  }
  const nextStatus: FeatureStatus =
    input.status !== undefined && VALID_STATUSES.has(input.status) ? input.status : prev.status
  const nextNotes = input.notes !== undefined ? input.notes.trim() : prev.notes
  const updated: FeatureGroup = {
    ...prev,
    name: nextName,
    status: nextStatus,
    notes: nextNotes,
    updatedAt: now
  }
  if (nextStatus === 'archived') {
    if (prev.status !== 'archived') updated.archivedAt = now
    delete updated.reopenedRevision
  } else {
    // Respect an explicit undo across refreshes until the delivered commits change.
    if (prev.release) updated.reopenedRevision = deliveryRevision(prev.release.projects)
    delete updated.archivedAt
    delete updated.release
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function deleteFeature(
  state: FeatureHubStoredState,
  id: string
): { state: FeatureHubStoredState; deleted: boolean } {
  const features = state.features.filter((f) => f.id !== id)
  if (features.length === state.features.length) {
    return { state, deleted: false }
  }
  return {
    state: releaseTaskBindings({ ...state, features }, id),
    deleted: true
  }
}

export function attachItemsToFeature(
  state: FeatureHubStoredState,
  featureId: string,
  items: { workspaceIds?: readonly string[]; branchRefs?: readonly FeatureBranchRef[] },
  now = Date.now()
): { state: FeatureHubStoredState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const prev = state.features[idx]
  const mergedWorkspaces = dedupeStrings([...prev.workspaceIds, ...(items.workspaceIds ?? [])])
  const mergedBranchRefs = dedupeBranchRefs([...prev.branchRefs, ...(items.branchRefs ?? [])])
  const updated: FeatureGroup = {
    ...prev,
    workspaceIds: mergedWorkspaces,
    branchRefs: mergedBranchRefs,
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function attachWorkspacesToFeature(
  state: FeatureHubStoredState,
  featureId: string,
  workspaceIds: readonly string[],
  now = Date.now()
): { state: FeatureHubStoredState; feature: FeatureGroup } {
  return attachItemsToFeature(state, featureId, { workspaceIds }, now)
}

function releaseTaskBindings(state: FeatureHubStoredState, featureId: string, workspaceId?: string) {
  const board = state.dispatch
  if (!board) return state
  const matches = (id: string, ws?: string) => featureId === id && (!workspaceId || ws === workspaceId)
  const items = board.items.map(item => matches(item.featureId, item.location?.workspaceId)
    ? { ...item, featureId: '', binding: 'detached' as const } : item)
  const managed = board.managed.filter(link => !matches(link.featureId, link.workspaceId))
  return { ...state, dispatch: { ...board, items, managed } }
}

export function detachWorkspaceFromFeature(
  state: FeatureHubStoredState,
  featureId: string,
  workspaceId: string,
  now = Date.now()
): { state: FeatureHubStoredState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const prev = state.features[idx]
  const nextIds = prev.workspaceIds.filter((id) => id !== workspaceId)
  const updated: FeatureGroup = {
    ...prev,
    workspaceIds: nextIds,
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: releaseTaskBindings({ ...state, features }, featureId, workspaceId),
    feature: updated
  }
}

export function detachBranchRefFromFeature(
  state: FeatureHubStoredState,
  featureId: string,
  ref: FeatureBranchRef,
  now = Date.now()
): { state: FeatureHubStoredState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const targetKey = branchRefKey(ref.projectId.trim(), ref.branch.trim().replace(/^refs\/heads\//i, ''))
  const prev = state.features[idx]
  const nextRefs = prev.branchRefs.filter((r) => branchRefKey(r.projectId, r.branch) !== targetKey)
  const updated: FeatureGroup = {
    ...prev,
    branchRefs: nextRefs,
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function removeWorkspaceFromAllFeatures(
  state: FeatureHubStoredState,
  workspaceIdsToRemove: ReadonlySet<string>,
  now = Date.now()
): { state: FeatureHubStoredState; changed: boolean } {
  let changed = false
  const features = state.features.map((feature) => {
    const filtered = feature.workspaceIds.filter((id) => !workspaceIdsToRemove.has(id))
    if (filtered.length !== feature.workspaceIds.length) {
      changed = true
      return { ...feature, workspaceIds: filtered, updatedAt: now }
    }
    return feature
  })
  if (state.dispatch) {
    const items = state.dispatch.items.map(item => {
      if (!item.location || !workspaceIdsToRemove.has(item.location.workspaceId)) return item
      changed = true
      return { ...item, terminalId: '', problem: '工作树已移除' }
    })
    state = { ...state, dispatch: { ...state.dispatch, items } }
  }
  return changed ? { state: { ...state, features }, changed: true } : { state, changed: false }
}

export function addMrLinkToFeature(
  state: FeatureHubStoredState,
  featureId: string,
  label: string,
  url: string,
  now = Date.now()
): { state: FeatureHubStoredState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const validUrl = validateExternalUrl(url)
  const prev = state.features[idx]
  const link: MrLink = {
    id: generateId('mr'),
    label: label.trim() || validUrl,
    url: validUrl
  }
  const updated: FeatureGroup = {
    ...prev,
    mrLinks: [...prev.mrLinks, link],
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function removeMrLinkFromFeature(
  state: FeatureHubStoredState,
  featureId: string,
  linkId: string,
  now = Date.now()
): { state: FeatureHubStoredState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const prev = state.features[idx]
  const updated: FeatureGroup = {
    ...prev,
    mrLinks: prev.mrLinks.filter((l) => l.id !== linkId),
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}

export function setFeatureCrossAgent(
  state: FeatureHubStoredState,
  featureId: string,
  crossAgent: FeatureCrossAgent | null,
  now = Date.now()
): { state: FeatureHubStoredState; feature: FeatureGroup } {
  const idx = state.features.findIndex((f) => f.id === featureId)
  if (idx === -1) {
    throw new Error(`未找到需求: ${featureId}`)
  }
  const prev = state.features[idx]
  const updated: FeatureGroup = {
    ...prev,
    crossAgent,
    updatedAt: now
  }
  const features = [...state.features]
  features[idx] = updated
  return {
    state: { ...state, features },
    feature: updated
  }
}
