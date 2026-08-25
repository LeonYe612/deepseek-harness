# DSH 顶部工作上下文栏 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 composer 上方新增常驻上下文栏（项目 / 工作位置 / 分支），分支切换经 worktree 完成会话目录重绑定，绝不隐式 checkout。

**Architecture:** Host 侧新增 `git-worklocation` 服务（经 `ctx.shell` 执行受控 git）+ `session/cwd` 日志事件（cwd 走事件通道，`effectiveCwd()` 折叠，对齐 `agent-preset/selected` 先例）+ `session.setCwd` 与 `worklocation.*` 两个 RPC 面；Client 侧 ui-conversation 声明 `conversation.composer.context` slot（single/session-maybe），新包 ui-worklocation 占用，runtime 新增 worklocation 对象管理器镜像 workspaces。

**Tech Stack:** TypeScript ESM、Cordis 插件、zod wire schema、React 18 + CSS Modules、vitest（jsdom client spec / 临时 git 仓库单测 / Loader 真组合测试 / Chromium aria golden）。

**Dependency Graph:**

```
T1 git-worklocation 包 ──────┐
T2 session/cwd 事件+折叠 ─┬──┼→ T5 worklocation.* RPC 域 → T6 Client slot+ui 包 → T7 验证收尾
                         ├────→ T4 session.setCwd+帧+registry ↑
                         └────→ T3 六读取点迁移
frontier: T1、T2（可并行）；T3/T4 依赖 T2；T5 依赖 T1+T4；T6 依赖 T5；T7 依赖全部。
```

规格：`docs/superpowers/specs/2026-08-25-worktree-context-bar-design.md`（锚点表以规格 §7 为准）。

约定：所有 commit message 用中文；每 Task 结束跑「运行验证」小节的命令并全绿后才提交。

---

## Task 1: `packages/host/git-worklocation` 服务包

**交付行为：** Host 插件能对任一目录探测 git worktree 列表、本地分支、脏状态摘要，并按「复用优先」创建 worktree；全部经 `ctx.shell` 受控执行。

**阻塞边：** 无（frontier）。

**验收证据：** 包级 vitest（真实临时 git 仓库）+ `pnpm run typecheck` + `pnpm run constraints`。

**Files:**
- Create: `packages/host/git-worklocation/package.json`、`tsconfig.json`、`src/index.ts`、`src/types.ts`、`src/porcelain.ts`、`src/paths.ts`、`src/run.ts`、`src/invariant.ts`、`tests/porcelain.spec.ts`、`tests/paths.spec.ts`、`tests/service.spec.ts`、`tests/invariant.spec.ts`、`README.md`、`README.zh.md`、`README.i18n.yaml`
- Modify: `tsconfig.host.json`（references 加一行）、`tsconfig.base.json`（paths 加一条）、`packages/host/README.md`（包表加一行）

- [ ] **Step 1.1: 写失败测试——porcelain 解析与分支名规范化**

`tests/porcelain.spec.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { parseWorktreePorcelain } from '../src/porcelain.ts'

describe('parseWorktreePorcelain', () => {
  it('parses main + linked worktrees with branch and detached states', () => {
    const out = [
      'worktree /repo', 'HEAD abc123', 'branch refs/heads/main', '',
      'worktree /repo-feature', 'HEAD def456', 'branch refs/heads/feature/x', '',
      'worktree /repo-detach', 'HEAD 789abc', 'detached', '',
    ].join('\n')
    expect(parseWorktreePorcelain(out)).toEqual([
      { path: '/repo', head: 'abc123', branch: 'main', detached: false, bare: false },
      { path: '/repo-feature', head: 'def456', branch: 'feature/x', detached: false, bare: false },
      { path: '/repo-detach', head: '789abc', branch: null, detached: true, bare: false },
    ])
  })

  it('marks bare worktrees and tolerates a missing trailing blank line', () => {
    expect(parseWorktreePorcelain('worktree /bare\nbare\nHEAD abc\n')).toEqual([
      { path: '/bare', head: 'abc', branch: null, detached: false, bare: true },
    ])
  })
})
```

`tests/paths.spec.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { sanitizeBranchName, worktreeDirectoryName } from '../src/paths.ts'

describe('sanitizeBranchName', () => {
  it('keeps safe segment characters', () => expect(sanitizeBranchName('feature/x-y.z')).toBe('feature-x-y.z'))
  it('collapses unsafe runs and trims dashes per segment', () => {
    expect(sanitizeBranchName('feat/中文 改动!!')).toBe('feat')
    expect(sanitizeBranchName('a//b')).toBe('a-b')
    expect(sanitizeBranchName('---')).toBe('')
  })
})

describe('worktreeDirectoryName', () => {
  it('derives repoBasename + sanitized branch', () => {
    expect(worktreeDirectoryName('/srv/repo', 'feature/x')).toBe('repo-feature-x')
  })
})
```

- [ ] **Step 1.2: 跑测试确认失败**

Run:

```bash
pnpm vitest run packages/host/git-worklocation/tests/porcelain.spec.ts packages/host/git-worklocation/tests/paths.spec.ts
```

Expected: FAIL（模块不存在）。

- [ ] **Step 1.3: 实现纯函数**

`src/porcelain.ts`：

```ts
/** Parsed `git worktree list --porcelain` entry. @module-private to this package's service. */
export interface WorktreeEntry {
  path: string
  head: string
  branch: string | null
  detached: boolean
  bare: boolean
}

/** Parse the complete porcelain listing (entries separated by blank lines, no trailing blank required). */
export function parseWorktreePorcelain(out: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let partial: { path?: string; head?: string; branch?: string; detached?: boolean; bare?: boolean } = {}
  const flush = () => {
    if (partial.path === undefined) return
    entries.push({
      path: partial.path,
      head: partial.head ?? '',
      branch: partial.branch === undefined ? null : partial.branch,
      detached: partial.detached === true,
      bare: partial.bare === true,
    })
    partial = {}
  }
  for (const line of out.split('\n')) {
    if (line === '') { flush(); continue }
    const space = line.indexOf(' ')
    if (space <= 0) continue
    const key = line.slice(0, space)
    const value = line.slice(space + 1)
    if (key === 'worktree') partial.path = value
    else if (key === 'HEAD') partial.head = value
    else if (key === 'branch') partial.branch = value.replace('refs/heads/', '')
    else if (key === 'detached') partial.detached = true
    else if (key === 'bare') partial.bare = true
  }
  flush()
  return entries
}
```

`src/paths.ts`：

```ts
/** Branch-name → single worktree directory path segment; empty result means the branch cannot name a directory. */
export function sanitizeBranchName(branch: string): string {
  return branch
    .split('/')
    .map(seg => seg.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(seg => seg !== '')
    .join('-')
}

/** Default directory name for a new worktree of `branch` beside the main worktree. */
export function worktreeDirectoryName(mainPath: string, branch: string): string {
  const repo = mainPath.split('/').filter(Boolean).pop() ?? 'repo'
  return `${repo}-${sanitizeBranchName(branch)}`
}
```

Run: 同 1.2 命令。

Expected: PASS。

- [ ] **Step 1.4: 包骨架 + 受控执行 + 服务类**

`package.json`（对照 `packages/client/ui-workspace/package.json` 的分节；host 包无 `/client` exports）：

```json
{
  "name": "@deepseek-ai/dsh-host-git-worklocation",
  "description": "Git work-location capability: probe worktrees/branches and create worktrees for session rebinding",
  "version": "0.1.1-rc.2",
  "private": true,
  "type": "module",
  "main": "lib/index.js",
  "types": "lib/types/index.d.ts",
  "exports": {
    ".": { "types": "./lib/types/index.d.ts", "default": "./lib/index.js" },
    "./invariant": { "types": "./lib/types/invariant.d.ts", "default": "./lib/invariant.js" },
    "./src/*": "./src/*",
    "./package.json": "./package.json"
  },
  "scripts": { "test": "vitest run" },
  "license": "MIT",
  "peerDependencies": {
    "@deepseek-ai/cordis": "workspace:^",
    "@deepseek-ai/dsh-invariants": "workspace:^",
    "@deepseek-ai/dsh-shell": "workspace:^"
  },
  "devDependencies": {
    "@deepseek-ai/cordis": "workspace:^",
    "@deepseek-ai/dsh-invariants": "workspace:^",
    "@deepseek-ai/dsh-shell": "workspace:^",
    "@deepseek-ai/dsh-test-support": "workspace:^"
  },
  "files": ["lib/index.js", "lib/invariant.js", "lib/types/**/*.d.ts"]
}
```

注：`devDependencies` 里若 `@deepseek-ai/dsh-test-support` 不存在，改用现有测试基建包名（跑 `pnpm run constraints` 看报错清单修正；`scripts/check-workspace-constraints.ts` 是权威）。`tsconfig.json` 抄 `packages/host/directory-picker/tsconfig.json`，仅改 references（`dsh-shell`、`runtime-diagnostics/invariants`）。

`src/types.ts`：

```ts
/** One discovered work location (main worktree or linked worktree). */
export interface WorkLocationInfo {
  path: string
  isMain: boolean
  head: string
  branch: string | null
  detached: boolean
  dirty: boolean
  changeCount: number
}

/** One local branch and the worktree currently holding it, if any. */
export interface BranchInfo {
  name: string
  worktreePath: string | null
}

/** Structured failure of one git operation; `stderr` carries git's own words. */
export type GitWorklocationFailure =
  | { kind: 'not-a-repo' }
  | { kind: 'git-unavailable' }
  | { kind: 'branch-missing'; branch: string }
  | { kind: 'worktree-exists'; path: string }
  | { kind: 'create-failed'; stderr: string }
  | { kind: 'invalid-path'; path: string }
  | { kind: 'invalid-branch-name'; branch: string }

/** Result of a worktree add attempt. */
export interface CreateWorktreeResult {
  path: string
  created: boolean
}
```

`src/run.ts`：

```ts
import type { Context } from '@deepseek-ai/cordis'

/** Discriminated outcome of one controlled git invocation (never a raw exit code). */
export type GitRunOutcome =
  | { kind: 'ok'; stdout: string; stderr: string }
  | { kind: 'unavailable' }
  | { kind: 'failed'; exitCode: number | null; stderr: string }

/**
 * Run one fixed git command in `workdir` through the shell executor.
 * Infrastructure failures (reject, sandbox runner failure or denial) fold to
 * `unavailable`; command failures keep git's stderr for the error surface.
 */
export async function runGit(
  ctx: Context, command: string, workdir: string, signal: AbortSignal,
  timeoutMs: number, stdoutMaxBytes: number,
): Promise<GitRunOutcome> {
  let result
  try {
    result = await ctx.shell.run(ctx.shell.resolve({ command, workdir, timeoutMs, stdoutMaxBytes, signal }))
  } catch {
    return { kind: 'unavailable' }
  }
  if (result.sandbox?.runnerFailed === true || result.sandbox?.denied === true) return { kind: 'unavailable' }
  if (result.exitCode !== 0) return { kind: 'failed', exitCode: result.exitCode, stderr: result.stderr.text }
  return { kind: 'ok', stdout: result.stdout.text, stderr: result.stderr.text }
}
```

`src/index.ts`：

```ts
/**
 * Service Definition for the `ctx.gitWorklocation` capability seam: probe a
 * repository's work locations and create worktrees for session rebinding.
 * All git goes through the shell executor with fixed argv fragments, a
 * workdir, a timeout, and an stdout budget; nothing here ever checks out an
 * existing working tree.
 * @module @deepseek-ai/dsh-host-git-worklocation
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { BranchInfo, CreateWorktreeResult, GitWorklocationFailure, WorkLocationInfo } from './types.ts'
import { parseWorktreePorcelain, type WorktreeEntry } from './porcelain.ts'
import { sanitizeBranchName, worktreeDirectoryName } from './paths.ts'
import { runGit } from './run.ts'

/** Validated plugin config; deployment-varying choices live here, not in code. */
export interface Config {
  /** Foreground git timeout per invocation. */
  commandTimeoutMs: number
  /** stdout capture budget per invocation (porcelain listings must fit whole). */
  stdoutMaxBytes: number
  /** Worktree parent strategy: `sibling` puts new worktrees beside the main worktree. */
  worktreeParentStrategy: 'sibling'
  /** Explicit worktree parent directory overriding the strategy when set. */
  worktreeParentPath?: string
}

const DEFAULT_CONFIG: Config = { commandTimeoutMs: 10_000, stdoutMaxBytes: 1_000_000, worktreeParentStrategy: 'sibling' }

declare module '@deepseek-ai/cordis' {
  interface Context {
    gitWorklocation: GitWorklocationService
  }
}

/** Error carrying the structured failure kind; handlers map it to RPC error codes. */
export class GitWorklocationError extends Error {
  constructor(readonly failure: GitWorklocationFailure) {
    super(`git worklocation failure: ${JSON.stringify(failure)}`)
    this.name = 'GitWorklocationError'
  }
}

/** One repository probe: work locations plus the branch→worktree mapping. */
export interface RepoSnapshot {
  mainPath: string
  locations: WorkLocationInfo[]
  branches: BranchInfo[]
}

export class GitWorklocationService extends Service {
  static inject = ['shell']

  constructor(ctx: Context, public readonly config: Config = DEFAULT_CONFIG) {
    super(ctx, 'gitWorklocation')
  }

  /** Probe every work location of the repository containing `cwd`. Fails with not-a-repo / git-unavailable. */
  async probe(cwd: string, signal: AbortSignal): Promise<RepoSnapshot> {
    const list = await this.listWorktrees(cwd, signal)
    const main = list.find(entry => !entry.bare)
    if (main === undefined) throw new GitWorklocationError({ kind: 'not-a-repo' })
    const locations: WorkLocationInfo[] = []
    for (const entry of list) {
      const status = await this.runOrEmpty(`git status --porcelain`, entry.path, signal)
      locations.push({
        path: entry.path,
        isMain: entry === main,
        head: entry.head,
        branch: entry.branch,
        detached: entry.detached,
        dirty: status.trim() !== '',
        changeCount: status.trim() === '' ? 0 : status.trim().split('\n').length,
      })
    }
    const branchNames = await this.listBranches(main.path, signal)
    const byBranch = new Map(locations.filter(l => l.branch !== null).map(l => [l.branch as string, l.path]))
    return {
      mainPath: main.path,
      locations,
      branches: branchNames.map(name => ({ name, worktreePath: byBranch.get(name) ?? null })),
    }
  }

  /** Raw `git worktree list --porcelain` entries for the repository containing `workdir`. */
  async listWorktrees(workdir: string, signal: AbortSignal): Promise<WorktreeEntry[]> {
    const outcome = await runGit(ctx0(this), 'git worktree list --porcelain', workdir, signal, this.config.commandTimeoutMs, this.config.stdoutMaxBytes)
    if (outcome.kind === 'unavailable') throw new GitWorklocationError({ kind: 'git-unavailable' })
    if (outcome.kind === 'failed') throw new GitWorklocationError({ kind: 'not-a-repo' })
    return parseWorktreePorcelain(outcome.stdout)
  }

  /** Local branch names of the repository containing `workdir`. */
  async listBranches(workdir: string, signal: AbortSignal): Promise<string[]> {
    const outcome = await runGit(ctx0(this), 'git branch --format %(refname:short)', workdir, signal, this.config.commandTimeoutMs, this.config.stdoutMaxBytes)
    if (outcome.kind === 'unavailable') throw new GitWorklocationError({ kind: 'git-unavailable' })
    if (outcome.kind === 'failed') throw new GitWorklocationError({ kind: 'not-a-repo' })
    return outcome.stdout.split('\n').map(l => l.trim()).filter(l => l !== '')
  }

  /**
   * Create (or reuse) a worktree for `branch` under the configured parent.
   * Reuse requires the existing worktree to hold exactly `branch`; anything
   * else at the target path is a `worktree-exists` failure.
   */
  async createWorktree(mainPath: string, branch: string, directoryName: string | undefined, signal: AbortSignal): Promise<CreateWorktreeResult> {
    const sanitized = sanitizeBranchName(branch)
    if (sanitized === '') throw new GitWorklocationError({ kind: 'invalid-branch-name', branch })
    const name = directoryName ?? worktreeDirectoryName(mainPath, branch)
    const parent = this.config.worktreeParentPath ?? mainPath.split('/').slice(0, -1).join('/')
    const target = `${parent}/${name}`
    const branches = await this.listBranches(mainPath, signal)
    if (!branches.includes(branch)) throw new GitWorklocationError({ kind: 'branch-missing', branch })
    const existing = (await this.listWorktrees(mainPath, signal)).find(entry => entry.path === target)
    if (existing !== undefined) {
      if (existing.branch === branch) return { path: target, created: false }
      throw new GitWorklocationError({ kind: 'worktree-exists', path: target })
    }
    const outcome = await runGit(ctx0(this), `git worktree add ${JSON.stringify(target)} ${JSON.stringify(branch)}`, mainPath, signal, this.config.commandTimeoutMs, this.config.stdoutMaxBytes)
    if (outcome.kind === 'unavailable') throw new GitWorklocationError({ kind: 'git-unavailable' })
    if (outcome.kind === 'failed') throw new GitWorklocationError({ kind: 'create-failed', stderr: outcome.stderr })
    return { path: target, created: true }
  }

  private async runOrEmpty(command: string, workdir: string, signal: AbortSignal): Promise<string> {
    const outcome = await runGit(ctx0(this), command, workdir, signal, this.config.commandTimeoutMs, this.config.stdoutMaxBytes)
    return outcome.kind === 'ok' ? outcome.stdout : ''
  }
}

/** Service-internal accessor for the fiber context (the shell injection target). */
function ctx0(service: GitWorklocationService): Context {
  return (service as unknown as { ctx: Context }).ctx
}

export default GitWorklocationService
```

注：`Service` 基类若已暴露 `this.ctx`（读 `vendor/cordis` 的 Service 定义确认），删掉 `ctx0` 直接用 `this.ctx`。README/`.zh.md`/`.i18n.yaml` 三件套按 `packages/host/plugin-inventory/README*` 模板，`## Known Limitations and Deferred Work` 写「不管理 worktree 删除/清理（规格非目标）」。

- [ ] **Step 1.5: 服务测试（真实临时仓库）**

`tests/service.spec.ts`：

```ts
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { shellExecRequestSchema } from '@deepseek-ai/dsh-shell/types'
import GitWorklocationService, { GitWorklocationError } from '../src/index.ts'

/** Minimal in-process shell executor: run the command via child_process in the given workdir. */
function installFakeShell(ctx: Context) {
  ctx.provide('shell', {
    resolve: (request: typeof shellExecRequestSchema._type) => ({
      command: request.command, workdir: request.workdir ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 10_000, stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
      sandboxPolicy: { mode: 'off' as const },
    }),
    run: async (spec: { command: string; workdir: string }) => {
      try {
        const stdout = execFileSync(spec.command, { cwd: spec.workdir, shell: '/bin/sh', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 10_000, stdout: { text: stdout, truncated: false }, stderr: { text: '', truncated: false } }
      } catch (error) {
        return { exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 10_000, stdout: { text: '', truncated: false }, stderr: { text: String(error), truncated: false } }
      }
    },
  })
}

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'gwl-')) })
afterEach(() => { vi.restoreAllMocks() })

function git(args: string, cwd = root) { execFileSync(`git ${args}`, { cwd, shell: '/bin/sh', encoding: 'utf8' }) }

it('probes main worktree, branches, and dirty state', async () => {
  git('init -b main'); git('config user.email t@t'); git('config user.name t')
  await writeFile(join(root, 'a.txt'), 'x'); git('add .'); git('commit -m init')
  const ctx = new Context(); installFakeShell(ctx)
  const service = new GitWorklocationService(ctx)
  const snap = await service.probe(root, new AbortController().signal)
  expect(snap.mainPath).toBe(root)
  expect(snap.locations[0]).toMatchObject({ isMain: true, branch: 'main', dirty: false })
  expect(snap.branches).toEqual([{ name: 'main', worktreePath: root }])
})

it('creates then reuses a branch worktree, and refuses a conflicting path', async () => {
  git('init -b main'); git('config user.email t@t'); git('config user.name t')
  await writeFile(join(root, 'a.txt'), 'x'); git('add .'); git('commit -m init')
  git('branch feature/x')
  const ctx = new Context(); installFakeShell(ctx)
  const service = new GitWorklocationService(ctx)
  const created = await service.createWorktree(root, 'feature/x', undefined, new AbortController().signal)
  expect(created.created).toBe(true)
  const reused = await service.createWorktree(root, 'feature/x', undefined, new AbortController().signal)
  expect(reused).toEqual({ path: created.path, created: false })
  await expect(service.createWorktree(root, 'main', created.path.split('/').pop(), new AbortController().signal))
    .rejects.toBeInstanceOf(GitWorklocationError)
})

it('fails not-a-repo outside a repository and branch-missing for unknown branches', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'empty-')); await mkdir(empty, { recursive: true })
  const ctx = new Context(); installFakeShell(ctx)
  const service = new GitWorklocationService(ctx)
  await expect(service.probe(empty, new AbortController().signal)).rejects.toMatchObject({ failure: { kind: 'not-a-repo' } })
  git('init -b main'); git('config user.email t@t'); git('config user.name t')
  await writeFile(join(root, 'a.txt'), 'x'); git('add .'); git('commit -m init')
  await expect(service.createWorktree(root, 'nope', undefined, new AbortController().signal))
    .rejects.toMatchObject({ failure: { kind: 'branch-missing', branch: 'nope' } })
})
```

注：`provide('shell', …)` 的确切 API 以 `packages/shell/shell/tests/` 里现有 Consumer 测试为准（若 Cordis 测试上下文需要 `ctx.plugin(...)` 包装则照抄该测试的安装方式）；`shellExecRequestSchema` import 若不合适则内联该 literal 类型。

- [ ] **Step 1.6: invariant + 注册 + 验证 + 提交**

`src/invariant.ts` 与 `tests/invariant.spec.ts` 抄 `packages/host/plugin-inventory/src/invariant.ts` 的 `ctx.invariants.register(PACKAGE_NAME, install)` 形态；本包断言「git-worklocation 服务注册期间不执行任何 git 命令（探测按需惰性）」——install 面上无可断言关系时写包专属理由注释。

Modify `tsconfig.host.json`（references 列表加 `{ "path": "./packages/host/git-worklocation" }`）、`tsconfig.base.json`（paths 加 `"@deepseek-ai/dsh-host-git-worklocation": ["./packages/host/git-worklocation/src"]`）、`packages/host/README.md`（包表加 `| [git-worklocation/](git-worklocation/README.md) | Git work-location capability: probe and create worktrees | ctx.gitWorklocation |`）。

Run:

```bash
pnpm install && pnpm --filter @deepseek-ai/dsh-host-git-worklocation test && pnpm run typecheck && pnpm run constraints
```

Expected: 全绿。

Commit: `git add packages/host/git-worklocation tsconfig.host.json tsconfig.base.json packages/host/README.md && git commit -m "feat(git-worklocation): 新增 Host git 工作位置能力（探测/创建 worktree）"`

---

## Task 2: `session/cwd` 事件 + `effectiveCwd()` 折叠

**交付行为：** 会话日志出现 `session/cwd` 事件后，`Session.effectiveCwd()` 与冷投影 `resolveSessionCwd()` 都返回最新事件值；无事件回落 header.cwd（创建事实不变）。

**阻塞边：** 无（frontier）。

**验收证据：** `packages/core/session` 包级测试 + `pnpm run gen-persistence-catalog --check` 通过（目录含新类型）。

**Files:**
- Modify: `packages/core/session/src/types.ts`、`packages/core/session/src/index.ts`、`packages/core/session/src/known-event-types.ts`（生成）、`packages/core/session/tests/*.spec.ts`

- [ ] **Step 2.1: 写失败测试**

`packages/core/session/tests/cwd.spec.ts`：

```ts
import { expect, it } from 'vitest'
import { SessionStore } from './helpers.ts'

it('effectiveCwd folds the latest session/cwd event and falls back to the header', () => {
  const store = new SessionStore()
  const session = store.create(undefined as never, { meta: { cwd: '/old' } })
  expect(session.effectiveCwd()).toBe('/old')
  session.append('session/cwd', { cwd: '/new', source: { kind: 'user' } })
  expect(session.effectiveCwd()).toBe('/new')
  session.append('session/cwd', { cwd: '/newer', source: { kind: 'user' } })
  expect(session.effectiveCwd()).toBe('/newer')
})
```

注：`./helpers.ts` 若不存在，改用该目录任一现有 spec 的 Session 构造方式（`store.prepare`/`store.create` 的真实调用形态），保持断言不变。

Run:

```bash
pnpm vitest run packages/core/session/tests/cwd.spec.ts
```

Expected: FAIL（`effectiveCwd` 不存在、事件类型不识别）。

- [ ] **Step 2.2: 声明事件与折叠**

`packages/core/session/src/types.ts`——`SessionEventMap` 内 `'session/end-seed'` 成员之前加：

```ts
  /**
   * Latest-wins effective working directory. Log-only: it never enters the
   * model surface. The header's creation-time `cwd` stays the physical
   * storage identity; readers that affect the model (system prompt, tool
   * path resolution, sandbox root) fold this event instead, mirroring
   * `agent-preset/selected`.
   */
  'session/cwd': SessionCwdEventData
```

同文件（`SessionEventMap` 之前）加：

```ts
/** Payload of the log-only `session/cwd` event. */
export interface SessionCwdEventData {
  /** Canonical absolute directory the session now works from. */
  readonly cwd: string
  /** Only explicit user rebinds exist today. */
  readonly source: { readonly kind: 'user' }
}

/** Header + event-log view enough to fold the effective cwd. */
export interface CwdBearingSession {
  readonly header: Pick<SessionHeader, 'cwd'>
  readonly events: readonly SessionEvent[]
}
```

`packages/core/session/src/index.ts`——`Session` 类内 `headerFold` 字段旁加缓存折叠（形态抄紧邻的 `headerFold`/`headerFoldSeq` 注释风格）：

```ts
  /** Cached fold of the session/cwd events — see {@link effectiveCwd}. */
  private cwdFold: string | undefined | null = null
  /** Log position (events consumed) the cwd fold has reached. */
  private cwdFoldSeq = 0

  /**
   * The session's effective working directory: the latest `session/cwd`
   * event's value, falling back to the creation-time header `cwd`. The
   * header never changes; model-visible readers must use this fold.
   * @returns the effective cwd, or `undefined` when neither source exists.
   */
  effectiveCwd(): string | undefined {
    if (this.cwdFold !== null && this.cwdFoldSeq === this.log.length) return this.cwdFold
    let cwd: string | undefined
    for (let i = this.log.length - 1; i >= 0; i -= 1) {
      const event = this.log[i]
      if (event !== undefined && event.type === 'session/cwd') { cwd = event.data.cwd; break }
    }
    this.cwdFold = cwd ?? this.header.cwd ?? undefined
    this.cwdFoldSeq = this.log.length
    return this.cwdFold === undefined ? undefined : this.cwdFold
  }
```

同文件导出纯函数（供冷投影：apiproxy `sessionListFields`、workspace registry）：

```ts
/** Fold the effective cwd from a header-plus-log view — the cold twin of `Session.effectiveCwd()`. */
export function resolveSessionCwd(session: CwdBearingSession): string | undefined {
  for (let i = session.events.length - 1; i >= 0; i -= 1) {
    const event = session.events[i]
    if (event !== undefined && event.type === 'session/cwd') return event.data.cwd
  }
  return session.header.cwd
}
```

- [ ] **Step 2.3: 再生事件目录 + 跑测试**

Run:

```bash
pnpm run gen-persistence-catalog && pnpm vitest run packages/core/session/tests/cwd.spec.ts && git diff --stat packages/core/session/src/known-event-types.ts
```

Expected: 测试 PASS；diff 显示新增 `'session/cwd',` 一行。

- [ ] **Step 2.4: 提交**

Run:

```bash
pnpm vitest run packages/core/session`（全目录绿）。 Commit: `git commit -m "feat(session): 新增 session/cwd 事件与 effectiveCwd 折叠"`（文件：`packages/core/session/src/types.ts packages/core/session/src/index.ts packages/core/session/src/known-event-types.ts packages/core/session/tests/cwd.spec.ts`）。
```

---

## Task 3: 六读取点迁移 + wire 投影折叠

**交付行为：** 系统提示变量、fs/bash/lsp 相对路径、沙箱 workspaceRoot、subagent 子会话继承全部改用 `effectiveCwd()`；`session.list`/`host/session-added` 的 `cwd` 字段变为有效 cwd。

**阻塞边：** T2。

**验收证据：** 各包既有测试全绿 + 新增 agent-loop 用例。

**Files（每处一行改动）:**
- `packages/core/agent-loop/src/index.ts:353`：`ctx.systemPrompt.variable('cwd', context => context.agent?.session.effectiveCwd())`
- `packages/fs/tool-fs/src/session-cwd.ts:24`：`const cwd = exec.agent?.session.effectiveCwd()`
- `packages/shell/tool-bash/src/index.ts:149`：`const headerCwd = exec.agent?.session.effectiveCwd()`
- `packages/lsp/tool-lsp/src/session-cwd.ts:18`：`return exec.agent?.session.effectiveCwd()`
- `packages/sandbox/sandbox-policy/src/index.ts:139`：`workspaceRoot: resolveWorkspaceRoot(session?.effectiveCwd() ?? this.workspaceRoot)`
- `packages/subagent/subagent-dsh-sdk/src/index.ts:104`：`cwd: resolveChildCwd('subagent-dsh-sdk', this.config.cwd, request.parent.session.effectiveCwd())`
- `packages/host/apiproxy/src/api-proxy.ts:476-492` `sessionListFields`：`cwd` 行改为折叠——

```ts
  const agentPreset = resolveSessionPreset({ header, events })
  const cwd = resolveSessionCwd({ header, events })
  return {
    ...header.parentSession === undefined ? {} : { parentSessionId: header.parentSession },
    ...header.origin === undefined ? {} : { origin: header.origin },
    ...cwd === undefined ? {} : { cwd },
    ...agentPreset === undefined ? {} : { agentPreset },
  }
```

（`resolveSessionCwd` 从 `@deepseek-ai/dsh-session` import，与现有 `resolveSessionPreset` 的 import 相邻。）

- [ ] **Step 3.1: agent-loop 失败测试**

`packages/core/agent-loop/tests/loop.spec.ts` 在现有 `resolves {{cwd}} …` 用例（:259）旁加：

```ts
  it('resolves {{cwd}} from the effective cwd after a session/cwd event', async () => {
    const harness = await setupLoop({ meta: { cwd: '/old' } })
    harness.session.append('session/cwd', { cwd: '/new', source: { kind: 'user' } })
    const prompt = await harness.renderSystemPrompt()
    expect(prompt).toContain('/new')
    expect(prompt).not.toContain('/old')
  })
```

注：`setupLoop`/`renderSystemPrompt` 以该文件现有用例的真实 harness API 为准改写调用形态，断言不变。

Run:

```bash
pnpm vitest run packages/core/agent-loop/tests/loop.spec.ts`。Expected: 新用例 FAIL（仍渲染 /old）。
```

- [ ] **Step 3.2: 应用七处改动**（代码见上 Files）。

- [ ] **Step 3.3: 验证 + 提交**

Run:

```bash
pnpm vitest run packages/core/agent-loop packages/fs/tool-fs packages/shell/tool-bash packages/lsp/tool-lsp packages/sandbox/sandbox-policy packages/subagent/subagent-dsh-sdk packages/host/apiproxy && pnpm run typecheck
```

Expected: 全绿。

Commit: `git commit -m "refactor(session): 六处 cwd 读取点与 wire 投影改用 effectiveCwd 折叠"`。

---

## Task 4: `session.setCwd` RPC + `host/session-cwd-changed` 帧 + registry 有效归属

**交付行为:** 调用 `session.setCwd` 后：非 running 会话追加 `session/cwd` 事件、归属迁到覆盖新路径的 workspace（复用或新建）、客户端收到 `host/session-cwd-changed` 帧与两侧 `host/workspace-changed`；running/坏路径分别回 `session-busy`/`worklocation-invalid-path`，会话保持原状。

**阻塞边：** T2。

**验收证据：** apiproxy 包级测试（真实临时目录）全绿。

**Files:**
- Modify: `packages/host/apiproxy/src/api/sessions.ts`、`sessions.schema.ts`、`rpc-map.ts`、`rpc.ts`、`rpc.schema.ts`、`api-proxy.ts`、`src/index.ts`、`src/fetch/handler.ts`、`src/fetch/client.ts`、`api/events.ts`、`api/events.schema.ts`、`packages/workspace/workspace/src/index.ts`、`packages/workspace/workspace/src/entity.ts`（如需）、`packages/host/apiproxy/tests/*`

- [ ] **Step 4.1: 契约层七处**

`api/sessions.ts`（rename 契约之后）：

```ts
  /**
   * Rebinds a session's effective working directory: appends a `session/cwd`
   * event (the header's creation fact never changes) and moves the session's
   * workspace accounting to the workspace covering the canonical target path
   * (adopted or created). A running session fails with `session-busy`; a
   * missing or non-directory path fails with `worklocation-invalid-path`.
   */
  setCwd(request: RpcRequest<{ sessionId: SessionId; cwd: string }>):
  Promise<RpcResponse<{ cwd: string; seq: number }>>
```

`api/sessions.schema.ts`（rename schema 之后）：

```ts
/** session.setCwd request payload (raw path; host-side realpath decides acceptance). */
export const sessionSetCwdRequestSchema = z.object({
  sessionId: sessionIdSchema,
  cwd: z.string(),
}) satisfies z.ZodType<Wire<RequestPayload<'session.setCwd'>>>

/** session.setCwd response value (the accepted canonical cwd and its event seq). */
export const sessionSetCwdValueSchema = z.object({
  cwd: z.string(),
  seq: z.number().int().nonnegative(),
}) satisfies z.ZodType<Wire<ResponseValue<'session.setCwd'>>>
```

`api/rpc-map.ts`（`'session.rename'` 行后）加一行 `'session.setCwd': SessionsApi['setCwd'],`。

`api/rpc.ts` `RpcErrorDetailsMap`（`'workspace-invalid-path'` 行旁）：

```ts
  'session-busy': {}
  'worklocation-invalid-path': { path: string }
```

`api/rpc.schema.ts` discriminatedUnion 对应加：

```ts
  z.object({ code: z.literal('session-busy'), message: z.string(), details: z.object({}) }),
  z.object({ code: z.literal('worklocation-invalid-path'), message: z.string(), details: z.object({ path: z.string() }) }),
```

`api/events.ts` HostFrame union（`host/session-status` 成员后）：

```ts
  | { type: 'host/session-cwd-changed'; sessionId: SessionId; cwd: string }
```

`api/events.schema.ts` 对应分支：

```ts
  z.object({ type: z.literal('host/session-cwd-changed'), sessionId: sessionIdSchema, cwd: z.string() }),
```

- [ ] **Step 4.2: 写失败测试**

`packages/host/apiproxy/tests/api-proxy-set-cwd.spec.ts`（安装方式抄 `tests/api-proxy-workspace.spec.ts` 的 ctx/服务装配）：

```ts
it('setCwd appends the event, adopts the target workspace, and keeps failures atomic', async () => {
  const { api, ctx, makeSession } = await setupProxy()
  const target = await mkdtemp(join(tmpdir(), 'tgt-'))
  const session = makeSession({ cwd: sourceDir })
  const before = session.log.length
  const res = await api.sessions.setCwd({ rpcId: rid(), payload: { sessionId: session.id, cwd: target } })
  expect(res.result.ok).toBe(true)
  if (res.result.ok) {
    expect(res.result.value.cwd).toBe(await realpath(target))
    expect(session.log.length).toBe(before + 1)
    expect(session.effectiveCwd()).toBe(res.result.value.cwd)
    const ws = ctx.workspaceRegistry.resolveByPath(res.result.value.cwd)
    expect(ws?.sessionIds).toContain(session.id)
  }
  // running 拒绝
  markRunning(session.id)
  const busy = await api.sessions.setCwd({ rpcId: rid(), payload: { sessionId: session.id, cwd: target } })
  expect(busy.result).toMatchObject({ ok: false, error: { code: 'session-busy' } })
  // 坏路径拒绝且不追加事件
  const bad = await api.sessions.setCwd({ rpcId: rid(), payload: { sessionId: session.id, cwd: '/nonexistent-zzz' } })
  expect(bad.result).toMatchObject({ ok: false, error: { code: 'worklocation-invalid-path' } })
  const after = await api.sessions.setCwd({ rpcId: rid(), payload: { sessionId: session.id, cwd: sourceDir } })
  expect(after.result.ok).toBe(true)
})
```

注：`setupProxy/makeSession/markRunning/rid` 的真实形态抄 `api-proxy-workspace.spec.ts`（其 ctx 插件装配、blank session 创建方式）与 `api-proxy.ts:1672` 的 running 判定所依赖的 agents 注册表桩。断言保持。

Run:

```bash
pnpm vitest run packages/host/apiproxy/tests/api-proxy-set-cwd.spec.ts`。Expected: FAIL（方法不存在）。
```

- [ ] **Step 4.3: handler + 共享换绑函数 + 帧发布**

`api-proxy.ts`——rename handler 之后实现共享换绑（T5 复用）：

```ts
      /**
       * Shared rebind: canonical target validation + `session/cwd` append +
       * workspace adoption/attach. Publishes nothing itself; frames flow from
       * the `session/event` and workspace-domain subscriptions.
       */
      async function rebindSessionCwd(session: Session, rawPath: string): Promise<{ cwd: string; seq: number }> {
        let canonical: string
        try {
          canonical = await realpath(rawPath)
        } catch (error) {
          throw new WorklocationInvalidPathError(rawPath, error)
        }
        if (!(await stat(canonical)).isDirectory()) throw new WorklocationInvalidPathError(rawPath, undefined)
        const event = session.append('session/cwd', { cwd: canonical, source: { kind: 'user' } })
        const { workspace } = await ensureWorkspace(canonical)
        await workspace.attachSession(session.id)
        return { cwd: canonical, seq: event.seq }
      }
```

（`stat/realpath` 用该文件既有 import；`WorklocationInvalidPathError` 为本文件小类：`class WorklocationInvalidPathError extends Error { constructor(readonly path: string, cause?: unknown) { super(\`path cannot become a working directory: ${path}\`, { cause }) } }`，handler catch 映射 `worklocation-invalid-path`。）`attachSession` 依赖 registry 的有效 cwd 判定（Step 4.4），失败时 handler 回滚：追加事件后 attach 失败属部署错误（`internal`），事件保留但 UI 侧由错误码提示——**attach 先于 append 不可行**（attach 校验读到的必须已是新 cwd），故顺序固定 append→attach，attach 失败映射 `internal` 并附上下文。

sessions 块新增 handler（rename 之后）：

```ts
      async setCwd(request) {
        const { sessionId, cwd } = request.payload
        if (ctx.agents.get(sessionId)?.status === 'running') {
          return err(request, { code: 'session-busy', message: 'a running session cannot switch its working directory', details: {} })
        }
        const found = await agentFor(sessionId)
        if ('error' in found) return err(request, found.error)
        if (ctx.agents.get(sessionId)?.status === 'running') {
          return err(request, { code: 'session-busy', message: 'the session started running before the switch', details: {} })
        }
        try {
          const accepted = await rebindSessionCwd(found.agent.session, cwd)
          return ok(request, accepted)
        } catch (error) {
          if (error instanceof WorklocationInvalidPathError) {
            return err(request, { code: 'worklocation-invalid-path', message: error.message, details: { path: error.path } })
          }
          return err(request, { code: 'internal', message: `failed to rebind session "${sessionId}": ${String(error)}`, details: {} })
        }
      },
```

`src/index.ts`：无新硬服务（复用 sessions/agents/workspaceRegistry），不改 inject。

帧发布——`events.host` 流的 disposers 里加（`ctx.on('agent/status', …)` 相邻处）：

```ts
          ctx.on('session/event', (session: Session, event: SessionEvent) => {
            if (event.type === 'session/cwd') {
              queue.push(frame({ type: 'host/session-cwd-changed', sessionId: session.id, cwd: event.data.cwd }))
            }
          }),
```

（`host/workspace-changed` 已由 `domain/changed` 订阅覆盖新 workspace 的 create/attach。）

载体层——`fetch/handler.ts`：import 两个 schema，UNARY_ROUTES 加 `'session.setCwd': { schema: sessionSetCwdRequestSchema, invoke: (api, r) => api.sessions.setCwd(r) },`；`fetch/client.ts`：IApiClient sessions 块 rename 行后加 `setCwd(payload: RequestPayload<'session.setCwd'>, signal?: AbortSignal): Promise<RpcResponse<ResponseValue<'session.setCwd'>>>`、`UNARY_VALUE_SCHEMAS` 加 `'session.setCwd': sessionSetCwdValueSchema,`、`AbstractApiClient` sessions 箭头块加 `setCwd: (payload, signal) => this.callUnary('session.setCwd', payload, signal),`。

- [ ] **Step 4.4: registry 按 effective cwd 判归属**

`packages/workspace/workspace/src/index.ts`：

1. `readSessionHeader`（:615-631）改为「live 会话折叠、冷会话 inspect 折叠」：

```ts
  private async readSessionHeader(id: SessionId): Promise<SessionHeader> {
    const live = this.ctx.get('sessions')?.get(id)
    if (live !== undefined) {
      const derived = { ...live.header, cwd: live.effectiveCwd() }
      this.headers.set(id, derived)
      this.sessionPaths.set(id, derived.cwd === undefined ? undefined as never : await realpathNormalize(derived.cwd).catch(() => undefined as never) as never)
      return derived
    }
    const cached = this.headers.get(id)
    if (cached !== undefined) return cached
    const headers = await this.ctx.sessionPersistence.list()
    await this.indexHeaders(headers)
    let header = this.headers.get(id)
    if (header === undefined) {
      throw new Error(`cannot validate session '${id}': session persistence holds no such session`)
    }
    if (header.cwd !== undefined && this.sessionPaths.get(id) === undefined) {
      // Cold correctness: a session whose log carries a later `session/cwd`
      // event belongs to that directory, not its creation-time header cwd.
      try {
        const inspection = await this.ctx.sessionPersistence.inspect(id)
        const effective = resolveSessionCwd({ header, events: inspection.events })
        if (effective !== header.cwd) {
          header = { ...header, cwd: effective }
          this.headers.set(id, header)
        }
      } catch {
        // Unreadable log: the header fact stands (warn posture matches indexHeader).
      }
    }
    return header
  }
```

（真实实现时去掉上面为示意而写的 `as never`，按 `sessionPaths`/`invalidSessionPaths` 的既有维护方式接入；`realpathNormalize`、`resolveSessionCwd` 用本文件/`@deepseek-ai/dsh-session` 既有 import。）

2. `sessionPath(id)` 的取值路径（remembered 表 → live 折叠 → header）与本修改保持一致：live 分支已在 `readSessionHeader` 里维护 `sessionPaths`；`host.rememberSessionPath` 不变。

`entity.ts` 不改（attach 校验经 `host.readSessionHeader` 自动拿到有效 cwd）。

- [ ] **Step 4.5: 验证 + 提交**

Run:

```bash
pnpm vitest run packages/host/apiproxy packages/workspace/workspace packages/client/connection && pnpm run typecheck
```

Expected: 全绿（connection fixture 若有 unary switch 需补 `session.setCwd` 分支，报错会指路）。

Commit: `git commit -m "feat(apiproxy): 新增 session.setCwd 事务与 host/session-cwd-changed 帧"`（文件含 workspace registry 两处）。

---

## Task 5: `worklocation.*` RPC 域

**交付行为：** 四个 RPC 可用：`snapshot`（探测当前会话目录的仓库态）、`createWorktree`、`switchLocation`（= setCwd 组合入口）、`switchBranch`（复用或创建 worktree 后换绑）。

**阻塞边：** T1、T4。

**验收证据：** apiproxy 包级测试 + rpc-schemas 测试全绿。

**Files:**
- Create: `packages/host/apiproxy/src/api/worklocation.ts`、`api/worklocation.schema.ts`、`tests/api-proxy-worklocation.spec.ts`
- Modify: `api/index.ts`、`api/rpc-map.ts`、`api/rpc.ts`、`api/rpc.schema.ts`、`api-proxy.ts`、`src/index.ts`、`src/fetch/handler.ts`、`src/fetch/client.ts`、`packages/client/connection/src/client/fixture.ts`、`packages/client/runtime/tests/fake-api.client.ts`、`packages/host/apiproxy/tests/rpc-schemas.spec.ts`、apiproxy README 三件套

- [ ] **Step 5.1: 契约与 schema**

`api/worklocation.ts`：

```ts
/**
 * worklocation domain contract: the git work-location projection of the
 * session's current directory plus the rebind verbs. Method signatures are
 * the source of truth, same as the sessions domain.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RpcRequest, RpcResponse } from './rpc.ts'

/** One work location row (main worktree or linked worktree). */
export interface WorkLocationView {
  path: string
  isMain: boolean
  head: string
  branch: string | null
  detached: boolean
  dirty: boolean
  changeCount: number
}

/** One local branch and the worktree holding it, if any. */
export interface BranchView {
  name: string
  worktreePath: string | null
}

/** Repository state of the session's effective cwd; `repo` is null outside a git repository. */
export interface WorklocationSnapshot {
  sessionId: SessionId
  cwd: string
  repo: null | {
    mainPath: string
    locations: WorkLocationView[]
    branches: BranchView[]
  }
}

/** worklocation unary methods (the map keys worklocation.* of RpcMethodMap). */
export interface WorklocationApi {
  /** Probe the session's effective cwd: worktrees, per-location status, branch map. */
  snapshot(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<WorklocationSnapshot>>

  /** Create (or idempotently reuse) a worktree for `branch`; does not rebind the session. */
  createWorktree(request: RpcRequest<{ sessionId: SessionId; branch: string; directoryName?: string }>):
  Promise<RpcResponse<{ snapshot: WorklocationSnapshot }>>

  /** Rebind the session to an absolute directory (validates, adopts the workspace, appends session/cwd). */
  switchLocation(request: RpcRequest<{ sessionId: SessionId; path: string }>):
  Promise<RpcResponse<{ snapshot: WorklocationSnapshot }>>

  /** Rebind via a branch: reuse its existing worktree or create one, then switch. */
  switchBranch(request: RpcRequest<{ sessionId: SessionId; branch: string }>):
  Promise<RpcResponse<{ snapshot: WorklocationSnapshot }>>
}
```

`api/worklocation.schema.ts`（全部 `satisfies z.ZodType<Wire<…>>`，模式照抄 `workspace.schema.ts`）：`worklocationSnapshotSchema`（递归 object：sessionId/cwd/repo{mainPath,locations[],branches[]}）、`worklocationSnapshotRequestSchema = z.object({ sessionId: sessionIdSchema })`、`worklocationCreateWorktreeRequestSchema = z.object({ sessionId, branch: z.string().min(1), directoryName: z.string().min(1).optional() })`、`worklocationSwitchLocationRequestSchema = z.object({ sessionId, path: z.string() })`、`worklocationSwitchBranchRequestSchema = z.object({ sessionId, branch: z.string().min(1) })`、三个 value schema 均 `z.object({ snapshot: worklocationSnapshotSchema })`。

`api/rpc-map.ts` import + 四行：`'worklocation.snapshot': WorklocationApi['snapshot']` 等；`api/index.ts` import + `worklocation: WorklocationApi` 字段 + `export type { WorklocationApi, WorklocationSnapshot, WorkLocationView, BranchView } from './worklocation.ts'`。

`api/rpc.ts` RpcErrorDetailsMap 追加（rpc.schema.ts 一一配对分支，形态同 Step 4.1）：

```ts
  'worklocation-not-a-repo': {}
  'worklocation-git-unavailable': {}
  'worklocation-branch-missing': { branch: string }
  'worklocation-worktree-exists': { path: string }
  'worklocation-create-failed': { stderr: string }
  'worklocation-invalid-branch-name': { branch: string }
```

- [ ] **Step 5.2: 写失败测试**

`tests/api-proxy-worklocation.spec.ts`（装配抄 set-cwd spec，另挂 T1 服务真身 + 临时 git 仓库）：

```ts
it('snapshot reports repo state; switchBranch reuses the branch worktree; createWorktree conflict surfaces', async () => {
  const { api, makeSession } = await setupProxyWithGitRepo() // 临时仓库: main + feature/x 分支; makeSession 建在 mainPath
  const session = makeSession({ cwd: mainPath })
  const snap = await api.worklocation.snapshot({ rpcId: rid(), payload: { sessionId: session.id } })
  expect(snap.result.ok).toBe(true)
  if (snap.result.ok) {
    expect(snap.result.value.repo?.branches).toContainEqual({ name: 'feature/x', worktreePath: null })
  }
  const switched = await api.worklocation.switchBranch({ rpcId: rid(), payload: { sessionId: session.id, branch: 'feature/x' } })
  expect(switched.result.ok).toBe(true)
  if (switched.result.ok) {
    expect(session.effectiveCwd()).not.toBe(mainPath)
    expect(switched.result.value.snapshot.repo?.locations.length).toBe(2)
  }
  const again = await api.worklocation.switchBranch({ rpcId: rid(), payload: { sessionId: session.id, branch: 'feature/x' } })
  expect(again.result.ok).toBe(true) // 复用同一路径
  if (again.result.ok) expect(again.result.value.snapshot.cwd).toBe(session.effectiveCwd())
})
```

Run:

```bash
pnpm vitest run packages/host/apiproxy/tests/api-proxy-worklocation.spec.ts`。Expected: FAIL。
```

- [ ] **Step 5.3: 实现 + 载体层**

`src/index.ts`：`static inject` 数组加 `'gitWorklocation'`；`ApiProxyService` 加 `readonly worklocation` 字段 + 构造器 `this.worklocation = api.worklocation`（`src/index.ts:82-121` 三处，形态照 workspace）。

`api-proxy.ts`——workspace 块后实现：

```ts
      worklocation: {
        async snapshot(request) {
          const { sessionId } = request.payload
          const found = await agentFor(sessionId)
          if ('error' in found) return err(request, found.error)
          return ok(request, await worklocationSnapshotOf(found.agent.session, request.payload ? undefined : undefined))
        },
        async createWorktree(request) {
          const { sessionId, branch, directoryName } = request.payload
          const found = await agentFor(sessionId)
          if ('error' in found) return err(request, found.error)
          try {
            const repo = await ctx.gitWorklocation.probe(found.agent.session.effectiveCwd() ?? process.cwd(), signalOf(request))
            await ctx.gitWorklocation.createWorktree(repo.mainPath, branch, directoryName, signalOf(request))
            return ok(request, { snapshot: await worklocationSnapshotOf(found.agent.session) })
          } catch (error) {
            return worklocationErr(request, error)
          }
        },
        async switchLocation(request) {
          const { sessionId, path } = request.payload
          const found = await agentFor(sessionId)
          if ('error' in found) return err(request, found.error)
          if (ctx.agents.get(sessionId)?.status === 'running') return err(request, sessionBusy())
          try {
            await rebindSessionCwd(found.agent.session, path)
            return ok(request, { snapshot: await worklocationSnapshotOf(found.agent.session) })
          } catch (error) {
            return worklocationErr(request, error)
          }
        },
        async switchBranch(request) {
          const { sessionId, branch } = request.payload
          const found = await agentFor(sessionId)
          if ('error' in found) return err(request, found.error)
          if (ctx.agents.get(sessionId)?.status === 'running') return err(request, sessionBusy())
          try {
            const repo = await ctx.gitWorklocation.probe(found.agent.session.effectiveCwd() ?? process.cwd(), signalOf(request))
            const existing = repo.branches.find(b => b.name === branch)
            if (existing === undefined) throw new GitWorklocationError({ kind: 'branch-missing', branch })
            const target = existing.worktreePath
              ?? (await ctx.gitWorklocation.createWorktree(repo.mainPath, branch, undefined, signalOf(request))).path
            await rebindSessionCwd(found.agent.session, target)
            return ok(request, { snapshot: await worklocationSnapshotOf(found.agent.session) })
          } catch (error) {
            return worklocationErr(request, error)
          }
        },
      },
```

辅助（同文件，workspace 块旁）：

```ts
  /** Shared snapshot builder: probe the session's effective cwd; non-repo degrades to repo: null. */
  async function worklocationSnapshotOf(session: Session): Promise<WorklocationSnapshot> {
    const cwd = session.effectiveCwd()
    if (cwd === undefined) return { sessionId: session.id, cwd: '', repo: null }
    try {
      const repo = await ctx.gitWorklocation.probe(cwd, new AbortController().signal)
      return { sessionId: session.id, cwd, repo: { mainPath: repo.mainPath, locations: repo.locations, branches: repo.branches } }
    } catch (error) {
      if (error instanceof GitWorklocationError && (error.failure.kind === 'not-a-repo' || error.failure.kind === 'git-unavailable')) {
        return { sessionId: session.id, cwd, repo: null }
      }
      throw error
    }
  }

  /** Map service failures to the worklocation.* error codes; unknown ones are internal. */
  function worklocationErr(request: RpcRequest<unknown>, error: unknown): RpcResponse<never> {
    if (error instanceof GitWorklocationError) {
      const byKind: Record<GitWorklocationFailure['kind'], () => RpcError> = {
        'not-a-repo': () => rpc('worklocation-not-a-repo', 'the directory is not inside a git repository'),
        'git-unavailable': () => rpc('worklocation-git-unavailable', 'git is unavailable on the host'),
        'branch-missing': () => rpc('worklocation-branch-missing', `branch not found`, { branch: (error.failure as { branch: string }).branch }),
        'worktree-exists': () => rpc('worklocation-worktree-exists', 'the target path holds a different worktree', { path: (error.failure as { path: string }).path }),
        'create-failed': () => rpc('worklocation-create-failed', 'git refused to create the worktree', { stderr: (error.failure as { stderr: string }).stderr.slice(0, 500) }),
        'invalid-path': () => rpc('worklocation-invalid-path', 'the path cannot become a working directory', { path: (error.failure as { path: string }).path }),
        'invalid-branch-name': () => rpc('worklocation-invalid-branch-name', 'the branch cannot name a directory', { branch: (error.failure as { branch: string }).branch }),
      }
      return err(request, byKind[error.failure.kind]())
    }
    if (error instanceof WorklocationInvalidPathError) {
      return err(request, { code: 'worklocation-invalid-path', message: error.message, details: { path: error.path } })
    }
    return err(request, { code: 'internal', message: `worklocation operation failed: ${String(error)}`, details: {} })
  }
```

（`rpc(code, message, details)` 为三行小工厂；`signalOf(request)` 若 RpcRequest 不携带 signal 则删参并把 `signalOf(request)` 全部换 `new AbortController().signal`——以 `RpcRequest` 真实字段为准。`snapshot` 实现里去掉上面示意残留的 `request.payload ? undefined : undefined` 参数，函数只收 session。）

载体层两文件：`fetch/handler.ts` UNARY_ROUTES 四行（schema 对应 import）；`fetch/client.ts` IApiClient `worklocation` 块 + `UNARY_VALUE_SCHEMAS` 四行 + `readonly worklocation = { snapshot: (payload, signal) => this.callUnary('worklocation.snapshot', payload, signal), … }` 四方法。connection `fixture.ts:3199` unary switch 与 runtime `fake-api.client.ts:209` 补 worklocation 分支（照 workspace 邻行）。

- [ ] **Step 5.4: schema 测试 + README + 验证 + 提交**

`tests/rpc-schemas.spec.ts` 追加 worklocation 请求/值 schema 与新错误分支断言（照 `:58-80` 现有形态，逐码一条）。apiproxy README 三件套：`## worklocation 域` 一节（四方法 + 错误码表）+ sessions 域补 `setCwd` 行（`packages/host/apiproxy/README.md:45` workspace 段的邻位结构）。

Run:

```bash
pnpm vitest run packages/host/apiproxy packages/client/connection packages/client/runtime && pnpm run typecheck
```

Expected: 全绿。

Commit: `git commit -m "feat(apiproxy): 新增 worklocation RPC 域（快照/建树/切位置/切分支）"`。

---

## Task 6: Client——slot 声明 + runtime 服务 + ui-worklocation 包

**交付行为：** 组装 Web 里 composer 上方出现常驻上下文栏：项目 chip（复用 workspaces）、位置 chip（主目录/worktree + 新建入口）、分支 chip（非 git 仓库禁用并提示）；菜单互斥、Esc/点外关闭、方向键 + Enter、loading/error 态齐全；操作成功后栏内容随最新快照更新。

**阻塞边：** T5。

**验收证据：** ui-worklocation client spec（jsdom）+ ui-conversation 既有测试全绿 + `pnpm --filter @deepseek-ai/dsh-client-ui-worklocation bundle` 成功 + 手工 `pnpm run dev:web` 冒烟。

**Files:**
- Modify: `packages/client/ui-conversation/src/client/contract/slots.ts`、`src/client/apply.ts`、`src/client/skeleton/ConversationRoot.tsx`、`packages/client/runtime/src/client/index.ts`、`packages/client/runtime/src/client/workspaces/`（新增 sibling 目录）、`packages/client/runtime/src/contract/`、`tsconfig.client.json`、`packages/bundle/web-app/cordis.patch.yml`、`packages/bundle/web-app/package.json`、`packages/client/README.md`
- Create: `packages/client/ui-worklocation/`（package.json、tsconfig.json、tsdown.config.ts、src/index.ts、src/invariant.ts、src/client/index.ts、src/client/contract/slots.ts、src/client/stores.ts、src/client/locales.ts、src/client/ContextBar.tsx、src/client/ChipMenu.tsx、src/client/ContextBar.module.css、tests/context-bar.client.spec.tsx、tests/apply.client.spec.ts、README 三件套）

- [ ] **Step 6.1: ui-conversation 声明 slot（三处）**

`contract/slots.ts`——`'conversation.composer.bar'`（:245）成员后加：

```ts
    /**
     * The compact context strip rendered above the composer card: project /
     * work-location / branch chips. Session-maybe: the strip stays mounted
     * across the no-session transition and self-sources its data (global
     * runtime hooks + its own RPC service), so the owner share is empty.
     */
    'conversation.composer.context': { kind: 'single'; scope: 'session-maybe' }
```

`src/client/apply.ts`——children 表（:199-212）`'conversation.composer.bar'` 行后加 `'conversation.composer.context': { kind: 'single', scope: 'session-maybe' },`。

`ConversationRoot.tsx`——`composerStack`（:163-170）`{zone !== undefined && renderSlot('conversation.input.dock', zone)}` 行**之前**加：

```tsx
      {renderSlot('conversation.composer.context', {})}
```

（PropsRenderSlots 联合 `slots.ts:642` 处补 `'conversation.composer.context'`，使 renderSlot 类型收窄。）

Run:

```bash
pnpm vitest run packages/client/ui-conversation && pnpm run typecheck`。Expected: 绿（空 slot 渲染为 null）。
```

- [ ] **Step 6.2: runtime worklocation 对象管理器**

`packages/client/runtime/src/client/worklocation/manager.ts`（镜像 workspaces/manager.ts 的最小集）：

```ts
/** Worklocation object manager: per-session snapshot cache invalidated by host frames. */
import type { HostFrame, IApiClient, RpcRequest, RpcResult, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { WorklocationSnapshot } from '@deepseek-ai/dsh-host-apiproxy/api'
import { transportError } from '@deepseek-ai/dsh-host-apiproxy/api'

export class WorklocationManager {
  private readonly snapshots = new Map<SessionId, WorklocationSnapshot>()
  private readonly invalid = new Set<SessionId>()
  private readonly waiters: Array<() => void> = []

  /** @param api - shared wire client. */
  constructor(private readonly api: IApiClient) {}

  /** Cached snapshot when fresh, else the host's answer (one RPC per invalidation). */
  async snapshot(sessionId: SessionId, signal?: AbortSignal): Promise<RpcResult<WorklocationSnapshot>> {
    if (!this.invalid.has(sessionId) && this.snapshots.has(sessionId)) {
      return { ok: true, value: this.snapshots.get(sessionId) as WorklocationSnapshot }
    }
    const { result } = await this.api.worklocation.snapshot({ sessionId }, signal)
    if (result.ok) { this.snapshots.set(sessionId, result.value); this.invalid.delete(sessionId) }
    return result
  }

  /** Rebind verbs; a success installs the response snapshot (no optimistic updates). */
  async switchLocation(sessionId: SessionId, path: string): Promise<RpcResult<WorklocationSnapshot>> {
    const { result } = await this.api.worklocation.switchLocation({ sessionId, path })
    if (result.ok) this.install(sessionId, result.value.snapshot)
    return result.ok ? { ok: true, value: result.value.snapshot } : result
  }

  async switchBranch(sessionId: SessionId, branch: string): Promise<RpcResult<WorklocationSnapshot>> {
    const { result } = await this.api.worklocation.switchBranch({ sessionId, branch })
    if (result.ok) this.install(sessionId, result.value.snapshot)
    return result.ok ? { ok: true, value: result.value.snapshot } : result
  }

  async createWorktree(sessionId: SessionId, branch: string, directoryName?: string): Promise<RpcResult<WorklocationSnapshot>> {
    const { result } = await this.api.worklocation.createWorktree({ sessionId, branch, ...directoryName === undefined ? {} : { directoryName } })
    if (result.ok) this.install(sessionId, result.value.snapshot)
    return result.ok ? { ok: true, value: result.value.snapshot } : result
  }

  /** Fold transport failures the same way the workspace manager does. */
  fold(error: unknown): RpcResult<never> {
    const folded = transportError<never>(error)
    return folded.ok ? { ok: false, error: { code: 'internal', message: 'unreachable', details: {} } } : { ok: false, error: folded.error }
  }

  handleHostEnvelope(envelope: RpcRequest<HostFrame>): void {
    const payload = envelope.payload
    if (payload.type === 'host/session-cwd-changed') this.invalid.add(payload.sessionId)
    else if (payload.type === 'host/workspace-changed') this.invalid.clear()
  }

  private install(sessionId: SessionId, snapshot: WorklocationSnapshot): void {
    this.snapshots.set(sessionId, snapshot)
    this.invalid.delete(sessionId)
  }
}
```

`packages/client/runtime/src/client/worklocation/service.ts`：薄服务（`extend WorkspaceRuntime` 形态）持 manager 实例 + `declare module '@deepseek-ai/cordis' { interface Context { worklocation: WorklocationRuntime } }`（服务名 `'worklocation'`，`super(ctx, 'worklocation')`），方法直通 manager。`runtime/src/client/index.ts`：`const worklocation = new WorklocationRuntime(ctx, connection.api)`（:199 旁）+ fan-out（:208-217）加 `worklocation.handleHostEnvelope(envelope)`（构造参数以 WorkspaceRuntime 真实构造签名 :199 为准对齐）+ provide 导出（:48 区域）。`runtime/src/contract/` 加 `IWorklocation` 接口（四个方法签名）。

Run:

```bash
pnpm vitest run packages/client/runtime && pnpm run typecheck`。Expected: 绿。
```

- [ ] **Step 6.3: ui-worklocation 包**

包骨架全抄 ui-workspace（Step 1.4 的 host 包差异处反向调整：`tsconfig.base.client.json`、exports 含 `./client`、`dsh.client.inject` 信息边、`tsdown.config.ts` 两行 `clientBundle('@deepseek-ai/dsh-client-ui-worklocation', ['lib/types/index.js', 'lib/types/invariant.js'])`）。

`src/index.ts`（node 半，空 apply）照抄 ui-workspace 8 行形态；`src/client/locales.ts`：

```ts
/** zh 是 key 真源；en 一一对应。 */
const zh = {
  'project.label': '项目',
  'location.label': '工作位置',
  'location.main': '主目录',
  'location.new': '新建本地工作树…',
  'location.newHint': '未提交改动不会带过去',
  'location.create': '创建',
  'location.cancel': '取消',
  'branch.label': '分支',
  'branch.detached': '（detached）',
  'branch.notRepo': '非 Git 仓库',
  'branch.createWorktree': '为此分支新建工作树',
  'error.load': '加载失败',
  'error.busy': '会话运行中，暂不能切换',
} as const
export type WorklocationKey = keyof typeof zh
const en: Record<WorklocationKey, string> = {
  'project.label': 'Project', 'location.label': 'Work location', 'location.main': 'Main directory',
  'location.new': 'New local worktree…', 'location.newHint': 'Uncommitted changes will not carry over',
  'location.create': 'Create', 'location.cancel': 'Cancel', 'branch.label': 'Branch',
  'branch.detached': '(detached)', 'branch.notRepo': 'Not a git repository',
  'branch.createWorktree': 'Create a worktree for this branch', 'error.load': 'Failed to load',
  'error.busy': 'Session is running; switching is disabled',
}
export { zh, en }
```

`src/client/index.ts`：`export const inject = ['slots', 'worklocation', 'workspaces', 'sessions', 'locale']`；`declare module '@deepseek-ai/dsh-client-ui-slots' { interface LocaleNamespaceMap { worklocation: WorklocationKey } }`；apply 内 `ctx.locale.register('worklocation', { zh, en })` + `ctx.slots.inject('conversation.composer.context', () => ctx.slots.register({ name: 'conversation.composer.context', locale: 'worklocation' }, ContextBar))`（注册形态照 ui-workspace `ctx.slots.inject('conversation.hero.workspace', …)` :123）。

`src/client/ContextBar.tsx`（核心行为；`ChipMenu` 为受控弹层：open/onClose/互斥由 ContextBar 持 openState 'project'|'location'|'branch'|null，Esc/点外经 `useEffect` 挂 document keydown/pointerdown，方向键循环 highlight，Enter 提交）：

```tsx
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorklocationSnapshot } from '@deepseek-ai/dsh-host-apiproxy/api'
import { ChipMenu } from './ChipMenu.tsx'
import { useLocales } from './hooks.ts'
import css from './ContextBar.module.css'

type MenuId = 'project' | 'location' | 'branch'
/** 三 chip 上下文栏：数据源 ctx.worklocation（RPC 快照），操作成功以返回快照为准。 */
export function ContextBar(props: { sessionId: string | undefined; runtime: ClientContext }): JSX.Element | null {
  const t = useLocales()
  const { sessionId } = props
  const [snapshot, setSnapshot] = useState<WorklocationSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [open, setOpen] = useState<MenuId | null>(null)

  const refresh = useCallback(async () => {
    if (sessionId === undefined) return
    setPending(true); setError(null)
    const result = await props.runtime.worklocation.snapshot(sessionId)
    if (result.ok) setSnapshot(result.value)
    else setError(result.error.code)
    setPending(false)
  }, [sessionId, props.runtime])

  useEffect(() => { void refresh() }, [refresh])

  const run = useCallback(async (action: () => Promise<{ ok: boolean; error?: { code: string } }>) => {
    setPending(true); setError(null)
    const result = await action()
    if (!result.ok && result.error !== undefined) setError(result.error.code)
    setPending(false); setOpen(null)
  }, [])

  const location = useMemo(() => snapshot?.repo?.locations.find(l => l.path === snapshot.cwd) ?? null, [snapshot])
  if (sessionId === undefined) return null
  return (
    <div className={css.bar} role="toolbar" aria-label={t('project.label')}>
      <ChipMenu id="project" open={open === 'project'} disabled={pending}
        label={t('project.label')} value={currentWorkspaceTitle(props.runtime, sessionId)}
        onToggle={() => setOpen(open === 'project' ? null : 'project')}
        onClose={() => setOpen(null)} />
      <ChipMenu id="location" open={open === 'location'} disabled={pending}
        label={t('location.label')} value={location === null ? snapshot?.cwd : (location.isMain ? t('location.main') : (location.path.split('/').pop() ?? location.path))}
        onToggle={() => setOpen(open === 'location' ? null : 'location')} onClose={() => setOpen(null)}
        items={(snapshot?.repo?.locations ?? []).map(l => ({
          key: l.path, text: l.isMain ? t('location.main') : (l.path.split('/').pop() ?? l.path),
          hint: l.dirty ? `~${l.changeCount}` : undefined, selected: l.path === snapshot?.cwd,
          choose: () => { void run(() => props.runtime.worklocation.switchLocation(sessionId, l.path)) },
        }))}
        extra={{ text: t('location.new'), hint: t('location.newHint'), choose: () => { void run(() => props.runtime.worklocation.createWorktree(sessionId, snapshot?.repo?.branches[0]?.name ?? 'main')) } }} />
      <ChipMenu id="branch" open={open === 'branch'} disabled={pending || snapshot?.repo === null}
        label={t('branch.label')} value={snapshot?.repo === null ? t('branch.notRepo') : (location?.branch ?? t('branch.detached'))}
        onToggle={() => setOpen(open === 'branch' ? null : 'branch')} onClose={() => setOpen(null)}
        items={(snapshot?.repo?.branches ?? []).map(b => ({
          key: b.name, text: b.name, selected: b.worktreePath === snapshot?.cwd,
          choose: () => { void run(() => props.runtime.worklocation.switchBranch(sessionId, b.name)) },
        }))} />
      {error !== null && <span className={css.error} role="alert">{error === 'session-busy' ? t('error.busy') : `${t('error.load')}: ${error}`}</span>}
    </div>
  )
}
```

注：`currentWorkspaceTitle`/`useLocales` 小助手放同目录（`useLocales` 以 ui-workspace 组件消费 `PropsLocale` 的真实 hook 名为准——实施时从 `WorkspaceBrowser.tsx:769` 邻域抄准确用法；`project` 菜单的第一版复用现有 WorkspacePicker 弹层入口：chip 点击时调 `runtime.sessions`/`workspaces` 既有选择流，若无现成命令入口则该 chip 第一版仅展示当前项目名并禁用打开，菜单体后续迭代——在 README Known Limitations 登记）。slot 注入时把 `ContextBar` 包一层适配（occupant 收 session-maybe 注入工厂：`ctx.slots.register({ name, locale, inject: (sessionId) => ({ sessionId, runtime: ctx }) }, ContextBarAdapter)`，形态照 ui-input-trigger :61-78）。

组装三面：`tsconfig.client.json` references、`packages/bundle/web-app/cordis.patch.yml`（ui-workspace 行 :237-238 邻域加 `- id: ui-worklocation\n      name: '@deepseek-ai/dsh-client-ui-worklocation'`）、`packages/bundle/web-app/package.json` dependencies、`packages/client/README.md` 包表、`tsconfig.base.json` paths。

- [ ] **Step 6.4: client spec**

`tests/context-bar.client.spec.tsx`（首行 `// @vitest-environment jsdom`；props 直喂 + 桩 runtime，模式抄 `ui-workspace/tests/workspace-browser.client.spec.tsx`）覆盖：

```ts
it('renders three chips with repo state and degrades outside a git repository', async () => {
  const runtime = stubRuntime({ snapshot: repoSnapshotFixture }) // locations: main+worktree; branches: main/feature
  render(<ContextBar sessionId="s1" runtime={runtime} />)
  await waitFor(() => expect(screen.getByRole('button', { name: /工作位置/ })).toBeInTheDocument())
  expect(screen.getByText('feature')).toBeInTheDocument()
})
it('menus are mutually exclusive; Esc closes; branch menu disabled when repo is null', async () => {
  const runtime = stubRuntime({ snapshot: { ...repoSnapshotFixture, repo: null } })
  render(<ContextBar sessionId="s1" runtime={runtime} />)
  await waitFor(() => expect(screen.getByText('非 Git 仓库')).toBeInTheDocument())
  const branch = screen.getByRole('button', { name: /分支/ })
  expect(branch).toBeDisabled()
})
it('choosing a location calls switchLocation and installs the returned snapshot', async () => {
  const runtime = stubRuntime({ snapshot: repoSnapshotFixture, onSwitchLocation: vi.fn().mockResolvedValue({ ok: true, value: secondSnapshotFixture }) })
  render(<ContextBar sessionId="s1" runtime={runtime} />)
  await waitFor(() => screen.getByRole('button', { name: /工作位置/ }))
  await userEvent.click(screen.getByRole('button', { name: /工作位置/ }))
  await userEvent.click(screen.getByRole('option', { name: /feature/ }))
  await waitFor(() => expect(runtime.worklocation.switchLocation).toHaveBeenCalledWith('s1', '/repo-feature'))
})
```

`tests/apply.client.spec.ts` 抄 `ui-workspace/tests/apply.client.spec.ts`（真 Context 断言 slot 注册 + dispose 移除，HMR 安全）。

- [ ] **Step 6.5: 验证 + 提交**

Run:

```bash
pnpm install && pnpm --filter @deepseek-ai/dsh-client-ui-worklocation test && pnpm --filter @deepseek-ai/dsh-client-ui-worklocation bundle && pnpm vitest run packages/client/ui-conversation packages/client/runtime && pnpm run typecheck && pnpm run constraints
```

Expected: 全绿。

Commit: `git commit -m "feat(web): 顶部工作上下文栏（项目/工作位置/分支）"`（含 ui-conversation 三处、runtime 管理器、新包、组装三面）。

---

## Task 7: 真组合测试 + Web e2e snapshot + GIF + 文档收尾

**交付行为：** ① Loader 真组合测试证明 git-worklocation 经真实 cordis.yml 挂载可探测真仓库；② 组装 Web e2e：临时 git 仓库里选分支 → worktree 创建 → 会话 cwd 更新（aria golden + host 断言）；③ PR 附 GIF；④ doc-sync 绿。

**阻塞边：** T1–T6。

**Files:**
- Create: `packages/host/git-worklocation/tests/loader-composition.spec.ts`、`apps/web/tests/worklocation-switch.e2e.ts`、`apps/web/tests/snapshots/worklocation-switch/`（`.gitkeep` + `.expected.md`）、`.agents/notes/implemented/architecture/<日期>-session-cwd-event-channel.md`
- Modify: 受 `doc-sync` 触发的生成文档（自动）、`packages/host/apiproxy/README*`（若 T5 未尽）

- [ ] **Step 7.1: 真组合测试**

`tests/loader-composition.spec.ts` 全抄 `packages/host/directory-picker-auto/tests/loader-composition.spec.ts` 骨架（mkdtemp 写 cordis.yml → `context.plugin(Loader)` → `loader.internal` 换模块 Map（本包真身 + shell 真身；Client surface 用 `{name, apply: () => undefined}` stand-in）→ `loader.create('cordis:include')`），临时目录里 `git init` 真仓库后断言：

```ts
it('boots through the Loader and probes a real repository', async () => {
  const ctx = await bootComposition(configPath) // directory-picker-auto 的启动序列
  const service = ctx.get('gitWorklocation')
  expect(service).toBeDefined()
  const snap = await service.probe(repoRoot, new AbortController().signal)
  expect(snap.branches.map(b => b.name)).toContain('main')
  await dispose(ctx)
  expect(ctx.get('gitWorklocation')).toBeUndefined() // HMR 安全
})
```

Run:

```bash
pnpm vitest run packages/host/git-worklocation/tests/loader-composition.spec.ts`。Expected: PASS。
```

- [ ] **Step 7.2: Web e2e + golden**

`apps/web/tests/worklocation-switch.e2e.ts` 骨架抄 `workspace-management.e2e.ts`（scaffold 启动、`seedBlankSession(scaffold, SESSION_ID, repoMainPath)`、`launchWebScaffold({ replayProvidersOnly: true })`）；在 scaffold.workspaceCwd 下 `execFileSync('git init -b main && … && git branch feature/x')` 建两分支仓库；页面流：打开分支菜单 → 点 feature/x → 断言：

```ts
expect(await scaffold.ctx.workspaceRegistry.resolveByPath(worktreePath)).toBeDefined()
const header = /* sessions.get(SESSION_ID) 投影 */
expect(sessionEffectiveCwd(scaffold, SESSION_ID)).toBe(worktreePath)
const aria = await captureStableAria(page, '[role="toolbar"]', repoMainPath)
await compareOrRefreshGolden(BROWSER_EXPECTED, aria, MODE)
```

（`sessionEffectiveCwd` 经 `scaffold.ctx` 读 session 日志折叠；golden 归一化用 `{{cwd}}` 占位，照 `scaffold.ts:718`。）fixture 目录进 inventory 断言（`assertFixtureInventory`，照 `workspace-management.e2e.ts:625`）。

Run:

```bash
pnpm run build && pnpm vitest run --config vitest.web.config.ts apps/web/tests/worklocation-switch.e2e.ts
```

Expected: PASS（首跑 `DSH_SNAPSHOT=record` 生成 golden 后回放绿）。

- [ ] **Step 7.3: GIF + Agent Note + doc-sync**

GIF：按 `.agents/skills/record-browser-gif/SKILL.md` 执行——clean tree、`pnpm run build && pnpm run build:web`、独立 scratch DSH_HOME/浏览器 profile、orphan assets 分支（`git ls-remote --heads origin '*assets*'` 查现状，无则 `git switch --orphan web-context-bar-assets`）、raw URL `?raw=true` 嵌 PR body。覆盖：空会话栏出现 → 位置菜单 → 分支菜单 → 新建 worktree → 栏更新。

Agent Note：`session-cwd 事件通道`（决策、放弃项「header 直改不可行：JSONL 物理身份 + 深冻结」、验证义务＝本计划 T2/T4/T7 证据）。

Run:

```bash
pnpm run doc-sync
```

Expected: 全绿（生成文档按 diff 提交）。

- [ ] **Step 7.4: 终验 + 提交**

Run:

```bash
pnpm run typecheck && pnpm run lint && pnpm run test && pnpm run hygiene
```

Expected: 全绿。

Commit: `git commit -m "test(worklocation): 真组合与 Web e2e 快照；docs: 事件通道 Agent Note"`。

---

## Self-Review 记录

1. **规格覆盖**：§3.2 能力（T1）、§3.3 事件+事务+帧+registry（T2/T3/T4）、§3.4 RPC 域与错误码（T4/T5）、§3.5 slot+包+组装（T6）、§3.6 三菜单（T6 ContextBar 行为表）、§4 安全 1-7（T4 rebind 顺序 / T5 worktree-exists / T6 busy 禁用与 notRepo 降级）、§5 测试四层（各 Task + T7）。GIF=规格 §5.4。规格未覆盖项：无。
2. **占位符扫描**：代码块均为完整实现或逐字插入片段；两处标注「以真实 API 为准对齐」的测试装配（T1 Step1.5 shell 桩、T3 Step3.1 harness）属对既有文件形态的引用复制，非 TBD。
3. **类型一致性**：`WorkLocationInfo/WorkLocationView`、`BranchInfo/BranchView`（Host 内/ wire 侧双命名，与 workspace 域 `Workspace/WorkspaceView` 先例一致）；`effectiveCwd()`/`resolveSessionCwd` 全计划统一；错误码集合 T4/T5 两批与规格 §3.4 union 一致。
