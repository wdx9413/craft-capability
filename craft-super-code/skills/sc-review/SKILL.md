---
name: sc-review
description: 对 diff 或 PR 作双轴审查。Standards 轴查编码标准、命名、分层、错误模式；Spec 轴查是否实现 spec、是否有 scope creep、是否偏离要求。两个轴独立运行，输出不合并排序，每条发现引用具体行；人拥有最终 QA、产品判断与合并权，agent review 不是正确性证明。Use when 代码写完、需审查 PR/diff；不用于文案笔误，不替代人工 QA。  中文补充：当用户说 review 一下、审一下这个 PR、每条问题标到具体行、看看有没有偏离要求时使用。
license: MIT
compatibility: Claude Code, Codex
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Bash
---

# sc-review: 双轴代码审查

## Overview

本 skill 对代码改动做双轴审查。Standards 轴负责编码标准、命名、分层、错误模式；Spec 轴负责是否实现 spec、是否有 scope creep、是否偏离要求。两个轴由两个独立上下文（或两个 fresh subagent）分别完成，输出**不合并、不排序**，避免一轴掩盖另一轴。每条发现必须包含位置、触发条件、可观察后果三要素。人拥有最终 QA、产品判断和合并权；agent review 是发现问题的工具，不是正确性证明。

## When to Use

用：

- 代码写完、PR/diff 需要审查。
- 需要把“代码写得规范”和“做对了需求”两种问题分开审查。

不用：

- 文案单文件笔误或错字（直接 lint + focused tests 即可）。
- 替代人工 QA、产品判断或合并决策。
- 断言“review 过了所以代码一定正确”。

## The Process

输出写到 `.tmp/craft/<effort>/reviews/standards.md` 与 `.tmp/craft/<effort>/reviews/spec.md`（每次复审覆盖同一文件并在末尾记日期，不堆历史）。

审查前先确认：diff 文件、spec 文件、项目编码标准、policy（含 `gates.requireModelConfirmation` 是否为 true）。按触发面读 `references/engineering-checks.md` 中命中的小节。

### 步骤 0：核对 diff 规模

统计本次 diff 的行数与文件数（`git diff --stat`）。超过约 400 行（或 1000 行以上）时，先说明「一次审不完」并建议拆小：Google 的实践是小 CL 审得更快更彻底（~100 行合适，~1000 行通常过大）。拆不动时，按文件分组分批审，每批给出独立结论，不假装一次看完了全部。

工具化：`node scripts/review-package.mjs --root . --base <ref> --json` 生成单文件 diff 包，供两个独立上下文各读一次；`node scripts/gate-edit-check.mjs --root . --base <ref>` 检出本 diff 是否放宽了门（skip/注释断言/降阈值）。命令与失败语义见 `references/skill-tools.md`。

### 步骤 1：分轴审查（两个独立上下文）

若宿主支持独立 reviewer agent / 子代理，用随包分发的 `agents/standards-reviewer.md` 与 `agents/spec-reviewer.md` 分别启动两个独立上下文；宿主不支持时，用两轮互不共享上下文的对话完成。不要把两轴塞进一个上下文。

**轴 A — Standards（编码标准/命名/分层/错误模式/性能/可观测性）**
检查 diff 是否遵循项目编码标准、命名规范、分层架构、错误处理模式；新增依赖是否有理由；是否存在 N+1、无界扫描、热点路径退化；关键路径是否可追踪。触及 React/Vue 时，按 `references/engineering-checks.md` §10 检查 hooks/composables 规则、组件边界、列表 key、可访问性、XSS 与 SSR/hydration。只看代码规范，不判断 spec 是否完整。

**轴 B — Spec（是否实现 spec、scope creep、偏离要求、契约兼容）**
检查 diff 是否实现 spec 的要求、是否有超出 spec 范围的功能（scope creep）、实现是否偏离 spec；公开 API/事件/配置/存储格式变更是否说明兼容与迁移。只看需求对齐，不重排 Standards 轴的发现。

两个轴的输出分别列出，**不合并排序**。

**发现四要素（缺一不计为发现）：**

1. 具体位置：`file:line` 或 spec 行号；
2. 触发条件：什么输入、调用或状态会走到这里；
3. 可观察后果：错误输出、错误状态、数据泄漏、性能退化；
4. **证据锚点**：可复现的命令 + 观察到的结果（`node --test tests/x.test.ts: FAIL ...`），或文件 digest、覆盖率数字、类型检查错误原文。**主观感觉、风格偏好、"这里看起来不对"不是发现。**

**每条发现标注：**

- 级别：`block`（安全或正确性问题，修复并复审前不得合并）、`should`（建议本轮修复）、`note`（可留到后续迭代）；
- 归属：`introduced`（本次引入）、`triggered`（旧代码因本次新增调用路径首次触发）、`pre-existing`（与本次无关的历史问题）。同根因合并报告。
- **处置（disposition）**：`fixed`（已修复并有复验证据）、`skipped`（明确跳过并说明原因）、`no_change_needed`（核实后无需改动，附证据）、`false_positive`（误报，附判定依据）。`review-report.mjs` 会统计各处置数量与误报率；`false_positive` 的发现不触发 `--fail-on`。持续高误报的规则应降级为提示而非硬门。
- **写 JSON 时映射级别/归属**：人类优先级 `block/should/note` → `severity: blocker/major/minor`；`pre-existing` → `attribution: legacy`。原样写 block/pre-existing 会被 `review-report.mjs` 拒绝。

### 步骤 1.5：经验性证明

对每个结论给出「命令 → 观察到的输出 → 推出什么」三段式；没有观测结果的判断只是意见，不计入发现。证据锚点用 `review-report.mjs` 的 `evidence` 字段承载。

### 步骤 1.6：条件式 runtime verification

当 diff 触及用户可见入口（UI、CLI、API、报告/导出、自动化脚本）时，只读 diff 不够：至少跑一次真实入口或 smoke，记录「操作 → 观察结果」（截图、录屏、真实样例输出）。拿不到运行时证据时写 `N/A: <原因>`，不能默认通过。纯后端逻辑、纯文档、纯配置改动可跳过。

### 步骤 1.7：单向门与防复发检查

- **One-way doors**：diff 是否新增不可逆动作（发送、删除、付款、发布、不可逆迁移）。命中就必须有人确认或硬拦截；测试不能撤销已发生的外部动作。
- **Recurrence guard**：每条标 `fixed` 的发现，必须写 `recurrence_guard`——加了什么测试/lint/类型/CI 检查，或 `N/A: <为什么无法机械化>`。只修代码不加防复发检查的，不能标 `fixed`，改标 `skipped` 并说明。

### 步骤 2：可选 Model drift 轴（仅跨模块变更）

仅当 `policy gates.requireModelConfirmation` 为 true 时，启动第三个独立上下文，检查 diff 是否让聚合目录、逻辑 ER、状态机失效。此轴不进默认 review，由 policy 控制。该轴除检查产物是否存在与失效外，还核对：新实体/字段名是否已进术语表并保持一个概念一个名字；关系方向、基数与逻辑 ER 是否一致；聚合边界是否被 diff 改变而未过确认。命名与抽象质量问题记为发现（axis: model-drift），由人裁决。

### 步骤 3：可选 Security 轴（命中风险面时）

当 diff 触及认证/鉴权、租户隔离、对外接口、文件上传、反序列化、支付、PII，或 policy 的 `riskOverrides.topics` 命中时，启动独立 Security 轴，按 `references/engineering-checks.md` §1 检查：对象级授权、输入边界、注入、SSRF、不安全的反序列化、依赖与供应链、敏感数据分级。Security 轴只报安全发现，不混入 Standards。

### 步骤 3.5：Goldfish spec review（spec/design 文档，不是代码 diff）

当用户说「EGM / Goldfish / 先审方案 / spec review / 评审设计文档」，或跨模块变更且 spec 尚未批准实现时，按 `references/spec-review-protocol.md` 做三段式评审。三个 fresh-context 评审者只读 spec + 引用产物，不看起草对话：先 comprehension check，再 adversarial gap review，最后 implementation readiness。报告分别写 `spec-comprehension.md`、`spec-gaps.md`、`spec-readiness.md`；readiness 给 `Decision: go|no-go`。此模式不改生产代码，只写 `.tmp/craft` 评审报告。宿主无法提供 fresh context 时写 `unavailable`，不要伪造评审。

### 步骤 4：复审与人工决策

修复后复审先核对原发现是否已修复，再检查新增差异与受影响调用方。汇总各轴发现，人做最终 QA、产品判断与合并决策。agent 不得自批自合并。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "改动很小，不用审" | 小改动也会引入分层破坏或偏离 spec |
| "agent review 过了所以正确" | agent review 是发现工具，不是正确性证明 |
| "测试和类型检查都过了，就不用真跑" | 测试只覆盖写下的断言；用户可见改动还要有真实入口的 runtime evidence |
| "问题修了就行，不用加检查" | 只修当前代码，同一个 bug 会在下次改动原样回来；`fixed` 必须配 recurrence guard |
| "两个轴合并一张表更高效" | 合并会让一轴掩盖另一轴，违反双轴原则 |
| "review 缺失行号也行，大概位置够用" | 发现必须包含位置、触发条件、可观察后果三要素，否则无法复核 |
| "改动太大了一次看不完，先过一遍" | 大 diff 的审查深度会崩。超过约 400 行先拆，拆不动就分批给独立结论 |
| "安全问题交给安全团队" | 本次改动引入的认证/授权/注入风险，review 就要拦；没有安全团队时更要在场 |
| "模型漂移不用管，CI 会兜底" | 派生型 CI 兜底不代替人对模型语义的确认（跨模块变更需 Model drift 轴） |

## Red Flags

- 只输出一张合并排序后的发现列表（两轴已合并）。
- 发现不引用具体 diff 行或 spec 行。
- agent 自称 review 通过，声称代码正确。
- 跨模块变更任务 `gates.requireModelConfirmation` 为 true 却未启动 Model drift 轴。
- 审查中引入新功能建议（应开新 spec，不在 review 内处理）。
- 用户可见改动只看了 diff，没有 runtime evidence，也没有写 `N/A: <原因>`。
- 单向门动作没有被标出，或没有人工确认/硬拦截。
- 标 `fixed` 但没有 `recurrence_guard`。

## Verification

- [ ] diff 规模已核对；超过约 400 行时已拆小或分批并分别给结论。
- [ ] Standards 轴和 Spec 轴分别由独立上下文完成（优先用 agents/ 下的两个 reviewer），输出未合并排序。
- [ ] 每条发现包含位置、触发条件、可观察后果、证据锚点四要素，并标注级别、归属与处置（disposition）。
- [ ] 命中风险面时已启动 Security 轴（或写明 N/A 的理由）。
- [ ] Standards 轴未判断 spec 完整性；Spec 轴未重排 Standards 发现。
- [ ] 可选 Model drift 轴仅在 `gates.requireModelConfirmation` 为 true 时启动（跨模块变更）。
- [ ] 人做最终 QA、产品判断与合并决策；agent 未自批自合并。
- [ ] 未以“agent review 过了”等同“代码正确”。
- [ ] 发现写成 `review-report.mjs` 可校验的 JSON（file/line/severity/trigger/consequence/evidence/disposition），并通过去重与 `--fail-on` 检查；再经 `review-evidence-check.mjs` 确认证据锚点与 `fixed` 的 recurrence_guard。
- [ ] 用户可见改动有 runtime evidence，或写了 `N/A: <原因>`。
- [ ] 单向门动作已列出，且有人工确认或硬拦截。
- [ ] 每条 `fixed` 发现都有 `recurrence_guard`（检查或 `N/A: <原因>`）。
- [ ] reviewer 若作为硬门，已用 `reviewer-calibration.mjs` 的 gold set 校准；未校准只作提示。

## See Also

- `super-code` — 路由与风险识别（review 为 功能变更 的审查阶段）
- `sc-model` — 聚合目录、逻辑 ER、状态机（Model drift 轴的输入）
- `sc-tdd` — 在确认 seam 上实现，review 的输入即 diff
- `docs/design/super-code-design.md` 第 6.5 节（双轴 review）
- `references/engineering-checks.md` — 按触发面读取安全/稳定性/性能/可观测性/契约检查。
- `references/quality-gates.md` — review-report、reviewer-calibration、architecture-check、docs-drift
- `references/agent-prompts.md` — be-empirical 的英文原文与中文注释（可选注入）。
- `references/spec-review-protocol.md` — EGM 精简版 Goldfish spec review：三段式、fresh-context 纪律、批准门。
