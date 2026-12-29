# Feature Hub / 需求分发看板 (`dispatch-feature-hub`)

[简体中文](README.md) · [MIT license](LICENSE) · [Upstream project](https://github.com/maxichao/orca-feature-hub)

![Feature Hub dispatch board](assets/cover.png)

This Orca sidebar plugin syncs tasks from the **需求分发** Bot. Each feature has one card showing its repositories, development sessions and progress through staging and production. For example, the **统一结账** (Unified checkout) card shows the tasks dispatched to `checkout-web`, `order-service` and `payment-api`.

During a merge, the board compares both versions with their common ancestor in a temporary worktree. It can preserve a new test attribute while applying a layout change to the same button. The card lists automatically resolved files. If both sides assign different values, one side deletes a file the other edits, or a commit check fails, the board stops before pushing that repository's target branch and shows the reason. Retry after resolving the issue.

If a resumed session reports only a self-test commit and file path, a manual staging merge verifies the report's branch, commit and results. For additional edits, the board also checks the current report's baseline and test results.

## Install and authorize

Requires **Orca >= 1.4.300**, local Git and readable repository paths. Windows and macOS are supported. Enable the plugin system under **Settings → Plugins**, or run `orca plugin system on` yourself.

This edition is based on `maxichao/orca-feature-hub@v0.2.6`. Run the following command from the folder containing this edition's `orca-plugin.json`.

```sh
orca plugin install .
```

Code plugins require consent. The initial command returns `approval_required` (exit 3), the source, requested access and a content fingerprint; it does not install the plugin without approval. Read the access and data-flow sections below. If you agree, use the fingerprint returned for that exact command:

```sh
orca plugin install . --approve <fingerprint>
orca plugin open local.dispatch-feature-hub --panel feature-hub
```

Approval is your decision. Do not copy a placeholder fingerprint or let an agent approve access for you. Publisher identity comes from the repository owner; the manifest intentionally omits the deprecated `publisher` field. These source-install instructions do not imply a community listing or official review.

For a private fork, configure Git credentials on the machine running Orca. SSH uses a loaded agent key and a known host key (`ssh -T git@github.com` can check GitHub connectivity). On macOS use your SSH agent or Keychain; on Windows use OpenSSH Agent or Git Credential Manager. For HTTPS, `gh auth setup-git` or your credential helper configures Git. Never put tokens in the URL:

```sh
orca plugin install git@github.com:<owner>/orca-feature-hub.git
orca plugin install https://github.com/<owner>/orca-feature-hub.git
```

## Using the board

1. Add the projects to Orca and ask the **需求分发** Bot to dispatch a task for each project in the agreed scope. Use the full feature name for both the worktree display name and Git branch, e.g. `feature/统一结账`. See the [Bot template](bot-template.md).
2. Open **需求分发看板** in the sidebar. Check the number of dispatched projects on the card. Select **查看详情** to see the requirement ID, scope and worktree path.
3. Choose **打开会话** on a repository to resume development. **跨仓联调** opens a new dedicated chat and sends a cross-repository integration request immediately. Use **查看联调清单** or **切回联调会话** to revisit the latest result.
4. Select **合入目标** on the feature card. The default is `release · 预发` for staging. Choose `master · 生产` for production. Press **提交、推送并合入** to check tasks and worktrees, commit changes in each repository, push the feature branches, then merge into and push the selected target. Commit messages use `feat: <feature name>` and Git commit hooks run. Results appear per repository and failed operations can be retried.
5. Check staging and production progress. Once development and local checks pass and the worktree and commits are verified, background jobs can merge into and push `release`. A production merge requires selecting `master` and pressing the merge button. The feature is archived when every relevant remote `master` contains its commits.

![Three dispatched tasks, repository status and integration action for Unified checkout](assets/feature-overview.png)

The example uses the actual panel rendered offline with fictional data. See [showcase assets](assets/README.md).

## How tasks relate to repositories

- The board matches Bot tasks by requirement ID first. For older tasks without an ID, it checks the full `feature/<feature name>` branch and worktree records. Open **未归组** to inspect conflicts.
- Linked worktrees show branch names, Git change counts, ahead/behind counts and agent state. **刷新状态** refreshes status and syncs tasks.
- Search by feature name, notes, repository or branch. **专注** temporarily hides unrelated Git projects and restores their visibility on exit.
- Legacy local features support archiving, restoring and deleting. Deleting removes the record by default. If you choose to remove linked worktrees, you can also remove local branches Orca confirms are merged. A partial failure keeps the feature and remaining links for retry.

## Permissions and data flow

| Declared capability | Purpose |
| --- | --- |
| `workspace:read` | Read project/workspace names, paths, branches and status; receive workspace events |
| `workspace:write` | Open workspaces, focus sessions and change project visibility for focus mode |
| `workspace:create` | Create branches/worktrees; project setup scripts may run according to Orca settings |
| `agent:read` | Observe agent state and state changes |
| `agent:launch` | Start the selected agent in the selected workspace using Chat or CLI |
| `storage:own` | Persist features, associations, session bindings and focus state |

The `trusted-worker` runs Node code with your operating-system account's access. It calls the local Orca CLI to read dispatch records, locate worktrees and open chats. It uses Git to check linked worktrees, commits and progress on remote branches. When staging checks pass, background jobs merge into and push `release`. Pressing **提交、推送并合入** commits tracked changes and untracked files allowed by Git, pushes the feature branches, then uses temporary worktrees to merge into and push the selected `release` or `master`. Untracked `.openclaw/tasks/task_<12 lowercase hexadecimal digits>/gate-result.md` reports stay in the feature worktrees. Merge conflicts and push failures appear per repository. Retries check existing commits and remote state.

**跨仓联调** writes a temporary Markdown file and sends an integration request to a new dedicated **需求分发** Bot chat. The Bot and its model service may receive project paths, branches, task scope, acceptance criteria, recent task results, Git diff statistics and uncommitted filenames.

For legacy local features, **跨仓智能体** offers a context preview with optional Git and recent conversation summaries. History comes from the local Orca CLI and depends on current history settings. Full snapshots are stored under `orca-feature-hub` in the system temporary directory. Handle prompts, conversations and files according to your repository's confidentiality requirements.

## Updates and troubleshooting

```sh
orca plugin list --json
orca plugin update <pluginKey>
orca plugin update --all
```

Use the actual plugin key from `list`; a local folder normally becomes `local.dispatch-feature-hub`. Updates from the same source with no new access reuse existing approval; expanded access requires a new review and fingerprint.

| Symptom | Action |
| --- | --- |
| `approval_required` / `approval_stale` | Review the current source and access; only you decide whether to run its returned approval command |
| `plugin_system_disabled` | Enable the plugin system in Settings → Plugins |
| Cannot find panel | Check `plugin list`, then `orca plugin open <pluginKey> --panel feature-hub` |
| Missing task | Check the task and project list in the **需求分发** Bot, select **刷新状态**, then check **未归组** for conflicts |
| Git status missing | Check local Git, linked worktree paths, permissions and remote configuration |
| Checkout blocked | Handle uncommitted changes yourself, or create an independent worktree; the plugin does not discard changes |
| Cannot open session | Check the latest task run, its linked worktree and local Orca CLI availability |
| Conversation summaries absent | Check local CLI/history availability; do not enable history just to populate a preview |
| Private install fails | Configure Git credentials on the Orca host; never embed tokens in a URL |

## Development and upstream versions

Orca loads TypeScript and TSX directly. Run this command from the plugin directory to validate the manifest.

```sh
orca plugin validate . --json
```

Run `orca plugin check .` to check panel rendering offline. Some upstream `v0.2.6` tests still depend on removed APIs, so `orca plugin test .` and repository-wide type checking fail. To verify the running plugin, open the board in the Orca sidebar and check the feature cards, repository status and session buttons.

- **0.2.6** adds optional cleanup of linked worktrees and merged local branches when deleting a feature, with results for each branch.
- **0.2.5:** Simplify cross-repository handoffs to dedicated Orca Bot chats (defaulting to `PM`, compact `FH:` chat title prefix, exact `bot chats open --focus` refocus, keeping per-repo Chat/CLI), support concurrency limits, progress and deduplication for batch worktree creation, add event debouncing and serialized storage writes, keeping all 6 capabilities unchanged.
- **0.2.4:** MIT license, bilingual documentation, original icon/cover and fictional real-component showcase. Runtime logic, minimum Orca version and permissions remain those of 0.2.3.
- **0.2.3:** Normalize CLI worktree selectors for Chat launches with path fallback (`d709fb6`).
- **0.2.2:** Windows Orca CLI path/environment fixes and inline card forms.
- **0.2.1:** Chat / CLI launch selection.
- **0.2.0:** Cross-repository context agents.
- **0.1.0:** Feature management, status, batch worktrees and focus mode.

## License

[MIT License](LICENSE), Copyright (c) 2026 maxichao. Repository releases, community indexing and official review are separate; this README does not claim acceptance or review.
