// Worker process for 需求分发看板 (local.dispatch-feature-hub).
// Coordinates persistent feature state, safe branch checkout,
// live Git & agent status, batch worktree creation, sidebar focus mode, status bar updates,
// and Orca workspace/agent event subscriptions.
import type { Disposable, HostErrorCode, OrcaWorkerApi } from 'orca/worker'
import { Buffer } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'
import { changeBinding, mergeBoard, readDispatchBoard, sourceBot } from './bot-items'
import { integrationProjects, isCanceled } from './dispatch-scope'
import { acceptanceRecord, appendRecord, branchConfirmed, captureRelease, dailySummary, deliveryIssue, deliveryOverview, selectedProject, stagingIssue } from './delivery'
import {
  deliveryHead, deliveryTarget, dispatchStartedAt, inspectMerges, localRepo, mergeIntoRelease, mergeIntoTarget,
  resolutionSummary, verifyPin, verifyRecoveredSelfTest, type MergeCache
} from './merge-tracking'
import {
  inspectIntegration, openIntegrationChat, previewIntegration, readIntegrationResult, sendIntegration,
  type IntegrationDraft
} from './integration'
import {
  buildCrossRepoPrompt,
  collectFeatureContext,
  defaultExecOrcaCli,
  MAX_CHAT_CLI_PROMPT_CHARS,
  writeCrossRepoContextFile,
  type ContextRepoTarget,
  type OrcaCliError,
  type OrcaCliExecFn
} from './context'
import {
  collectGitStatuses,
  isLocalHost,
  runBoundedPool,
  safeCheckoutBranch
} from './git'
import type {
  AgentState,
  AgentSummary,
  AgentSurface,
  BatchCreateRepoResult,
  BatchJob,
  BotInfo,
  CrossAgentTargetOption,
  DashboardSnapshot,
  DeliveryMergeResult,
  FeatureCrossAgent,
  FeatureGroup,
  FeatureHubStoredState,
  FocusProjectSnapshot,
  FocusSummary,
  GitRepoStatus,
  IntegrationReceipt,
  MergeCheck,
  MergeTarget,
  OpenSessionInput,
  ProjectSnapshot,
  WorkspaceSnapshot
} from './protocol'
import {
  addMrLinkToFeature,
  attachItemsToFeature,
  branchRefKey,
  createFeature,
  deleteFeature,
  deriveWorktreeName,
  detachBranchRefFromFeature,
  detachWorkspaceFromFeature,
  loadState,
  removeMrLinkFromFeature,
  removeWorkspaceFromAllFeatures,
  saveState,
  setFeatureCrossAgent,
  updateFeature
} from './store'

const STATUS_BAR_ID = 'focus-status'
const GIT_CACHE_TTL_MS = 5000
const AGENT_CHAT_LAUNCH_TIMEOUT_MS = 15000

const activeDisposables: Disposable[] = []
let activeOrcaCliExec: OrcaCliExecFn = defaultExecOrcaCli

export function setOrcaCliExecutor(exec: OrcaCliExecFn | null): void {
  activeOrcaCliExec = exec ?? defaultExecOrcaCli
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeSurfaceParam(surface: unknown): AgentSurface {
  if (surface === undefined || surface === null) return 'chat'
  if (surface === 'chat' || surface === 'terminal') return surface
  throw workerError('invalid_params', 'surface 仅支持 chat 或 terminal')
}

export function buildWorktreeCliSelectors(
  workspaceId: string,
  workspacePath?: string | null
): string[] {
  const trimmedId = workspaceId.trim()
  const trimmedPath = workspacePath?.trim() ?? ''
  const pathSelector = trimmedPath ? `path:${trimmedPath}` : null

  let idSelector: string | null = null
  let isStructuredId = false

  if (trimmedId) {
    if (
      trimmedId.startsWith('identity:') ||
      trimmedId.startsWith('id:') ||
      trimmedId.startsWith('folder:') ||
      trimmedId.startsWith('path:')
    ) {
      idSelector = trimmedId
      isStructuredId = true
    } else if (trimmedId.startsWith('wt2:')) {
      idSelector = `identity:${trimmedId}`
      isStructuredId = true
    } else if (trimmedId.startsWith('worktree:')) {
      const stripped = trimmedId.slice('worktree:'.length).trim()
      if (stripped) {
        idSelector = `id:${stripped}`
        isStructuredId = true
      } else {
        idSelector = `id:${trimmedId}`
      }
    } else if (trimmedId.includes('::')) {
      idSelector = `id:${trimmedId}`
      isStructuredId = true
    } else {
      idSelector = `id:${trimmedId}`
      isStructuredId = false
    }
  }

  const ordered = isStructuredId ? [idSelector, pathSelector] : [pathSelector, idSelector]
  const selectors: string[] = []
  const seen = new Set<string>()
  for (const candidate of ordered) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    selectors.push(candidate)
  }
  return selectors
}

export function capChatCliPrompt(
  prompt: string | undefined,
  maxChars = MAX_CHAT_CLI_PROMPT_CHARS
): string | undefined {
  const trimmed = prompt?.trim()
  if (!trimmed) return undefined
  if (trimmed.length <= maxChars) return trimmed
  const suffix = '\n…（已截断）'
  const keep = Math.max(0, maxChars - suffix.length)
  return `${trimmed.slice(0, keep).trimEnd()}${suffix}`
}

export type ParsedOrcaAgentLaunchJson =
  | {
      ok: false
      code: string | null
      message: string
    }
  | {
      ok: true
      outcomeKind: 'structured' | 'terminal' | null
      terminalId: string | null
      sessionId: string | null
      receiptDetail: string | null
    }

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    const firstBrace = trimmed.indexOf('{')
    const lastBrace = trimmed.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const parsed: unknown = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
        return isRecord(parsed) ? parsed : null
      } catch {
        return null
      }
    }
    return null
  }
}

export function parseOrcaAgentLaunchJson(rawOutput: string): ParsedOrcaAgentLaunchJson | null {
  const parsed = tryParseJsonObject(rawOutput)
  if (!parsed) return null

  if (parsed.ok === false) {
    const errObj = isRecord(parsed.error) ? parsed.error : null
    const errStr = nonEmptyString(parsed.error)
    const code =
      nonEmptyString(errObj?.code) ??
      nonEmptyString(parsed.code) ??
      (errStr && /^[a-z0-9_.-]+$/i.test(errStr) ? errStr : null)
    const message =
      nonEmptyString(errObj?.message) ??
      nonEmptyString(errObj?.detail) ??
      nonEmptyString(parsed.message) ??
      errStr ??
      code ??
      'orca agent launch refused'
    return { ok: false, code, message }
  }

  const container = isRecord(parsed.result) ? parsed.result : parsed
  const launch = isRecord(container.launch) ? container.launch : container
  const outcome = isRecord(launch.outcome)
    ? launch.outcome
    : isRecord(container.outcome)
      ? container.outcome
      : null
  const receipt = isRecord(launch.receipt)
    ? launch.receipt
    : isRecord(container.receipt)
      ? container.receipt
      : null

  const rawKind = nonEmptyString(outcome?.kind)?.toLowerCase() ?? null
  const outcomeKind: 'structured' | 'terminal' | null =
    rawKind === 'structured' || rawKind === 'chat'
      ? 'structured'
      : rawKind === 'terminal'
        ? 'terminal'
        : null

  const handle = outcome?.handle
  const handleObj = isRecord(handle) ? handle : null
  const handleStr = nonEmptyString(handle)

  const terminalId =
    nonEmptyString(launch.terminalId) ??
    nonEmptyString(outcome?.terminalId) ??
    nonEmptyString(handleObj?.terminalId) ??
    nonEmptyString(container.terminalId) ??
    (outcomeKind === 'terminal' ? handleStr : null)

  const sessionId =
    nonEmptyString(launch.sessionId) ??
    nonEmptyString(launch.orcaSessionId) ??
    nonEmptyString(outcome?.sessionId) ??
    nonEmptyString(outcome?.orcaSessionId) ??
    nonEmptyString(handleObj?.sessionId) ??
    nonEmptyString(handleObj?.orcaSessionId) ??
    nonEmptyString(handleObj?.id) ??
    nonEmptyString(container.sessionId) ??
    nonEmptyString(container.orcaSessionId) ??
    (outcomeKind === 'structured' ? handleStr : null)

  const receiptDetail =
    nonEmptyString(receipt?.detail) ??
    nonEmptyString(receipt?.message) ??
    nonEmptyString(outcome?.detail)

  return {
    ok: true,
    outcomeKind,
    terminalId,
    sessionId,
    receiptDetail
  }
}

function isChatUnsupportedError(code: string | null, message: string): boolean {
  const combined = `${code ?? ''} ${message}`.toLowerCase()
  if (/(surface_unsupported|chat_unsupported|unsupported_surface)/.test(combined)) {
    return true
  }
  return (
    /(chat|surface|structured)/.test(combined) &&
    /(not support|unsupported|cannot|refus|unavailable|not available|only|不支持|无法)/.test(combined)
  )
}

function isSelectorNotFoundError(code: string | null, message?: string | null): boolean {
  if (code?.trim().toLowerCase() === 'selector_not_found') {
    return true
  }
  return typeof message === 'string' && /\bselector_not_found\b/i.test(message)
}

function formatChatRefusalMessage(agent: string, code: string | null, message: string): string {
  if (isChatUnsupportedError(code, message)) {
    return `智能体 ${agent} 当前不支持聊天 (Chat) 模式，请切换为 CLI (终端) 模式后重试。（${message}）`
  }
  const detail =
    code && !message.toLowerCase().includes(code.toLowerCase()) ? `${message} (${code})` : message
  return `以聊天 (Chat) 模式启动 ${agent} 失败：${detail}。可尝试切换为 CLI (终端) 模式`
}

function extractChatCliErrorInfo(error: unknown): {
  code: string | null
  message: string
  fromJson: boolean
} {
  const cliErr = error as OrcaCliError
  const parsedFromOut =
    (typeof cliErr?.stdout === 'string' ? parseOrcaAgentLaunchJson(cliErr.stdout) : null) ??
    (typeof cliErr?.stderr === 'string' ? parseOrcaAgentLaunchJson(cliErr.stderr) : null)

  if (parsedFromOut && !parsedFromOut.ok) {
    return {
      code: parsedFromOut.code,
      message: parsedFromOut.message,
      fromJson: true
    }
  }

  const rawDetail =
    nonEmptyString(cliErr?.stderr) ??
    nonEmptyString(cliErr?.stdout) ??
    normalizeErrorMessage(error)

  return {
    code: nonEmptyString(cliErr?.code),
    message: rawDetail,
    fromJson: false
  }
}

function formatChatCliExecError(agent: string, error: unknown): string {
  const cliErr = error as OrcaCliError
  const info = extractChatCliErrorInfo(error)

  if (info.fromJson) {
    return formatChatRefusalMessage(agent, info.code, info.message)
  }

  if (cliErr?.code === 'ENOENT') {
    return `未找到 orca CLI，无法以聊天 (Chat) 模式启动 ${agent}，请确认 orca 命令可用或切换为 CLI (终端) 模式`
  }
  if (cliErr?.killed || cliErr?.signal === 'SIGTERM' || /timed?\s*out/i.test(info.message)) {
    return `以聊天 (Chat) 模式启动 ${agent} 超时，请重试或切换为 CLI (终端) 模式`
  }
  return formatChatRefusalMessage(agent, info.code, info.message)
}

export type LaunchAgentWithSurfaceParams = {
  workspaceId: string
  workspacePath?: string | null
  agent: string
  prompt?: string
  surface?: AgentSurface
  focus?: boolean
}

export type LaunchAgentWithSurfaceDeps = {
  host: Pick<OrcaWorkerApi['host'], 'call' | 'has'>
  log?: (message: string) => void
  execOrcaCli?: OrcaCliExecFn
}

export type LaunchAgentWithSurfaceResult = {
  surface: AgentSurface
  terminalId: string | null
  sessionId: string | null
  fellBackToTerminal: boolean
  message: string
}

export async function launchAgentWithSurface(
  params: LaunchAgentWithSurfaceParams,
  deps: LaunchAgentWithSurfaceDeps
): Promise<LaunchAgentWithSurfaceResult> {
  const workspaceId = params.workspaceId.trim()
  const agent = params.agent.trim()
  if (!workspaceId || !agent) {
    throw workerError('invalid_params', 'workspaceId 和 agent 均不能为空')
  }

  const surface = normalizeSurfaceParam(params.surface)
  const focus = params.focus ?? true
  const log = deps.log ?? (() => undefined)

  if (surface === 'terminal') {
    const launchParams: { workspaceId: string; agent: string; prompt?: string } = {
      workspaceId,
      agent
    }
    const trimmedPrompt = params.prompt?.trim()
    if (trimmedPrompt) {
      launchParams.prompt = trimmedPrompt
    }

    const launched = await deps.host.call('agent.launch', launchParams)
    const terminalId = nonEmptyString(launched?.terminalId)

    if (focus) {
      let focused = false
      if (terminalId && deps.host.has('terminal.focus')) {
        try {
          const focusRes = await deps.host.call('terminal.focus', { terminalId })
          focused = Boolean(focusRes?.focused)
        } catch (error) {
          log(`launchAgentWithSurface: terminal.focus failed: ${normalizeErrorMessage(error)}`)
        }
      }
      if (!focused) {
        try {
          await deps.host.call('workspace.open', { workspaceId })
        } catch (error) {
          log(`launchAgentWithSurface: workspace.open fallback failed: ${normalizeErrorMessage(error)}`)
        }
      }
    }

    return {
      surface: 'terminal',
      terminalId,
      sessionId: null,
      fellBackToTerminal: false,
      message: `已以 CLI (终端) 模式启动 ${agent}`
    }
  }

  const safePrompt = capChatCliPrompt(params.prompt)
  const selectors = buildWorktreeCliSelectors(workspaceId, params.workspacePath)
  const execCli = deps.execOrcaCli ?? activeOrcaCliExec
  let parsed: Extract<ParsedOrcaAgentLaunchJson, { ok: true }> | null = null

  for (let i = 0; i < selectors.length; i += 1) {
    const selector = selectors[i]
    const hasNextSelector = i < selectors.length - 1
    const args: string[] = [
      'agent',
      'launch',
      '--agent',
      agent,
      '--worktree',
      selector,
      '--surface',
      'chat',
      ...(safePrompt ? ['--prompt', safePrompt] : []),
      ...(focus ? ['--focus'] : []),
      '--json'
    ]

    let rawOutput: string
    try {
      rawOutput = await execCli(args, AGENT_CHAT_LAUNCH_TIMEOUT_MS, {
        cwd: params.workspacePath ?? undefined
      })
    } catch (error) {
      const errInfo = extractChatCliErrorInfo(error)
      if (hasNextSelector && isSelectorNotFoundError(errInfo.code, errInfo.message)) {
        log(
          `launchAgentWithSurface: selector "${selector}" returned selector_not_found, retrying with "${selectors[i + 1]}"`
        )
        continue
      }
      throw workerError('action_failed', formatChatCliExecError(agent, error))
    }

    const attemptParsed = parseOrcaAgentLaunchJson(rawOutput)
    if (!attemptParsed) {
      throw workerError(
        'action_failed',
        'orca agent launch 返回了无法解析的响应，请重试或切换为 CLI (终端) 模式'
      )
    }
    if (!attemptParsed.ok) {
      if (hasNextSelector && isSelectorNotFoundError(attemptParsed.code, attemptParsed.message)) {
        log(
          `launchAgentWithSurface: selector "${selector}" returned selector_not_found, retrying with "${selectors[i + 1]}"`
        )
        continue
      }
      throw workerError(
        'action_failed',
        formatChatRefusalMessage(agent, attemptParsed.code, attemptParsed.message)
      )
    }

    parsed = attemptParsed
    break
  }

  if (!parsed) {
    throw workerError(
      'action_failed',
      `以聊天 (Chat) 模式启动 ${agent} 失败：未能解析有效的工作区选择器。可尝试切换为 CLI (终端) 模式`
    )
  }

  const fellBackToTerminal =
    parsed.outcomeKind === 'terminal' ||
    (parsed.outcomeKind === null && parsed.terminalId !== null && parsed.sessionId === null)

  if (fellBackToTerminal) {
    if (focus) {
      let focused = false
      if (parsed.terminalId && deps.host.has('terminal.focus')) {
        try {
          const focusRes = await deps.host.call('terminal.focus', {
            terminalId: parsed.terminalId
          })
          focused = Boolean(focusRes?.focused)
        } catch (error) {
          log(
            `launchAgentWithSurface: fallback terminal.focus failed: ${normalizeErrorMessage(error)}`
          )
        }
      }
      if (!focused) {
        try {
          await deps.host.call('workspace.open', { workspaceId })
        } catch (error) {
          log(
            `launchAgentWithSurface: fallback workspace.open failed: ${normalizeErrorMessage(error)}`
          )
        }
      }
    }

    const detail = parsed.receiptDetail
    return {
      surface: 'terminal',
      terminalId: parsed.terminalId,
      sessionId: parsed.sessionId,
      fellBackToTerminal: true,
      message: detail
        ? `当前环境暂不支持 ${agent} 聊天模式，已自动回退为 CLI (终端) 模式（${detail}）`
        : `当前环境暂不支持 ${agent} 聊天模式，已自动回退为 CLI (终端) 模式`
    }
  }

  if (focus) {
    try {
      await deps.host.call('workspace.open', { workspaceId })
    } catch (error) {
      log(`launchAgentWithSurface: chat workspace.open fallback failed: ${normalizeErrorMessage(error)}`)
    }
  }

  return {
    surface: 'chat',
    terminalId: null,
    sessionId: parsed.sessionId,
    fellBackToTerminal: false,
    message: `已以聊天 (Chat) 模式启动 ${agent}`
  }
}

function workerError(code: HostErrorCode, message: string): Error & { code: HostErrorCode } {
  const err = new Error(message) as Error & { code: HostErrorCode }
  err.code = code
  return err
}

function normalizeHostKey(hostId: string | null | undefined): string {
  return hostId && hostId.length > 0 ? hostId : 'local'
}

function normalizePathForCompare(p: string): string {
  const normalized = p.replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function normalizeBranchName(branch: string | null | undefined): string | null {
  if (!branch) return null
  const cleaned = branch.trim().replace(/^refs\/heads\//i, '')
  return cleaned.length > 0 ? cleaned : null
}

function indexWorktreesByBranch(workspaces: Iterable<WorkspaceSnapshot>): Map<string, WorkspaceSnapshot> {
  const worktrees = new Map<string, WorkspaceSnapshot>()
  for (const ws of workspaces) {
    if (ws.kind !== 'worktree' || !ws.projectId || !ws.branch) continue
    const key = branchRefKey(ws.projectId, ws.branch)
    if (!worktrees.has(key)) worktrees.set(key, ws)
  }
  return worktrees
}

function describeBranchResult(result: Record<string, unknown>): string {
  const { branchDeleted, branchDeleteOutcome } = result
  if (branchDeleted === true && (branchDeleteOutcome === 'deleted' || branchDeleteOutcome === undefined)) {
    return '已删除'
  }
  if (branchDeleted === false) {
    switch (branchDeleteOutcome) {
      case 'skipped': return '已保留（Orca 跳过删除）'
      case 'checked-out': return '已保留（仍被检出）'
      case 'preserved': return '已保留'
      case 'not-found': return '未找到本地分支'
      case 'detached': return '分支状态未知（HEAD 已分离）'
    }
  }
  return '分支状态未知，请核实本地分支'
}

function normalizeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

function defaultAgentSummary(): AgentSummary {
  return {
    state: 'inactive',
    unread: false,
    terminalCount: 0,
    lastActivityAt: null,
    activeAgentName: null,
    activeAgentTitle: null
  }
}

function findMainWorkspaceId(
  project: Pick<ProjectSnapshot, 'id' | 'path'>,
  workspaces: readonly Pick<WorkspaceSnapshot, 'id' | 'kind' | 'projectId' | 'path'>[]
): string | null {
  if (!project.path) return null
  const targetPath = normalizePathForCompare(project.path)
  for (const ws of workspaces) {
    if (ws.kind !== 'worktree') continue
    if (ws.projectId !== project.id) continue
    if (normalizePathForCompare(ws.path) === targetPath) {
      return ws.id
    }
  }
  return null
}

async function botCommand(args: string[], timeout = 3000) {
  const response = tryParseJsonObject(await activeOrcaCliExec([...args, '--json'], timeout))
  if (!response || response.ok === false) {
    const error = response?.error
    const failure = workerError('action_failed', isRecord(error) && nonEmptyString(error.message) || 'Bot 命令失败')
    throw Object.assign(failure, { response })
  }
  return isRecord(response.result) ? response.result : {}
}

async function listBots(): Promise<BotInfo[]> {
  const { bots } = await botCommand(['bot', 'list'])
  if (!Array.isArray(bots)) return []
  return bots.filter(isRecord).flatMap(bot => {
    const name = nonEmptyString(bot.name)
    const id = nonEmptyString(bot.id)
    return name && id ? [{
      id, name, agent: nonEmptyString(bot.agent) ?? name,
      paused: bot.paused === true, specialty: nonEmptyString(bot.specialty)
    }] : []
  })
}

function openBotChat(bot: string, id: string) {
  return botCommand(['bot', 'chats', 'open', id, '--bot', bot, '--focus'])
}

async function findBotChat(bot: string, subject: string, since: number): Promise<string | null> {
  const name = subject.trim().toLowerCase()
  if (!name) return null
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 250))
    const { chats } = await botCommand(['bot', 'chats', '--bot', bot], 2000).catch(() => ({ chats: [] }))
    if (!Array.isArray(chats)) continue
    const matches = chats.filter(isRecord).filter(chat =>
      !chat.closed && nonEmptyString(chat.id) && Number(chat.lastActivityAt) >= since &&
      nonEmptyString(chat.title)?.toLowerCase().includes(name)
    ).sort((a, b) => Number(b.lastActivityAt) - Number(a.lastActivityAt))
    const exact = matches.find(chat =>
      String(chat.title).trim().toLowerCase().replace(/^fh:\s*/, '') === name
    )
    const latest = exact ?? matches[0]
    if (latest) return nonEmptyString(latest.id)
  }
  return null
}

export default function activate(orca: OrcaWorkerApi): void {
  const disposables: Disposable[] = []
  const gitCache = new Map<string, { status: GitRepoStatus | null; checkedAt: number }>()
  const mergeCache: MergeCache = new Map()
  const mergeErrors = new Map<string, string>()
  const mergeKey = (check: MergeCheck) => JSON.stringify([check.featureId, check.projectId, check.target, check.sourceCommit, check.targetCommit])
  const manualMerges = new Set<string>()
  let inFlightRefresh: Promise<DashboardSnapshot> | null = null
  let dispatchError = ''
  let syncActive = false
  let syncInFlight: Promise<DashboardSnapshot> | undefined
  let syncingIncremental = false
  let syncTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  let writeTail = Promise.resolve()
  function writeState<T>(operation: (state: FeatureHubStoredState) => Promise<T>): Promise<T> {
    const result = writeTail.then(async () => operation(await loadState(orca.storage)))
    writeTail = result.then(() => undefined, () => undefined)
    return result
  }

  let jobSequence = 0
  const jobs: BatchJob[] = []
  const copyJobs = () => jobs.map(job => ({ ...job, results: job.results.map(r => ({ ...r })) }))
  const creating = new Set<string>()
  const queue: Array<() => Promise<void>> = []
  let running = 0
  function pump(): void {
    while (running < 2 && queue.length) {
      const task = queue.shift()!
      running++
      void task().catch(error => orca.log(normalizeErrorMessage(error))).finally(() => {
        running--
        pump()
      })
    }
  }

  async function fetchProjects(): Promise<ProjectSnapshot[]> {
    const res = await orca.host.call('project.list')
    return (res.projects ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      kind: p.kind,
      hostId: p.hostId ?? null,
      path: p.path,
      hidden: Boolean(p.hidden)
    }))
  }

  async function fetchFocusedWorkspaceId(): Promise<string | null> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      return ctx?.workspaceId ?? null
    } catch {
      return null
    }
  }

  async function enrichActiveAgents(
    workspaces: Record<string, WorkspaceSnapshot>,
    targetIds: readonly string[]
  ): Promise<void> {
    if (!orca.host.has('agents.list') || orca.api.minor < 10) {
      return
    }
    const candidates = targetIds.filter((id) => {
      const ws = workspaces[id]
      return ws && (ws.agent.state === 'working' || ws.agent.state === 'permission')
    })
    if (candidates.length === 0) return

    await Promise.all(
      candidates.map(async (workspaceId) => {
        try {
          const res = await orca.host.call('agents.list', { workspaceId })
          const agents = res.agents ?? []
          const active =
            agents.find((a) => a.state === 'blocked' || a.state === 'waiting') ??
            agents.find((a) => a.state === 'working') ??
            agents[0]
          if (active) {
            const ws = workspaces[workspaceId]
            if (ws) {
              ws.agent.activeAgentName = active.agent ?? null
              ws.agent.activeAgentTitle = active.title ?? null
            }
          }
        } catch {
          // Graceful degradation: keep status from workspace.list
        }
      })
    )
  }

  async function syncStatusBar(snapshot: DashboardSnapshot): Promise<void> {
    if (!orca.host.has('statusBar.update')) {
      return
    }
    try {
      if (!snapshot.focus) {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          visible: false
        })
        return
      }
      const feature = snapshot.features.find((f) => f.id === snapshot.focus?.featureId)
      const wsIds = new Set<string>(feature?.workspaceIds ?? [])
      const worktrees = indexWorktreesByBranch(Object.values(snapshot.workspaces))
      let extraUncheckedCount = 0
      for (const ref of feature?.branchRefs ?? []) {
        const matched = worktrees.get(branchRefKey(ref.projectId, ref.branch))
        if (matched) {
          wsIds.add(matched.id)
        } else {
          extraUncheckedCount += 1
        }
      }

      let activeCount = 0
      for (const id of wsIds) {
        const ws = snapshot.workspaces[id]
        if (ws && (ws.agent.state === 'working' || ws.agent.state === 'permission')) {
          activeCount += 1
        }
      }
      const totalCount = wsIds.size + extraUncheckedCount
      const countText = activeCount > 0 ? `${totalCount}仓 · ${activeCount}运行` : `${totalCount}仓`
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        visible: true,
        icon: 'filter',
        tone: 'accent',
        text: `专注: ${snapshot.focus.featureName} (${countText})`,
        tooltip: `跨项目需求管家 · 当前专注「${snapshot.focus.featureName}」，已隐藏 ${snapshot.focus.hiddenCount} 个无关仓`
      })
    } catch {
      // Status bar is desktop-only; ignore errors on unsupported clients.
    }
  }

  async function buildSnapshot(
    options: { refreshGit?: boolean; stateOverride?: FeatureHubStoredState; cachedOnly?: boolean } = {}
  ): Promise<DashboardSnapshot> {
    const refreshGit = options.refreshGit ?? false
    const [state, projects, wsRes, focusedWorkspaceId] = await Promise.all([
      options.stateOverride ? Promise.resolve(options.stateOverride) : loadState(orca.storage),
      fetchProjects(),
      orca.host.call('workspace.list', { includeStatus: true }),
      fetchFocusedWorkspaceId()
    ])

    const projectById = new Map<string, ProjectSnapshot>()
    for (const project of projects) {
      projectById.set(project.id, project)
    }

    const workspaces: Record<string, WorkspaceSnapshot> = {}

    for (const raw of wsRes.workspaces ?? []) {
      const project = raw.projectId ? projectById.get(raw.projectId) : undefined
      const projectName = raw.project || project?.name || raw.name
      const agentState: AgentState = raw.status?.state ?? 'inactive'
      const agent: AgentSummary = raw.status
        ? {
            state: agentState,
            unread: Boolean(raw.status.unread),
            terminalCount: raw.status.terminalCount ?? 0,
            lastActivityAt: raw.status.lastActivityAt ?? null,
            activeAgentName: null,
            activeAgentTitle: null
          }
        : defaultAgentSummary()

      const normalizedBranch = normalizeBranchName(raw.branch)
      const ws: WorkspaceSnapshot = {
        id: raw.id,
        kind: raw.kind,
        name: raw.name,
        projectId: raw.projectId ?? null,
        projectName,
        path: raw.path,
        branch: normalizedBranch,
        hostId: raw.hostId ?? project?.hostId ?? null,
        git: null,
        agent,
        isFocused: focusedWorkspaceId !== null && raw.id === focusedWorkspaceId
      }
      workspaces[ws.id] = ws
    }

    // Track workspaces referenced directly by workspaceIds OR indirectly via checked-out branchRefs.
    const worktreeByProjectBranch = indexWorktreesByBranch(Object.values(workspaces))
    const assignedActiveIds = new Set<string>()
    for (const feature of state.features) {
      if (feature.status === 'archived') continue
      for (const wsId of feature.workspaceIds) {
        assignedActiveIds.add(wsId)
      }
      for (const ref of feature.branchRefs ?? []) {
        const matched = worktreeByProjectBranch.get(branchRefKey(ref.projectId, ref.branch))
        if (matched) {
          assignedActiveIds.add(matched.id)
        }
      }
    }

    const now = Date.now()
    const gitTargets: { id: string; path: string; hostId: string | null }[] = []
    for (const wsId of assignedActiveIds) {
      const ws = workspaces[wsId]
      if (!ws || ws.kind !== 'worktree') continue
      const cached = gitCache.get(ws.id)
      if (!refreshGit && cached && (options.cachedOnly || now - cached.checkedAt < GIT_CACHE_TTL_MS)) {
        ws.git = cached.status
      } else if (!options.cachedOnly) {
        gitTargets.push({ id: ws.id, path: ws.path, hostId: ws.hostId })
      }
    }

    const [freshGit, mergeChecks] = await Promise.all([
      gitTargets.length > 0 ? collectGitStatuses(gitTargets) : Promise.resolve<Record<string, GitRepoStatus | null>>({}),
      options.cachedOnly ? [] : inspectMerges(state.features, projects, state.dispatch?.items, mergeCache)
    ])
    for (const check of mergeChecks) {
      const error = mergeErrors.get(mergeKey(check))
      if (error && !check.confirmed) check.mergeError = error
    }

    const checkedAt = Date.now()
    for (const [id, status] of Object.entries(freshGit)) {
      gitCache.set(id, { status, checkedAt })
      if (workspaces[id]) {
        workspaces[id].git = status
      }
    }

    if (!options.cachedOnly) await enrichActiveAgents(workspaces, [...assignedActiveIds])

    let focus: FocusSummary | null = null
    if (state.focus) {
      const focusedFeature = state.features.find((f) => f.id === state.focus?.featureId)
      if (focusedFeature) {
        const gitProjects = projects.filter((p) => p.kind === 'git')
        const hiddenCount = gitProjects.filter((p) => p.hidden).length
        focus = {
          featureId: focusedFeature.id,
          featureName: focusedFeature.name,
          hiddenCount,
          totalGitProjects: gitProjects.length
        }
      }
    }

    return {
      batchJobs: copyJobs(),
      ...(mergeChecks.length ? { mergeChecks } : {}),
      ...(state.dispatch ? { dispatch: state.dispatch } : {}),
      dispatchError,
      features: state.features,
      workspaces,
      projects,
      focus,
      focusedWorkspaceId,
      updatedAt: Date.now()
    }
  }

  // An older scan can finish after a newer write. Never push it over newer progress.
  let publishSequence = 0
  let lastPublished = 0
  let latestSnapshot: DashboardSnapshot | undefined
  function notifyPanels(snapshot: DashboardSnapshot) {
    latestSnapshot = snapshot
    // Large branch inventories and full reports can exceed the 256 KiB event limit.
    if (Buffer.byteLength(JSON.stringify(snapshot)) > 250 * 1024) {
      orca.panels.post('hub.invalidated', { updatedAt: snapshot.updatedAt })
    } else {
      orca.panels.post('hub.updated', snapshot)
    }
  }

  async function publishSnapshot(
    options: { refreshGit?: boolean; stateOverride?: FeatureHubStoredState; archiveMerged?: boolean } = {}
  ): Promise<DashboardSnapshot> {
    const sequence = ++publishSequence
    const snapshot = await buildSnapshot(options)
    if (options.archiveMerged && await archiveMerged(snapshot)) return publishSnapshot()
    if (sequence < lastPublished && latestSnapshot) return latestSnapshot
    await syncStatusBar(snapshot)
    if (sequence < lastPublished && latestSnapshot) return latestSnapshot
    lastPublished = sequence
    notifyPanels(snapshot)
    return snapshot
  }

  async function exitFocusOnState(
    state: FeatureHubStoredState
  ): Promise<{ state: FeatureHubStoredState; restoredCount: number }> {
    if (!state.focus) {
      return { state, restoredCount: 0 }
    }
    const entries = Object.entries(state.focus.snapshot)
    let restoredCount = 0
    for (const [projectId, entry] of entries) {
      const params: { projectId: string; hostId?: string; hidden: boolean } = {
        projectId,
        hidden: entry.hidden
      }
      if (typeof entry.hostId === 'string' && entry.hostId.length > 0) {
        params.hostId = entry.hostId
      }
      try {
        await orca.host.call('project.setHidden', params)
        restoredCount += 1
      } catch (error) {
        orca.log(`focus.exit: failed to restore project ${projectId}: ${normalizeErrorMessage(error)}`)
      }
    }
    const nextState: FeatureHubStoredState = {
      ...state,
      focus: null
    }
    return { state: nextState, restoredCount }
  }

  async function resolveFeatureContextTargets(feature: FeatureGroup): Promise<{
    targets: ContextRepoTarget[]
    checkedOutTargets: CrossAgentTargetOption[]
    fallbackTargets: CrossAgentTargetOption[]
    availableTargets: CrossAgentTargetOption[]
    defaultTargetWorkspaceId: string | null
    wsById: Map<string, WorkspaceSnapshot>
  }> {
    const [projects, wsRes, focusedWorkspaceId] = await Promise.all([
      fetchProjects(),
      orca.host.call('workspace.list', { includeStatus: false }),
      fetchFocusedWorkspaceId()
    ])

    const projectById = new Map<string, ProjectSnapshot>()
    for (const project of projects) {
      projectById.set(project.id, project)
    }

    const wsById = new Map<string, WorkspaceSnapshot>()
    const workspaceList: WorkspaceSnapshot[] = []

    for (const raw of wsRes.workspaces ?? []) {
      const project = raw.projectId ? projectById.get(raw.projectId) : undefined
      const projectName = raw.project || project?.name || raw.name
      const normalizedBranch = normalizeBranchName(raw.branch)
      const ws: WorkspaceSnapshot = {
        id: raw.id,
        kind: raw.kind,
        name: raw.name,
        projectId: raw.projectId ?? null,
        projectName,
        path: raw.path,
        branch: normalizedBranch,
        hostId: raw.hostId ?? project?.hostId ?? null,
        git: null,
        agent: defaultAgentSummary(),
        isFocused: focusedWorkspaceId !== null && raw.id === focusedWorkspaceId
      }
      wsById.set(ws.id, ws)
      workspaceList.push(ws)
    }

    const worktreeByProjectBranch = indexWorktreesByBranch(workspaceList)
    const targets: ContextRepoTarget[] = []
    const checkedOutTargets: CrossAgentTargetOption[] = []
    const fallbackTargets: CrossAgentTargetOption[] = []
    const seenWorkspaceIds = new Set<string>()
    const seenTargetOptionIds = new Set<string>()
    const seenBranchKeys = new Set<string>()

    const addCheckedOutWorkspace = (ws: WorkspaceSnapshot): void => {
      if (seenWorkspaceIds.has(ws.id)) return
      seenWorkspaceIds.add(ws.id)
      const branch = ws.branch || ws.name
      if (ws.projectId && ws.branch) {
        seenBranchKeys.add(branchRefKey(ws.projectId, ws.branch))
      }
      targets.push({
        key: `ws:${ws.id}`,
        projectId: ws.projectId,
        projectName: ws.projectName,
        workspaceId: ws.id,
        path: ws.path,
        branch,
        checkedOut: true,
        hostId: ws.hostId
      })
      if (!seenTargetOptionIds.has(ws.id)) {
        seenTargetOptionIds.add(ws.id)
        checkedOutTargets.push({
          workspaceId: ws.id,
          label: `${ws.projectName} · ${branch}`,
          projectName: ws.projectName,
          branch: ws.branch
        })
      }
    }

    for (const wsId of feature.workspaceIds) {
      const ws = wsById.get(wsId)
      if (ws) {
        addCheckedOutWorkspace(ws)
      }
    }

    for (const ref of feature.branchRefs ?? []) {
      const bKey = branchRefKey(ref.projectId, ref.branch)
      if (seenBranchKeys.has(bKey)) continue

      const matchedWs = worktreeByProjectBranch.get(bKey)
      if (matchedWs) {
        addCheckedOutWorkspace(matchedWs)
        continue
      }

      const project = projectById.get(ref.projectId)
      if (!project) continue
      seenBranchKeys.add(bKey)
      targets.push({
        key: `ref:${bKey}`,
        projectId: project.id,
        projectName: project.name,
        workspaceId: null,
        path: project.path,
        branch: ref.branch,
        checkedOut: false,
        hostId: project.hostId
      })

      const mainWsId =
        findMainWorkspaceId(project, workspaceList) ??
        workspaceList.find((w) => w.kind === 'worktree' && w.projectId === project.id)?.id ??
        null
      if (mainWsId && !seenTargetOptionIds.has(mainWsId)) {
        const mainWs = wsById.get(mainWsId)
        if (mainWs) {
          seenTargetOptionIds.add(mainWsId)
          fallbackTargets.push({
            workspaceId: mainWs.id,
            label: `${project.name}（主工作区 · ${mainWs.branch || mainWs.name}）`,
            projectName: project.name,
            branch: mainWs.branch
          })
        }
      }
    }

    const availableTargets = [...checkedOutTargets, ...fallbackTargets]
    const focusedCheckedOut =
      focusedWorkspaceId && checkedOutTargets.some((t) => t.workspaceId === focusedWorkspaceId)
        ? focusedWorkspaceId
        : null
    const defaultTargetWorkspaceId =
      focusedCheckedOut ??
      checkedOutTargets[0]?.workspaceId ??
      fallbackTargets[0]?.workspaceId ??
      null

    return {
      targets,
      checkedOutTargets,
      fallbackTargets,
      availableTargets,
      defaultTargetWorkspaceId,
      wsById
    }
  }

  async function removalCommand(args: string[]) {
    const raw = await activeOrcaCliExec([...args, '--environment', 'local', '--json'], 30000)
    const response = tryParseJsonObject(raw)
    if (response?.ok !== true || !isRecord(response.result)) {
      throw new Error('Orca 未确认操作结果，请刷新后重试')
    }
    return response.result
  }

  async function inspectRemoval(state: FeatureHubStoredState, id: string) {
    const feature = state.features.find(item => item.id === id)
    if (!feature) throw new Error('需求已不存在')
    const [listing, projects, status, inventory, activity, context] = await Promise.all([
      orca.host.call('workspace.list', { includeStatus: true }),
      fetchProjects(),
      removalCommand(['status']),
      removalCommand(['worktree', 'list', '--limit', '1000']),
      removalCommand(['worktree', 'ps', '--limit', '1000']).catch(() => null),
      orca.host.call('workspace.readContext')
    ])
    const runtime = status.runtime
    if (!isRecord(runtime) || !Array.isArray(runtime.capabilities) ||
        !runtime.capabilities.includes('worktree.remove-branch-policy.v1')) {
      throw new Error('当前 Orca 无法保证保留 Git 分支')
    }
    if (listing.truncated || listing.statusTruncated || inventory.truncated || !Array.isArray(inventory.worktrees)) {
      throw new Error('无法完整核实工作树状态')
    }
    const rows = inventory.worktrees.filter(isRecord)
    const targets = []
    for (const workspaceId of feature.workspaceIds) {
      const ws = listing.workspaces.find(item => item.id === workspaceId)
      if (!ws) throw new Error('关联工作区已离线或发生变化，请刷新')
      if (ws.kind !== 'worktree') continue
      const project = projects.find(item => item.id === ws.projectId)
      const branch = normalizeBranchName(ws.branch)
      if (!project?.path || project.kind !== 'git' || !ws.path || !branch ||
          ws.hostId !== 'local' || project.hostId !== 'local' ||
          normalizePathForCompare(ws.path) === normalizePathForCompare(project.path)) {
        throw new Error('仅可清理本地非主工作树：' + ws.path)
      }
      const matches = rows.filter(row => row.hostId === ws.hostId && row.path === ws.path)
      const row = matches[0]
      if (matches.length !== 1 || !nonEmptyString(row.repoId) || row.isMainWorktree !== false || row.isBare !== false ||
          typeof row.branch !== 'string' || normalizeBranchName(row.branch) !== branch ||
          !isRecord(row.identity) || row.identity.executionHostId !== ws.hostId ||
          typeof row.identity.key !== 'string' || !row.identity.key.startsWith('wt2:local:') ||
          !rows.some(main => main.repoId === row.repoId && main.hostId === ws.hostId &&
            main.isMainWorktree === true && main.path === project.path)) {
        throw new Error('无法核实工作树实例或主库：' + ws.path)
      }
      if (creating.has(JSON.stringify([project.id, branch]))) {
        throw new Error('正在创建工作树，请等待创建完成后重试：' + ws.path)
      }
      const identity = row.identity.key
      const reports = activity?.truncated === false && Array.isArray(activity.worktrees)
        ? activity.worktrees.filter(isRecord).filter(item =>
            item.path === ws.path && item.hostId === ws.hostId &&
            isRecord(item.identity) && item.identity.key === identity)
        : []
      const report = reports.length === 1 ? reports[0] : null
      const status = ws.status
      if (status?.state === 'working' || status?.state === 'permission' ||
          report?.status === 'working' || report?.status === 'permission') {
        throw new Error('智能体正在执行任务或等待授权，请先处理任务再重试：' + ws.path)
      }
      // A live PTY can show a prompt while background jobs are still running.
      const live = report?.liveTerminalCount
      if (typeof live === 'number' && live > 0) {
        throw new Error(ws.path + ' 有 ' + live + ' 个在线终端，无法确认是否有任务运行。请先检查任务，确认安全后关闭对应终端再重试。')
      }
      if (context?.workspaceId === ws.id || context?.workspaceId === row.id ||
          context?.workspaceId === identity || report?.isActive === true) {
        throw new Error('请先切换到其他工作区再重试：' + ws.path)
      }
      if (!report || report.isActive !== false || live !== 0 || report.hasAttachedPty !== false ||
          report.unverifiableTerminalCount !== 0 || report.terminalVerdict !== 'none' ||
          !Array.isArray(report.agents) || report.agents.length > 0 ||
          report.status !== 'inactive' || status?.state !== 'inactive' || status.terminalCount !== 0) {
        throw new Error(ws.path + ' 无法确认工作树空闲。请检查智能体和终端，确认安全后关闭对应终端，刷新再重试。')
      }
      if (state.features.some(other => other.id !== id && (
        other.workspaceIds.includes(ws.id) || other.crossAgent?.workspaceId === ws.id ||
        other.branchRefs.some(ref => ref.projectId === project.id && ref.branch === branch)
      ))) throw new Error('其他需求也关联了工作树：' + ws.path)
      targets.push({ workspaceId, projectId: project.id, projectName: project.name, path: ws.path, branch, identity: row.identity.key })
    }
    return targets
  }

  type RemovalTargets = Awaited<ReturnType<typeof inspectRemoval>>
  let pendingRemoval: { id: string; token: string; targets: RemovalTargets; expires: number } | null = null

  disposables.push(
    orca.panels.handle('feature.prepareRemoval', input => writeState(async current => {
      pendingRemoval = null
      const targets = await inspectRemoval(current, input.id)
      if (!targets.length || JSON.stringify(targets.map(t => t.workspaceId)) !== JSON.stringify(input.workspaceIds)) {
        throw new Error('工作树范围已变化，请刷新后重试')
      }
      const token = globalThis.crypto.randomUUID()
      pendingRemoval = { id: input.id, token, targets, expires: Date.now() + 120000 }
      return { token, targets: targets.map(t => t.projectName + ' · ' + t.branch + ' · ' + t.path) }
    }))
  )

  // --- Request Handlers ---

  const localCommand = (args: string[]) => botCommand([...args, '--environment', 'local'], 10000)

  async function matchingTerminal(workspaceId: string, sessionId: string) {
    if (!sessionId || orca.api.minor < 10 || !orca.host.has('agents.list') || !orca.host.has('terminal.focus')) return ''
    const { agents } = await orca.host.call('agents.list', { workspaceId })
    const matches = agents.filter(agent => agent.sessionId === sessionId && agent.terminalId)
    return matches.length === 1 ? matches[0].terminalId ?? '' : ''
  }

  async function openWorkspaceSession(input: OpenSessionInput) {
    const { workspaceId, path, branch, uid } = input
    const listing = await orca.host.call('workspace.list', { includeStatus: false })
    const ws = listing.workspaces.find(workspace => workspace.id === workspaceId)
    if (!ws?.path || !path || normalizePathForCompare(ws.path) !== normalizePathForCompare(path) ||
        normalizeBranchName(ws.branch) !== normalizeBranchName(branch)) {
      throw workerError('invalid_params', '工作树位置或分支已变化，请刷新看板')
    }

    const task = uid ? (await loadState(orca.storage)).dispatch?.items.find(item => item.uid === uid) : undefined
    if (uid && (!task?.location || task.problem || task.missing ||
        task.location.workspaceId !== ws.id ||
        normalizePathForCompare(task.location.path) !== normalizePathForCompare(ws.path) ||
        normalizeBranchName(task.location.branch) !== normalizeBranchName(ws.branch))) {
      throw workerError('invalid_params', '分发任务的工作树已变化，请刷新看板')
    }

    const sessionId = task?.attempts[0]?.sessionId ?? ''
    const terminalId = await matchingTerminal(ws.id, sessionId)
    if (terminalId) {
      const { focused } = await orca.host.call('terminal.focus', { terminalId })
      if (focused) return { message: '已打开原会话' }
    }

    // Native chat tabs have no terminal handle. Reveal their worktree and name the matching tab.
    if (!isLocalHost(ws.hostId)) {
      await orca.host.call('workspace.open', { workspaceId: ws.id })
      return { message: '已切到远程工作树，请选择会话标签' }
    }
    const [selector] = buildWorktreeCliSelectors(ws.id, ws.path)
    const { agents, truncated } = await localCommand(['agent', 'list', '--worktree', selector])
    if (!Array.isArray(agents) || truncated !== false || !agents.every(isRecord)) {
      throw workerError('action_failed', '会话列表未完整返回，请重试')
    }
    if (agents.length || terminalId) {
      const matched = agents.find(agent => sessionId && agent.orcaSessionId === sessionId)
      const chat = matched ?? (agents.length === 1 ? agents[0] : undefined)
      await orca.host.call('workspace.open', { workspaceId: ws.id })
      const title = nonEmptyString(chat?.title)
      return {
        message: title ? `已切到工作树，请选择「${title}」会话标签` :
          '已切到工作树，请选择已有的会话标签'
      }
    }

    const launched = await launchAgentWithSurface({
      workspaceId: ws.id, workspacePath: ws.path, agent: 'codex', surface: 'chat', focus: true
    }, {
      host: orca.host, log: orca.log,
      execOrcaCli: (args, timeout, options) => activeOrcaCliExec([...args, '--environment', 'local'], timeout, options)
    })
    return {
      message: launched.fellBackToTerminal ? launched.message : '已在原工作树打开新的 Codex 会话，历史记录仍在原会话中',
      warning: launched.fellBackToTerminal
    }
  }

  const sessionOpenRequests = new Map<string, {
    input: OpenSessionInput
    request: ReturnType<typeof openWorkspaceSession>
  }>()

  function readBoard(current: FeatureHubStoredState, incremental: boolean) {
    return readDispatchBoard(localCommand, current.dispatch, incremental, async () => {
      const listing = await orca.host.call('workspace.list')
      if (listing.truncated) throw new Error('工作区清单不完整')
      return listing.workspaces
    }, matchingTerminal)
  }

  async function archiveMerged(snapshot: DashboardSnapshot) {
    if (!snapshot.dispatch || snapshot.dispatchError ||
        !snapshot.mergeChecks?.some(check => branchConfirmed(check, 'master'))) return false
    return writeState(async current => {
      // Git checks run outside the write queue. Discard them after a rebind, edit or undo.
      if (disposed || !current.dispatch || !isDeepStrictEqual(current.dispatch, snapshot.dispatch)) return false
      let next = current
      const at = Date.now()
      for (const feature of current.features) {
        if (feature.status === 'archived') continue
        const checked = snapshot.features.find(f => f.id === feature.id)
        if (!isDeepStrictEqual(checked, feature)) continue
        const tasks = current.dispatch.items.filter(t => t.featureId === feature.id)
        const release = captureRelease(feature, tasks, snapshot, at, true)
        if (typeof release === 'string') continue
        const change = updateFeature(next, { id: feature.id, status: 'archived' }, at)
        change.feature.release = release
        next = change.state
      }
      if (next === current) return false
      if (next.focus && next.features.some(f => f.id === next.focus?.featureId && f.status === 'archived')) {
        next = (await exitFocusOnState(next)).state
      }
      await saveState(orca.storage, next)
      return true
    })
  }

  async function autoMergeRelease() {
    const state = await loadState(orca.storage)
    if (!state.dispatch) return
    let projects: ProjectSnapshot[]
    try {
      projects = await fetchProjects()
    } catch (error) {
      orca.log('release 自动合入无法读取项目：' + normalizeErrorMessage(error))
      return
    }
    const checks = await inspectMerges(state.features, projects, state.dispatch.items, mergeCache)
    const jobs: { feature: FeatureGroup; path: string; branch: string; staging: MergeCheck }[] = []
    for (const feature of state.features) {
      if (feature.status === 'archived' || feature.release || manualMerges.has(feature.id)) continue
      const tasks = state.dispatch.items.filter(task => task.featureId === feature.id)
      const { rows } = deliveryOverview(feature, tasks, checks)
      for (const row of rows) {
        const { location, staging } = row
        if (!location || !staging || staging.confirmed || branchConfirmed(row.check, 'master') || stagingIssue(row)) continue
        jobs.push({ feature, path: location.path, branch: location.branch, staging })
      }
    }
    if (!jobs.length) return
    await runBoundedPool(jobs, 4, async ({ feature, path, branch, staging }) => {
      if (disposed) return
      try {
        mergeErrors.delete(mergeKey(staging))
        const result = await mergeIntoRelease(path, branch, staging, () => writeState(async current =>
          !disposed && isDeepStrictEqual(current.dispatch, state.dispatch) &&
          isDeepStrictEqual(current.features.find(f => f.id === feature.id), feature)))
        if (result.status === 'failed' || result.status === 'skipped') mergeErrors.set(mergeKey(staging), result.reason)
        if (result.status === 'failed') orca.log(`release 自动合入失败 · ${feature.name} · ${staging.projectId} · ${result.reason}`)
        if (result.resolvedFiles?.length) orca.log(`${feature.name} · ${staging.projectId} · ${result.reason}`)
      } catch (error) {
        mergeErrors.set(mergeKey(staging), '自动合入 release 失败')
        orca.log(`release 自动合入失败 · ${feature.name} · ${staging.projectId} · ${normalizeErrorMessage(error)}`)
      }
    })
    // Re-read remote tips after a push, including an ambiguous timeout.
    mergeCache.clear()
  }

  async function syncDispatch(incremental: boolean) {
    const current = await loadState(orca.storage)
    try {
      const board = await readBoard(current, incremental)
      await writeState(async latest => {
        if (!disposed) await saveState(orca.storage, mergeBoard(latest, board))
      })
      dispatchError = ''
    } catch (error) {
      dispatchError = normalizeErrorMessage(error).slice(0, 250)
      return publishSnapshot()
    }
    if (incremental || disposed) return publishSnapshot()
    mergeCache.clear()
    await autoMergeRelease()
    gitCache.clear()
    return publishSnapshot({ archiveMerged: true })
  }

  async function refreshDispatch(incremental: boolean): Promise<DashboardSnapshot> {
    // An incremental read may have skipped older projects. Never use it as a full scan.
    if (syncInFlight && !incremental && syncingIncremental) {
      await syncInFlight.catch(() => undefined)
    }
    if (disposed) throw new Error('看板已停用')
    if (!syncInFlight) {
      syncingIncremental = incremental
      syncInFlight = syncDispatch(incremental).finally(() => { syncInFlight = undefined })
    }
    return syncInFlight
  }

  // Remote merges need not generate a local workspace event.
  async function pollActiveDispatch() {
    if (disposed || manualMerges.size || (syncInFlight && !syncingIncremental)) return
    const state = await loadState(orca.storage)
    const active = new Set(state.features.filter(f => f.status !== 'archived').map(f => f.id))
    if (!disposed && state.dispatch?.items.some(item => active.has(item.featureId))) {
      await refreshDispatch(false)
    }
  }

  const mergeTimer = setInterval(() => pollActiveDispatch().catch(error => orca.log(normalizeErrorMessage(error))),
    5 * 60 * 1000)

  function scheduleDispatch() {
    if (!syncActive || disposed) return
    clearTimeout(syncTimer)
    syncTimer = setTimeout(() => {
      if (syncInFlight || manualMerges.size) {
        scheduleDispatch()
        return
      }
      void refreshDispatch(true).catch(error => orca.log(normalizeErrorMessage(error)))
    }, 1200)
  }

  const drafts = new Map<string, IntegrationDraft>()
  async function syncBeforeAction() {
    if (syncInFlight) await syncInFlight
    const snapshot = await refreshDispatch(false)
    if (snapshot.dispatchError || disposed) throw new Error('分发数据过期，请先刷新')
    return snapshot
  }

  async function mergeDelivery(input: { featureId: string; target: MergeTarget; updatedAt: number; taskIds: string[] }): Promise<DeliveryMergeResult> {
    if (!['release', 'master'].includes(input.target) || !Array.isArray(input.taskIds) ||
        !input.taskIds.every(uid => typeof uid === 'string')) {
      throw workerError('invalid_params', '合入目标或需求任务列表无效')
    }
    if (manualMerges.has(input.featureId)) throw workerError('invalid_params', '该需求正在提交和合入，请等待结果')
    manualMerges.add(input.featureId)
    try {
      return await executeDelivery(input)
    } finally {
      manualMerges.delete(input.featureId)
    }
  }

  async function executeDelivery(input: { featureId: string; target: MergeTarget; updatedAt: number; taskIds: string[] }): Promise<DeliveryMergeResult> {
    await syncBeforeAction()
    const state = await loadState(orca.storage)
    const feature = state.features.find(item => item.id === input.featureId)
    const tasks = state.dispatch?.items.filter(task => task.featureId === input.featureId) ?? []
    const expected = new Set(input.taskIds)
    if (!feature || !tasks.length || input.taskIds.length !== expected.size ||
        tasks.length !== expected.size || tasks.some(task => !expected.has(task.uid))) {
      throw workerError('invalid_params', '需求或关联任务已变化，请刷新看板')
    }
    if (feature.release?.automatic && input.target === 'master') {
      return { target: input.target, snapshot: await publishSnapshot(), results: feature.release.projects.map(row => ({
        projectId: row.id, name: row.name, status: 'already-merged', reason: 'master 已包含需求提交，已自动归档'
      })) }
    }
    if (feature.status === 'archived' || feature.release || feature.updatedAt !== input.updatedAt) {
      throw workerError('invalid_params', '需求已变化，请刷新看板')
    }

    const snapshot = await publishSnapshot({ refreshGit: true })
    const currentFeature = snapshot.features.find(item => item.id === input.featureId)
    const currentTasks = snapshot.dispatch?.items.filter(task => task.featureId === input.featureId) ?? []
    if (!currentFeature || currentFeature.status === 'archived' || currentFeature.updatedAt !== input.updatedAt ||
        currentTasks.length !== expected.size || currentTasks.some(task => !expected.has(task.uid))) {
      throw workerError('invalid_params', '需求或关联任务已变化，请刷新看板')
    }
    const rows = deliveryOverview(currentFeature, currentTasks, snapshot.mergeChecks).rows
    if (!rows.length) throw workerError('invalid_params', '没有可合入的项目')
    const located = new Set(rows.flatMap(row => row.group.map(task => task.uid)))
    if (currentTasks.some(task => !isCanceled(task) && !located.has(task.uid))) {
      throw workerError('invalid_params', '存在尚未定位到项目的任务，请刷新并核对分发范围')
    }
    const jobs: { name: string; path: string; branch: string; check: MergeCheck; pinned: boolean; startedAt: number }[] = []
    for (const row of rows) {
      const issue = deliveryIssue(row, input.target)
      if (issue) throw workerError('invalid_params', row.name + '：' + issue)
      if (!row.location?.baseRef) throw workerError('invalid_params', row.name + '：工作树或分支基线待核实')
      const { path, branch, baseRef, workspaceId } = row.location
      const workspace = snapshot.workspaces[workspaceId]
      if (!workspace || !isLocalHost(workspace.hostId) || workspace.agent.state === 'working') {
        throw workerError('invalid_params', row.name + '：工作树不在本机或执行者仍在工作')
      }
      const check = await deliveryTarget(path, branch, baseRef, input.target)
      if (input.target === 'release') {
        for (const task of row.group) {
          const verified = await verifyRecoveredSelfTest(path, branch, check.sourceCommit, task).catch(() => false)
          if (!verified) {
            throw workerError('invalid_params', row.name + '：无法核实 #' + task.number + ' 引用的自测报告或当前改动的自测依据，请补充本轮开发自测结论')
          }
        }
      }
      if (row.pin && row.pin.commit !== check.sourceCommit) {
        throw workerError('invalid_params', row.name + '：固定交付提交与需求分支不一致')
      }
      jobs.push({ name: row.name, path, branch, pinned: Boolean(row.pin), startedAt: dispatchStartedAt(row.group),
        check: { ...check, featureId: input.featureId, projectId: row.id, pinnedAt: row.pin?.at ?? 0 } })
    }

    const results: DeliveryMergeResult['results'] = []
    await runBoundedPool(jobs, 4, async ({ name, path, branch, check, pinned, startedAt }) => {
      mergeErrors.delete(mergeKey(check))
      try {
        const result = await mergeIntoTarget(path, branch, check, input.target, () => writeState(async current =>
          !disposed && !dispatchError && current.dispatch?.botId === state.dispatch?.botId &&
          isDeepStrictEqual(current.dispatch?.items.filter(task => task.featureId === input.featureId), tasks) &&
          isDeepStrictEqual(current.features.find(item => item.id === input.featureId), feature)),
          { message: 'feat: ' + feature.name, pinned, startedAt })
        results.push({
          projectId: check.projectId, name, status: result.status, reason: result.reason,
          ...(result.resolvedFiles?.length ? { resolvedFiles: result.resolvedFiles } : {})
        })
        if (result.status === 'failed' || result.status === 'skipped') {
          mergeErrors.set(mergeKey({ ...check, sourceCommit: result.sourceCommit }), result.reason)
        }
        if (result.status === 'failed') {
          orca.log(input.target + ' 合入失败 · ' + input.featureId + ' · ' + check.projectId + ' · ' + result.reason)
        }
      } catch (error) {
        results.push({ projectId: check.projectId, name, status: 'failed', reason: '提交、推送或合入 ' + input.target + ' 失败' })
        mergeErrors.set(mergeKey(check), '合入 ' + input.target + ' 失败')
        orca.log(input.target + ' 合入失败 · ' + input.featureId + ' · ' + check.projectId + ' · ' + normalizeErrorMessage(error))
      }
    })
    mergeCache.clear()
    gitCache.clear()
    const refreshed = await publishSnapshot({ refreshGit: true, archiveMerged: input.target === 'master' })
    const archived = refreshed.features.find(item => item.id === input.featureId)?.release
    const verified = deliveryOverview(currentFeature, currentTasks, refreshed.mergeChecks).rows
    for (const result of results) {
      const row = archived?.projects.find(row => row.id === result.projectId) ?? verified.find(row => row.id === result.projectId)
      const check = input.target === 'release' ? row?.staging : row?.check
      if ((result.status === 'merged' || result.status === 'already-merged') && branchConfirmed(check, input.target)) {
        result.status = 'merged'
        result.reason = '远端 ' + input.target + ' 已包含需求提交' + resolutionSummary(result.resolvedFiles)
      } else if (result.status === 'merged' || result.status === 'already-merged') {
        result.status = 'failed'
        result.reason = '合入已执行，远端 ' + input.target + ' 待核实，请刷新后重试'
      }
    }
    return { target: input.target, snapshot: refreshed, results }
  }

  function saveReceipt(state: FeatureHubStoredState, featureId: string, receipt: IntegrationReceipt) {
    const features = state.features.map(feature => feature.id === featureId
      ? { ...feature, integration: { ...receipt } } : feature)
    return saveState(orca.storage, { ...state, features })
  }

  function sendDraft(draft: IntegrationDraft) {
    return writeState(current => sendIntegration(current, draft, localCommand,
      record => saveReceipt(current, draft.input.featureId, record)))
  }

  disposables.push(
    orca.panels.handle('delivery.merge', mergeDelivery),
    orca.panels.handle('delivery.head', async input => {
      const { location } = selectedProject(await loadState(orca.storage), input)
      return deliveryHead(localRepo(await fetchProjects(), input.projectId), location.branch)
    }),
    orca.panels.handle('delivery.record', async input => {
      await syncBeforeAction()
      await writeState(async state => {
        const { feature, row, location } = selectedProject(state, input)
        const { entry } = input
        if (entry.kind !== 'acceptance' && entry.kind !== 'pin') throw new Error('未知的交付记录类型')
        const data = entry.kind === 'acceptance' ? acceptanceRecord(entry) :
          await verifyPin(localRepo(await fetchProjects(), row.id), location.branch, entry)
        const next = appendRecord(state, feature, {
          ...data, projectId: row.id, projectName: row.name, basis: row.selection.basis,
          at: Math.max(Date.now(), row.selection.lastRecordAt + 1)
        })
        await saveState(orca.storage, next)
      })
      return publishSnapshot()
    }),
    orca.panels.handle('daily.summary', async input => {
      // A scheduled report may run with the sidebar closed. Refresh in memory only.
      const saved = await loadState(orca.storage)
      let state = saved
      let warning = ''
      try {
        state = mergeBoard(saved, await readBoard(saved, false))
      } catch {
        warning = saved.dispatch ? '分发读取失败，使用上次同步快照' : '分发读取失败，暂无快照'
      }
      const projects = await fetchProjects().catch(() => [])
      const checks = await inspectMerges(state.features, projects, state.dispatch?.items)
      return dailySummary(state, checks, warning, Date.now(), input?.view)
    })
  )

  disposables.push(
    orca.panels.handle('integration.start', async ({ featureId, previousToken }) => {
      await syncBeforeAction()
      const state = await loadState(orca.storage)
      const feature = state.features.find(f => f.id === featureId)
      if (feature?.integration?.token !== previousToken) {
        throw workerError('invalid_params', '联调会话已更新，请刷新看板')
      }
      const tasks = state.dispatch?.items.filter(task => task.featureId === featureId) ?? []
      const draft = await previewIntegration(state, {
        featureId, projectIds: [...integrationProjects(tasks).keys()], newChat: true
      }, localCommand, activeOrcaCliExec)
      const receipt = await sendDraft(draft)
      let opened = false
      if (receipt.status === 'sent' && receipt.chatId) {
        try {
          await openIntegrationChat(localCommand, draft.preview.botName, receipt.chatId)
          opened = true
        } catch (error) {
          // The receipt is durable. A focus failure must not turn into a second send.
          orca.log(normalizeErrorMessage(error))
        }
      }
      await publishSnapshot()
      return { receipt, opened }
    }),
    orca.panels.handle('integration.preview', async input => {
      drafts.delete(input.featureId)
      await syncBeforeAction()
      const state = await loadState(orca.storage)
      const draft = await previewIntegration(state, input, localCommand, activeOrcaCliExec)
      drafts.set(input.featureId, draft)
      return draft.preview
    }),
    orca.panels.handle('integration.send', async ({ featureId, token }) => {
      const draft = drafts.get(featureId)
      if (!draft || draft.preview.token !== token) throw new Error('联调预览已失效或已使用，请核对发送记录')
      drafts.delete(featureId)
      await syncBeforeAction()
      const receipt = await sendDraft(draft)
      await publishSnapshot()
      return receipt
    }),
    orca.panels.handle('integration.check', async ({ featureId }) => {
      const receipt = await writeState(async current => {
        const record = await inspectIntegration(current, featureId, localCommand, false)
        await saveReceipt(current, featureId, record)
        return record
      })
      await publishSnapshot()
      return receipt
    }),
    orca.panels.handle('integration.result', async ({ featureId, token }) => {
      return readIntegrationResult(await loadState(orca.storage), featureId, token, localCommand)
    }),
    orca.panels.handle('integration.open', async ({ featureId }) => {
      await inspectIntegration(await loadState(orca.storage), featureId, localCommand, true)
      return { opened: true }
    })
  )

  disposables.push(
    orca.panels.handle('dispatch.sync', async () => {
      syncActive = true
      clearTimeout(syncTimer)
      return refreshDispatch(false)
    }),
    orca.panels.handle('dispatch.bind', async input => {
      await writeState(async current => saveState(orca.storage, changeBinding(current, input)))
      return publishSnapshot()
    }),
    orca.panels.handle('dispatch.open', async input => {
      const board = (await loadState(orca.storage)).dispatch
      const item = board?.items.find(task => task.uid === input.uid)
      if (!item || !board) throw workerError('invalid_params', '请刷新分发任务')
      if (input.target === 'source' && item.chatId) {
        const bot = await sourceBot(localCommand, board.botId)
        await localCommand(['bot', 'chats', 'open', item.chatId, '--bot', bot.botName, '--focus'])
        return { opened: true }
      }
      if (input.target === 'session' && item.location && !item.problem && item.terminalId) {
        const terminalId = await matchingTerminal(item.location.workspaceId, item.attempts[0]?.sessionId)
        if (terminalId && terminalId === item.terminalId) {
          const result = await orca.host.call('terminal.focus', { terminalId })
          if (result.focused) return { opened: true }
        }
      }
      throw workerError('action_failed', '原会话已不可用，请打开工作树或分发会话')
    }),
    { dispose: () => {
      disposed = true
      clearTimeout(syncTimer)
      clearInterval(mergeTimer)
    } }
  )

  disposables.push(
    orca.panels.handle('session.open', async input => {
      const pending = sessionOpenRequests.get(input.workspaceId)
      if (pending) {
        if (isDeepStrictEqual(pending.input, input)) return pending.request
        throw workerError('action_failed', '该工作树正在打开其他会话，请稍后重试')
      }
      const request = openWorkspaceSession(input)
      sessionOpenRequests.set(input.workspaceId, { input, request })
      try {
        return await request
      } finally {
        sessionOpenRequests.delete(input.workspaceId)
      }
    })
  )

  disposables.push(
    orca.panels.handle('hub.snapshot', async (input) => {
      if (input?.published && latestSnapshot) return latestSnapshot
      const snapshot = await buildSnapshot({ refreshGit: Boolean(input?.refreshGit) })
      await syncStatusBar(snapshot)
      return snapshot
    })
  )

  disposables.push(
    orca.panels.handle('feature.create', async (input) => {
      const { nextState, feature } = await writeState(async current => {
        let nextState: FeatureHubStoredState
        let feature
        try {
          ;({ state: nextState, feature } = createFeature(current, input))
        } catch (error) {
          throw workerError('invalid_params', normalizeErrorMessage(error))
        }
        await saveState(orca.storage, nextState)
        return { nextState, feature }
      })
      const snapshot = await publishSnapshot({ refreshGit: true, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  async function saveFeatureUpdate(change: ReturnType<typeof updateFeature>) {
    let { state: nextState, feature } = change
    if (feature.status === 'archived' && nextState.focus?.featureId === feature.id) {
      ;({ state: nextState } = await exitFocusOnState(nextState))
    }
    await saveState(orca.storage, nextState)
    return { nextState, feature }
  }

  disposables.push(
    orca.panels.handle('feature.release', async ({ id, updatedAt, taskIds }) => {
      if (!Array.isArray(taskIds) || !taskIds.every(uid => typeof uid === 'string')) {
        throw workerError('invalid_params', '缺少需求任务列表')
      }
      // A production confirmation must not reuse cached remote tips or an incremental sync.
      const fresh = taskIds.length ? await syncBeforeAction() : undefined
      await writeState(async current => {
        const previous = current.features.find(feature => feature.id === id)
        if (previous?.release) return
        const tasks = current.dispatch?.items.filter(task => task.featureId === id) ?? []
        const expected = new Set(taskIds)
        if (!previous || previous.status === 'archived' || previous.updatedAt !== updatedAt ||
            tasks.length !== expected.size || tasks.some(task => !expected.has(task.uid)) ||
            (fresh && fresh.dispatch?.syncedAt !== current.dispatch?.syncedAt)) {
          throw workerError('invalid_params', '需求或关联任务已变化，请刷新看板')
        }
        const now = Date.now()
        const release = captureRelease(previous, tasks, fresh, now)
        if (typeof release === 'string') throw workerError('invalid_params', release)
        const change = updateFeature(current, { id, status: 'archived' }, now)
        change.feature.release = release
        await saveFeatureUpdate(change)
      })
      return publishSnapshot()
    }),
    orca.panels.handle('feature.update', async (input) => {
      const { nextState, feature } = await writeState(async current => {
        let change
        try {
          change = updateFeature(current, input)
        } catch (error) {
          throw workerError('invalid_params', normalizeErrorMessage(error))
        }
        return saveFeatureUpdate(change)
      })
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('feature.delete', async (input) => {
      const branchResults: string[] = []
      let failure: string | undefined
      const { nextState, deleted } = await writeState(async current => {
        const plan = pendingRemoval
        pendingRemoval = null
        if (input.removalToken !== undefined || input.deleteBranches === true) {
          let removed = 0
          let attemptedPath = ''
          try {
            if (!plan || plan.id !== input.id || plan.token !== input.removalToken || Date.now() > plan.expires) {
              throw new Error('确认已失效，请重新选择工作树')
            }
            for (const target of plan.targets) {
              const live = await inspectRemoval(current, input.id)
              if (JSON.stringify(live) !== JSON.stringify(plan.targets.slice(removed))) {
                throw new Error('工作树身份或关联已变化，请重新确认')
              }
              attemptedPath = target.path
              if (Date.now() > plan.expires) throw new Error('确认已过期，请重新确认')
              const args = ['worktree', 'rm', '--worktree', 'identity:' + target.identity]
              if (input.deleteBranches === true) args.push('--delete-branch')
              const result = await removalCommand(args)
              if (result.removing || result.removed === false) {
                throw new Error('Orca 尚未确认移除工作树，请刷新核实')
              }
              branchResults.push(target.projectName + ' · ' + target.branch + '：' + describeBranchResult(result))
              removed++
              current = detachWorkspaceFromFeature(current, input.id, target.workspaceId).state
              await saveState(orca.storage, current)
              gitCache.delete(target.workspaceId)
              attemptedPath = ''
            }
          } catch (error) {
            const detail = attemptedPath ? attemptedPath + '：' : ''
            failure = '已移除 ' + removed + ' 个 Worktree，需求已保留。' + detail + normalizeErrorMessage(error)
            return { nextState: current, deleted: false }
          }
        }
        if (current.focus?.featureId === input.id) {
          ;({ state: current } = await exitFocusOnState(current))
        }
        const { state: nextState, deleted } = deleteFeature(current, input.id)
        await saveState(orca.storage, nextState)
        return { nextState, deleted }
      })
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { deleted, snapshot, branchResults, ...(failure === undefined ? {} : { failure }) }
    })
  )

  disposables.push(
    orca.panels.handle('feature.attachWorkspaces', async (input) => {
      const workspaceIds = input.workspaceIds ?? []
      const branchRefs = input.branchRefs ?? []
      if (workspaceIds.length === 0 && branchRefs.length === 0) {
        throw workerError('invalid_params', '请选择至少一个工作区或本地分支')
      }
      const { nextState, feature } = await writeState(async current => {
        let nextState: FeatureHubStoredState
        let feature
        try {
          ;({ state: nextState, feature } = attachItemsToFeature(current, input.featureId, {
            workspaceIds,
            branchRefs
          }))
        } catch (error) {
          throw workerError('invalid_params', normalizeErrorMessage(error))
        }
        await saveState(orca.storage, nextState)
        return { nextState, feature }
      })
      const snapshot = await publishSnapshot({ refreshGit: true, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('feature.detachWorkspace', async (input) => {
      const { nextState, feature } = await writeState(async current => {
        let nextState: FeatureHubStoredState
        let feature
        try {
          ;({ state: nextState, feature } = detachWorkspaceFromFeature(
            current,
            input.featureId,
            input.workspaceId
          ))
        } catch (error) {
          throw workerError('invalid_params', normalizeErrorMessage(error))
        }
        await saveState(orca.storage, nextState)
        return { nextState, feature }
      })
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('feature.detachBranchRef', async (input) => {
      const { nextState, feature } = await writeState(async current => {
        let nextState: FeatureHubStoredState
        let feature
        try {
          ;({ state: nextState, feature } = detachBranchRefFromFeature(current, input.featureId, {
            projectId: input.projectId,
            branch: input.branch
          }))
        } catch (error) {
          throw workerError('invalid_params', normalizeErrorMessage(error))
        }
        await saveState(orca.storage, nextState)
        return { nextState, feature }
      })
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('feature.addMrLink', async (input) => {
      const { nextState, feature } = await writeState(async current => {
        let nextState: FeatureHubStoredState
        let feature
        try {
          ;({ state: nextState, feature } = addMrLinkToFeature(
            current,
            input.featureId,
            input.label,
            input.url
          ))
        } catch (error) {
          throw workerError('invalid_params', normalizeErrorMessage(error))
        }
        await saveState(orca.storage, nextState)
        return { nextState, feature }
      })
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('feature.removeMrLink', async (input) => {
      const { nextState, feature } = await writeState(async current => {
        let nextState: FeatureHubStoredState
        let feature
        try {
          ;({ state: nextState, feature } = removeMrLinkFromFeature(
            current,
            input.featureId,
            input.linkId
          ))
        } catch (error) {
          throw workerError('invalid_params', normalizeErrorMessage(error))
        }
        await saveState(orca.storage, nextState)
        return { nextState, feature }
      })
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('branch.checkout', async (input) => {
      const projectId = input.projectId?.trim()
      const branch = normalizeBranchName(input.branch)
      if (!projectId || !branch) {
        throw workerError('invalid_params', 'projectId 和 branch 均不能为空')
      }

      const [projects, wsRes] = await Promise.all([
        fetchProjects(),
        orca.host.call('workspace.list', { includeStatus: false })
      ])
      const project = projects.find((p) => p.id === projectId)
      if (!project) {
        throw workerError('invalid_params', `未找到仓库: ${projectId}`)
      }
      if (project.kind !== 'git') {
        throw workerError('invalid_params', '非 Git 仓库，不支持切换分支')
      }
      if (!isLocalHost(project.hostId)) {
        throw workerError('action_failed', '仅支持对本地仓库执行直接切分支，请使用「建 Worktree」')
      }

      const checkoutResult = await safeCheckoutBranch(project.path, branch)
      if (!checkoutResult.ok) {
        const snapshot = await buildSnapshot({ refreshGit: false })
        return {
          ok: false,
          ...(checkoutResult.dirtyCount !== undefined ? { dirtyCount: checkoutResult.dirtyCount } : {}),
          openedWorkspaceId: null,
          message: checkoutResult.message,
          snapshot
        }
      }

      const rawWorkspaces = (wsRes.workspaces ?? []).map((w) => ({
        id: w.id,
        kind: w.kind,
        projectId: w.projectId ?? null,
        path: w.path
      }))
      const mainWorkspaceId = findMainWorkspaceId(project, rawWorkspaces)

      if (mainWorkspaceId) {
        gitCache.delete(mainWorkspaceId)
      }

      let openedWorkspaceId: string | null = null
      if (mainWorkspaceId) {
        try {
          await orca.host.call('workspace.open', { workspaceId: mainWorkspaceId })
          openedWorkspaceId = mainWorkspaceId
        } catch (error) {
          orca.log(`branch.checkout: workspace.open failed for ${mainWorkspaceId}: ${normalizeErrorMessage(error)}`)
        }
      }

      const snapshot = await publishSnapshot({ refreshGit: true })
      return {
        ok: true,
        openedWorkspaceId,
        message: openedWorkspaceId
          ? `已切换 ${project.name} 到 ${branch} 并打开工作区`
          : `已切换 ${project.name} 到 ${branch}`,
        snapshot
      }
    })
  )

  disposables.push(
    orca.panels.handle('branch.createWorktree', async (input) => {
      const featureId = input.featureId?.trim()
      const projectId = input.projectId?.trim()
      const branch = normalizeBranchName(input.branch)
      if (!featureId || !projectId || !branch) {
        throw workerError('invalid_params', 'featureId、projectId 和 branch 均不能为空')
      }

      const current = await loadState(orca.storage)
      if (!current.features.some((f) => f.id === featureId)) {
        throw workerError('invalid_params', `未找到需求: ${featureId}`)
      }

      const projects = await fetchProjects()
      const project = projects.find((p) => p.id === projectId)
      if (!project) {
        throw workerError('invalid_params', `未找到仓库: ${projectId}`)
      }
      if (project.kind !== 'git') {
        throw workerError('invalid_params', '非 Git 仓库，不支持创建 Worktree')
      }

      const derivedWorktreeName = input.name?.trim() || deriveWorktreeName(branch)
      const createParams: {
        projectId: string
        hostId?: string
        name: string
        baseBranch: string
        open: boolean
      } = {
        projectId: project.id,
        name: derivedWorktreeName,
        baseBranch: branch,
        open: true
      }
      if (project.hostId && project.hostId.length > 0) {
        createParams.hostId = project.hostId
      }

      const created = await orca.host.call('workspace.create', createParams)
      const { nextState, feature } = await writeState(async current => {
        const { state: nextState, feature } = attachItemsToFeature(current, featureId, {
          workspaceIds: [created.workspaceId]
        })
        await saveState(orca.storage, nextState)
        return { nextState, feature }
      })
      const snapshot = await publishSnapshot({ refreshGit: true, stateOverride: nextState })
      return { workspaceId: created.workspaceId, feature, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('workspace.open', async (input) => {
      if (!input.workspaceId?.trim()) {
        throw workerError('invalid_params', 'workspaceId 不能为空')
      }
      const res = await orca.host.call('workspace.open', { workspaceId: input.workspaceId })
      return { opened: Boolean(res.opened) }
    })
  )

  disposables.push(
    orca.panels.handle('agent.launch', async (input) => {
      if (!input.workspaceId?.trim() || !input.agent?.trim()) {
        throw workerError('invalid_params', 'workspaceId 和 agent 均不能为空')
      }
      const workspaceId = input.workspaceId.trim()
      const surface = normalizeSurfaceParam(input.surface)
      let workspacePath: string | null = null
      if (surface === 'chat') {
        try {
          const wsRes = await orca.host.call('workspace.list', { includeStatus: false })
          const matched = (wsRes.workspaces ?? []).find((w) => w.id === workspaceId)
          if (matched?.path && isLocalHost(matched.hostId)) {
            workspacePath = matched.path
          }
        } catch (error) {
          orca.log(`agent.launch: workspace.list lookup failed: ${normalizeErrorMessage(error)}`)
        }
      }
      const launched = await launchAgentWithSurface(
        {
          workspaceId,
          workspacePath,
          agent: input.agent.trim(),
          prompt: input.prompt?.trim() || undefined,
          surface,
          focus: true
        },
        {
          host: orca.host,
          log: orca.log
        }
      )
      return {
        surface: launched.surface,
        terminalId: launched.terminalId,
        sessionId: launched.sessionId,
        fellBackToTerminal: launched.fellBackToTerminal,
        message: launched.message
      }
    })
  )

  disposables.push(
    orca.panels.handle('feature.batchCreateWorktrees', async (input) => {
      const branchName = normalizeBranchName(input.branchName)
      if (!branchName) {
        throw workerError('invalid_params', '分支名称不能为空')
      }
      const uniqueProjectIds = [...new Set((input.projectIds ?? []).map(id => id.trim()).filter(Boolean))]
      if (uniqueProjectIds.length === 0) {
        throw workerError('invalid_params', '请至少选择一个 Git 仓库')
      }

      const feature = await writeState(async state => {
        if (input.featureId) {
          const existing = state.features.find(f => f.id === input.featureId)
          if (!existing) throw workerError('invalid_params', `未找到需求: ${input.featureId}`)
          return existing
        }
        const created = createFeature(state, { name: input.featureName?.trim() || branchName })
        await saveState(orca.storage, created.state)
        return created.feature
      })
      const snapshot = await buildSnapshot({ cachedOnly: true })
      const projects = new Map(snapshot.projects.map(p => [p.id, p]))
      const baseBranch = input.baseBranch?.trim()
      const jobId = `batch-${Date.now()}-${++jobSequence}`
      const results: BatchCreateRepoResult[] = uniqueProjectIds.map(projectId => {
        const project = projects.get(projectId)
        const result: BatchCreateRepoResult = {
          projectId, projectName: project?.name ?? projectId, ok: false, status: 'creating'
        }
        if (!project || project.kind !== 'git') {
          result.status = 'failed'
          result.error = project ? '非 Git 仓库，不支持创建分支工作区' : '仓库不存在'
          return result
        }
        const key = JSON.stringify([projectId, branchName])
        if (creating.has(key)) {
          result.status = 'skipped'
          result.error = '该分支正在创建，已跳过重复请求'
          return result
        }
        creating.add(key)
        queue.push(async () => {
          try {
            const { workspaces } = await orca.host.call('workspace.list', { includeStatus: false })
            const existing = workspaces.find(w => w.kind === 'worktree' &&
              w.projectId === projectId && normalizeBranchName(w.branch) === branchName)
            const workspaceId = existing?.id ?? (await orca.host.call('workspace.create', {
              projectId, name: branchName,
              ...(project.hostId ? { hostId: project.hostId } : {}),
              ...(baseBranch ? { baseBranch } : {})
            })).workspaceId
            await writeState(async current => {
              const { state } = attachItemsToFeature(current, feature.id, { workspaceIds: [workspaceId] })
              await saveState(orca.storage, state)
            })
            result.workspaceId = workspaceId
            result.ok = true
            result.status = existing ? 'skipped' : 'success'
            if (existing) result.error = '分支已存在，已复用 Worktree'
          } catch (error) {
            result.status = 'failed'
            result.error = normalizeErrorMessage(error)
          } finally {
            creating.delete(key)
          }
          await publishSnapshot()
        })
        return result
      })
      jobs.push({ jobId, featureId: feature.id, branchName, results })
      while (jobs.length > 20) {
        const completed = jobs.findIndex(job => job.results.every(r => r.status !== 'creating'))
        if (completed < 0 || completed === jobs.length - 1) break
        jobs.splice(completed, 1)
      }
      snapshot.batchJobs = copyJobs()
      lastPublished = ++publishSequence
      notifyPanels(snapshot)
      pump()
      return { jobId, feature, results: results.map(r => ({ ...r })), snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('focus.enter', async (input) => {
      const { nextState } = await writeState(async current => {
        const feature = current.features.find((f) => f.id === input.featureId)
        if (!feature) {
          throw workerError('invalid_params', `未找到需求: ${input.featureId}`)
        }

        const [projects, wsRes] = await Promise.all([
          fetchProjects(),
          orca.host.call('workspace.list', { includeStatus: false })
        ])
        const wsMap = new Map((wsRes.workspaces ?? []).map((w) => [w.id, w]))
        const projectMap = new Map(projects.map((p) => [p.id, p]))

        const targetProjectIds = new Set<string>()
        const targetHosts = new Set<string>()

        for (const wsId of feature.workspaceIds) {
          const ws = wsMap.get(wsId)
          if (!ws?.projectId) continue
          const project = projectMap.get(ws.projectId)
          if (!project || project.kind !== 'git') continue
          targetProjectIds.add(project.id)
          targetHosts.add(normalizeHostKey(project.hostId))
        }

        for (const ref of feature.branchRefs ?? []) {
          const project = projectMap.get(ref.projectId)
          if (!project || project.kind !== 'git') continue
          targetProjectIds.add(project.id)
          targetHosts.add(normalizeHostKey(project.hostId))
        }

        if (targetProjectIds.size === 0) {
          throw workerError('action_failed', '该需求暂未关联任何 Git 仓库，无法开启专注模式')
        }

        // Preserve the original pre-focus snapshot when switching between features.
        const snapshotRecord: Record<string, FocusProjectSnapshot> = current.focus
          ? { ...current.focus.snapshot }
          : {}

        for (const project of projects) {
          if (project.kind !== 'git') continue
          if (!targetHosts.has(normalizeHostKey(project.hostId))) continue
          if (!(project.id in snapshotRecord)) {
            snapshotRecord[project.id] = {
              hostId: project.hostId ?? null,
              hidden: Boolean(project.hidden)
            }
          }
        }

        // If switching from another host that is no longer targeted, restore its original hidden state.
        if (current.focus) {
          for (const [projectId, entry] of Object.entries(snapshotRecord)) {
            if (!targetHosts.has(normalizeHostKey(entry.hostId))) {
              const params: { projectId: string; hostId?: string; hidden: boolean } = {
                projectId,
                hidden: entry.hidden
              }
              if (typeof entry.hostId === 'string' && entry.hostId.length > 0) {
                params.hostId = entry.hostId
              }
              await orca.host.call('project.setHidden', params)
            }
          }
        }

        // Hide unrelated git projects and unhide target git projects on matching hosts;
        // NEVER touch kind === 'folder' projects.
        for (const project of projects) {
          if (project.kind !== 'git') continue
          if (!targetHosts.has(normalizeHostKey(project.hostId))) continue
          const desiredHidden = !targetProjectIds.has(project.id)
          const params: { projectId: string; hostId?: string; hidden: boolean } = {
            projectId: project.id,
            hidden: desiredHidden
          }
          if (project.hostId && project.hostId.length > 0) {
            params.hostId = project.hostId
          }
          await orca.host.call('project.setHidden', params)
        }

        const nextState: FeatureHubStoredState = {
          ...current,
          focus: {
            featureId: feature.id,
            snapshot: snapshotRecord
          }
        }
        await saveState(orca.storage, nextState)
        return { nextState }
      })
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { focus: snapshot.focus, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('focus.exit', async () => {
      const { nextState, restoredCount } = await writeState(async current => {
        const { state: nextState, restoredCount } = await exitFocusOnState(current)
        await saveState(orca.storage, nextState)
        return { nextState, restoredCount }
      })
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { restoredCount, snapshot }
    })
  )

  disposables.push(
    orca.panels.handle('feature.previewContext', async (input) => {
      const featureId = input.featureId?.trim()
      if (!featureId) {
        throw workerError('invalid_params', 'featureId 不能为空')
      }
      const current = await loadState(orca.storage)
      const feature = current.features.find((f) => f.id === featureId)
      if (!feature) {
        throw workerError('invalid_params', `未找到需求: ${featureId}`)
      }

      const includeGit = input.includeGit ?? true
      const includeConversations = input.includeConversations ?? true
      const { targets, availableTargets, defaultTargetWorkspaceId } =
        await resolveFeatureContextTargets(feature)

      const summary = await collectFeatureContext(feature, targets, {
        includeGit,
        includeConversations,
        execOrcaCli: activeOrcaCliExec
      })
      const initialBuilt = buildCrossRepoPrompt(summary, {
        includeGit,
        includeConversations
      })
      const contextFilePath = await writeCrossRepoContextFile(feature.id, initialBuilt.fullMarkdown)

      return {
        featureId: feature.id,
        repoCount: summary.repoCount,
        commitCount: summary.commitCount,
        dirtyRepoCount: summary.dirtyRepoCount,
        conversationCount: summary.conversationCount,
        defaultTargetWorkspaceId,
        availableTargets,
        previewMarkdown: initialBuilt.fullMarkdown,
        contextFilePath
      }
    })
  )

  let botCache: { expires: number; bots: BotInfo[] } | null = null
  disposables.push(orca.panels.handle('bot.list', async () => {
    if (botCache && Date.now() < botCache.expires) return botCache.bots
    const bots = await listBots().catch(() => [])
    botCache = { expires: Date.now() + 5000, bots }
    return bots
  }))

  disposables.push(
    orca.panels.handle('feature.launchCrossAgent', async (input) => {
      const featureId = input.featureId?.trim()
      const isBot = input.surface === 'bot'
      const botName = input.botName?.trim()
      const agent = input.agent?.trim() || (isBot ? botName : null)
      if (!featureId || !agent) {
        throw workerError('invalid_params', 'featureId 和 agent 均不能为空')
      }
      const requestedSurface = isBot ? 'bot' : normalizeSurfaceParam(input.surface)

      const current = await loadState(orca.storage)
      if (isBot && current.dispatch?.items.some(item => item.featureId === featureId)) {
        throw workerError('invalid_params', '请点击需求卡的「跨仓联调」新建专属会话')
      }
      const feature = current.features.find((f) => f.id === featureId)
      if (!feature) {
        throw workerError('invalid_params', `未找到需求: ${featureId}`)
      }

      const includeGit = input.includeGit ?? true
      const includeConversations = input.includeConversations ?? true
      const userPrompt = input.userPrompt?.trim() || undefined

      const { targets, checkedOutTargets, fallbackTargets, wsById } =
        await resolveFeatureContextTargets(feature)

      const requestedTargetId = input.targetWorkspaceId?.trim() || null
      const targetWorkspaceId =
        requestedTargetId ??
        checkedOutTargets[0]?.workspaceId ??
        fallbackTargets[0]?.workspaceId ??
        null

      const summary = await collectFeatureContext(feature, targets, {
        includeGit,
        includeConversations,
        execOrcaCli: activeOrcaCliExec
      })
      const maxInlineChars =
        requestedSurface === 'chat' ? MAX_CHAT_CLI_PROMPT_CHARS : undefined
      const initialBuilt = buildCrossRepoPrompt(summary, {
        userPrompt,
        includeGit,
        includeConversations,
        maxInlineChars
      })
      const contextFilePath = await writeCrossRepoContextFile(
        isBot ? `${feature.id}-${Date.now()}-${Math.random().toString(36).slice(2)}` : feature.id,
        initialBuilt.fullMarkdown
      )
      async function bind(crossAgent: FeatureCrossAgent) {
        return writeState(async latest => {
          const updated = setFeatureCrossAgent(latest, featureId, crossAgent)
          await saveState(orca.storage, updated.state)
          return updated
        })
      }
      if (requestedSurface === 'bot') {
        if (!botName) throw workerError('invalid_params', '请选择 Bot')
        if (!contextFilePath) throw workerError('action_failed', '无法写入 Bot 上下文文件')
        const launchedAt = Date.now()
        await botCommand([
          'orchestration', 'send', '--from', 'FH', '--to', `bot:${botName}`,
          '--chat', 'new', '--type', 'handoff', '--subject', feature.name, '--body-file', contextFilePath
        ], 10000)
        const chatId = await findBotChat(botName, feature.name, launchedAt)
        const crossAgent: FeatureCrossAgent = {
          surface: 'bot', botName, chatId, agent, launchedAt, contextFilePath,
          workspaceId: targetWorkspaceId ?? '', hostWorkspaceName: botName, terminalId: null
        }
        const updated = await bind(crossAgent)
        let message = `已交给 Bot · ${botName}，暂未找到新会话，请勿重复发送`
        if (chatId) {
          try {
            await openBotChat(botName, chatId)
            message = `已切换到 Bot · ${botName} 的需求会话`
          } catch {
            message = `已交给 Bot · ${botName}，打开失败，请点击「切回跨仓会话」重试`
          }
        }
        return {
          feature: updated.feature, crossAgent, contextFilePath, fellBackToTerminal: false,
          message, snapshot: await publishSnapshot()
        }
      }
      if (!targetWorkspaceId) {
        throw workerError('invalid_params', '该需求下暂无可用的宿主工作区，请先关联或检出至少一个仓库')
      }
      const targetWs = wsById.get(targetWorkspaceId)
      if (!targetWs) {
        throw workerError('invalid_params', `目标宿主工作区不存在或已离线: ${targetWorkspaceId}`)
      }

      const finalBuilt = buildCrossRepoPrompt(summary, {
        userPrompt,
        contextFilePath,
        includeGit,
        includeConversations,
        maxInlineChars
      })

      const launched = await launchAgentWithSurface(
        {
          workspaceId: targetWorkspaceId,
          workspacePath: isLocalHost(targetWs.hostId) ? targetWs.path : null,
          agent,
          prompt: finalBuilt.inlinePrompt,
          surface: requestedSurface,
          focus: true
        },
        {
          host: orca.host,
          log: orca.log
        }
      )

      const hostWorkspaceName = targetWs.branch
        ? `${targetWs.projectName} · ${targetWs.branch}`
        : targetWs.projectName

      const crossAgent: FeatureCrossAgent = {
        workspaceId: targetWorkspaceId,
        terminalId: launched.terminalId,
        agent,
        launchedAt: Date.now(),
        hostWorkspaceName,
        contextFilePath,
        surface: launched.surface,
        sessionId: launched.sessionId
      }

      const { state: nextState, feature: updatedFeature } = await bind(crossAgent)

      const surfaceLabel = launched.surface === 'chat' ? '聊天 (Chat)' : 'CLI (终端)'
      const message = launched.fellBackToTerminal
        ? `已在「${hostWorkspaceName}」启动跨仓 ${agent} 会话（${launched.message}）`
        : `已在「${hostWorkspaceName}」以${surfaceLabel}模式启动跨仓 ${agent} 会话`

      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return {
        feature: updatedFeature,
        crossAgent,
        contextFilePath,
        fellBackToTerminal: launched.fellBackToTerminal,
        message,
        snapshot
      }
    })
  )

  disposables.push(
    orca.panels.handle('feature.focusCrossAgent', async (input) => {
      const featureId = input.featureId?.trim()
      if (!featureId) {
        throw workerError('invalid_params', 'featureId 不能为空')
      }
      const current = await loadState(orca.storage)
      const feature = current.features.find((f) => f.id === featureId)
      if (!feature) {
        throw workerError('invalid_params', `未找到需求: ${featureId}`)
      }
      const crossAgent = feature.crossAgent
      if (!crossAgent) {
        throw workerError('action_failed', '该需求尚未绑定跨仓智能体会话')
      }

      if (crossAgent.surface === 'bot') {
        const { botName, chatId } = crossAgent
        if (!botName || !chatId) throw workerError('action_failed', '缺少 Bot 会话 ID，请从 Bot 会话列表打开')
        await openBotChat(botName, chatId)
        return {
          ok: true, focusedTerminal: false, fellBackToWorkspace: false,
          message: `已切回 Bot · ${botName} 的需求会话`
        }
      }
      if (crossAgent.surface === 'chat' || !crossAgent.terminalId) {
        await orca.host.call('workspace.open', { workspaceId: crossAgent.workspaceId })
        return {
          ok: true,
          focusedTerminal: false,
          fellBackToWorkspace: false,
          message: '已切换到跨仓聊天所在工作区'
        }
      }

      if (orca.host.has('terminal.focus')) {
        try {
          const res = await orca.host.call('terminal.focus', {
            terminalId: crossAgent.terminalId
          })
          if (res?.focused) {
            return {
              ok: true,
              focusedTerminal: true,
              fellBackToWorkspace: false,
              message: `已切回跨仓会话（${crossAgent.agent} · ${crossAgent.hostWorkspaceName}）`
            }
          }
        } catch (error) {
          orca.log(`feature.focusCrossAgent: terminal.focus failed: ${normalizeErrorMessage(error)}`)
        }
      }

      await orca.host.call('workspace.open', { workspaceId: crossAgent.workspaceId })
      return {
        ok: true,
        focusedTerminal: false,
        fellBackToWorkspace: true,
        message: `原会话终端已关闭或不可聚焦，已切回宿主工作区「${crossAgent.hostWorkspaceName}」`
      }
    })
  )

  disposables.push(
    orca.panels.handle('feature.clearCrossAgent', async (input) => {
      const featureId = input.featureId?.trim()
      if (!featureId) {
        throw workerError('invalid_params', 'featureId 不能为空')
      }
      const { nextState, feature } = await writeState(async current => {
        let nextState: FeatureHubStoredState
        let feature: FeatureGroup
        try {
          ;({ state: nextState, feature } = setFeatureCrossAgent(current, featureId, null))
        } catch (error) {
          throw workerError('invalid_params', normalizeErrorMessage(error))
        }
        await saveState(orca.storage, nextState)
        return { nextState, feature }
      })
      const snapshot = await publishSnapshot({ refreshGit: false, stateOverride: nextState })
      return { feature, snapshot }
    })
  )

  // --- Event Subscriptions ---

  async function handleEventRefresh(refreshGit: boolean): Promise<void> {
    scheduleDispatch()
    if (inFlightRefresh) {
      await inFlightRefresh.catch(() => undefined)
    }
    const run = publishSnapshot({ refreshGit }).finally(() => {
      if (inFlightRefresh === run) {
        inFlightRefresh = null
      }
    })
    inFlightRefresh = run
    await run
  }

  disposables.push(
    orca.events.on('workspace.created', async () => {
      await handleEventRefresh(true)
    })
  )

  disposables.push(
    orca.events.on('workspace.removed', async (payload) => {
      const idsToRemove = new Set<string>([payload.workspaceId])
      if (payload.workspaceListId) {
        idsToRemove.add(payload.workspaceListId)
      }
      if (pendingRemoval?.targets.some(target => idsToRemove.has(target.workspaceId))) {
        pendingRemoval = null
      }
      for (const id of idsToRemove) {
        gitCache.delete(id)
      }
      await writeState(async current => {
        const { state: nextState, changed } = removeWorkspaceFromAllFeatures(current, idsToRemove)
        if (changed) {
          await saveState(orca.storage, nextState)
        }
      })
      await handleEventRefresh(false)
    })
  )

  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleRefresh(): void {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      void handleEventRefresh(false).catch(error => orca.log(normalizeErrorMessage(error)))
    }, 300)
  }
  disposables.push(
    orca.events.on('workspace.changed', scheduleRefresh),
    orca.events.on('agent.status.changed', scheduleRefresh),
    { dispose: () => clearTimeout(refreshTimer) }
  )

  // Sync status bar once on worker startup: hide when unfocused, or restore badge if focus was persisted.
  void loadState(orca.storage)
    .then(async (state) => {
      if (!state.focus) {
        if (orca.host.has('statusBar.update')) {
          await orca.host.call('statusBar.update', { id: STATUS_BAR_ID, visible: false })
        }
        return
      }
      const snapshot = await buildSnapshot({ refreshGit: false, stateOverride: state })
      await syncStatusBar(snapshot)
    })
    .catch(() => undefined)

  activeDisposables.push(...disposables)
}

export function deactivate(): void {
  while (activeDisposables.length > 0) {
    const disposable = activeDisposables.pop()
    try {
      disposable?.dispose()
    } catch {
      // Ignore cleanup errors on shutdown.
    }
  }
}
