# Agent Note: 冗余沙箱升权请求按 no-op 执行

Status: implemented

[English](2026-08-25-redundant-sandbox-escalation-noop.md) | 中文

## Problem

升权字段（`sandbox_permissions` + `justification`）只要挂载了受限执行器就会对外广播，与会话的有效模式无关——`ESCALATION_TARGETS` 是组合级词汇，切换到 `danger-full-access` 的会话仍能看到这些字段。会话中途的模型会沿用先前轮次的字段组合（目标相等，理由常为空）。在本次改动之前，所有执行家族都会在执行前拒绝这类调用：配对校验触发 `invalid justification: expected a non-empty sentence`，或严格更宽校验触发 `sandbox escalation to "danger-full-access" is not strictly wider than this call's current "danger-full-access" mode`。一条 command、description、workdir 都有效的命令，被一对不构成任何升权的字段挡在了执行之前。

## Decision

目标等于或低于本次调用有效模式的 `sandbox_permissions` 请求不构成升权：这对字段视为冗余并丢弃，调用按常驻策略执行而非校验失败。冗余解析位于共享的升权词汇表（`@deepseek-ai/dsh-sandbox` 的 `resolveEscalationArgs`），三个执行家族（`tool-bash`、`tool-pwsh`、`tool-fs`）在解析逐调用常驻策略之后、配对校验之前调用它。严格更宽的路径保持不变：真正的加宽请求仍要求理由配对，并在任何操作执行前经 `ctx.approval` 解析。

比较使用模式强度序（`read-only` < `workspace-write` < `danger-full-access`），由测试保持与严格更宽阶梯一致。未知的请求模式与未知的有效模式永远不视为冗余：它们保留给严格更宽校验做故障关闭。未挂载受限执行器的组合（无有效模式）保持既有硬错误。周边升权机制——审批顺序、拒绝标记、逐会话模式——仍由[沙箱 Agent Note](../feature/2026-07-06-sandbox.zh.md)负责。

## Alternatives considered

**仅在 `danger-full-access` 时 no-op。** 原始报告提议只在 `tool-bash` 内处理相等目标的情况。不采用：同样的失败会命中 `tool-pwsh` 与 `tool-fs`，且相等或更窄规则在任何地方都是同一词汇；单一归属方防止各家族漂移。

**拒绝窄于有效模式的请求。** 不采用：升权专用字段上的更窄值只是模型噪音，按常驻策略执行与不带字段的调用完全一致。

**对冗余请求也校验配对。** 不采用：这会重新制造缺陷——空理由不能挡下一条不构成任何升权的调用。

## Consequences

携带冗余升权字段对的调用不再失败，而是按常驻策略执行且无审批提示。冗余字段对不会在审批审计轨迹上留下痕迹——没有发起任何询问。真正不加宽的请求现在只能通过损坏的有效模式被拒绝（严格更宽校验仍故障关闭）；`not strictly wider` 错误文本不再对相等或更窄目标触发。schema 与工具描述未变：字段仍对外广播，严格更宽引导不变，因此没有模型可见文本变化，也没有提示快照移动。

## Verification

- 单元测试钉住 `resolveEscalationArgs` 丢弃相等/更窄的字段对（含空理由的事故形态），并保留严格更宽、缺字段、未知模式与无有效模式的请求；格一致性测试钉住与 `WIDER_MODES` 的一致性。
- 工具套件经组装后的工具钉住行为：`danger-full-access` 会话携带冗余字段对时按常驻模式执行且无审批提示。
- ACP 无密钥快照场景 `escalation-redundant` 在 `DSH_PERMISSION_MODE=danger-full-access` 下经组装应用回放事故；禁用冗余丢弃时场景精确重现报告的 `Error: invalid justification: expected a non-empty sentence` 结果，启用后 bash 工具返回命令输出。
