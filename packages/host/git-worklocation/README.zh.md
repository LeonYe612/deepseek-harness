# @deepseek-ai/dsh-host-git-worklocation

[English](README.md) | 中文

dsh Web GUI 宿主侧的 git 工作位置能力。`GitWorklocationService` 与某个 `shell` 执行器一同挂载并注册为 `ctx.gitWorklocation`，按仓库回答一组问题：现有哪些工作位置（主工作树与各 linked worktree，各含 HEAD、分支、detached 标记与脏状态摘要）、有哪些本地分支及各自被哪个 worktree 持有、以及如何为某分支创建或复用 worktree。RPC 域与上下文栏 UI 不在本包内；本包只暴露同进程服务。

每次 git 调用都是固定 argv 片段，经 `ctx.shell` 执行并带显式 workdir、单次调用超时与 stdout 字节预算——git 不会在别处运行，本包也从不 checkout 或改动任何既有工作树。失败以 `GitWorklocationError` 抛出，携带封闭的失败词表（`not-a-repo`、`git-unavailable`、`branch-missing`、`worktree-exists`、`create-failed`、`invalid-path`、`invalid-branch-name`），消费方按码映射，无需字符串匹配。

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `commandTimeoutMs` | `10000` | 每次前台 git 调用的超时 |
| `stdoutMaxBytes` | `1000000` | 每次调用的 stdout 捕获预算 |
| `worktreeParentStrategy` | `'sibling'` | 新 worktree 落在主工作树旁（`<mainParent>/<repoBasename>-<sanitizedBranch>`）；唯一策略 |
| `worktreeParentPath` | — | 显式绝对父目录，设置时覆盖上述策略 |

组合条目要么给出全部字段，要么全不给（用上表默认值）。不可用的取值在构造时经 `assertServiceableConfig` 令插件加载失败。

## 模型体验

无，本服务不注册提示词、工具、消息或提供方请求；该能力仅经由后续的消费方才会与模型相关。

#### KV Cache 影响

无；本包从不组装模型输入。

## 已知限制与暂缓事项

- **不做 worktree 删除/清理** —— 服务只列出与创建 worktree；删除、prune、清理失联 worktree 的注册记录均不在范围内（已消失的 worktree 目录在被 git prune 前仍作为一个脏状态为干净的工作位置上报）。
- **不做远程分支操作** —— 仅本地分支；创建、跟踪、fetch、push、删除远程分支均不在范围内。
