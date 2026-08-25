import { describe, expect, it } from 'vitest'
import { sanitizeBranchName, worktreeDirectoryName } from '../src/paths.ts'

describe('sanitizeBranchName', () => {
  it('keeps safe segment characters', () => {
    expect(sanitizeBranchName('feature/x-y.z')).toBe('feature-x-y.z')
  })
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
  it('falls back to repo when the main worktree path has no named segment', () => {
    expect(worktreeDirectoryName('/', 'feature/x')).toBe('repo-feature-x')
  })
})
