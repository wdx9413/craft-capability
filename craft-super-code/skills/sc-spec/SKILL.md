---
name: sc-spec
description: Synthesizes a short spec from grill outputs without a second interview: Problem, Solution, User stories, Implementation decisions, Testing decisions, Seams, acceptance criteria, non-goals. Use when the domain model is confirmed and the team needs to say what to build. Not for implementation work or for re-asking already-settled questions. 中文：把澄清结果综合成短 spec（问题、方案、用户故事、实现决策、测试决策、seam、验收标准、非目标）；当模型已确认、要写清“这次做什么”时使用。
license: MIT
compatibility: Claude Code, Codex; needs CONTEXT.md and aggregates.md
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Write Edit Bash
---

# sc-spec: 短规格

## Overview

sc-spec 把 grill 阶段的澄清记录综合成一份短规格，不做第二次访谈。它回答「要做什么、不做什么、怎么验证」，产物写到 `.scratch/<effort>/spec.md`。

短规格不是 PRD 复刻，不写实现细节和无验证价值的文件路径。它是领域模型确认后的下一步，面向模型调用，属于 Super Code pack 的阶段 skill。

术语沿用 `CONTEXT.md`；聚合不变量参考 `docs/domain/aggregates.md`（如存在）。

## When to Use

用：

- grill 已结束、领域模型已确认，需要把决定写成可执行的规格。
- 需要 3–6 条验收标准、明确非目标、人确认的测试 seam。
- 准备进入 sc-tdd 或 sc-tickets。

不用：

- 领域模型尚未确定（先走 sc-model / sc-grill）。
- 需求模糊需要再访谈（本 skill 不做二次访谈）。
- 直接写代码或实现（那是 sc-tdd）。

## The Process

### Step 1: 读取输入

读取 grill 的澄清记录、根 `CONTEXT.md` 术语表，以及 `docs/domain/aggregates.md` 中的聚合与不变量（如存在）。不要重复已经问过的问题。

### Step 2: 综合成 spec

在 `.scratch/<effort>/spec.md` 写出下列节，按顺序：

- **Problem**：用户/系统现在遇到什么。
- **Solution**：打算怎么做，一段话。
- **User stories**：作为 `<角色>`，我要 `<行为>`，以便 `<价值>`。
- **Implementation decisions**：已做的技术/设计决策及理由。
- **Testing decisions**：怎么测。按影响选层（单元/集成/端到端，不设固定比例）；覆盖正常、边界、失败路径；模型里的不变量（守恒、幂等、round-trip）标注哪些用 property-based 测试。期望值必须来自独立事实源。
- **Stability decisions**：仅当改动命中外部调用、消息、定时任务、共享资源或并发写入时写。逐项给出超时、重试预算、幂等键、并发控制、降级行为；未命中写 `N/A: <理由>`。
- **Threat notes**：仅当改动命中认证、支付、PII、对外接口、文件上传、反序列化时写。用 STRIDE 过一遍，列出防护点；未命中写 `N/A: <理由>`。
- **Seams (confirmed by human)**：测试可观察的公共边界，标明观察什么、不观察什么。必须由人确认，确认前不得写测试。
- **Out of scope**：明确非目标（non-goals），防止范围蔓延。
- **Further notes**：补充说明与已知风险。
- **Skipped stages**：被跳过的阶段及原因，不可沉默跳过。

按触发面读 `references/engineering-checks.md` 的对应小节；不要通读全文。`Stability decisions` 与 `Threat notes` 的检查项来自该文件的 §1–§4。

### Step 3: 写验收标准

给出 3–6 条 acceptance criteria，每条可直接映射到一个测试。

### Step 4: 确认 seam

在写测试前，要求用户确认测试 seam。未确认前不生成测试文件。

### Step 5: 发布

保存 spec.md，状态为 draft，待用户确认后改为 confirmed。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "再访谈一次更稳妥" | grill 已澄清，二次访谈是重复劳动，不产出新信息。 |
| "跳过 seam 确认省时间" | 未确认的 seam 上写测试，大概率测错边界，返工更贵。 |
| "非目标写在心里就行" | 没写下来的非目标会在 review 里变成 scope creep。 |
| "spec 很短，不用验收标准" | 3–6 条 acceptance criteria 是 spec 是否可验证的分水岭。 |

## Red Flags

- spec 没有基于 grill 输出，而是凭空编写。
- 测试 seam 未经人确认，测试已写。
- 没有 acceptance criteria，或超过 6 条。
- 非目标（Out of scope）缺失。
- spec 里的实体/不变量与 `docs/domain/aggregates.md` 冲突。

## Verification

- [ ] `.scratch/<effort>/spec.md` 存在，含全部必需节。
- [ ] acceptance criteria 为 3–6 条，每条可测试。
- [ ] Seams 节已标注并由人确认。
- [ ] Out of scope 明确列出非目标。
- [ ] Skipped stages 写明每个跳过阶段的原因。
- [ ] 术语与 `CONTEXT.md` 一致，不变量与 `docs/domain/aggregates.md` 一致。

## See Also

- `sc-model` — 产出本 skill 所需的领域模型与不变量。
- `super-code` — 路由与 tier 判定，决定是否进入 spec 阶段。
- `sc-tdd` / `sc-tickets` — spec 确认后的下一步。
- `references/artifact-templates.md` — spec 与 ticket 产物模板。
- `references/engineering-checks.md` — 命中风险面时按小节读取稳定性/威胁/性能检查。
