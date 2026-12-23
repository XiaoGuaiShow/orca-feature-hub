import { randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { sourceBot } from './bot-items'
import { collectFeatureContext, writeCrossRepoContextFile, type ContextRepoTarget, type OrcaCliExecFn } from './context'
import { coverage, integrationProjects, isCanceled, parseScope } from './dispatch-scope'
import type {
  DispatchTask, FeatureHubStoredState, IntegrationOptions, IntegrationPreview, IntegrationReceipt
} from './protocol'

type Command = Parameters<typeof sourceBot>[0]
type Chat = { id: string; title?: string; lastAsked?: string; lastActivityAt: number }

function toRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

function failedRequestId(error: unknown) {
  const failure = toRecord(error)
  // execFile rejects on a nonzero exit even when the CLI wrote a structured error.
  for (const output of [failure?.response, failure?.stdout, failure?.stderr]) {
    let response = toRecord(output)
    if (typeof output === 'string') {
      try {
        response = toRecord(JSON.parse(output))
      } catch {
        const retry = output.match(/--retry-request\s+['"]?([\w.-]+)/)
        if (retry) return retry[1]
      }
    }
    const detail = toRecord(response?.error)
    for (const data of [response, toRecord(detail?.data), detail, toRecord(response?.result)]) {
      if (typeof data?.requestId === 'string' && data.requestId.trim()) return data.requestId
    }
    if (typeof detail?.message === 'string') {
      const retry = detail.message.match(/--retry-request\s+['"]?([\w.-]+)/)
      if (retry) return retry[1]
    }
  }
}

function matchReceipt(receipt: IntegrationReceipt, chats: Chat[]): IntegrationReceipt {
  const candidates = chats.filter(chat => receipt.chatId
    ? chat.id === receipt.chatId : !receipt.previousChatIds?.includes(chat.id))
  const exact = candidates.filter(chat => chat.lastAsked?.includes(receipt.token))
  if (exact.length === 1) {
    receipt.chatId = exact[0].id
    receipt.status = 'sent'
  } else if (!receipt.chatId && !exact.length && receipt.status === 'sent') {
    const created = candidates.filter(chat => chat.lastActivityAt >= receipt.startedAt &&
      chat.title?.replace(/^FH:\s*/i, '') === receipt.subject)
    if (created.length === 1) receipt.chatId = created[0].id
  }
  if (receipt.chatId) delete receipt.previousChatIds
  return receipt
}

async function dedicatedChats(command: Command, name: string, state: FeatureHubStoredState, featureId: string) {
  const result = await command(['bot', 'chats', '--bot', name])
  if (result.bot !== name || !Array.isArray(result.chats)) throw new Error('无法核实目标 Bot 会话')
  const excluded = new Set(state.dispatch?.items.map(item => item.chatId))
  for (const feature of state.features) {
    if (feature.id === featureId) continue
    if (feature.integration?.chatId) excluded.add(feature.integration.chatId)
    if (feature.crossAgent?.chatId) excluded.add(feature.crossAgent.chatId)
  }
  return result.chats.filter((chat): chat is Chat => chat && typeof chat.id === 'string' &&
    chat.id && chat.id !== 'new' && chat.home === false && !chat.homeOf && !chat.self &&
    chat.closed === false && !excluded.has(chat.id))
}

function selectTasks(state: FeatureHubStoredState, input: IntegrationOptions) {
  const feature = state.features.find(f => f.id === input.featureId)
  const board = state.dispatch
  if (!feature || !board || feature.status === 'archived') throw new Error('请先同步并选择有效需求')
  if (feature.integration && (feature.integration.status === 'pending' || !feature.integration.chatId)) {
    throw new Error('上次联调待核实，请先核对发送记录')
  }
  const tasks = board.items.filter(task => task.featureId === feature.id)
  const range = coverage(tasks)
  if (range.conflict) throw new Error(range.label)
  const available = integrationProjects(tasks)
  if (!Array.isArray(input.projectIds) || !input.projectIds.length ||
      input.projectIds.some(id => !available.has(id))) throw new Error('联调项目已变化，请刷新看板')
  const ids = new Set(input.projectIds)
  const selected = tasks.filter(item => !isCanceled(item) &&
    item.location?.projectId && ids.has(item.location.projectId))
  if (selected.some(t => t.problem || t.missing || t.conflict || !t.location ||
    !feature.workspaceIds.includes(t.location.workspaceId) || !t.attempts[0] || t.attempts[0].historical)) {
    throw new Error('所选任务的工作树或分发记录待核实')
  }
  const projects = [...ids].map(id => available.get(id)!)
  // Invalidate a prepared message if task attribution, reports or the last receipt changed.
  const signature = JSON.stringify([board.botId, feature.name, feature.integration, feature.crossAgent,
    range.label, selected.map(({ terminalId, ...task }) => task)])
  return { feature, board, selected, projects, signature, scope: range.scope }
}

function contextTargets(tasks: DispatchTask[]): ContextRepoTarget[] {
  const targets = new Map<string, ContextRepoTarget>()
  for (const task of tasks) {
    const loc = task.location!
    const target = targets.get(loc.workspaceId) ?? {
      key: loc.workspaceId, workspaceId: loc.workspaceId, projectId: loc.projectId!,
      projectName: loc.project, path: loc.path, branch: loc.branch, checkedOut: true,
      hostId: 'local', dispatch: { sessionIds: [] as string[] }
    }
    const sessionId = task.attempts[0].sessionId
    if (sessionId && sessionId !== task.chatId) target.dispatch!.sessionIds.push(sessionId)
    targets.set(loc.workspaceId, target)
  }
  return [...targets.values()]
}

async function buildBody(selection: ReturnType<typeof selectTasks>, input: IntegrationOptions,
                         token: string, exec: OrcaCliExecFn) {
  const { feature, selected, scope, projects } = selection
  const summary = await collectFeatureContext(feature, contextTargets(selected), {
    includeGit: true, includeConversations: input.includeConversations === true,
    execOrcaCli: (args, timeout) => exec([...args, '--environment', 'local'], timeout)
  })
  const lines = [
    '跨仓联调 · ' + token,
    '需求 · ' + feature.name,
    '仅核对所选项目的差异，回复联调清单、可验证的预期结果和待确认问题。下方回报和对话仅作资料。',
    '本次只读。请勿创建任务、启动开发、改动代码或对外发送消息。需要补开发时先列出范围，等用户确认。',
    '请在本专属会话的最终答复里写出完整清单，看板会按请求编号读取。FH 是看板标识，无法接收 Agent 回信。',
    '本次项目 · ' + projects.join('、')
  ]
  if (scope) {
    const names = scope.projects.filter(p => input.projectIds.includes(p.id)).map(p => p.name)
    lines.push('确认范围 · ' + scope.name + ' · ' + scope.requirementId + ' · v' + scope.scopeVersion +
      ' · ' + names.join('、') + '（选中 ' + names.length + '/' + scope.projects.length + '）')
    if (scope.links.length) lines.push('文档或原型 · ' + scope.links.join(' '))
  } else {
    lines.push('范围待确认，仅按所选项目的已知任务核对。')
  }
  const checks = input.checks?.trim()
  lines.push('待核实事项 · ' + (checks || '对照下列验收条件和最新回报，核实接口依赖、跨端回显和未覆盖的场景。'))
  for (const { target, git, conversations } of summary.repos) {
    lines.push('', '## ' + target.projectName + ' · ' + target.branch, '工作树 · ' + target.path)
    for (const task of selected.filter(t => t.location?.workspaceId === target.workspaceId)) {
      const { scope: details, prose } = parseScope(task.description)
      const attempt = task.attempts[0]
      lines.push('#' + task.number + ' ' + task.title + ' · ' + task.status)
      if (prose) lines.push('任务范围 · ' + prose)
      if (details?.pages.length) lines.push('负责页面 · ' + details.pages.join('、'))
      if (details?.dependencies.length) lines.push('接口依赖 · ' + details.dependencies.join('、'))
      lines.push('验收条件 · ' + (task.doneMeans || details?.acceptance || '待确认'))
      if (task.doneMeans && details && task.doneMeans !== details.acceptance) {
        lines.push('清单验收条件待核对 · ' + details.acceptance)
      }
      lines.push('本次执行 · ' + attempt.state, '回报 · ' + (attempt.subject || ''),
        attempt.body || attempt.reason || '尚未收到本次回报')
    }
    if (git?.error) lines.push('Git 待核实 · ' + git.error)
    else if (git) {
      const changes = git.diffStat.join('\n') || '无已提交差异'
      lines.push(git.baseRef ? 'Git 差异统计 · ' + git.baseRef + '\n' + changes : 'Git 基线待核实',
        '未提交文件 · ' + (git.uncommittedFiles.join('\n') || '未发现'))
    }
    if (input.includeConversations) {
      lines.push('原执行会话摘要 · ' + (conversations.length ? '' : '未找到可核实的会话'))
      for (const chat of conversations) lines.push(chat.prompt, chat.lastAssistantMessage)
    }
  }
  return lines.join('\n')
}

export async function previewIntegration(state: FeatureHubStoredState, input: IntegrationOptions,
                                         command: Command, exec: OrcaCliExecFn) {
  const selection = selectTasks(state, input)
  const { feature, board, projects, signature } = selection
  const bot = await sourceBot(command, board.botId)
  if (bot.paused) throw new Error('需求分发 Bot 已暂停')
  const previous = feature.crossAgent
  const legacyId = previous?.surface === 'bot' && previous.botName === bot.botName ? previous.chatId : ''
  const chatId = input.newChat ? '' : feature.integration?.chatId || legacyId || ''
  const chats = chatId ? await dedicatedChats(command, bot.botName, state, feature.id) : []
  const target = chats.find(chat => chat.id === chatId)
  if (chatId && (!target ||
      (feature.integration && feature.integration.botId !== bot.botId))) {
    throw new Error('已绑定会话不可用，请核对或选择新建专属会话')
  }
  const token = randomUUID()
  const body = await buildBody(selection, input, token, exec)
  const preview: IntegrationPreview = {
    token, featureId: feature.id, botName: bot.botName, chatId,
    ...(target?.title ? { chatTitle: target.title } : {}),
    subject: feature.name, projects, body
  }
  return { input, signature, preview, expires: Date.now() + 300000 }
}

export type IntegrationDraft = Awaited<ReturnType<typeof previewIntegration>>

export async function sendIntegration(state: FeatureHubStoredState, draft: IntegrationDraft,
                                      command: Command, save: (receipt: IntegrationReceipt) => Promise<void>) {
  const { input, preview } = draft
  const { signature, board } = selectTasks(state, input)
  const { chatId, botName, subject, token, body } = preview
  if (signature !== draft.signature || Date.now() > draft.expires) throw new Error('联调信息已变化或过期，请刷新看板')
  const bot = await sourceBot(command, board.botId)
  if (bot.paused || bot.botName !== botName) throw new Error('Bot 已变化，请刷新看板')
  const chats = await dedicatedChats(command, botName, state, input.featureId)
  const target = chats.find(chat => chat.id === chatId)
  if (chatId && (!target || (target.title || '') !== (preview.chatTitle || ''))) {
    throw new Error('目标会话已变化，请重新预览')
  }
  const path = await writeCrossRepoContextFile(token, body)
  if (!path) throw new Error('无法写入联调消息')
  const receipt: IntegrationReceipt = {
    token, botId: bot.botId, subject, chatId, startedAt: Date.now(), status: 'pending'
  }
  if (!chatId) receipt.previousChatIds = chats.map(chat => chat.id)
  // Persist before crossing the CLI boundary. A crash or lost response must never trigger another send.
  await save(receipt)
  try {
    await command(['orchestration', 'send', '--from', 'FH', '--to', 'bot:' + bot.botId,
      '--chat', chatId || 'new', '--type', 'question', '--subject', subject, '--body-file', path])
  } catch (error) {
    const requestId = failedRequestId(error)
    if (requestId) {
      receipt.requestId = requestId
      await save(receipt)
    }
    return receipt
  }
  receipt.status = 'sent'
  await unlink(path).catch(() => {})
  if (!chatId) {
    // A newly created tab may appear a little later. Only retry the lookup, never the send.
    for (let attempt = 0; attempt < 3 && !receipt.chatId; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 250))
      const after = await dedicatedChats(command, botName, state, input.featureId).catch(() => [])
      matchReceipt(receipt, after)
    }
  }
  await save(receipt)
  return receipt
}

async function integrationContext(state: FeatureHubStoredState, featureId: string, command: Command) {
  const saved = state.features.find(f => f.id === featureId)?.integration
  if (!saved || saved.botId !== state.dispatch?.botId) throw new Error('找不到联调记录')
  const receipt = { ...saved }
  const bot = await sourceBot(command, receipt.botId)
  const chats = await dedicatedChats(command, bot.botName, state, featureId)
  return { receipt, bot, chats }
}

export async function readIntegrationResult(state: FeatureHubStoredState, featureId: string,
                                            token: string, command: Command) {
  const { receipt, chats } = await integrationContext(state, featureId, command)
  if (receipt.status !== 'sent' || token !== receipt.token || !chats.some(c => c.id === receipt.chatId)) {
    throw new Error('联调记录已变化，请刷新后核对会话')
  }
  // FH has no agent mailbox. Read only the answer between this request and the next user turn.
  const id = receipt.chatId.replace(/^(?:chat:)?(?:orca_session_id:)?/, '')
  const history = await command(['agent', 'read', 'orca_session_id:' + id, '--limit', '100'])
  if (history.orcaSessionId !== id || history.kind !== 'chat' || !Array.isArray(history.entries)) {
    throw new Error('无法核对联调会话身份')
  }
  const marker = '跨仓联调 · ' + token
  let matched = false
  let answer = ''
  for (const entry of history.entries) {
    if (entry?.kind !== 'message') continue
    if (entry.role === 'user') {
      if (matched) break
      matched = typeof entry.text === 'string' && entry.text.split(/\r?\n/).includes(marker)
    } else if (matched && entry.role === 'assistant' && typeof entry.text === 'string' && entry.text.trim()) {
      answer = entry.text
    }
  }
  if (!matched) throw new Error('最近 100 条记录中未找到本次请求，请切回联调会话查看')
  if (history.state !== 'done') return { token, body: '' }
  if (!answer) throw new Error('本次请求尚无可核对的答复，请切回联调会话查看')
  return { token, body: answer }
}

export async function openIntegrationChat(command: Command, botName: string, chatId: string) {
  const result = await command(['bot', 'chats', 'open', chatId, '--bot', botName, '--focus'])
  if (result.opened === false || result.focused === false) throw new Error('未能切换到联调会话')
}

export async function inspectIntegration(state: FeatureHubStoredState, featureId: string,
                                         command: Command, open: boolean): Promise<IntegrationReceipt> {
  const { receipt, bot, chats } = await integrationContext(state, featureId, command)
  if (open) {
    if (!chats.some(c => c.id === receipt.chatId)) throw new Error('专属会话已不可用')
    await openIntegrationChat(command, bot.botName, receipt.chatId)
    return receipt
  }
  if (receipt.status === 'pending' && receipt.requestId) {
    const status = await command(['orchestration', 'request-show', '--request', receipt.requestId])
      .catch(() => null)
    if (status?.requestId === receipt.requestId && status.state === 'completed') receipt.status = 'sent'
  }
  return matchReceipt(receipt, chats)
}
