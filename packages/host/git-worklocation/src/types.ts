/**
 * Public data types of the git work-location capability.
 * @module @deepseek-ai/dsh-host-git-worklocation/types
 */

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
