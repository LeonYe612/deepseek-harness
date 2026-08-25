/**
 * Service Definition for the `ctx.gitWorklocation` capability seam: probe a
 * repository's work locations and create worktrees for session rebinding.
 * All git goes through the shell executor with fixed argv fragments, a
 * workdir, a timeout, and an stdout budget; nothing here ever checks out an
 * existing working tree.
 * @module @deepseek-ai/dsh-host-git-worklocation
 */

import { isAbsolute } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { BranchInfo, CreateWorktreeResult, GitWorklocationFailure, WorkLocationInfo } from './types.ts'
import { parseWorktreePorcelain, type WorktreeEntry } from './porcelain.ts'
import { sanitizeBranchName, worktreeDirectoryName } from './paths.ts'
import { runGit, shellQuoteArg } from './run.ts'

/** Validated plugin config; deployment-varying choices live here, not in code. */
export interface Config {
  /** Foreground git timeout per invocation in milliseconds. */
  commandTimeoutMs: number
  /** stdout capture budget per invocation in bytes (porcelain listings must fit whole). */
  stdoutMaxBytes: number
  /** Worktree parent strategy: `sibling` puts new worktrees beside the main worktree. */
  worktreeParentStrategy: 'sibling'
  /** Explicit absolute worktree parent directory overriding the strategy when set. */
  worktreeParentPath?: string
}

const DEFAULT_CONFIG: Config = { commandTimeoutMs: 10_000, stdoutMaxBytes: 1_000_000, worktreeParentStrategy: 'sibling' }

/** Worktree-parent strategies this package implements; schema-less composition config is checked against it at runtime. */
const WORKTREE_PARENT_STRATEGIES = ['sibling'] as const

/**
 * Reject a config no git invocation could honor. Called at construction, so a
 * composition entry that names an unusable value fails plugin load instead of
 * the first command. Schema-less config arrives untyped at runtime; every
 * field is checked, not only the typed-impossible ones.
 * @param config - the requested plugin config.
 * @throws Error naming the first field that cannot be used.
 */
export function assertServiceableConfig(config: Config): void {
  if (!Number.isFinite(config.commandTimeoutMs) || config.commandTimeoutMs <= 0) {
    throw new Error('git-worklocation: commandTimeoutMs must be a positive finite number')
  }
  if (!Number.isFinite(config.stdoutMaxBytes) || config.stdoutMaxBytes <= 0) {
    throw new Error('git-worklocation: stdoutMaxBytes must be a positive finite number')
  }
  if (!WORKTREE_PARENT_STRATEGIES.includes(config.worktreeParentStrategy)) {
    throw new Error(`git-worklocation: worktreeParentStrategy must be 'sibling', got ${JSON.stringify(config.worktreeParentStrategy)}`)
  }
  if (config.worktreeParentPath !== undefined && !isAbsolute(config.worktreeParentPath)) {
    throw new Error('git-worklocation: worktreeParentPath must be an absolute path when set')
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    gitWorklocation: GitWorklocationService
  }
}

/** Error carrying the structured failure kind; handlers map it to RPC error codes. */
export class GitWorklocationError extends Error {
  /**
   * @param failure - the closed business failure vocabulary entry.
   */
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

/** Both listing commands share one failure mapping: any nonzero exit means the workdir is not a usable repository. */
const notARepo = (): GitWorklocationFailure => ({ kind: 'not-a-repo' })

/**
 * The git work-location service. Load as a plugin beside a `shell` executor —
 * it registers as `ctx.gitWorklocation` (one implementation per context,
 * cordis' standard duplicate-service behavior). The class is stateless: every
 * probe runs git anew; nothing is cached or mutated outside git itself.
 */
export class GitWorklocationService extends Service {
  static inject = ['shell']

  /** Validated plugin config; a composition entry supplies every field or none. */
  public readonly config: Config

  constructor(ctx: Context, config: Config = DEFAULT_CONFIG) {
    assertServiceableConfig(config)
    super(ctx, 'gitWorklocation')
    this.config = config
  }

  /**
   * Probe every work location of the repository containing `cwd`, with each
   * location's dirty-state summary and the local branch→worktree mapping.
   * @param cwd - any directory inside the repository.
   * @param signal - abort signal killing the underlying git invocations.
   * @returns the repository snapshot.
   * @throws GitWorklocationError `not-a-repo` when `cwd` is outside any
   *   repository (or inside a bare one with no main worktree) and
   *   `git-unavailable` when the shell executor cannot run git.
   */
  async probe(cwd: string, signal: AbortSignal): Promise<RepoSnapshot> {
    const list = await this.listWorktrees(cwd, signal)
    const main = list.find(entry => !entry.bare)
    if (main === undefined) throw new GitWorklocationError({ kind: 'not-a-repo' })
    const locations: WorkLocationInfo[] = []
    for (const entry of list) {
      const status = await this.runOrEmpty('git status --porcelain', entry.path, signal)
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

  /**
   * Raw `git worktree list --porcelain` entries for the repository containing `workdir`.
   * @param workdir - any directory inside the repository.
   * @param signal - abort signal killing the underlying git invocation.
   * @returns the parsed entries in git's order.
   * @throws GitWorklocationError `not-a-repo` / `git-unavailable`.
   */
  private async listWorktrees(workdir: string, signal: AbortSignal): Promise<WorktreeEntry[]> {
    const out = await this.runGitOrThrow('git worktree list --porcelain', workdir, signal, notARepo)
    return parseWorktreePorcelain(out)
  }

  /**
   * Local branch names of the repository containing `workdir`.
   * @param workdir - any directory inside the repository.
   * @param signal - abort signal killing the underlying git invocation.
   * @returns the branch names in git's order.
   * @throws GitWorklocationError `not-a-repo` / `git-unavailable`.
   */
  private async listBranches(workdir: string, signal: AbortSignal): Promise<string[]> {
    const out = await this.runGitOrThrow("git branch --format '%(refname:short)'", workdir, signal, notARepo)
    return out.split('\n').map(line => line.trim()).filter(line => line !== '')
  }

  /**
   * Create (or reuse) a worktree for `branch` under the configured parent.
   * Reuse requires the existing worktree at the target path to hold exactly
   * `branch`; anything else at that path is a `worktree-exists` failure. The
   * main working tree is never checked out or modified.
   * @param mainPath - the repository's main worktree path.
   * @param branch - the existing local branch the worktree will hold.
   * @param directoryName - explicit directory name under the worktree parent;
   *   must be one path segment (no `/` or `\`, not `.`/`..`) and defaults to
   *   `<repoBasename>-<sanitizedBranch>`.
   * @param signal - abort signal killing the underlying git invocation.
   * @returns the worktree path and whether this call created it.
   * @throws GitWorklocationError `invalid-branch-name` / `invalid-path` /
   *   `branch-missing` / `worktree-exists` / `create-failed` /
   *   `git-unavailable`.
   */
  async createWorktree(
    mainPath: string,
    branch: string,
    directoryName: string | undefined,
    signal: AbortSignal,
  ): Promise<CreateWorktreeResult> {
    const sanitized = sanitizeBranchName(branch)
    if (sanitized === '') throw new GitWorklocationError({ kind: 'invalid-branch-name', branch })
    if (directoryName !== undefined && (directoryName.includes('/') || directoryName.includes('\\') || directoryName === '.' || directoryName === '..')) {
      throw new GitWorklocationError({ kind: 'invalid-path', path: directoryName })
    }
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
    // Single-quote escaping is fully opaque to shell expansion, so a branch
    // name or path containing spaces, quotes, `$`, or backticks reaches git as
    // one literal argv element; `--` keeps a leading-dash argument off the
    // option parser.
    const command = `git worktree add -- ${shellQuoteArg(target)} ${shellQuoteArg(branch)}`
    await this.runGitOrThrow(command, mainPath, signal, stderr => ({ kind: 'create-failed', stderr }))
    return { path: target, created: true }
  }

  /**
   * Run one git command and map every failure to a thrown business error.
   * @param command - the fixed git argv fragment.
   * @param workdir - directory the command runs in.
   * @param signal - abort signal killing the command when fired.
   * @param onCommandFailure - maps git's own nonzero exit (with its stderr) to
   *   the business failure; infrastructure failures always map to
   *   `git-unavailable`.
   * @returns the command's stdout.
   */
  private async runGitOrThrow(
    command: string,
    workdir: string,
    signal: AbortSignal,
    onCommandFailure: (stderr: string) => GitWorklocationFailure,
  ): Promise<string> {
    const outcome = await runGit(this.ctx, command, workdir, signal, this.config.commandTimeoutMs, this.config.stdoutMaxBytes)
    if (outcome.kind === 'unavailable') throw new GitWorklocationError({ kind: 'git-unavailable' })
    if (outcome.kind === 'failed') throw new GitWorklocationError(onCommandFailure(outcome.stderr))
    return outcome.stdout
  }

  /**
   * Run one git command whose failure is tolerable, yielding empty output.
   * @param command - the fixed git argv fragment.
   * @param workdir - directory the command runs in.
   * @param signal - abort signal killing the command when fired.
   * @returns stdout on success, `''` on any failure.
   */
  private async runOrEmpty(command: string, workdir: string, signal: AbortSignal): Promise<string> {
    const outcome = await runGit(this.ctx, command, workdir, signal, this.config.commandTimeoutMs, this.config.stdoutMaxBytes)
    return outcome.kind === 'ok' ? outcome.stdout : ''
  }
}

export default GitWorklocationService
