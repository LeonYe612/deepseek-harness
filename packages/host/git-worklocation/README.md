# @deepseek-ai/dsh-host-git-worklocation

English | [中文](README.zh.md)

Git work-location capability for the dsh web GUI host. `GitWorklocationService` registers as `ctx.gitWorklocation` beside a `shell` executor and answers one question set per repository: which work locations exist (main worktree and linked worktrees, each with HEAD, branch, detached flag, and a dirty-state summary), which local branches exist and which worktree holds each, and how to create-or-reuse a worktree for a branch. The RPC domain and context-bar UI are outside this package; it exposes only the same-process service.

Every git invocation is a fixed argv fragment run through `ctx.shell` with an explicit workdir, a per-invocation timeout, and an stdout byte budget — no git runs anywhere else, and nothing here ever checks out or mutates an existing working tree. Failures are thrown as `GitWorklocationError` carrying a closed failure vocabulary (`not-a-repo`, `git-unavailable`, `branch-missing`, `worktree-exists`, `create-failed`, `invalid-path`, `invalid-branch-name`) so consumers map codes without string matching.

## Config

| Field | Default | Meaning |
|---|---|---|
| `commandTimeoutMs` | `10000` | Foreground git timeout per invocation |
| `stdoutMaxBytes` | `1000000` | stdout capture budget per invocation |
| `worktreeParentStrategy` | `'sibling'` | New worktrees go beside the main worktree (`<mainParent>/<repoBasename>-<sanitizedBranch>`); the only strategy |
| `worktreeParentPath` | — | Explicit absolute worktree parent directory, overriding the strategy when set |

A composition entry supplies every field or none (the defaults above). Unserviceable values fail plugin load at construction via `assertServiceableConfig`.

## Model Experience

None, as this service registers no prompt, tool, message, or provider request; the capability becomes model-relevant only through the consumers that follow.

#### KV Cache effect

None; this package never assembles model input.

## Known Limitations and Deferred Work

- **No worktree removal or cleanup** — the service lists and creates worktrees only; deleting, pruning, or pruning-registration of stale worktrees stays out of scope (a vanished worktree directory reports as a location with a clean status until git prunes it).
- **No remote-branch operations** — local branches only; creating, tracking, fetching, pushing, or deleting remote branches is out of scope.
