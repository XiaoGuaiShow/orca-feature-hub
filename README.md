# 需求分发看板 / Feature Hub (`dispatch-feature-hub`)

[English](README.en.md) · [MIT 许可证](LICENSE) · [上游项目](https://github.com/maxichao/orca-feature-hub)

![需求分发看板](assets/cover.png)

看板在 Orca 右侧栏同步「需求分发」Bot 的任务，把同一需求涉及的仓库放在一张卡片上。例如，Bot 为「统一结账」分发了前端、订单、支付三个任务，你可以在同一张卡片上查看各仓的进度，回到对应的开发会话。

## 使用流程

1. 把项目加入 Orca，让「需求分发」Bot 按确认的项目清单分发任务。每个项目的工作树显示名和 Git 分支名都使用 `feature/需求名称`，例如 `feature/统一结账`。分发格式见 [Bot 模板](bot-template.md)。
2. 打开右侧栏的 **需求分发看板**。同步后，检查卡片上的已派项目数。点 **查看详情** 可以核对需求编号、项目范围和工作树路径。
3. 在仓库行点 **打开会话**，继续该仓的开发。点 **跨仓联调** 会直接新开专属会话并发送联调请求。要查看上次结果，点 **查看联调清单** 或 **切回联调会话**。
4. 在需求卡片选择 **合入目标**，默认 `release · 预发`，也可选择 `master · 生产`。点击 **提交、推送并合入**，看板核对任务与工作树，提交各仓改动、推送需求分支，再合入并推送所选目标。提交说明使用 `feat: 需求名称`，保留 Git 提交检查。卡片会显示每个仓库的合入结果和自动修复的文件。部分失败后可重试。
5. 查看各仓的预发和生产进度。开发与自测通过，且工作树和提交核实后，看板可在后台自动合入并推送预发分支 `release`。合入生产分支 `master` 需要在卡片选择并执行。所有涉及项目的远端 `master` 都包含本次需求提交后，需求自动归档。

![统一结账的三个分发任务、仓库状态和联调入口](assets/feature-overview.png)

示例图由真实面板和虚构数据离线生成。详见 [展示资源说明](assets/README.md)。

合入时，看板在临时工作树中对比共同基线和两边的改动，自动合并可以同时保留的修改。例如，一边给按钮添加测试标记，另一边调整按钮布局。双方对同一个值的修改互斥、删除与修改冲突，或提交检查失败时，看板停止推送该仓的目标分支，在卡片中提示原因。解决后可重试。

原会话恢复后，如果回报只提供了自测报告的提交号和路径，手动合入预发时看板会核对报告所属分支、提交和自测结果。工作树还有新改动时，还会核对本轮报告记录的基线和自测结果。

## 任务与仓库如何关联

- 看板优先按需求编号匹配 Bot 任务。缺少编号的旧任务会结合完整的 `feature/需求名称` 和工作树记录核对归属。编号或归属冲突时，可在 **未归组** 中查看原因。
- 每个已关联的工作树显示分支、Git 改动数、领先或落后的提交数和智能体状态。点 **刷新状态** 可以重新核对并同步任务。
- 可按需求名、备注、仓库名或分支名搜索。点 **专注** 可暂时隐藏无关 Git 仓库，退出后恢复原来的显示状态。
- 旧版保留的本地需求仍支持归档、恢复和删除。默认只删除需求记录。如选择一并移除工作树，可再选择删除 Orca 确认已合并的本地分支。部分移除失败时，需求和剩余关联会保留，方便重试。

## 前置条件

- **Orca**：版本 `>= 1.4.300`（macOS / Windows 均支持）
- **启用插件系统**：在 Orca 中打开 `Settings -> Plugins` 启用插件，或执行：

```sh
orca plugin system on
```

## 安装（macOS & Windows）

### 1. 从本地目录安装分发版

本版本基于上游 `maxichao/orca-feature-hub@v0.2.6` 开发。在包含本版 `orca-plugin.json` 的目录运行以下命令。

```sh
orca plugin install .
```

### 2. 从私有 GitHub 仓库安装

Orca 使用本机 Git 凭据拉取仓库（不会交互式弹窗提示密码，也拒绝在 URL 中硬编码 Token）。

- **方式 A：SSH（推荐，macOS 与 Windows 通用）**
  - macOS：确认 SSH Key 已加入 `ssh-agent`（`ssh-add --apple-use-keychain ~/.ssh/id_ed25519`）。
  - Windows：确认 OpenSSH Authentication Agent 已启动并已加载密钥（`ssh-add`），且 `ssh -T git@github.com` 可连通。
  - 安装命令：
    ```sh
    orca plugin install git@github.com:<owner>/orca-feature-hub.git
    ```
- **方式 B：HTTPS**
  - macOS：运行 `gh auth setup-git` 或确认 Git 已配置 `osxkeychain` 凭据助手。
  - Windows：运行 `gh auth setup-git` 或确认已登录 Git Credential Manager（GCM）。
  - 安装命令：
    ```sh
    orca plugin install https://github.com/<owner>/orca-feature-hub.git
    ```

### 3. 首次安装授权（`--approve`）

本插件运行在 `trusted-worker` 中，以你的系统账户权限执行本机 Node 代码，用于同步 Bot 任务、操作工作区、核对关联工作树的 Git 状态和处理预发合入。首次执行 `orca plugin install` 时，Orca 会先输出所需权限清单与内容指纹（exit code `3`，`approval_required`），未授权不会安装插件。请先核对来源、权限及下文的数据流。确认后使用本次命令返回的指纹和对应的安装来源。以下以本地目录安装为例。

```sh
orca plugin install . --approve <fingerprint>
```

安装完成后，可在右侧栏打开 **需求分发看板** 面板，或运行：

```sh
orca plugin open local.dispatch-feature-hub --panel feature-hub
```

## 更新与管理

更新所有已安装插件：

```sh
orca plugin update --all
```

仅更新本插件（先用 `orca plugin list` 查看准确的 `<pluginKey>`，从 GitHub 安装时通常为 `<owner>.dispatch-feature-hub`）：

```sh
orca plugin update <pluginKey>
```

> 若新版本未新增权限或变更 `execution` 级别，更新会自动复用原有授权；若新增了权限，按提示追加 `--approve <fingerprint>` 即可。

## 本地开发与验证

Orca 直接加载 TypeScript 和 TSX。可在插件目录运行以下命令校验清单。

```sh
orca plugin validate . --json
```

运行 `orca plugin check .` 可离线检查面板渲染。上游 `v0.2.6` 的部分测试仍依赖已移除的接口，因此 `orca plugin test .` 和全库类型检查会失败。验证运行效果时，请在 Orca 侧栏打开看板，核对需求卡片、仓库状态和会话入口。

## 权限、数据流与隐私

| 清单权限 | 实际用途 |
| --- | --- |
| `workspace:read` | 读取项目、工作区路径、分支及状态，响应工作区事件 |
| `workspace:write` | 跳转工作区、聚焦会话、专注模式显示/隐藏项目 |
| `workspace:create` | 创建分支与 Worktree；项目的 setup 脚本可能按 Orca 设置执行 |
| `agent:read` | 读取智能体状态和状态变更 |
| `agent:launch` | 在选定工作区启动所选智能体，Chat 或 CLI 模式 |
| `storage:own` | 保存需求、关联关系、会话绑定和专注状态 |

`trusted-worker` 使用当前系统账户运行 Node 代码。它通过本机 Orca CLI 读取分发记录、定位工作树和打开会话，通过 Git 核对已关联工作树的改动、提交和远端合入进度。预发条件满足时，worker 会在后台合入并推送 `release`。点击 **提交、推送并合入** 会提交工作树中的已跟踪及未被 Git 忽略的改动、推送需求分支，并在临时工作树合入和推送所选 `release` 或 `master`。未跟踪的 `.openclaw/tasks/task_<12位小写十六进制编号>/gate-result.md` 保留在工作树中。合并冲突或推送失败时显示逐仓结果，重试时核对已有提交和远端状态。

点击 **跨仓联调** 后，插件将项目路径、分支、任务范围、验收条件、最新执行结果、Git 差异统计和未提交文件名等写入临时 Markdown 文件，并向「需求分发」Bot 的新专属会话发送核对请求。Bot 及其模型服务可能接收这些内容。

旧版保留的本地需求的 **跨仓智能体** 支持预览上下文，可选 Git 和近期会话摘要。历史摘要通过本机 Orca CLI 查询，取决于现有历史记录设置。完整快照位于系统临时目录下的 `orca-feature-hub`。请按仓库保密要求处理文件、提示和对话内容。

## 排错

| 情况 | 处理 |
| --- | --- |
| `approval_required` / `approval_stale` | 阅读来源和当前权限，仅由你决定是否使用该次返回的 `--approve` 命令 |
| `plugin_system_disabled` | 在 Settings → Plugins 启用插件系统 |
| 面板找不到 | `orca plugin list --json` 查看实际 plugin key，然后 `orca plugin open <pluginKey> --panel feature-hub`；本地目录安装通常是 `local.dispatch-feature-hub` |
| 找不到分发任务 | 核对「需求分发」Bot 中的任务和项目清单，点 **刷新状态**，再查看 **未归组** 中的冲突原因 |
| Git 状态不可用 | 核对本机 Git、关联工作树路径、访问权限和远端配置 |
| 切分支被拦截 | 先自行提交/暂存处理改动，或改用独立 Worktree；插件不会丢弃改动 |
| 无法打开会话 | 核对任务的最新执行记录、关联工作树和 Orca CLI 是否可用 |
| 历史摘要缺失 | 检查本机 CLI 与历史功能是否可用，不为补摘要自动开启历史设置 |
| 私有仓库安装失败 | 在运行 Orca 的主机配置 Git 凭据，勿将 Token 写进 URL |

## 上游版本说明

- `0.2.6`：删除需求时可选择清理关联工作树及已合并的本地分支，并逐项查看分支处理结果。
- `0.2.5`：跨仓交接精简为纯 Bot 编排（默认自动选 `PM`，`--from FH` 短前缀标题，`bot chats open --focus` 精准切回，保留单仓 Chat/CLI）；批量建分支支持并发控制、进度显示和防重；增加事件刷新防抖与 Storage 串行写队列；保持 6 项权限不变。
- `0.2.4`：MIT 开源材料、双语说明、原创图标/封面和脱敏真实组件展示；保留 `0.2.3` 功能、最低版本及六项权限，运行时逻辑未变。
- `0.2.3`：规范化 Chat 启动的 CLI Worktree selector，并提供路径回退（`d709fb6`）。
- `0.2.2`：Windows Orca CLI 路径与环境修复，卡片表单就地展开。
- `0.2.1`：Chat / CLI 双启动方式。
- `0.2.0`：跨仓上下文智能体。
- `0.1.0`：需求管理、状态、批量 Worktree 与专注模式。

## 许可证

[MIT License](LICENSE)，Copyright (c) 2026 maxichao。社区目录索引和官方审核状态独立于本仓库发布，本文不作已收录或已审核声明。
