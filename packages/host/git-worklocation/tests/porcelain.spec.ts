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
