/**
 * Controlled single git invocation over the shell executor seam.
 * @module @deepseek-ai/dsh-host-git-worklocation/run
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-shell'

/** Discriminated outcome of one controlled git invocation (never a raw exit code). */
export type GitRunOutcome =
  | { kind: 'ok'; stdout: string; stderr: string }
  | { kind: 'unavailable' }
  | { kind: 'failed'; exitCode: number | null; stderr: string }

/**
 * Run one fixed git command in `workdir` through the shell executor.
 * Infrastructure failures (reject, sandbox runner failure or denial) fold to
 * `unavailable`; command failures keep git's stderr for the error surface.
 * @param ctx - context carrying the injected `shell` executor.
 * @param command - the fixed git argv fragment (shell-quoted where needed).
 * @param workdir - directory the command runs in.
 * @param signal - abort signal killing the command when fired.
 * @param timeoutMs - foreground timeout in milliseconds.
 * @param stdoutMaxBytes - stdout capture budget in bytes.
 * @returns the discriminated outcome; never rejects.
 */
export async function runGit(
  ctx: Context,
  command: string,
  workdir: string,
  signal: AbortSignal,
  timeoutMs: number,
  stdoutMaxBytes: number,
): Promise<GitRunOutcome> {
  let result: Awaited<ReturnType<Context['shell']['run']>>
  try {
    result = await ctx.shell.run(ctx.shell.resolve({ command, workdir, timeoutMs, stdoutMaxBytes, signal }))
  } catch {
    // The executor rejects only for spawn-level failures (missing workdir,
    // missing git); those are infrastructure failures, not git's verdict.
    return { kind: 'unavailable' }
  }
  /* v8 ignore start -- sandbox facts are stamped only by a sandboxing executor;
     the local provider never sets them, and denial folding is gated by the
     sandbox packages' own suites. */
  if (result.sandbox?.runnerFailed === true || result.sandbox?.denied === true) return { kind: 'unavailable' }
  /* v8 ignore stop */
  if (result.exitCode !== 0) return { kind: 'failed', exitCode: result.exitCode, stderr: result.stderr.text }
  return { kind: 'ok', stdout: result.stdout.text, stderr: result.stderr.text }
}
