# Agent Note: Redundant sandbox escalation requests execute as no-ops

Status: implemented

English | [中文](2026-08-25-redundant-sandbox-escalation-noop.zh.md)

## Problem

The escalation fields (`sandbox_permissions` + `justification`) are advertised whenever a confining executor is mounted, regardless of the session's effective mode — `ESCALATION_TARGETS` is a composition-global vocabulary, and a session switched to `danger-full-access` keeps seeing the fields. A model mid-conversation repeats the pair from earlier turns (equal target, and often a blank justification). Before this change every enforcing family rejected the call before execution: the pairing validation fired `invalid justification: expected a non-empty sentence`, or the strictly-wider check fired `sandbox escalation to "danger-full-access" is not strictly wider than this call's current "danger-full-access" mode`. A valid command, description, and workdir were blocked by fields that escalated nothing.

## Decision

A `sandbox_permissions` request at or below the call's effective mode escalates nothing: the pair is redundant and drops, and the call runs at its standing policy instead of failing validation. The redundancy resolution lives in the shared escalation vocabulary (`resolveEscalationArgs` in `@deepseek-ai/dsh-sandbox`), which all three enforcing families (`tool-bash`, `tool-pwsh`, `tool-fs`) call after resolving the per-call standing policy and before pairing validation. The strictly-wider path is untouched: a real widening request still requires the justification pairing and resolves through `ctx.approval` before anything executes.

The comparison uses a mode-strength order (`read-only` < `workspace-write` < `danger-full-access`) kept consistent with the strictly-wider ladder by tests. An unknown requested mode and an unknown effective mode never read as redundant: they stay for the strictly-wider check to fail closed on. A composition without a confining executor (no effective mode) keeps its existing hard errors. The surrounding escalation mechanism — approval ordering, denial markers, per-session modes — remains the [sandbox Agent Note](../feature/2026-07-06-sandbox.md).

## Alternatives considered

**No-op only at `danger-full-access`.** The original report proposed handling the equal-target case in `tool-bash` alone. Rejected: the same failure hits `tool-pwsh` and `tool-fs`, and the equal-or-narrower rule is the same vocabulary everywhere; one home keeps the families from drifting.

**Reject narrower-than-effective requests.** Rejected: a narrower value on an escalation-only field is model noise, and running at the standing policy is exactly what a field-less call would do.

**Validate the pairing even for redundant requests.** Rejected: it recreates the bug — a blank justification must not block a call that escalates nothing.

## Consequences

A call carrying a redundant escalation pair runs instead of failing, at the standing policy, with no approval prompt. Redundant pairs leave no trace on the approval audit trail — nothing was asked. A genuinely non-widening request remains rejectable only through a corrupted effective mode (the strictly-wider check still fails closed); the error text `not strictly wider` no longer fires for equal or narrower targets through the enforcing tools. The schema and tool descriptions are unchanged: the fields stay advertised and the strictly-wider guidance stands, so no model-visible text changed and no prompt snapshot moved.

## Verification

- Unit tests pin `resolveEscalationArgs` dropping equal/narrower pairs (including the blank-justification incident shape) and keeping strictly-wider, absent, unknown-mode, and no-effective-mode requests; a lattice test pins agreement with `WIDER_MODES`.
- Tool suites pin the behavior through the assembled tools: a `danger-full-access` session with the redundant pair executes at the standing mode with no approval prompt.
- The ACP keyless snapshot scenario `escalation-redundant` replays the incident through the assembled app under `DSH_PERMISSION_MODE=danger-full-access`; with the redundancy drop disabled the scenario fails with exactly the reported `Error: invalid justification: expected a non-empty sentence` result, and with it enabled the bash tool returns the command output.
