// Components sidebar panel for 需求分发看板 (local.dispatch-feature-hub).
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  Code,
  EmptyState,
  Heading,
  IconButton,
  Input,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  shell,
  Skeleton,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  Toolbar,
  update,
  type CheckboxProps,
  type PanelContext,
  type Tone
} from 'orca'
import { jsx } from 'orca/jsx-runtime'
import { coverage, integrationProjects, isCanceled, parseScope } from './dispatch-scope'
import { beijingTime, deliveryProgress, deliveryView, pendingIntegration, releasedAt, releaseLabel, type DeliveryStage } from './delivery'
import type {
  AgentState,
  AgentSurface,
  BotInfo,
  DashboardSnapshot,
  DispatchTask,
  FeatureBranchRef,
  FeatureContextPreview,
  FeatureGroup,
  MergeTarget,
  FeatureStatus,
  ProjectSnapshot,
  WorkspaceSnapshot
} from './protocol'

type FeedbackState = {
  tone: Tone
  title: string
  details?: string[]
  featureId?: string
} | null

// --- Keyed Atoms (survive hot reload) ---
const snapshotAtom = atom<DashboardSnapshot | null>('hub.snapshot', null)
const syncingAtom = atom(false)
const detailsAtom = atom('dispatch.details', '')
const queueAtom = atom<'pending' | 'ignored' | ''>('dispatch.queue', '')
const queuePageAtom = atom('dispatch.queuePage', 0)
const featurePageAtom = atom('dispatch.featurePage', 0)
const openingIntegrationAtom = atom<string | null>(null)
const integrationResultAtom = atom<{ token: string; body: string } | null>(null)
const loadingAtom = atom<boolean>('hub.loading', true)
const busyAtom = atom<boolean>('hub.busy', false)
const searchAtom = atom<string>('hub.search', '')
const tabAtom = atom<'active' | 'archived'>('hub.tab', 'active', { persist: 'plugin' })
const feedbackAtom = atom<FeedbackState>(null)
const mergeTargetLabels = { release: '预发', master: '生产' }
const mergeTargetAtom = atom<Record<string, MergeTarget>>('hub.mergeTarget', {})
const mergingAtom = atom<{ featureId: string; target: MergeTarget } | null>(null)
const removalAtom = atom<{ token: string; targets: string[]; deleteBranches?: boolean } | null>('hub.removal', null)
const confirmDeleteAtom = atom<string | null>('hub.confirmDelete', null)

let botRequestSeq = 0
const botsAtom = atom<BotInfo[] | null>('cross.bots', null)
const botNameAtom = atom('cross.botName', '')

// Cross-repo context agent drawer atoms
const crossAgentDrawerFeatureIdAtom = atom<string | null>('hub.crossAgentDrawerFeatureId', null, {
  persist: 'plugin'
})
const crossPreviewAtom = atom<FeatureContextPreview | null>('cross.preview', null)
const crossPreviewLoadingAtom = atom<boolean>('cross.previewLoading', false)
const crossPreviewErrorAtom = atom<string | null>('cross.previewError', null)
const crossIncludeGitAtom = atom<boolean>('cross.includeGit', true)
const crossIncludeConversationsAtom = atom<boolean>('cross.includeConversations', true)
const crossShowPreviewAtom = atom<boolean>('cross.showPreview', false)
const crossUserPromptAtom = atom<string>('cross.userPrompt', '')

let crossPreviewRequestSeq = 0

// --- Helpers ---
function branchKey(projectId: string, branch: string): string {
  return `${projectId}::${branch}`
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return String(error)
}

function statusMeta(status: FeatureStatus): { label: string; tone: Tone } {
  switch (status) {
    case 'in-progress':
      return { label: '进行中', tone: 'accent' }
    case 'testing':
      return { label: '测试中', tone: 'warning' }
    case 'merging':
      return { label: '待合并', tone: 'success' }
    case 'archived':
      return { label: '已归档', tone: 'neutral' }
  }
}

function agentStateMeta(state: AgentState): { label: string; tone: Tone } {
  switch (state) {
    case 'working':
      return { label: '运行中', tone: 'accent' }
    case 'permission':
      return { label: '待确认', tone: 'warning' }
    case 'done':
      return { label: '已完成', tone: 'success' }
    case 'active':
      return { label: '活跃', tone: 'neutral' }
    case 'inactive':
      return { label: '空闲', tone: 'neutral' }
  }
}

function surfaceBadgeMeta(surface: AgentSurface | undefined): { label: string; tone: Tone } {
  return surface === 'chat'
    ? { label: '聊天', tone: 'accent' }
    : { label: 'CLI', tone: 'neutral' }
}

function matchesSearch(
  feature: FeatureGroup,
  query: string,
  workspaces: Record<string, WorkspaceSnapshot>,
  projectById: ReadonlyMap<string, ProjectSnapshot>
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  if (feature.name.toLowerCase().includes(q)) return true
  if (feature.notes.toLowerCase().includes(q)) return true
  for (const wsId of feature.workspaceIds) {
    const ws = workspaces[wsId]
    if (!ws) continue
    if (ws.projectName.toLowerCase().includes(q)) return true
    if (ws.branch && ws.branch.toLowerCase().includes(q)) return true
    if (ws.name.toLowerCase().includes(q)) return true
  }
  for (const ref of feature.branchRefs ?? []) {
    if (ref.branch.toLowerCase().includes(q)) return true
    const project = projectById.get(ref.projectId)
    if (project && project.name.toLowerCase().includes(q)) return true
  }
  return false
}

function closeCrossAgentDrawer(): void {
  crossPreviewRequestSeq += 1
  set(crossAgentDrawerFeatureIdAtom, null)
  set(crossPreviewAtom, null)
  set(crossPreviewLoadingAtom, false)
  set(crossPreviewErrorAtom, null)
  set(crossShowPreviewAtom, false)
  set(crossUserPromptAtom, '')
}

function showError(title: string, error: unknown, featureId?: string): void {
  set(feedbackAtom, {
    tone: 'danger',
    title,
    featureId,
    details: [errorMessage(error)]
  })
}

function renderFeedback(feedback: NonNullable<FeedbackState>) {
  return (
    <Callout tone={feedback.tone} title={feedback.title}>
      <Stack gap="xs">
        {feedback.details?.map((line, index) => <Text key={index} size="xs">{line}</Text>)}
        <Row justify="end">
          <Button size="xs" variant="ghost" onPress={() => set(feedbackAtom, null)}>关闭提示</Button>
        </Row>
      </Stack>
    </Callout>
  )
}

async function runAction<T>(fn: () => Promise<T>, errorTitle = '操作失败', featureId?: string): Promise<T | undefined> {
  set(busyAtom, true)
  try {
    return await fn()
  } catch (error) {
    showError(errorTitle, error, featureId)
    return undefined
  } finally {
    set(busyAtom, false)
  }
}

function showSnapshot(next: DashboardSnapshot) {
  const current = read(snapshotAtom)
  if (current && next.updatedAt < current.updatedAt) return
  const archived = next.features.filter(feature => feature.release?.automatic &&
    current?.features.some(prev => prev.id === feature.id && prev.status !== 'archived'))
  if (archived.length) {
    if (archived.some(f => f.id === read(crossAgentDrawerFeatureIdAtom))) closeCrossAgentDrawer()
    const title = archived.length === 1 ? '「' + archived[0].name + '」' : archived.length + ' 个需求'
    set(feedbackAtom, { tone: 'success', title: title + '已合入 master，已自动归档' })
  }
  set(snapshotAtom, next)
  set(loadingAtom, false)
}

async function syncTasks(): Promise<void> {
  if (read(syncingAtom)) return
  set(syncingAtom, true)
  try {
    showSnapshot(await plugin.request('dispatch.sync', undefined, { timeoutMs: 120000 }))
  } catch (error) {
    showError('读取分发任务失败', error)
  } finally {
    set(syncingAtom, false)
  }
}

async function refreshSnapshot(refreshGit: boolean, manual = false): Promise<void> {
  set(busyAtom, true)
  try {
    const next = await plugin.request('hub.snapshot', { refreshGit }, { timeoutMs: 120000 })
    showSnapshot(next)
    if (next.dispatch || (next.dispatchError !== undefined &&
        (manual || Object.values(next.workspaces).some(ws => ws.id.startsWith('identity:wt2:local:'))))) {
      void syncTasks()
    }
  } catch (error) {
    set(loadingAtom, false)
    showError('刷新状态失败', error)
  } finally {
    set(busyAtom, false)
  }
}

// --- Actions ---
async function loadCrossAgentPreview(
  featureId: string,
  options?: { includeGit?: boolean; includeConversations?: boolean }
): Promise<void> {
  const seq = (crossPreviewRequestSeq += 1)
  const includeGit = options?.includeGit ?? read(crossIncludeGitAtom)
  const includeConversations = options?.includeConversations ?? read(crossIncludeConversationsAtom)

  set(crossPreviewLoadingAtom, true)
  set(crossPreviewErrorAtom, null)
  try {
    const preview = await plugin.request('feature.previewContext', {
      featureId,
      includeGit,
      includeConversations
    })
    if (seq !== crossPreviewRequestSeq || read(crossAgentDrawerFeatureIdAtom) !== featureId) {
      return
    }
    set(crossPreviewAtom, preview)
    set(crossPreviewLoadingAtom, false)
  } catch (error) {
    if (seq !== crossPreviewRequestSeq || read(crossAgentDrawerFeatureIdAtom) !== featureId) {
      return
    }
    set(crossPreviewErrorAtom, errorMessage(error))
    set(crossPreviewLoadingAtom, false)
  }
}

function toggleCrossAgentDrawer(featureId: string): void {
  if (read(crossAgentDrawerFeatureIdAtom) === featureId) {
    closeCrossAgentDrawer()
    return
  }
  set(feedbackAtom, null)
  set(crossIncludeGitAtom, true)
  set(crossIncludeConversationsAtom, true)
  set(crossShowPreviewAtom, false)
  set(crossUserPromptAtom, '')
  set(crossPreviewAtom, null)
  set(crossPreviewErrorAtom, null)
  set(crossAgentDrawerFeatureIdAtom, featureId)
  void loadBots(featureId)
  void loadCrossAgentPreview(featureId, { includeGit: true, includeConversations: true })
}

function handleToggleCrossContextOption(
  featureId: string,
  which: 'git' | 'conversations',
  checked: boolean
): void {
  if (which === 'git') {
    set(crossIncludeGitAtom, checked)
  } else {
    set(crossIncludeConversationsAtom, checked)
  }
  void loadCrossAgentPreview(featureId, {
    includeGit: which === 'git' ? checked : read(crossIncludeGitAtom),
    includeConversations:
      which === 'conversations' ? checked : read(crossIncludeConversationsAtom)
  })
}

async function handleLaunchCrossAgentSubmit(featureId: string): Promise<void> {
  const bot = read(botsAtom)?.find(b => b.name === read(botNameAtom))
  if (!bot) return
  const userPrompt = read(crossUserPromptAtom).trim()
  const includeGit = read(crossIncludeGitAtom)
  const includeConversations = read(crossIncludeConversationsAtom)

  const res = await runAction(() =>
    plugin.request('feature.launchCrossAgent', {
      featureId,
      surface: 'bot',
      botName: bot.name,
      agent: bot.agent,
      ...(userPrompt ? { userPrompt } : {}),
      includeGit,
      includeConversations
    })
  )
  if (res) {
    set(snapshotAtom, res.snapshot)
    closeCrossAgentDrawer()
    set(feedbackAtom, {
      tone: res.crossAgent.chatId ? 'success' : 'warning',
      title: res.message || `已交给 Bot · ${bot.name}`
    })
  }
}

async function handleFocusCrossAgent(featureId: string): Promise<void> {
  const res = await runAction(() => plugin.request('feature.focusCrossAgent', { featureId }))
  if (res) {
    set(feedbackAtom, {
      tone: res.fellBackToWorkspace ? 'warning' : 'success',
      title: res.message
    })
  }
}

async function handleClearCrossAgent(featureId: string): Promise<void> {
  const res = await runAction(() => plugin.request('feature.clearCrossAgent', { featureId }))
  if (res) {
    set(snapshotAtom, res.snapshot)
    set(feedbackAtom, {
      tone: 'neutral',
      title: `已解绑「${res.feature.name}」的跨仓会话`
    })
  }
}

async function handleCheckoutBranch(projectId: string, branch: string): Promise<void> {
  const res = await runAction(() =>
    plugin.request('branch.checkout', { projectId, branch })
  )
  if (res) {
    set(snapshotAtom, res.snapshot)
    set(feedbackAtom, {
      tone: res.ok ? 'success' : res.dirtyCount ? 'warning' : 'danger',
      title: res.message
    })
  }
}

async function handleCreateWorktreeFromBranch(
  featureId: string,
  projectId: string,
  branch: string
): Promise<void> {
  const res = await runAction(() =>
    plugin.request('branch.createWorktree', { featureId, projectId, branch })
  )
  if (res) {
    set(snapshotAtom, res.snapshot)
    set(feedbackAtom, {
      tone: 'success',
      title: `已基于分支「${branch}」创建独立 Worktree 并打开`
    })
  }
}

async function handleOpenSession(ws: WorkspaceSnapshot, task?: DispatchTask) {
  if (read(busyAtom)) return
  set(feedbackAtom, null)
  await runAction(() => plugin.request('session.open', {
    workspaceId: ws.id, path: ws.path, branch: ws.branch,
    ...(task ? { uid: task.uid } : {})
  }, { timeoutMs: 60000 }))
}

async function handleOpenLink(url: string): Promise<void> {
  try {
    await shell.openExternal(url)
  } catch (error) {
    showError('无法打开外部链接', error)
  }
}

async function handleArchiveToggle(feature: FeatureGroup): Promise<void> {
  const nextStatus: FeatureStatus = feature.status === 'archived'
    ? feature.release?.previousStatus ?? 'in-progress' : 'archived'
  const res = await runAction(() =>
    plugin.request('feature.update', { id: feature.id, status: nextStatus })
  )
  if (res) {
    showSnapshot(res.snapshot)
    closeCrossAgentDrawer()
    set(feedbackAtom, {
      tone: 'neutral',
      title: nextStatus === 'archived' ? `已归档「${feature.name}」` : `已恢复「${feature.name}」`
    })
  }
}

async function handleDeleteFeature(featureId: string): Promise<void> {
  if (read(busyAtom) || read(confirmDeleteAtom) !== featureId) return
  const removal = read(removalAtom)
  const res = await runAction(() => plugin.request('feature.delete', {
    id: featureId,
    ...(removal ? { removalToken: removal.token } : {}),
    ...(removal?.deleteBranches ? { deleteBranches: true } : {})
  }))
  set(removalAtom, null)
  set(confirmDeleteAtom, null)
  if (res) {
    set(snapshotAtom, res.snapshot)
    set(feedbackAtom, {
      tone: res.failure ? 'danger' : 'neutral',
      title: res.failure ?? (removal ? '已删除需求及关联 Worktree' : '已删除需求'),
      details: res.branchResults ?? []
    })
  }
}

async function handleEnterFocus(featureId: string): Promise<void> {
  const res = await runAction(() => plugin.request('focus.enter', { featureId }))
  if (res) {
    set(snapshotAtom, res.snapshot)
    if (res.focus) {
      set(feedbackAtom, {
        tone: 'accent',
        title: `已专注「${res.focus.featureName}」，隐藏 ${res.focus.hiddenCount} 个无关仓`
      })
    }
  }
}

async function handleExitFocus(): Promise<void> {
  const res = await runAction(() => plugin.request('focus.exit'))
  if (res) {
    set(snapshotAtom, res.snapshot)
    set(feedbackAtom, {
      tone: 'success',
      title: `已退出专注模式，恢复 ${res.restoredCount} 个仓库显示状态`
    })
  }
}

function renderWorkspaceRow(
  workspaceId: string,
  snapshot: DashboardSnapshot,
  tasks: DispatchTask[],
  busy: boolean,
  progress?: ReturnType<typeof deliveryProgress>
) {
  const ws = snapshot.workspaces[workspaceId]
  if (!ws) {
    return <Text key={workspaceId} size="xs" muted>工作区已离线或移除（{workspaceId}）</Text>
  }
  const agent = agentStateMeta(ws.agent.state)
  const git = ws.git
  const changes = git ? Math.max(0, git.dirtyCount - (git.gateReportCount ?? 0)) : 0
  const selected = tasks.find(task => task.uid === read(detailsAtom))
  const latest = tasks.slice().sort((a, b) =>
    (b.attempts[0]?.startedAt ?? b.changedAt) - (a.attempts[0]?.startedAt ?? a.changedAt)
  )[0]

  return (
    <Box key={ws.id} border={ws.isFocused ? 'accent' : true} radius="sm" padding="xs" gap="xs" background="muted">
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow minWidth={0}>
          <Text size="sm" weight="semibold" truncate>{ws.projectName}</Text>
        </Box>
        {ws.isFocused ? <Badge tone="accent">当前</Badge> : null}
        <Button size="xs" variant="outline" tone="accent" icon="bot" disabled={busy}
          onPress={() => handleOpenSession(ws, selected ?? latest)}>
          打开会话
        </Button>
      </Row>
      <Code>{ws.branch || ws.name}</Code>
      <Row gap="xs" align="center" wrap>
        <Badge tone={agent.tone}>
          {ws.agent.activeAgentName ? ws.agent.activeAgentName + ':' + agent.label : agent.label}
        </Badge>
        {git?.error ? <Badge tone="danger">Git 异常</Badge> : git ? (
          <Row gap="xs" align="center" wrap>
            <Badge tone={changes ? 'warning' : 'success'}>
              {changes ? '改动 ' + changes : git.gateReportCount ? '仅有验证报告' : '干净'}
            </Badge>
            {git.ahead ? <Badge tone="accent">{'↑' + git.ahead}</Badge> : null}
            {git.behind ? <Badge tone="warning">{'↓' + git.behind}</Badge> : null}
          </Row>
        ) : null}
      </Row>
      {tasks.map(item => renderTask(item, snapshot, busy, true, progress))}
    </Box>
  )
}

function renderLocalBranchRow(
  featureId: string,
  ref: FeatureBranchRef,
  project: ProjectSnapshot | undefined,
  busy: boolean
) {
  const key = branchKey(ref.projectId, ref.branch)
  const projectName = project?.name || ref.projectId

  return (
    <Box key={`ref:${key}`} border radius="sm" padding="xs" gap="xs" background="muted">
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow minWidth={0}>
          <Text size="xs" weight="semibold" truncate>
            {projectName}
          </Text>
        </Box>
      </Row>
      <Row gap="xs" align="center" wrap>
        <Code>{ref.branch}</Code>
      </Row>
      <Row justify="between" align="center" gap="xs" wrap>
        <Badge tone="neutral">本地分支 · 未检出</Badge>
        <Row gap="xs" align="center" wrap>
          <Button
            size="xs"
            variant="outline"
            icon="branch"
            disabled={busy}
            onPress={() => handleCheckoutBranch(ref.projectId, ref.branch)}
          >
            切分支
          </Button>
          <Button
            size="xs"
            variant="ghost"
            icon="add"
            disabled={busy}
            onPress={() => handleCreateWorktreeFromBranch(featureId, ref.projectId, ref.branch)}
          >
            建 Worktree
          </Button>
        </Row>
      </Row>
    </Box>
  )
}

async function loadBots(featureId: string): Promise<void> {
  const seq = ++botRequestSeq
  set(botsAtom, null)
  set(botNameAtom, '')
  const bots = (await plugin.request('bot.list').catch(() => [])).filter(b => !b.paused)
  if (seq !== botRequestSeq || read(crossAgentDrawerFeatureIdAtom) !== featureId) return
  set(botsAtom, bots)
  const dispatch = read(snapshotAtom)?.dispatch
  const selected = dispatch
    ? bots.find(bot => bot.id === dispatch.botId)
    : bots.find(bot => bot.name === '需求分发') ?? bots.find(bot => bot.name === 'PM') ?? bots[0]
  set(botNameAtom, selected?.name ?? '')
}

function renderCrossAgentDrawer(feature: FeatureGroup, busy: boolean) {
  const bots = read(botsAtom)
  const preview = read(crossPreviewAtom)
  const matchingPreview = preview && preview.featureId === feature.id ? preview : null
  const previewLoading = read(crossPreviewLoadingAtom)
  const previewError = read(crossPreviewErrorAtom)
  const includeGit = read(crossIncludeGitAtom)
  const includeConversations = read(crossIncludeConversationsAtom)
  const showPreview = read(crossShowPreviewAtom)

  return (
    <Box border="accent" radius="sm" padding="xs" gap="xs" background="muted">
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="xs" weight="semibold">
          跨仓上下文智能体
        </Text>
        <Button
          size="xs"
          variant="ghost"
          icon={showPreview ? 'collapse' : 'expand'}
          disabled={busy || previewLoading || !matchingPreview}
          onPress={() => update(crossShowPreviewAtom, (v) => !v)}
        >
          {showPreview ? '收起上下文' : '预览上下文'}
        </Button>
      </Row>

      {bots === null ? (
        <Spinner label="正在加载 Bot…" />
      ) : bots.length ? (
        <Select
          label="目标 Bot"
          value={read(botNameAtom)}
          options={bots.map(b => ({ value: b.name, label: b.name }))}
          disabled={busy}
          onChange={v => set(botNameAtom, v)}
        />
      ) : (
        <Text size="xs" tone="warning">
          暂无可用 Bot，请先在 Orca 中创建或启用 Bot（如 PM），再重新打开此抽屉。
        </Text>
      )}

      {previewLoading ? (
        <Spinner label="正在汇总各仓 Git 与对话上下文..." />
      ) : previewError ? (
        <Row justify="between" align="center" gap="xs" wrap>
          <Text size="xs" tone="danger">
            上下文采集失败：{previewError}
          </Text>
          <Button
            size="xs"
            variant="ghost"
            icon="refresh"
            disabled={busy}
            onPress={() => void loadCrossAgentPreview(feature.id)}
          >
            重试
          </Button>
        </Row>
      ) : matchingPreview ? (
        <Row gap="xs" align="center" wrap>
          <Badge tone="accent">{`${matchingPreview.repoCount} 仓`}</Badge>
          <Badge tone="neutral">{`${matchingPreview.commitCount} 条提交`}</Badge>
          {matchingPreview.dirtyRepoCount > 0 ? (
            <Badge tone="warning">{`${matchingPreview.dirtyRepoCount} 仓有改动`}</Badge>
          ) : null}
          <Badge tone="neutral">{`${matchingPreview.conversationCount} 条历史对话`}</Badge>
        </Row>
      ) : null}

      <Stack gap="xs">
        <Checkbox
          label="带入各仓 Git 提交与改动"
          checked={includeGit}
          disabled={busy}
          onChange={(checked) => handleToggleCrossContextOption(feature.id, 'git', checked)}
        />
        <Checkbox
          label="带入各仓历史对话摘要"
          checked={includeConversations}
          disabled={busy}
          onChange={(checked) =>
            handleToggleCrossContextOption(feature.id, 'conversations', checked)
          }
        />
      </Stack>

      {showPreview && matchingPreview ? (
        <Box border radius="sm" padding="xs" maxHeight={200} scroll="y" background="card">
          <Code block>{matchingPreview.previewMarkdown}</Code>
        </Box>
      ) : null}

      <Textarea
        label="本次任务说明（可选）"
        placeholder="例如：基于上面两个仓的改动，继续联调或补充边界处理..."
        rows={2}
        value={read(crossUserPromptAtom)}
        disabled={busy}
        onChange={(v) => set(crossUserPromptAtom, v)}
      />

      <Row justify="end" gap="xs" wrap>
        <Button size="xs" variant="ghost" disabled={busy} onPress={closeCrossAgentDrawer}>
          取消
        </Button>
        <Button
          size="xs"
          tone="accent"
          icon="bot"
          disabled={busy || previewLoading || !read(botNameAtom)}
          onPress={() => handleLaunchCrossAgentSubmit(feature.id)}
        >
          交给 Bot
        </Button>
      </Row>
    </Box>
  )
}

function taskState(status: string) {
  const labels: Record<string, string> = {
    planned: '待分发', in_progress: '进行中', 'in-progress': '进行中',
    needs_you: '待处理', 'needs-you': '待处理', waiting: '等待中', done: '已结束',
    canceled: '已取消', cancelled: '已取消', running: '执行中', completed: '已完成',
    pending: '等待中', failed: '执行失败', blocked: '受阻'
  }
  return labels[status] ?? status
}

function toggleDetails(item: DispatchTask) {
  set(detailsAtom, read(detailsAtom) === item.uid ? '' : item.uid)
}

function taskText(value: string) {
  // Orca limits each text node to 16 KiB. Keep the original text, including long reports.
  const chunks = value.match(/[\s\S]{1,3800}/gu) ?? []
  return chunks.map((chunk, index) => <Text key={String(index)} size="xs">{chunk}</Text>)
}

function stageTone(stage: DeliveryStage): Tone {
  if (stage === '受阻') return 'warning'
  if (stage === '已上线' || stage === '已预发，待上线') return 'success'
  return stage === '待开发' ? 'neutral' : 'accent'
}

function renderTask(item: DispatchTask, snapshot: DashboardSnapshot, busy: boolean, grouped = false,
                    progress?: ReturnType<typeof deliveryProgress>) {
  const selected = read(detailsAtom) === item.uid
  const { scope, prose } = parseScope(item.description)
  const loc = item.location
  const project = progress?.projects.get(loc?.projectId || scope?.projectId || '')
  const feedback = read(feedbackAtom)
  const reason = project?.reason
  const shownInCard = reason && feedback?.featureId === item.featureId && feedback.details?.some(line => line.endsWith(reason))
  const stage = isCanceled(item) ? undefined : project?.stage ?? progress?.stage
  const title = '#' + item.number + ' · ' + item.title
  return (
    <Box key={item.uid} radius="sm" background="muted" padding={grouped ? 'none' : 'xs'} gap="xs">
      <Row gap="xs" align="center" wrap>
        <Box grow minWidth={0}>
          <Text size="xs">{!grouped && loc ? loc.project + ' · ' + title : title}</Text>
        </Box>
        {!item.featureId || isCanceled(item) ? <Badge tone="neutral">{taskState(item.status)}</Badge> : null}
        {stage && progress && progress.stage !== stage ? <Badge tone={stageTone(stage)}>{stage}</Badge> : null}
        <Button size="xs" variant="ghost" onPress={() => toggleDetails(item)}>
          {selected ? '收起' : '查看详情'}
        </Button>
      </Row>
      {item.problem ? <Text size="xs" tone="warning">{item.problem}</Text> : null}
      {item.conflict ? <Text size="xs" tone="warning">{item.conflict}</Text> : null}
      {stage && reason && !item.problem && !shownInCard ? <Text size="xs" tone="warning">{reason}</Text> : null}
      {!grouped && loc ? <Text size="xs" muted>{loc.branch}</Text> : null}
      {selected ? (
        <Stack gap="xs">
          <Separator />
          <Text size="xs" muted>{'Bot ' + taskState(item.status)}</Text>
          {stage && stage !== '已上线' && pendingIntegration(item, stage === '已预发，待上线')
            ? <Text size="xs" muted>预发联调待验证</Text> : null}
          {item.requirement ? <Text size="xs" muted>{'需求编号 · ' + item.requirement}</Text> : null}
          {prose ? taskText(prose) : null}
          {scope ? <Stack gap="xs">
            <Text size="xs">{'确认范围 v' + scope.scopeVersion + ' · ' + scope.projects.map(p => p.name).join('、')}</Text>
            {scope.pages.length ? taskText('负责页面 · ' + scope.pages.join('、')) : null}
            {scope.dependencies.length ? taskText('接口依赖 · ' + scope.dependencies.join('、')) : null}
            {scope.links.map(url => <Button key={url} size="xs" variant="ghost" icon="open-external"
              onPress={() => handleOpenLink(url)}>{url}</Button>)}
          </Stack> : null}
          {loc ? <Text size="xs" muted>{loc.branch + ' · ' + loc.path}</Text> : null}
          <Row gap="xs" wrap>
            {item.chatId ? (
              <Button size="xs" icon="bot" variant="outline" disabled={busy}
                onPress={async () => { await runAction(() => plugin.request('dispatch.open', {
                  uid: item.uid, target: 'source'
                })) }}>
                {item.home ? '打开 Bot 主会话' : '打开分发会话'}
              </Button>
            ) : null}
            {!grouped && loc && !item.problem && !item.missing && snapshot.workspaces[loc.workspaceId] ? (
              <Button size="xs" variant="outline" disabled={busy}
                onPress={() => handleOpenSession(snapshot.workspaces[loc.workspaceId], item)}>
                打开会话
              </Button>
            ) : null}
          </Row>
        </Stack>
      ) : null}
    </Box>
  )
}

function renderPages(count: number, size: number, page: number, go: (page: number) => void) {
  if (count <= size) return null
  return (
    <Row gap="sm" justify="center" align="center">
      <Button size="xs" variant="outline" disabled={!page} onPress={() => go(page - 1)}>上一页</Button>
      <Text size="xs">{page + 1} / {Math.ceil(count / size)}</Text>
      <Button size="xs" variant="outline" disabled={(page + 1) * size >= count}
        onPress={() => go(page + 1)}>下一页</Button>
    </Row>
  )
}

function renderSync(snapshot: DashboardSnapshot, busy: boolean) {
  const board = snapshot.dispatch
  const pending = board?.items.filter(item => !item.featureId && item.binding !== 'ignored') ?? []
  const ignored = board?.items.filter(item => item.binding === 'ignored') ?? []
  const queue = read(queueAtom)
  const tasks = queue === 'pending' ? pending : ignored
  const page = Math.min(read(queuePageAtom), Math.max(0, Math.ceil(tasks.length / 5) - 1))
  function toggleQueue(which: 'pending' | 'ignored') {
    set(queueAtom, which === queue ? '' : which)
    set(queuePageAtom, 0)
  }
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center" wrap>
        {read(syncingAtom) ? <Spinner label="同步任务" labelHidden /> : null}
        <Text size="xs" muted>{read(syncingAtom) ? '正在同步分发任务' :
          board ? board.botName + ' · ' + board.items.length + ' 条任务' : '等待同步分发任务'}</Text>
        {board ? <Text size="xs" muted>{'同步于 ' + beijingTime(board.syncedAt) + ' 北京时间'}</Text> : null}
        {pending.length ? <Button size="xs" variant="outline" onPress={() => toggleQueue('pending')}>
          未归组 {pending.length}
        </Button> : null}
        {ignored.length ? <Button size="xs" variant="ghost" onPress={() => toggleQueue('ignored')}>
          已忽略 {ignored.length}
        </Button> : null}
      </Row>
      {snapshot.dispatchError ? (
        <Text size="xs" tone="warning">{'同步失败' + (board ? '，显示上次结果。' : '。') + snapshot.dispatchError}</Text>
      ) : null}
      {queue ? tasks.slice(page * 5, page * 5 + 5).map(item => renderTask(item, snapshot, busy)) : null}
      {queue ? renderPages(tasks.length, 5, page, p => set(queuePageAtom, p)) : null}
    </Stack>
  )
}

async function startCrossRepoIntegration(feature: FeatureGroup) {
  if (read(busyAtom) || read(syncingAtom) || read(openingIntegrationAtom)) return
  closeCrossAgentDrawer()
  set(feedbackAtom, null)
  set(openingIntegrationAtom, feature.id)
  const result = await runAction(() => plugin.request('integration.start', {
    featureId: feature.id,
    ...(feature.integration ? { previousToken: feature.integration.token } : {})
  }, { timeoutMs: 120000 }))
  set(openingIntegrationAtom, null)
  if (!result || result.opened) return
  set(feedbackAtom, {
    tone: 'warning',
    title: result.receipt.status === 'pending' || !result.receipt.chatId
      ? '联调会话待核实，请核对发送记录'
      : '联调请求已发送，请点「切回联调会话」打开'
  })
}

async function handleMergeDelivery(feature: FeatureGroup): Promise<void> {
  if (read(busyAtom) || read(syncingAtom) || read(openingIntegrationAtom) || read(mergingAtom)) return
  const target = read(mergeTargetAtom)[feature.id] ?? 'release'
  const tasks = read(snapshotAtom)?.dispatch?.items.filter(item => item.featureId === feature.id) ?? []
  set(feedbackAtom, null)
  set(mergingAtom, { featureId: feature.id, target })
  try {
    const result = await runAction(() => plugin.request('delivery.merge', {
      featureId: feature.id,
      target,
      updatedAt: feature.updatedAt,
      taskIds: tasks.map(task => task.uid)
    }, { timeoutMs: 120000 }), '合入 ' + target + ' 失败', feature.id)
    if (!result) return
    showSnapshot(result.snapshot)
    const completed = result.results.filter(row => row.status === 'merged' || row.status === 'already-merged')
    const current = result.snapshot.features.find(row => row.id === feature.id)
    const archived = current?.release?.automatic
    const success = completed.length > 0 && completed.length === result.results.length
    set(feedbackAtom, {
      featureId: archived ? undefined : current?.id,
      tone: success ? 'success' : completed.length ? 'warning' : 'danger',
      title: success ? '已提交、推送并合入 ' + result.target + (archived ? '，已自动归档' : '') :
        !completed.length ? '合入 ' + result.target + ' 失败' :
        '合入 ' + result.target + ' 已完成 ' + completed.length + '/' + result.results.length + '，可重试未完成项目',
      details: result.results.map(row => row.name + ' · ' + row.reason)
    })
  } finally {
    set(mergingAtom, null)
  }
}

function renderIntegration(feature: FeatureGroup, tasks: DispatchTask[], busy: boolean, conflict: boolean) {
  const featureId = feature.id
  const receipt = feature.integration
  const result = read(integrationResultAtom)
  const showingResult = receipt && result?.token === receipt.token
  const pending = receipt && (receipt.status === 'pending' || !receipt.chatId)
  const canStart = feature.status !== 'archived' && !pending && !conflict && integrationProjects(tasks).size > 0
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center" wrap>
        {canStart ? <Button size="xs" variant="outline" icon="bot" tone="accent" disabled={busy}
          onPress={() => startCrossRepoIntegration(feature)}>
          {read(openingIntegrationAtom) === featureId ? '正在打开联调会话…' : '跨仓联调'}
        </Button> : null}
        {receipt && !pending ? <Button size="xs" variant="outline" disabled={busy} onPress={async () => {
          set(integrationResultAtom, null)
          if (showingResult) return
          set(feedbackAtom, null)
          const answer = await runAction(() => plugin.request('integration.result', {
            featureId, token: receipt.token
          }, { timeoutMs: 35000 }))
          if (answer?.body) set(integrationResultAtom, answer)
          else if (answer) set(feedbackAtom, { tone: 'warning', title: '联调清单尚未生成，请稍后再查看' })
        }}>{showingResult ? '收起清单' : '查看联调清单'}</Button> : null}
        {receipt?.chatId ? <Button size="xs" variant="ghost" disabled={busy}
          onPress={async () => { await runAction(() => plugin.request('integration.open', { featureId })) }}>
          切回联调会话
        </Button> : null}
        {receipt && !pending ? <Text size="xs" muted>{beijingTime(receipt.startedAt) + ' 北京时间'}</Text> : null}
      </Row>
      {showingResult ? <Box border radius="sm" padding="sm" maxHeight={340} scroll="y">
        {taskText(result.body)}
      </Box> : null}
      {receipt && pending ? (
        <Box border radius="sm" padding="xs" gap="xs">
          <Text size="xs" tone="warning">
            {(receipt.status === 'pending' ? '联调发送结果待核实' : '已发送，会话待定位') + ' · ' + receipt.token}
          </Text>
          <Button size="xs" variant="outline" disabled={busy} onPress={async () => {
            const result = await runAction(() => plugin.request('integration.check', { featureId }))
            if (result) {
              const found = result.status === 'sent' && !!result.chatId
              set(feedbackAtom, found ? { tone: 'success', title: '已核实联调会话' }
                : { tone: 'warning', title: '尚未查到匹配的联调记录，请在 Bot 会话中核对编号' })
            }
          }}>核对发送记录</Button>
        </Box>
      ) : null}
    </Stack>
  )
}

function renderFeatureCard(
  feature: FeatureGroup,
  snapshot: DashboardSnapshot,
  projectById: ReadonlyMap<string, ProjectSnapshot>,
  worktreeByProjectBranch: ReadonlyMap<string, WorkspaceSnapshot>,
  busy: boolean
) {
  const isFocused = snapshot.focus?.featureId === feature.id
  const meta = statusMeta(feature.status)
  const confirmingDelete = read(confirmDeleteAtom) === feature.id
  const removal = confirmingDelete ? read(removalAtom) : null
  const linked = confirmingDelete ? feature.workspaceIds.map(id => snapshot.workspaces[id])
    .filter(ws => ws?.kind === 'worktree') : []
  const isCrossDrawerOpen = read(crossAgentDrawerFeatureIdAtom) === feature.id

  const tasks = snapshot.dispatch?.items.filter(item => item.featureId === feature.id) ?? []
  const byWorkspace = new Map<string, DispatchTask[]>()
  const unmatched: DispatchTask[] = []
  for (const id of feature.workspaceIds) byWorkspace.set(id, [])
  for (const task of tasks) {
    const id = task.location?.workspaceId
    if (!id || !snapshot.workspaces[id] || task.problem || task.missing) {
      unmatched.push(task)
      continue
    }
    const group = byWorkspace.get(id) ?? []
    group.push(task)
    byWorkspace.set(id, group)
  }
  const localRefs: FeatureBranchRef[] = []
  for (const ref of feature.branchRefs ?? []) {
    const ws = worktreeByProjectBranch.get(branchKey(ref.projectId, ref.branch))
    if (!ws) localRefs.push(ref)
    else if (!byWorkspace.has(ws.id)) byWorkspace.set(ws.id, [])
  }
  const totalItemCount = byWorkspace.size + localRefs.length
  const projectIds = new Set(localRefs.map(ref => ref.projectId))
  for (const id of byWorkspace.keys()) projectIds.add(snapshot.workspaces[id]?.projectId || id)
  const range = coverage(tasks)
  const recorded = feature.release ? releaseLabel(feature.release) : ''
  const releaseTime = feature.release ? releasedAt(feature.release) : 0
  const progress = feature.status !== 'archived' && tasks.length && !snapshot.dispatchError
    ? deliveryProgress(feature, tasks, snapshot) : undefined
  const merge = feature.release ? deliveryView(feature, tasks, snapshot).merge :
    progress?.projects.size ? progress.merge : ''
  const merging = read(mergingAtom)
  const isMerging = merging?.featureId === feature.id
  const feedback = read(feedbackAtom)
  const target = isMerging ? merging.target : read(mergeTargetAtom)[feature.id] ?? 'release'
  const mergeBusy = busy || read(syncingAtom) || Boolean(read(openingIntegrationAtom)) || Boolean(merging)
  const mergeBlocked = snapshot.dispatchError ? '分发同步失败，请刷新后重试' :
    !progress?.projects.size ? '请先核对分发任务关联的项目' : ''
  const localOnly = !tasks.length && !feature.integration && !feature.release

  return (
    <Box
      key={feature.id}
      border={isFocused ? 'accent' : true}
      radius="md"
      padding="sm"
      gap="xs"
      background="card"
    >
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow minWidth={0}>
          <Text weight="semibold">
            {feature.name}
          </Text>
        </Box>
        <Row gap="xs" align="center" wrap>
          {!localOnly && feature.status === 'archived' ? (
            <Button size="xs" variant="ghost" disabled={busy} onPress={() => handleArchiveToggle(feature)}>
              撤销归档
            </Button>
          ) : null}
          {feature.status !== 'archived' ? (
            isFocused ? (
              <Button
                size="xs"
                variant="outline"
                tone="accent"
                icon="close"
                disabled={busy}
                onPress={handleExitFocus}
              >
                退出专注
              </Button>
            ) : (
              <Button
                size="xs"
                variant="outline"
                icon="filter"
                disabled={busy || totalItemCount === 0}
                onPress={() => handleEnterFocus(feature.id)}
              >
                专注
              </Button>
            )
          ) : null}
        </Row>
      </Row>

      <Row gap="xs" align="center" wrap>
        {recorded ? <Badge tone="success">{recorded}</Badge> :
          progress?.stage ? <Badge tone={stageTone(progress.stage)}>{progress.stage}</Badge> :
          <Badge tone={meta.tone}>{meta.label}</Badge>}
        {feature.release ? <Text size="xs" muted>
          {(releaseTime ? '上线于 ' : '归档于 ') + beijingTime(releaseTime || feature.release.at) + ' 北京时间'}
        </Text> : null}
        <Badge>{projectIds.size} 仓</Badge>
        {localRefs.length ? <Badge tone="neutral">{localRefs.length} 未检出</Badge> : null}
        {isFocused ? <Badge tone="accent">专注中</Badge> : null}
      </Row>

      {tasks.length && !feature.release && (range.scope || range.conflict) ? <Text size="xs" tone={range.complete ? 'success' : 'warning'}>
        {range.label}
      </Text> : null}
      {merge ? <Text size="xs" muted>{merge}</Text> : null}
      {tasks.length && !feature.release ? (
        <Row gap="xs" align="center" justify="between" wrap>
          <Toolbar label={`合入目标，当前为${mergeTargetLabels[target]}`} gap="none">
            {(['release', 'master'] as const).map(branch => (
              <Button
                key={branch}
                size="xs"
                variant="ghost"
                tone={branch === target ? 'accent' : 'neutral'}
                tooltip={`${mergeTargetLabels[branch]}（${branch}）`}
                disabled={mergeBusy}
                onPress={() => set(mergeTargetAtom, { ...read(mergeTargetAtom), [feature.id]: branch })}
              >
                {(branch === target ? '◉ ' : '○ ') + mergeTargetLabels[branch]}
              </Button>
            ))}
          </Toolbar>
          <Button
            size="xs"
            variant="solid"
            tone={target === 'master' ? 'danger' : 'accent'}
            tooltip={`合入 ${target}（${mergeTargetLabels[target]}）`}
            disabled={mergeBusy || Boolean(mergeBlocked)}
            onPress={() => handleMergeDelivery(feature)}
          >
            {isMerging ? '正在合入 ' + target + '…' : read(syncingAtom) ? '正在同步任务…' : '提交、推送并合入'}
          </Button>
        </Row>
      ) : null}
      {tasks.length && !feature.release && mergeBlocked ? <Text size="xs" tone="warning">{mergeBlocked}</Text> : null}
      {feedback?.featureId === feature.id ? renderFeedback(feedback) : null}
      {feature.notes ? (
        <Text size="xs" muted>
          {feature.notes}
        </Text>
      ) : null}

      {Array.from(byWorkspace, ([id, group]) => renderWorkspaceRow(id, snapshot, group, busy, progress))}
      {localRefs.map(ref => renderLocalBranchRow(feature.id, ref, projectById.get(ref.projectId), busy))}
      {unmatched.map(task => renderTask(task, snapshot, busy, false, progress))}
      {!totalItemCount && !tasks.length ? <Text size="xs" muted>暂无工作树或分支</Text> : null}
      {tasks.length || feature.integration ? renderIntegration(feature, tasks, busy || read(syncingAtom), range.conflict) : null}

      {feature.crossAgent ? (
        <Box border="accent" radius="sm" padding="xs" background="muted">
          <Row justify="between" align="center" gap="xs" wrap>
            <Row gap="xs" align="center" wrap>
              <Button
                size="xs"
                variant="outline"
                tone="accent"
                icon="agent"
                disabled={busy}
                onPress={() => handleFocusCrossAgent(feature.id)}
              >
                切回跨仓会话
              </Button>
              <Badge tone="accent">{feature.crossAgent.agent}</Badge>
              {feature.crossAgent.surface === 'bot' ? (
                <Badge tone="accent">{`Bot · ${feature.crossAgent.botName}`}</Badge>
              ) : <Badge tone={surfaceBadgeMeta(feature.crossAgent.surface).tone}>
                {surfaceBadgeMeta(feature.crossAgent.surface).label}
              </Badge>}
              <Text size="xs" muted>{beijingTime(feature.crossAgent.launchedAt) + ' 北京时间'}</Text>
            </Row>
            <IconButton
              icon="close"
              size="xs"
              variant="ghost"
              label={`解绑跨仓会话 ${feature.name}`}
              disabled={busy}
              onPress={() => handleClearCrossAgent(feature.id)}
            />
          </Row>
        </Box>
      ) : null}

      {localOnly ? <Separator /> : null}
      {localOnly ? <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" wrap>
          {feature.status !== 'archived' ? (
            <Button
              size="xs"
              variant={isCrossDrawerOpen ? 'outline' : 'ghost'}
              tone={isCrossDrawerOpen ? 'accent' : undefined}
              icon="bot"
              disabled={busy || totalItemCount === 0}
              onPress={() => toggleCrossAgentDrawer(feature.id)}
            >
              跨仓智能体
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => handleArchiveToggle(feature)}>
            {feature.status === 'archived' ? '取消归档' : '归档'}
          </Button>
        </Row>

        {confirmingDelete && (linked.length > 0 || removal) ? (
          jsx(Checkbox, {
            label: '一并删除关联 Worktree',
            description: [
              '仅限直接关联的工作树（' + (removal?.targets.length ?? linked.length) + '）',
              ...(removal?.targets ?? linked.map(ws => ws.projectName + ' · ' + ws.branch + ' · ' + ws.path))
            ].join('\n'),
            checked: Boolean(removal),
            disabled: busy,
            onChange: async checked => {
              set(removalAtom, null)
              if (!checked) return
              const plan = await runAction(() => plugin.request('feature.prepareRemoval', {
                id: feature.id, workspaceIds: linked.map(ws => ws.id)
              }))
              if (plan) set(removalAtom, plan)
              else set(confirmDeleteAtom, null)
            }
          } satisfies CheckboxProps)
        ) : null}
        {removal ? jsx(Checkbox, {
          label: '同时删除对应的本地分支',
          description: '仅删除 Orca 能确认已合并的本地分支，其他分支保留。',
          checked: removal.deleteBranches === true,
          disabled: busy,
          onChange: checked => set(removalAtom, { ...removal, deleteBranches: checked })
        } satisfies CheckboxProps) : null}
        {confirmingDelete ? (
          <Row gap="xs" wrap>
            <Button
              size="xs"
              tone="danger"
              disabled={busy}
              onPress={() => handleDeleteFeature(feature.id)}
            >
              确认删除
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => {
                set(removalAtom, null)
                set(confirmDeleteAtom, null)
              }}
            >
              取消
            </Button>
          </Row>
        ) : (
          <IconButton
            icon="delete"
            size="xs"
            variant="ghost"
            tone="danger"
            label={`删除需求 ${feature.name}`}
            disabled={busy}
            onPress={() => {
              set(removalAtom, null)
              set(confirmDeleteAtom, feature.id)
            }}
          />
        )}
      </Row> : null}

      {isCrossDrawerOpen && localOnly ? renderCrossAgentDrawer(feature, busy) : null}
    </Box>
  )
}

function renderFeatureList(
  features: readonly FeatureGroup[],
  snapshot: DashboardSnapshot,
  projectById: ReadonlyMap<string, ProjectSnapshot>,
  worktreeByProjectBranch: ReadonlyMap<string, WorkspaceSnapshot>,
  tab: 'active' | 'archived',
  busy: boolean
) {
  if (features.length === 0) {
    const hasSearch = read(searchAtom).trim().length > 0
    return (
      <EmptyState
        icon="layers"
        title={
          hasSearch
            ? '没有匹配的需求'
            : tab === 'active'
              ? '还没有进行中的需求'
              : '暂无已归档需求'
        }
        description={
          hasSearch
            ? '尝试换个关键词搜索需求名、仓库或分支。'
            : tab === 'active'
              ? '同步后，同一需求的 Bot 任务会显示在一起。'
              : '归档后的需求会保存在这里，随时可以恢复。'
        }
      />
    )
  }

  const page = Math.min(read(featurePageAtom), Math.ceil(features.length / 10) - 1)
  const cards = features.slice(page * 10, page * 10 + 10).map(feature =>
    renderFeatureCard(feature, snapshot, projectById, worktreeByProjectBranch, busy)
  )
  const pagination = renderPages(features.length, 10, page, p => set(featurePageAtom, p))
  if (pagination) cards.push(pagination)
  return <Stack gap="sm">{cards}</Stack>
}

// --- Panel Lifecycle ---
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('hub.updated', showSnapshot),
    plugin.on('hub.invalidated', async ({ updatedAt }) => {
      if ((read(snapshotAtom)?.updatedAt ?? 0) > updatedAt) return
      try {
        showSnapshot(await plugin.request('hub.snapshot', { published: true }))
      } catch (error) {
        showError('刷新状态失败', error)
      }
    })
  )
  void refreshSnapshot(true)
  const initialCrossDrawerId = read(crossAgentDrawerFeatureIdAtom)
  if (initialCrossDrawerId) {
    void loadBots(initialCrossDrawerId)
    void loadCrossAgentPreview(initialCrossDrawerId)
  }
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const loading = read(loadingAtom)
  const busy = read(busyAtom)
  const search = read(searchAtom)
  const currentTab = read(tabAtom)
  const feedback = read(feedbackAtom)

  const projectById = new Map<string, ProjectSnapshot>()
  const worktreeByProjectBranch = new Map<string, WorkspaceSnapshot>()

  if (snapshot) {
    for (const p of snapshot.projects) {
      projectById.set(p.id, p)
    }
    for (const ws of Object.values(snapshot.workspaces)) {
      if (ws.kind === 'worktree' && ws.projectId && ws.branch) {
        const key = branchKey(ws.projectId, ws.branch)
        if (!worktreeByProjectBranch.has(key)) {
          worktreeByProjectBranch.set(key, ws)
        }
      }
    }
  }

  const allActiveFeatures = (snapshot?.features ?? []).filter((f) => f.status !== 'archived')
  const allArchivedFeatures = (snapshot?.features ?? []).filter((f) => f.status === 'archived')

  const filteredActive = snapshot
    ? allActiveFeatures.filter((f) => matchesSearch(f, search, snapshot.workspaces, projectById))
    : []
  const filteredArchived = snapshot
    ? allArchivedFeatures.filter((f) => matchesSearch(f, search, snapshot.workspaces, projectById))
    : []

  return (
    <Stack gap="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs" wrap>
          <Heading level={2}>需求分发看板</Heading>
          <IconButton
            icon="refresh"
            size="xs"
            variant="ghost"
            label="刷新状态"
            disabled={busy || read(syncingAtom)}
            onPress={() => refreshSnapshot(true, true)}
          />
        </Row>
        {snapshot && snapshot.dispatchError !== undefined ? renderSync(snapshot, busy) : null}
      </Stack>

      {snapshot?.focus ? (
        <Callout
          tone="accent"
          icon="filter"
          title={`当前专注：${snapshot.focus.featureName}（已隐藏 ${snapshot.focus.hiddenCount} 个无关仓）`}
        >
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs">
              左侧栏仅展示当前需求关联仓（共 {snapshot.focus.totalGitProjects} 个 Git 仓）
            </Text>
            <Button
              size="xs"
              variant="outline"
              tone="accent"
              icon="close"
              disabled={busy}
              onPress={handleExitFocus}
            >
              恢复
            </Button>
          </Row>
        </Callout>
      ) : null}

      {feedback && !snapshot?.features.some(f => f.id === feedback.featureId) ? renderFeedback(feedback) : null}

      <Input
        label="搜索需求或仓库"
        labelHidden
        type="search"
        placeholder="搜索需求名、备注、仓库名或分支..."
        value={search}
        onChange={v => { set(featurePageAtom, 0); set(searchAtom, v) }}
      />

      {loading && !snapshot ? (
        <Skeleton shape="block" lines={5} label="正在加载跨项目需求..." />
      ) : snapshot ? (
        <Tabs
          label="需求状态分组"
          value={currentTab}
          onChange={value => {
            set(featurePageAtom, 0)
            set(tabAtom, value === 'archived' ? 'archived' : 'active')
          }}
        >
          <Tab value="active" label={`进行中 (${allActiveFeatures.length})`}>
            {renderFeatureList(
              filteredActive,
              snapshot,
              projectById,
              worktreeByProjectBranch,
              'active',
              busy
            )}
          </Tab>
          <Tab value="archived" label={`已归档 (${allArchivedFeatures.length})`}>
            {renderFeatureList(
              filteredArchived,
              snapshot,
              projectById,
              worktreeByProjectBranch,
              'archived',
              busy
            )}
          </Tab>
        </Tabs>
      ) : (
        <EmptyState
          icon="warning"
          title="暂时无法加载需求数据"
          description="请点击刷新重试。"
        >
          <Button size="xs" icon="refresh" onPress={() => refreshSnapshot(true)}>
            重新加载
          </Button>
        </EmptyState>
      )}
    </Stack>
  )
}
