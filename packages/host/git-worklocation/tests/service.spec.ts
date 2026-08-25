import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertServiceableConfig, GitWorklocationService, type Config } from '../src/index.ts'
import { runGit } from '../src/run.ts'

let root: string
const contexts: Context[] = []

beforeEach(async () => {
  // git reports physical paths; resolve the symlinked macOS tmpdir up front
  // so worktree-listing paths equal the fixture paths.
  root = await realpath(await mkdtemp(join(tmpdir(), 'gwl-')))
})

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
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

/** Mount the real local shell executor, as the host composition does. */
async function makeShellContext(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalBashExecutor, { graceMs: 200 })
  return ctx
}

/** Mount the service over the real local shell executor, as the host composition does. */
async function makeService(config?: ConstructorParameters<typeof GitWorklocationService>[1]): Promise<GitWorklocationService> {
  const ctx = await makeShellContext()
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
      .rejects.toMatchObject({ failure: { kind: 'worktree-exists', path: created.path } })
  })

  it('creates a worktree for a branch name that would command-substitute under weaker quoting', async () => {
    await initCommittedRepo()
    // Under double quotes this name would run `touch /tmp/gwl-pwned-must-not-exist`
    // (`${IFS}` stands in for the space a branch name cannot carry).
    const marker = '/tmp/gwl-pwned-must-not-exist'
    const pwnBranch = 'pwn$(touch${IFS}/tmp/gwl-pwned-must-not-exist)'
    git(`branch '${pwnBranch}'`)
    const service = await makeService()
    try {
      const created = await service.createWorktree(root, pwnBranch, undefined, new AbortController().signal)
      expect(created.created).toBe(true)
      // The command substitution never ran: no marker file exists, and the
      // worktree holds the branch under its literal name.
      expect(existsSync(marker)).toBe(false)
      const snap = await service.probe(root, new AbortController().signal)
      expect(snap.branches.find(b => b.name === pwnBranch)).toMatchObject({ worktreePath: created.path })
    } finally {
      await rm(marker, { force: true })
    }
  })

  it('creates a worktree at a literal target path containing a space', async () => {
    await initCommittedRepo()
    git('branch feature/x')
    const service = await makeService()
    // git forbids spaces in branch names, so the space lives in the target
    // path argument - the same quoting path the command construction takes.
    // The unique repo basename keeps the name from colliding with worktrees
    // earlier runs left beside their own roots in the shared tmpdir.
    const name = `has space ${basename(root)}`
    const created = await service.createWorktree(root, 'feature/x', name, new AbortController().signal)
    expect(created).toEqual({ path: join(dirname(root), name), created: true })
    const snap = await service.probe(root, new AbortController().signal)
    expect(snap.branches.find(b => b.name === 'feature/x')).toMatchObject({ worktreePath: created.path })
  })

  it('creates a worktree for a branch name containing a single quote', async () => {
    await initCommittedRepo()
    git("branch \"quo'te\"")
    const service = await makeService()
    const created = await service.createWorktree(root, "quo'te", undefined, new AbortController().signal)
    expect(created.created).toBe(true)
    const snap = await service.probe(root, new AbortController().signal)
    expect(snap.branches.find(b => b.name === "quo'te")).toMatchObject({ worktreePath: created.path })
  })

  it('rejects an explicit directoryName that is not one path segment', async () => {
    await initCommittedRepo()
    const service = await makeService()
    for (const bad of ['a/b', 'a\\b', '.', '..']) {
      await expect(service.createWorktree(root, 'main', bad, new AbortController().signal))
        .rejects.toMatchObject({ failure: { kind: 'invalid-path', path: bad } })
    }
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

  it('folds an executor timeout to git-unavailable', async () => {
    await initCommittedRepo()
    const service = await makeService({
      commandTimeoutMs: 1,
      stdoutMaxBytes: 1_000_000,
      worktreeParentStrategy: 'sibling',
    })
    await expect(service.probe(root, new AbortController().signal))
      .rejects.toMatchObject({ failure: { kind: 'git-unavailable' } })
  })

  it('folds aborted and timed-out runs to unavailable before exit codes', async () => {
    await initCommittedRepo()
    const ctx = await makeShellContext()
    const controller = new AbortController()
    const aborted = runGit(ctx, 'sleep 2', root, controller.signal, 10_000, 1_000_000)
    setTimeout(() => { controller.abort() }, 50)
    await expect(aborted).resolves.toEqual({ kind: 'unavailable' })
    await expect(runGit(ctx, 'sleep 2', root, new AbortController().signal, 1, 1_000_000))
      .resolves.toEqual({ kind: 'unavailable' })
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
