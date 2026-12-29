// Shared panel <-> worker protocol and domain types for 跨项目需求管家 (local.feature-hub).

export type FeatureStatus = 'in-progress' | 'testing' | 'merging' | 'archived'

export type AgentSurface = 'chat' | 'terminal'

export type MrLink = {
  id: string
  label: string
  url: string
}

export type FeatureBranchRef = {
  projectId: string
  branch: string
}

export type CrossSurface = AgentSurface | 'bot'
export type BotInfo = {
  id: string
  name: string
  agent: string
  paused: boolean
  specialty: string | null
}

export type FeatureCrossAgent = {
  workspaceId: string
  terminalId: string | null
  agent: string
  launchedAt: number
  hostWorkspaceName: string
  contextFilePath?: string | null
  surface?: CrossSurface
  botName?: string | null
  chatId?: string | null
  sessionId?: string | null
}

export type FeatureGroup = {
  id: string
  integration?: IntegrationReceipt
  delivery?: DeliveryRecord[]
  archivedAt?: number
  release?: ReleaseSnapshot
  reopenedRevision?: string
  name: string
  status: FeatureStatus
  notes: string
  mrLinks: MrLink[]
  workspaceIds: string[]
  branchRefs: FeatureBranchRef[]
  crossAgent?: FeatureCrossAgent | null
  createdAt: number
  updatedAt: number
}

export type FocusProjectSnapshot = {
  hostId?: string | null
  hidden: boolean
}

export type FocusState = {
  featureId: string
  snapshot: Record<string, FocusProjectSnapshot>
}

export type FeatureHubStoredState = {
  version: 1
  features: FeatureGroup[]
  focus: FocusState | null
  dispatch?: DispatchBoard
}

export type DispatchAttempt = {
  ref: string
  latestRef?: string
  dispatchedAt?: number
  treeCreatedBefore?: number
  state: string
  startedAt: number
  subject: string
  body: string
  reason: string
  treeId: string
  sessionId: string
  settled: boolean
  historical?: boolean
}

export type TaskLocation = {
  workspaceId: string
  instance: string
  dispatchRef?: string
  baseRef?: string
  projectId?: string
  project: string
  branch: string
  path: string
}

export type DispatchTask = {
  uid: string
  number: number
  title: string
  description: string
  doneMeans: string
  status: string
  chatId: string
  home: boolean
  revision: string
  changedAt: number
  requirement: string
  attempts: DispatchAttempt[]
  location: TaskLocation | null
  problem: string
  conflict?: string
  missing?: boolean
  terminalId: string
  featureId: string
  binding: 'auto' | 'manual' | 'ignored' | 'detached'
}

export type DispatchBoard = {
  botId: string
  botName: string
  syncedAt: number
  items: DispatchTask[]
  managed: { featureId: string; workspaceId: string }[]
}

export type DispatchBinding = {
  uid: string
  action: 'ignore' | 'detach' | 'auto' | 'bind' | 'create'
  target?: string
}

export type IntegrationOptions = {
  featureId: string
  projectIds: string[]
  includeConversations?: boolean
  newChat?: boolean
  checks?: string
}

export type IntegrationPreview = {
  featureId: string
  token: string
  botName: string
  chatId: string
  chatTitle?: string
  subject: string
  projects: string[]
  body: string
}

export type IntegrationReceipt = {
  token: string
  requestId?: string
  previousChatIds?: string[]
  botId: string
  chatId: string
  subject: string
  startedAt: number
  status: 'pending' | 'sent'
}

export type Acceptance = {
  kind: 'acceptance'
  result: 'pending' | 'passed' | 'failed' | 'blocked'
  evidence: string
  next: string
}

export type DeliveryPin = {
  kind: 'pin'
  commit: string
  target: string
  reviewUrl: string
}

export type DeliveryRecord = {
  projectId: string
  projectName: string
  basis: string
  at: number
} & (Acceptance | (DeliveryPin & { branch: string }))

export type DeliverySelection = {
  featureId: string
  projectId: string
  basis: string
  lastRecordAt: number
}

export type MergeTarget = 'release' | 'master'

export type DeliveryMergeResult = {
  target: MergeTarget
  snapshot: DashboardSnapshot
  results: {
    projectId: string
    name: string
    status: 'merged' | 'already-merged' | 'skipped' | 'failed'
    resolvedFiles?: string[]
    reason: string
  }[]
}

export type MergeCheck = {
  featureId: string
  projectId: string
  pinnedAt: number
  checkedAt: number
  targetCommit: string
  target?: string
  sourceCommit?: string
  remote?: boolean
  mergedAt?: number
  confirmed: boolean
  reason: string
  mergeError?: string
}

export type ProjectOutcome = {
  id: string
  name: string
  result: Acceptance['result'] | 'partial'
  acceptanceLabel: string
  evidence: string
  mergeLabel: string
  check?: MergeCheck
  staging?: MergeCheck
  dirtyCount?: number
  problem: string
}

export type ReleaseSnapshot = {
  at: number
  automatic?: boolean
  previousStatus: Exclude<FeatureStatus, 'archived'>
  projects: ProjectOutcome[]
  scope: string
  warning: string
}

export type DailySummary = {
  date: string
  syncedAt: number
  warning: string
  features: {
    id: string
    name: string
    today: string[]
    blockers: string[]
    acceptance: string
    merge: string
    next: string[]
  }[]
}

export type GitRepoStatus = {
  dirtyCount: number
  gateReportCount?: number
  ahead: number | null
  behind: number | null
  error: string | null
}

export type AgentState = 'working' | 'permission' | 'done' | 'active' | 'inactive'

export type AgentSummary = {
  state: AgentState
  unread: boolean
  terminalCount: number
  lastActivityAt: number | null
  activeAgentName: string | null
  activeAgentTitle: string | null
}

export type OpenSessionInput = {
  workspaceId: string
  path: string
  branch: string | null
  uid?: string
}

export type WorkspaceSnapshot = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  projectId: string | null
  projectName: string
  path: string
  branch: string | null
  hostId: string | null
  git: GitRepoStatus | null
  agent: AgentSummary
  isFocused: boolean
}

export type ProjectSnapshot = {
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
  hidden: boolean
}

export type FocusSummary = {
  featureId: string
  featureName: string
  hiddenCount: number
  totalGitProjects: number
}

export type BatchJob = {
  jobId: string
  featureId: string
  branchName: string
  results: BatchCreateRepoResult[]
}

export type DashboardSnapshot = {
  mergeChecks?: MergeCheck[]
  dispatch?: DispatchBoard
  dispatchError?: string
  batchJobs?: BatchJob[]
  features: FeatureGroup[]
  workspaces: Record<string, WorkspaceSnapshot>
  projects: ProjectSnapshot[]
  focus: FocusSummary | null
  focusedWorkspaceId: string | null
  updatedAt: number
}

export type BatchCreateRepoResult = {
  status?: 'creating' | 'success' | 'failed' | 'skipped'
  projectId: string
  projectName: string
  ok: boolean
  workspaceId?: string
  error?: string
}

export type BatchCreateResult = {
  jobId?: string
  feature: FeatureGroup
  results: BatchCreateRepoResult[]
  snapshot: DashboardSnapshot
}

export type BranchCheckoutResult = {
  ok: boolean
  dirtyCount?: number
  openedWorkspaceId: string | null
  message: string
  snapshot: DashboardSnapshot
}

export type BranchCreateWorktreeResult = {
  workspaceId: string
  feature: FeatureGroup
  snapshot: DashboardSnapshot
}

export type LaunchAgentInput = {
  workspaceId: string
  agent: string
  prompt?: string
  surface?: AgentSurface
}

export type LaunchAgentResult = {
  surface: AgentSurface
  terminalId: string | null
  sessionId: string | null
  fellBackToTerminal: boolean
  message: string
}

export type CrossAgentTargetOption = {
  workspaceId: string
  label: string
  projectName: string
  branch: string | null
}

export type FeatureContextPreview = {
  featureId: string
  repoCount: number
  commitCount: number
  dirtyRepoCount: number
  conversationCount: number
  defaultTargetWorkspaceId: string | null
  availableTargets: CrossAgentTargetOption[]
  previewMarkdown: string
  contextFilePath: string | null
}

export type LaunchCrossAgentResult = {
  feature: FeatureGroup
  crossAgent: FeatureCrossAgent
  contextFilePath: string | null
  fellBackToTerminal: boolean
  message: string
  snapshot: DashboardSnapshot
}

export type FocusCrossAgentResult = {
  ok: boolean
  focusedTerminal: boolean
  fellBackToWorkspace: boolean
  message: string
}

export type ClearCrossAgentResult = {
  feature: FeatureGroup
  snapshot: DashboardSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    'delivery.head': {
      input: DeliverySelection
      output: { branch: string; commit: string }
    }
    'delivery.record': {
      input: DeliverySelection & { entry: Acceptance | DeliveryPin }
      output: DashboardSnapshot
    }
    'daily.summary': {
      input: { view: 'panel' } | undefined
      output: DailySummary
    }
    'integration.start': {
      input: { featureId: string; previousToken?: string }
      output: { receipt: IntegrationReceipt; opened: boolean }
    }
    'integration.preview': {
      input: IntegrationOptions
      output: IntegrationPreview
    }
    'integration.send': {
      input: { featureId: string; token: string }
      output: IntegrationReceipt
    }
    'integration.check': {
      input: { featureId: string }
      output: IntegrationReceipt
    }
    'integration.result': {
      input: { featureId: string; token: string }
      output: { token: string; body: string }
    }
    'integration.open': {
      input: { featureId: string }
      output: { opened: boolean }
    }
    'dispatch.sync': {
      input: undefined
      output: DashboardSnapshot
    }
    'dispatch.bind': {
      input: DispatchBinding
      output: DashboardSnapshot
    }
    'dispatch.open': {
      input: { uid: string; target: 'source' | 'session' }
      output: { opened: boolean }
    }
    'session.open': {
      input: OpenSessionInput
      output: { message: string; warning?: boolean }
    }
    'hub.snapshot': {
      input: { refreshGit?: boolean; published?: boolean } | undefined
      output: DashboardSnapshot
    }
    'feature.create': {
      input: {
        name: string
        status?: FeatureStatus
        notes?: string
        workspaceIds?: string[]
        branchRefs?: FeatureBranchRef[]
        mrLinks?: { label: string; url: string }[]
      }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.release': {
      input: { id: string; updatedAt: number; taskIds: string[] }
      output: DashboardSnapshot
    }
    'delivery.merge': {
      input: { featureId: string; target: MergeTarget; updatedAt: number; taskIds: string[] }
      output: DeliveryMergeResult
    }
    'feature.update': {
      input: {
        id: string
        name?: string
        status?: FeatureStatus
        notes?: string
      }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.prepareRemoval': {
      input: { id: string; workspaceIds: string[] }
      output: { token: string; targets: string[] }
    }
    'feature.delete': {
      input: { id: string; removalToken?: string; deleteBranches?: boolean }
      output: { deleted: boolean; snapshot: DashboardSnapshot; failure?: string; branchResults?: string[] }
    }
    'feature.attachWorkspaces': {
      input: {
        featureId: string
        workspaceIds?: string[]
        branchRefs?: FeatureBranchRef[]
      }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.detachWorkspace': {
      input: { featureId: string; workspaceId: string }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.detachBranchRef': {
      input: { featureId: string; projectId: string; branch: string }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.addMrLink': {
      input: { featureId: string; label: string; url: string }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'feature.removeMrLink': {
      input: { featureId: string; linkId: string }
      output: { feature: FeatureGroup; snapshot: DashboardSnapshot }
    }
    'branch.checkout': {
      input: { projectId: string; branch: string }
      output: BranchCheckoutResult
    }
    'branch.createWorktree': {
      input: {
        featureId: string
        projectId: string
        branch: string
        name?: string
      }
      output: BranchCreateWorktreeResult
    }
    'workspace.open': {
      input: { workspaceId: string }
      output: { opened: boolean }
    }
    'agent.launch': {
      input: LaunchAgentInput
      output: LaunchAgentResult
    }
    'feature.batchCreateWorktrees': {
      input: {
        featureId?: string
        featureName?: string
        branchName: string
        baseBranch?: string
        projectIds: string[]
      }
      output: BatchCreateResult
    }
    'focus.enter': {
      input: { featureId: string }
      output: { focus: FocusSummary | null; snapshot: DashboardSnapshot }
    }
    'focus.exit': {
      output: { restoredCount: number; snapshot: DashboardSnapshot }
    }
    'feature.previewContext': {
      input: {
        featureId: string
        includeGit?: boolean
        includeConversations?: boolean
      }
      output: FeatureContextPreview
    }
    'bot.list': { output: BotInfo[] }
    'feature.launchCrossAgent': {
      input: {
        featureId: string
        targetWorkspaceId?: string
        agent: string
        surface?: CrossSurface
        botName?: string
        userPrompt?: string
        includeGit?: boolean
        includeConversations?: boolean
      }
      output: LaunchCrossAgentResult
    }
    'feature.focusCrossAgent': {
      input: { featureId: string }
      output: FocusCrossAgentResult
    }
    'feature.clearCrossAgent': {
      input: { featureId: string }
      output: ClearCrossAgentResult
    }
  }

  interface PluginPanelEvents {
    'hub.updated': DashboardSnapshot
    'hub.invalidated': { updatedAt: number }
  }
}
