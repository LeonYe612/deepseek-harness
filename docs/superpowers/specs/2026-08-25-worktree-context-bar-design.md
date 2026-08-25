# DSH 顶部工作上下文栏（项目 / 工作位置 / 分支）— 设计规格

- 日期：2026-08-25
- 状态：待用户审阅
- 已批准方案：方案 2 —— 以 worktree 为会话工作位置（不复用「直接 checkout 当前目录」与「仅管理已有 worktree」两种方案）

## 1. 目标与非目标

### 目标

在默认 composer 上方新增一行常驻上下文栏（空会话与已有会话两种状态均显示），提供三个 chip 菜单：

1. **项目**（Workspace）：复用现有 Workspace 数据与选择流程；
2. **工作位置**（Work Location）：主目录或任一已发现 worktree，可新建本地工作树；
3. **分支**（Branch）：切换到目标分支——优先进入该分支已有 worktree，否则创建新 worktree 再绑定会话。

核心安全承诺：**绝不隐式 `git checkout` 当前工作目录**；一切目录切换都是可失败事务，失败时保留旧工作位置并显示具体错误。

### 非目标

- 不管理远程分支的创建/删除/推送；
- 不提供 worktree 的删除/清理 UI（后续迭代）；
- 不迁移未提交改动（主目录脏状态照常可用，新 worktree 不携带这些改动，UI 提示即可）；
- 不改变现有 Workspace registry 的持久化格式（`WorkspaceView` 契约不变，见 `packages/host/apiproxy/src/api/workspace.ts:21-36`）。

## 2. 术语

| 术语 | 定义 |
|---|---|
| Workspace | 既有注册表实体：一个目录路径上的稳定 id + 显示标题 + 会话账目（`WorkspaceRegistry`，`packages/workspace/workspace/src/index.ts:92`） |
| Work Location | 一个真实目录：仓库主工作树（main worktree），或其下任一 linked worktree |
| Main worktree | `git worktree list --porcelain` 中不带 `bare` 的第一项 |

## 3. 架构

### 3.1 平面划分

```
Client (浏览器)                          Host (DSH Node 进程)
┌──────────────────────┐   RPC (request/response)   ┌──────────────────────────────┐
│ ui-worklocation 包    │ ─────────────────────────→ │ apiproxy: worklocation.*      │
│ 上下文栏 + 三菜单     │   事件 host/*-changed      │   ├ git-worklocation 能力     │
│ 纯展示/交互，无 git   │ ←───────────────────────── │   │  (Service Definition      │
│ 业务状态              │                            │   │   + local git provider)   │
└──────────────────────┘                            │   └ session.setCwd 事务       │
                                                    └──────────────────────────────┘
```

浏览器不运行 git、不持有 git 业务状态，只读取 Host 推送的快照并发起操作请求（与既有 `workspace.*` 域同构）。

### 3.2 Host：git-worklocation 能力 seam

按仓库 capability-seam 规矩（Service Definition / Provider / Consumer 三角色齐备）：

- **新包 `packages/host/git-worklocation`**：
  - `src/types.ts`：纯类型（`GitWorktreeInfo`、`WorklocationSnapshot`、操作请求/结果、错误码 union）；
  - Service Definition：`GitWorklocationService`——`probe(cwd)`、`listWorktrees(mainPath)`、`listLocalBranches(mainPath)`、`createWorktree({ mainPath, branch, directoryName? })`；
  - local provider：经 `dsh-shell` 的 `ShellExecutor`（`packages/shell/shell/src/types.ts:33-45`，`workdir` + stdout 字节预算）执行只读探测命令与 `git worktree add`，不引入新依赖。
- **探测命令集**（全部带超时与输出上限，非零退出映射为结构化错误码）：
  - `git worktree list --porcelain` → 解析 path/HEAD/branch/detached/bare；
  - `git status --porcelain`（逐 worktree）→ 脏状态摘要（仅 dirty 布尔 + 变更计数，不拉文件清单）；
  - `git branch --format %(refname:short)` → 本地分支列表；
  - `git worktree add <path> <branch>` → 创建（`--` 前无用户输入拼接，路径由 Host 规范化生成）。
- **worktree 默认目录策略**（Config 字段，cordis.yml 可配，不写死）：
  - `worktreeParentStrategy`: `'sibling'`（默认）→ `<mainPath 的父目录>/<repoBasename>-<sanitizedBranch>`；
  - `worktreeParentPath`: 显式指定父目录时覆盖上述策略；
  - 分支名规范化：非 `[A-Za-z0-9._-]` 字符逐段替换为 `-`，折叠连续 `-`，去首尾 `-`，结果为空则报 `worklocation-invalid-branch-name`。

### 3.3 Host：`session.setCwd` 事务（新增 RPC）

现状：`session.create` 之后 cwd 不可变（`packages/host/apiproxy/src/api/sessions.schema.ts:101-110` 仅接受初始 `cwd`/`workspaceId`）；WorkspaceRegistry 按 canonical-cwd 索引归属（`packages/workspace/workspace/src/index.ts:575-606`）。

新增 `session.setCwd`（`packages/host/apiproxy/src/api/sessions.ts` + `sessions.schema.ts`），**一次可失败事务**，按序执行、任一步失败即整体回退：

1. 校验 session 存在且**非 running**（running 时返回 `session-busy`，UI 侧菜单禁用）；
2. `realpath` 目标目录，确认存在且为目录（失败 → `worklocation-invalid-path`）；
3. 更新 session header 的 `cwd` 并持久化（session-persistence）；
4. WorkspaceRegistry 归属迁移：从旧 workspace 的 `sessionIds` 移除，加入覆盖新 canonical path 的 workspace（已存在则复用，否则 `workspace.create` 语义内联创建）；
5. 发布事件：`host/workspace-changed`（已有，`events.schema.ts:83`）× 涉及的两方 + 新增 `host/session-cwd-changed` `{ sessionId, cwd }`（`events.schema.ts` 的 HostEvent union 追加）。

事务期间不发布中间态（「Publish state only at its commit point」）。

### 3.4 Host：`worklocation.*` RPC 域（新增）

按 `rpc-map.ts` 既有 domain 注册模式（对照 `'workspace.list': WorkspaceApi['list']`，`rpc-map.ts:46-52`）：

| 方法 | 请求 | 响应 |
|---|---|---|
| `worklocation.snapshot` | `{ sessionId }` | `WorklocationSnapshot`（下述） |
| `worklocation.createWorktree` | `{ sessionId, branch, directoryName? }` | `{ snapshot }`（创建或复用后的新快照） |
| `worklocation.switchLocation` | `{ sessionId, path }` | `{ snapshot }`（= 校验 + 可选 workspace.create + session.setCwd 的组合入口） |
| `worklocation.switchBranch` | `{ sessionId, branch }` | `{ snapshot }`（复用该分支已有 worktree，否则先创建，再 switchLocation） |

`WorklocationSnapshot`：

```ts
interface WorklocationSnapshot {
  /** 当前 session 绑定的 canonical path 与其 workspace 投影。 */
  current: { path: string; workspaceId: WorkspaceId }
  /** null = 当前目录不是 git 仓库（三 chip 降级，见 §5.4）。 */
  repo: null | {
    mainPath: string
    /** 全部 worktree（含主工作树），每项含 path/isMain/head/branch/detached/dirty。 */
    locations: Array<{
      path: string
      isMain: boolean
      head: string
      branch: string | null   // detached 时 null
      detached: boolean
      dirty: boolean          // 变更计数 > 0
      changeCount: number
    }>
    /** 本地分支名列表（含每分支是否已有 worktree 的映射）。 */
    branches: Array<{ name: string; worktreePath: string | null }>
  }
  /** 操作进行中的pending标记由 Client 本地管理，不入快照。 */
}
```

错误码 union（Client 按码渲染文案）：`worklocation-not-a-repo` / `worklocation-git-unavailable`（git 不在 PATH） / `worklocation-branch-missing` / `worklocation-worktree-exists`（路径被非目标分支 worktree 占用，需显式命名）/ `worklocation-create-failed`（附 git stderr 摘要）/ `worklocation-invalid-path` / `worklocation-invalid-branch-name` / `session-busy` / `session-not-found`。

### 3.5 Client：`packages/client/ui-worklocation` 包

- 注册新 slot `'conversation.composer.context'`：`{ kind: 'list'; scope: 'session-maybe' }`——渲染于 `'conversation.composer.bar'`（`scope: 'session-maybe'`，`packages/client/ui-conversation/src/client/contract/slots.ts:245`）之上、sticky composer 座位内部；空会话（无 session）时由本地草稿态供给当前路径。slot 在 `ui-conversation` 的 SlotMap 声明（declaring is claiming），`ui-worklocation` 注册条目渲染。
- 组件：`ContextBar`（三 chip 行）→ `ProjectChip` / `LocationChip` / `BranchChip` + 共享 `ChipMenu`（弹层：互斥打开、Esc 关闭、点外关闭、方向键导航、Enter 选择、loading 态禁交互、error 态内联展示并保留旧选择）。
- 状态：`useWorklocationSnapshot(sessionId)`——订阅 `host/session-cwd-changed` / `host/workspace-changed` 失效后按需重新 `worklocation.snapshot`；操作期本地 pending 标记，成功以返回快照为准（不乐观更新）。
- 样式：沿用暗色主题 token 与既有菜单组件（`ui-primitives`），无新主题变量；i18n 走 `ui-worklocation/src/client/locales.ts` 模式（对照 `ui-workspace/src/client/locales.ts`）。

### 3.6 三菜单行为定义

| 菜单 | 数据源 | 选择后的真实操作 |
|---|---|---|
| 项目 | 既有 `workspace.list`（`workspace.ts:46`）+ 现有 WorkspacePicker 流程 | 选已有项目 → `worklocation.switchLocation` 到该项目主目录；新建项目走既有 directory-picker + `workspace.create`，再 switchLocation |
| 工作位置 | snapshot.repo.locations | 选中 → `worklocation.switchLocation(path)`；「新建本地工作树」入口 → 选分支（默认当前分支）→ `worklocation.createWorktree` → switchLocation |
| 分支 | snapshot.repo.branches | 选中 → `worklocation.switchBranch(branch)`：该分支已有 worktree 则直接 switchLocation；否则 createWorktree + switchLocation |

## 4. 安全与失败处理（验收级约束）

1. **绝不隐式 checkout**：任何路径都不执行 `git checkout`；分支切换只通过「进入/创建 worktree + 会话目录重绑定」实现。
2. **会话切换目录是事务**（§3.3）：git 操作成功且目标目录 `realpath` 验证通过之后才提交 session 绑定；任一步失败，会话保持原目录，错误码 + git stderr 摘要回传 UI。
3. **running 会话禁止切换**：`session-busy`；菜单项显示禁用态与原因。
4. **目录名冲突显式化**：目标路径已存在且为该分支 worktree → 静默复用；已存在但属于其他分支/非 worktree → `worklocation-worktree-exists`，要求用户在创建面板显式命名，无提示覆盖一律禁止。
5. **主目录脏状态**：不阻塞任何操作；仅在「新建本地工作树」确认面板提示「未提交改动不会带过去」。
6. **非 git 仓库降级**：项目 chip 照常；工作位置 chip 显示当前目录（仅主目录一项）；分支 chip 隐藏或禁用（显示「非 Git 仓库」），不报错。
7. **探测命令全部受控**：固定参数、`workdir` 限定、stdout 字节上限、超时；git 不在 PATH → `worklocation-not-a-repo` 同级错误码 `worklocation-git-unavailable`（UI 文案区分）。

## 5. 测试策略

按仓库测试政策（`docs/testing.md`：keyless snapshot + REAL-composition 测试为发布门禁）：

1. **包级单测（vitest）**：
   - git-worklocation：porcelain 解析（含 detached/bare）、分支名规范化、worktree 复用判定、目录冲突错误码、非零退出映射。用临时目录真实 git（macOS/Linux 可回放）。
   - session.setCwd：事务失败（目录不存在/running/workspace 归属失败）不改变原绑定与归属；成功路径两方 workspace 账目正确。
   - ui-worklocation：三菜单互斥、键盘导航、Esc/点外关闭、loading/error 展示、非 git 仓库降级（client spec 模式，对照 `ui-workspace/tests/workspace-browser.client.spec.tsx`）。
2. **REAL-composition 测试**：test-only `cordis.yml` 挂真实 Loader + local git provider + 临时仓库，断言 `worklocation.snapshot` / `switchBranch` 的 model-visible 输出。
3. **keyless snapshot**：组装 Web e2e 走真实临时 Git 仓库：选项目 → 新建 worktree → 选分支 → 断言 session cwd 更新（对照 `pnpm run test:snapshot` 既有回放机制）。
4. **GUI GIF**：按 `record-browser-gif` 技能，从本 PR 真实 server 录制上下文栏与三菜单交互（PR 门禁要求）。
5. **文档同步**：apiproxy README、`docs/tool-catalog`/事件目录、双语 README 随实现同 PR 更新（`pnpm run doc-sync` 过闸）。

## 6. 交付切分建议（供实施计划展开）

1. Host git-worklocation 能力（探测 + 创建 + 单测）；
2. `session.setCwd` 事务 + 事件；
3. `worklocation.*` RPC 域 + schema；
4. Client slot 声明 + ContextBar 骨架（项目 chip 先行）；
5. 工作位置 / 分支 chip 与三个操作流；
6. REAL-composition + snapshot + GIF 收尾。

每步独立可验证、可提交；1–3 与 4 无阻塞边可并行（4 的数据源用 fixture 快照）。

## 7. 关键仓库锚点（实现时对照）

| 主题 | 锚点 |
|---|---|
| Workspace wire 契约 | `packages/host/apiproxy/src/api/workspace.ts:21-36` |
| RPC domain 注册模式 | `packages/host/apiproxy/src/api/rpc-map.ts:46-52` |
| Host 事件 union | `packages/host/apiproxy/src/api/events.schema.ts:72-91` |
| session.create cwd 语义 | `packages/host/apiproxy/src/api/sessions.schema.ts:101-110` |
| Workspace 归属索引 | `packages/workspace/workspace/src/index.ts:575-606` |
| composer bar slot（session-maybe） | `packages/client/ui-conversation/src/client/contract/slots.ts:245` |
| Host 执行通道 | `packages/shell/shell/src/types.ts:33-45` |
| client locales 模式 | `packages/client/ui-workspace/src/client/locales.ts` |
| agent 读 cwd | `packages/core/agent-loop/src/index.ts:353` |
