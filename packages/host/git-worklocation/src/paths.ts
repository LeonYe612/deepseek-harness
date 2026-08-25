/**
 * Branch-name to worktree-directory-name derivation.
 * @module @deepseek-ai/dsh-host-git-worklocation/paths
 */

/**
 * Reduce a branch name to a single worktree directory path segment; an empty
 * result means the branch cannot name a directory. Each `/`-separated segment
 * has runs of characters outside `[A-Za-z0-9._-]` collapsed to one `-`, then
 * leading/trailing dashes trimmed; empty segments drop.
 * @param branch - the local branch name as git reports it.
 * @returns the sanitized single segment, or `''` when nothing safe remains.
 */
export function sanitizeBranchName(branch: string): string {
  return branch
    .split('/')
    .map(seg => seg.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(seg => seg !== '')
    .join('-')
}

/**
 * Derive the default directory name for a new worktree of `branch` placed
 * beside the main worktree: `<repoBasename>-<sanitizedBranch>`.
 * @param mainPath - the repository's main worktree path.
 * @param branch - the branch the new worktree will hold.
 * @returns the directory name under the configured worktree parent.
 */
export function worktreeDirectoryName(mainPath: string, branch: string): string {
  const repo = mainPath.split('/').filter(Boolean).pop() ?? 'repo'
  return `${repo}-${sanitizeBranchName(branch)}`
}
