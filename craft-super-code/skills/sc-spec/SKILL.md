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

sc-spec 把 grill 阶段的澄清记录综合成一份短规格，不做第二次访谈。它回答「要做什么、不做什么、怎么验证」，产物写到 `.tmp/craft/<effort>/spec.md`。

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

在 `.tmp/craft/<effort>/spec.md` 写出下列节，按顺序。**写任何节之前**，先用你自己的话复述用户目标与要解决的问题；若用户此前已确认模型与术语，复述后直接继续；若复述与用户理解不一致，按用户纠正后的版本修订。不要把复述变成第二轮访谈，不重问 grill 已回答的问题。

- **Problem**：用户/系统现在遇到什么。
- **Solution**：打算怎么做，一段话。
- **Model inventory**：链接或内联本任务的模型盘点结果（来自 sc-model Step 2.5）；未做时写 `N/A: <理由>`（如文案无实体变更、用户明确跳过）。指向 CONTEXT-MAP.md 的模型盘点小节或 aggregates.md 顶部小节。
- **User stories**：作为 `<角色>`，我要 `<行为>`，以便 `<价值>`。
- **Stretch goal (optional)**：故意把目标抬高一档（例如快 100 倍、砍掉一半代码），必须同时写清：① 可测量标准；② 证据命令或采集计划。它是**未承诺范围**：不占用 3–6 条 acceptance criteria 配额，也不得把 stretch 目标伪装成验收标准；只有用户明确提升为正式目标时，才把它并入 acceptance criteria。允许扩大方案搜索空间，但不凭感觉宣称成功。
- **Implementation decisions**：已做的技术/设计决策及理由；若比较过更大方案，记一句为何当前方案是最小充分实现、更大的替代方案为何被否。
- **Testing decisions**：怎么测。按影响选层（单元/集成/端到端，不设固定比例）；覆盖正常、边界、失败路径；模型里的不变量（守恒、幂等、round-trip）标注哪些用 property-based 测试。期望值必须来自独立事实源。
- **Stability decisions**：仅当改动命中外部调用、消息、定时任务、共享资源或并发写入时写。逐项给出超时、重试预算、幂等键、并发控制、降级行为；未命中写 `N/A: <理由>`。另加一行 **One-way doors**：列出不可逆动作（发送邮件/消息、删除数据、付款、发布、不可逆迁移），逐项写人工确认或硬拦截；没有写 `none`。
- **Threat notes**：仅当改动命中认证、支付、PII、对外接口、文件上传、反序列化时写。用 STRIDE 过一遍，列出防护点；未命中写 `N/A: <理由>`。
- **Seams (confirmed by human)**：测试可观察的公共边界，标明观察什么、不观察什么。必须由人确认，确认前不得写测试。
- **Out of scope**：明确非目标（non-goals），防止范围蔓延。
- **Further notes**：补充说明与已知风险。
- **Skipped stages**：被跳过的阶段及原因，不可沉默跳过。

按触发面读 `references/engineering-checks.md` 的对应小节；不要通读全文。`Stability decisions` 与 `Threat notes` 的检查项来自该文件的 §1–§4。

### Step 3: 写验收标准

给出 3–6 条 acceptance criteria，每条可直接映射到一个测试。每条还要标注 **proof** 类型：`test`、`command`、`runtime evidence`（真实入口操作、截图、录屏、真实样例输出）或 `manual QA`。用户可见的 UI、CLI、自动化、报告/导出类改动，至少一条 runtime evidence；纯后端逻辑用 test/command 即可。没有 proof 的验收标准不算可验收。

### Step 4: 确认 seam

在写测试前，要求用户确认测试 seam。未确认前不生成测试文件。

### Step 4.5: Goldfish spec review（跨模块变更 / 用户 opt-in）

跨模块变更或用户说「EGM / Goldfish / 先审方案 / spec review / 评审设计文档」时，spec 不能只靠起草者自检。按 `references/spec-review-protocol.md` 启动三段式独立评审：comprehension check → adversarial gap review → implementation readiness。评审者只看 spec 与引用产物，不看起草对话；宿主负责提供 fresh context，做不到就写 `unavailable`，不要伪造。人解决 findings 后在 spec.md 写 `Spec approval: approved`，再跑 `scripts/spec-review-check.mjs`；未批准前不得进入 `sc-tdd` 或改生产代码。局部改动 且用户未要求时跳过。

### Step 5: 发布

保存 spec.md，状态为 draft，待用户确认后改为 confirmed。若启用 Goldfish spec review，还要写 `Spec approval: approved` 并通过 `spec-review-check.mjs`。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "再访谈一次更稳妥" | grill 已澄清，二次访谈是重复劳动，不产出新信息。 |
| "跳过 seam 确认省时间" | 未确认的 seam 上写测试，大概率测错边界，返工更贵。 |
| "非目标写在心里就行" | 没写下来的非目标会在 review 里变成 scope creep。 |
| "spec 很短，不用验收标准" | 3–6 条 acceptance criteria 是 spec 是否可验证的分水岭。 |
| "stretch goal 就是额外验收标准" | 它是未承诺的探索目标；没有可测量标准和证据计划就是空话，也不能挤占正式验收。 |
| "stretch goal 反正做不到，不用写怎么证明" | 抬目标是为了扩大方案搜索，不是为了写口号；没有证据计划就不写。 |
| "测试过了就算做完了" | 测试只覆盖你想到的断言；用户可见改动还要有真实入口的 runtime evidence，否则「做完」只是自我声明。 |
| "单向门也交给测试兜底" | 发送、删除、付款、发布不可逆，测试不能撤销已发生的外部动作；必须有人确认或硬拦截。 |
| "起草者自己审 spec 就行" | 起草上下文会带偏见；跨模块变更或用户要求时用 fresh-context Goldfish 评审找盲点。 |

## Red Flags

- spec 没有基于 grill 输出，而是凭空编写。
- 测试 seam 未经人确认，测试已写。
- 没有 acceptance criteria，或超过 6 条。
- Stretch goal 没有可测量标准或证据计划，或被悄悄写进 acceptance criteria。
- 未复述用户目标就开始写 spec，或复述未经确认。
- acceptance criteria 没有 proof 类型；用户可见改动只有单元测试，没有 runtime evidence。
- 单向门动作（发送、删除、付款、发布、不可逆迁移）没有人工确认或硬拦截。
- 非目标（Out of scope）缺失。
- 改动命中实体/schema/生命周期却没有 Model inventory 行或 N/A 理由。
- spec 里的实体/不变量与 `docs/domain/aggregates.md` 冲突。

## Verification

- [ ] `.tmp/craft/<effort>/spec.md` 存在，含全部必需节。
- [ ] 写 spec 前已用自己的话复述目标与问题，且经用户确认或纠正。
- [ ] acceptance criteria 为 3–6 条，每条可测试，并标注 proof 类型。
- [ ] 用户可见改动至少有一条 runtime evidence；没有则写明 N/A 理由。
- [ ] Stability decisions 列出了 One-way doors（或 `none`），不可逆动作有人工确认或硬拦截。
- [ ] 若有 Stretch goal：含可测量标准 + 证据命令/采集计划，且未挤占 acceptance criteria。
- [ ] Seams 节已标注并由人确认。
- [ ] Model inventory 行存在，指向盘点小节或写了 N/A 理由。
- [ ] 若启用 Goldfish review：三份报告齐全、readiness 为 go、spec 写 `Spec approval: approved`，且 `spec-review-check.mjs` 通过。
- [ ] Out of scope 明确列出非目标。
- [ ] Skipped stages 写明每个跳过阶段的原因。
- [ ] 术语与 `CONTEXT.md` 一致，不变量与 `docs/domain/aggregates.md` 一致。

## See Also

- `sc-model` — 产出本 skill 所需的领域模型与不变量。
- `super-code` — 路由与风险识别，决定是否进入 spec 阶段。
- `sc-tdd` / `sc-tickets` — spec 确认后的下一步。
- `references/artifact-templates.md` — spec 与 ticket 产物模板。
- `references/engineering-checks.md` — 命中风险面时按小节读取稳定性/威胁/性能检查。
- `references/agent-prompts.md` — Stretch goal / 开工复述 / 方案探索的英文原文或改写 + 中文注释（可选注入）。
- `references/spec-review-protocol.md` — EGM 精简版 Goldfish spec review 三段式协议。
