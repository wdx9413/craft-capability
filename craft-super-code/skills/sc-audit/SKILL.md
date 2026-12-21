---
name: sc-audit
description: 对分支或 PR 做合并前的深度审计：两个并行子代理分别从风险轴（缺陷、破坏性变更、安全、回归）和健康轴（可维护性、结构、复杂度、抽象泄漏）审查，汇总时按同根因去重、按重叠加权、保留分歧，输出统一结论。Use when 用户说深度审查、分支审计、合并前全面审计、thermos，或要对一整条分支做比双轴 review 更重的检查；不用于单文件小改动，也不替代人工 QA。
---

# sc-audit: 分支深度审计（Thermos 型）

## Overview

`sc-review` 回答两个问题：**改动合规吗**（Standards）和**做对需求了吗**（Spec）。`sc-audit` 回答另外两个：**会不会坏**（风险轴）和**会不会烂**（健康轴）。它是分支/PR 级的重审计，不是每次提交都要跑的默认门。

两个子代理**在同一轮并行启动**，互不共享上下文；汇总阶段允许合并——但合并的是同一根因的发现，不是把两轴压成一张无差别的清单。

## When to Use

用：

- 合并前对一整条分支做全面审计（比 `sc-review` 更重）。
- 用户明确说「深度审查」「thermos」「看看这条分支有没有问题」。
- 风险面广：跨模块、跨服务、改动超过 ~400 行。

不用：

- 单文件小改、文案修正（`sc-review` 足够）。
- 替代人工 QA、产品判断或合并决策。
- 需求还没确认（先走 `sc-requirements`）。

## The Process

### Step 1: 定范围与基线

确认 diff 基线（`base...head`、PR、或指定 commit），统计文件数与行数。采集：

- 完整 diff；
- 改动文件的关键上下文（调用方、相邻实现、测试）；
- spec / ticket / 验收标准（如果有）；
- 项目编码标准与 `CONSTRAINTS.md`。

超过 ~400 行时按目录或子系统分批，每批独立审计后汇总；不要假装一次看完了全部。

工具化（命令见 `references/skill-tools.md`）：`scripts/review-package.mjs` 把 commit + stat + 完整 diff 打成单文件供子代理读取，不把 diff 塞进主上下文；`scripts/gate-edit-check.mjs --base <ref>` 检查本分支是否新增了 skip/放宽阈值等"让门变绿"的改动，作为审计输入之一。

### Step 2: 同轮并行启动两个子代理

在**同一条消息**里启动，两个都 `run_in_background: true`（宿主支持时）：

- `agents/risk-reviewer.md` — 缺陷、破坏性变更、安全、回归、功能开关泄漏、并发/错误路径。
- `agents/health-reviewer.md` — 可维护性、结构、文件膨胀、重复、抽象泄漏、命名、可测试性。

两个子代理拿到**同一份** scoped diff 与上下文，各自返回带 `file:line` 的优先级发现。不要让一个子代理看到另一个的输出。

### Step 3: 汇总（允许合并，但按规则）

- **同根因合并**：同一处代码的不同表述合并为一条，保留最强表述。
- **重叠加权**：两个轴都指到同一问题的，提高优先级；在输出里标 `cross-axis`。
- **保留分歧**：一个轴说有问题、另一个轴明确说没问题的，单独列出，不强行裁决。
- **排序**：按「严重度 × 置信度」排，不按轴排。
- **证据驱动**：每条发现必须带**证据锚点**——可复现命令 + 观察结果，或 digest / 覆盖率 / 类型检查错误原文。只写「我认为这里有问题」不是审计发现；对抗性挑刺必须落到可观察证据上。每个判断都写成「命令 → 观察到的输出 → 推出什么」；没有观测结果的判断是意见，不是结论。
- **处置（disposition）**：每条发现标注 `fixed` / `skipped` / `no_change_needed` / `false_positive`。`fixed` 必须带 `recurrence_guard`：一个具体检查（测试/lint/类型/CI）或 `N/A: <为什么无法机械化>`；只修代码不加防复发检查的不能标 `fixed`，改标 `skipped` 并说明。汇总时统计误报率与 `summary.recurrence_guards`（present/explained_na/missing）；`false_positive` 不触发硬门。持续高误报的 reviewer 或规则应重新校准（`reviewer-calibration.mjs`）或降级为提示。
- **总结简短**：先说统一结论与最高信号发现，不逐条复述两个子代理的原文。
- **落成机器可校验的 JSON**：汇总后写成 findings JSON，过 `scripts/review-evidence-check.mjs`（每条都要有可复现证据锚点，`fixed` 必须带 `recurrence_guard`）与 `scripts/review-report.mjs --fail-on blocker`；命令见 `references/skill-tools.md`。

### Step 4: 人决策

输出审计报告到 `.tmp/craft/<effort>/reviews/audit.md`。人决定修复范围与是否合并；agent 不得自批自合并。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "跑过 sc-review 就不用审计了" | sc-review 查合规与需求对齐；审计查会不会坏、会不会烂，问题集不同 |
| "两个子代理合并成一张表就行" | 合并是按同根因合并，不是把风险轴和健康轴压平；压平会丢分歧 |
| "分支太大，先大概看一遍" | 大 diff 的审计深度会崩。按子系统分批，每批给独立结论 |
| "健康轴都是风格问题，不重要" | 文件膨胀、重复、抽象泄漏是下一轮缺陷的来源，属于质量风险 |

## Red Flags

- 两个子代理没有并行启动，或共享了上下文。
- 汇总时把两轴简单拼接，没有去重与重叠加权。
- 审计报告没有 `file:line` 或可观察后果。
- 用审计结论替代人工 QA 或合并批准。

## Verification

- [ ] diff 基线与范围明确，超过 ~400 行已分批
- [ ] 风险轴与健康轴在同轮并行启动，互不共享上下文
- [ ] 汇总做了同根因合并、重叠加权、分歧保留
- [ ] 每条发现带 `file:line`、触发条件、可观察后果、证据锚点与 disposition
- [ ] 报告写到 `.tmp/craft/<effort>/reviews/audit.md`
- [ ] 发现同时输出为 `review-report.mjs` 可校验的 JSON，并做同根因去重
- [ ] 人做最终合并决策

## See Also

- `sc-review` — 默认双轴 review；audit 是它的加重版
- `agents/risk-reviewer.md`、`agents/health-reviewer.md` — 两个审计子代理
- `references/engineering-checks.md` — 安全/稳定性/性能检查清单
- `references/quality-gates.md` — review-report、reviewer-calibration
- `references/agent-prompts.md` — be-empirical 的英文原文与中文注释（可选注入）。
