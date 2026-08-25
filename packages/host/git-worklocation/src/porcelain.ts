/**
 * Parser for `git worktree list --porcelain` output.
 * @module @deepseek-ai/dsh-host-git-worklocation/porcelain
 */

/** One parsed `git worktree list --porcelain` entry. */
export interface WorktreeEntry {
  path: string
  head: string
  branch: string | null
  detached: boolean
  bare: boolean
}

/**
 * Parse the complete porcelain listing (entries separated by blank lines, no
 * trailing blank required). `detached` and `bare` arrive as value-less key
 * lines; unknown keys (`locked`, `prunable`, future additions) are skipped.
 * @param out - the full stdout of `git worktree list --porcelain`.
 * @returns one entry per worktree in git's order.
 */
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
    if (line === '') {
      flush()
      continue
    }
    const space = line.indexOf(' ')
    const key = space === -1 ? line : line.slice(0, space)
    const value = space === -1 ? '' : line.slice(space + 1)
    if (key === 'worktree') partial.path = value
    else if (key === 'HEAD') partial.head = value
    else if (key === 'branch') partial.branch = value.replace('refs/heads/', '')
    else if (key === 'detached') partial.detached = true
    else if (key === 'bare') partial.bare = true
  }
  flush()
  return entries
}
