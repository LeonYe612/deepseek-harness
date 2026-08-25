import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { beforeEach, describe, expect, it } from 'vitest'
import { assertServiceableConfig, GitWorklocationError, GitWorklocationService, type Config } from '../src/index.ts'

let root: string

beforeEach(async () => {
  // git reports physical paths; resolve the symlinked macOS tmpdir up front
  // so worktree-listing paths equal the fixture paths.
  root = await realpath(await mkdtemp(join(tmpdir(), 'gwl-')))
})

function git(args: string, cwd = root): void {
  execFileSync(`git ${args}`, { cwd, shell: '/bin/sh', encoding: 'utf8' })
}

/** Commit a one-file repository on `main` so branch operations are reachable. */
async function initCommittedRepo(): Promise<void> {
  git('init -b main')
  git('config user.email t@t')
  git('config user.name t')
  await writeFile(join(root, 'a.txt'), 'x')
  git('add .')
  git('commit -m init')
}

/** Mount the service over the real local shell executor, as the host composition does. */
async function makeService(config?: ConstructorParameters<typeof GitWorklocationService>[1]): Promise<GitWorklocationService> {
  const ctx = new Context()
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalBashExecutor, { graceMs: 200 })
  await ctx.plugin(GitWorklocationService, config)
  return ctx.gitWorklocation
}

describe('GitWorklocationService', () => {
  it('probes main worktree, branches, and dirty state', async () => {
    await initCommittedRepo()
    const service = await makeService()
    const snap = await service.probe(root, new AbortController().signal)
    expect(snap.mainPath).toBe(root)
    expect(snap.locations[0]).toMatchObject({ isMain: true, branch: 'main', dirty: false })
    expect(snap.branches).toEqual([{ name: 'main', worktreePath: root }])
  })

  it('binds branches without a worktree to null and counts working-tree changes', async () => {
    await initCommittedRepo()
    git('branch feature/y')
    const service = await makeService()
    await writeFile(join(root, 'b.txt'), 'y')
    const snap = await service.probe(root, new AbortController().signal)
    expect(snap.branches).toEqual([
      { name: 'feature/y', worktreePath: null },
      { name: 'main', worktreePath: root },
    ])
    expect(snap.locations[0]).toMatchObject({ dirty: true, changeCount: 1 })
  })

  it('creates then reuses a branch worktree, and refuses a conflicting path', async () => {
    await initCommittedRepo()
    git('branch feature/x')
    const service = await makeService()
    const created = await service.createWorktree(root, 'feature/x', undefined, new AbortController().signal)
    expect(created.created).toBe(true)
    const reused = await service.createWorktree(root, 'feature/x', undefined, new AbortController().signal)
    expect(reused).toEqual({ path: created.path, created: false })
    await expect(service.createWorktree(root, 'main', created.path.split('/').pop(), new AbortController().signal))
      .rejects.toBeInstanceOf(GitWorklocationError)
  })

  it('fails not-a-repo outside a repository and branch-missing for unknown branches', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'empty-'))
    const service = await makeService()
    await expect(service.probe(empty, new AbortController().signal))
      .rejects.toMatchObject({ failure: { kind: 'not-a-repo' } })
    // A bare repository has no main worktree to report.
    git('init --bare -b main bare.git')
    await expect(service.probe(join(root, 'bare.git'), new AbortController().signal))
      .rejects.toMatchObject({ failure: { kind: 'not-a-repo' } })
    await initCommittedRepo()
    await expect(service.createWorktree(root, 'nope', undefined, new AbortController().signal))
      .rejects.toMatchObject({ failure: { kind: 'branch-missing', branch: 'nope' } })
    await expect(service.createWorktree(root, '???', undefined, new AbortController().signal))
      .rejects.toMatchObject({ failure: { kind: 'invalid-branch-name', branch: '???' } })
  })

  it('reports git-unavailable for an unspawnable workdir and create-failed for an occupied target path', async () => {
    const service = await makeService()
    await expect(service.probe(join(root, 'missing'), new AbortController().signal))
      .rejects.toMatchObject({ failure: { kind: 'git-unavailable' } })
    await initCommittedRepo()
    git('branch feature/x')
    const parent = join(root, 'wt-parent')
    await mkdir(join(parent, 'occupied'), { recursive: true })
    await writeFile(join(parent, 'occupied', 'keep.txt'), 'x')
    const withParent = await makeService({
      commandTimeoutMs: 10_000,
      stdoutMaxBytes: 1_000_000,
      worktreeParentStrategy: 'sibling',
      worktreeParentPath: parent,
    })
    await expect(withParent.createWorktree(root, 'feature/x', 'occupied', new AbortController().signal))
      .rejects.toMatchObject({ failure: { kind: 'create-failed' } })
  })

  it('folds a vanished worktree directory to a clean status', async () => {
    await initCommittedRepo()
    git('branch feature/x')
    const service = await makeService()
    const created = await service.createWorktree(root, 'feature/x', undefined, new AbortController().signal)
    await rm(created.path, { recursive: true, force: true })
    const snap = await service.probe(root, new AbortController().signal)
    expect(snap.locations.find(l => l.path === created.path)).toMatchObject({ dirty: false, changeCount: 0 })
  })

  it('rejects unserviceable config at construction', () => {
    const base = { commandTimeoutMs: 10_000, stdoutMaxBytes: 1_000, worktreeParentStrategy: 'sibling' } as const
    expect(() => { assertServiceableConfig({ ...base, commandTimeoutMs: 0 }) }).toThrow(/commandTimeoutMs/)
    expect(() => { assertServiceableConfig({ ...base, stdoutMaxBytes: Number.NaN }) }).toThrow(/stdoutMaxBytes/)
    expect(() => { assertServiceableConfig({ ...base, worktreeParentPath: 'relative/path' }) }).toThrow(/worktreeParentPath/)
    // Schema-less composition config arrives untyped at runtime; any other
    // strategy value is refused the same way.
    expect(() => { assertServiceableConfig({ ...base, worktreeParentStrategy: 'elsewhere' } as unknown as Config) })
      .toThrow(/worktreeParentStrategy/)
  })
})
