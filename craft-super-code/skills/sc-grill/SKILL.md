---
name: sc-grill
description: Walks the design frontier one question at a time: grills ambiguous requirements into resolved terminology, cross-references code, and emits terminology increments for CONTEXT.md plus domain docs (aggregates, states, logical ER, data dictionary). Use when requirements are fuzzy, terms collide, or an agent might invent entity/field names; boundary: never answers for the user, never writes implementation details into the glossary, ADR only for hard-to-reverse surprising trade-offs. 中文：一次一个问题地澄清模糊需求，对齐术语并写入 CONTEXT.md 和领域文档；当需求模糊、术语冲突、或 agent 可能乱造实体/字段名时使用。
license: MIT
compatibility: Claude Code, Codex; writes CONTEXT.md and domain docs
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Edit Write
---

# sc-grill: 拷问澄清与领域建模

## Overview

sc-grill 是 Super Code 的澄清阶段。它由 super-code 路由在 `classify` 之后调用，面向需求模糊、术语冲突、或 agent 可能凭空发明实体/字段名的场景。核心是“拷问循环”（grilling loop）：一次只问一个问题，沿设计前沿走，给出推荐答案但**绝不替用户回答**，同时与代码交叉取证，把已解析的术语增量地写入 `CONTEXT.md` 术语表。

本 skill 把“烤”与“写文档”合并在一起：Matt Pocock 的 grill-with-docs = grilling + domain-modeling。澄清的每一轮都可能产出或修正以下制品：

- `CONTEXT.md` 术语增量（仅词汇，不含实现细节）
- `docs/domain/aggregates.md`（聚合目录）
- `docs/domain/states/<entity>.md`（状态机）
- `docs/data/logical-er.md`（逻辑 ER）
- `docs/data/data-dictionary.md`（数据字典）

ADR 只在“难逆 + 令人惊讶 + 真正有权衡”三条同时满足时才写，并放在 `docs/adr/`。

## When to Use

用：

- 用户给出的想法模糊、需求存在歧义，需要先把概念厘清再建模。
- 多个术语指向同一概念，或同一术语在不同语境下含义不同。
- agent 即将命名一个可能已存在的实体或字段，需要先在代码和 `CONTEXT.md` 里确认。
- 需要决定某个困难、难以回退的设计选择是否值得写 ADR。

不用（边界）：

- 需求已经清晰、实体和生命周期已确认 → 直接调 `sc-model`。
- 模型已确认、要写清做什么 → 调 `sc-requirements`。
- 文案单文件小修、纯文案错字 → 直接改，不走 grill。
- 替用户做决定、替用户回答 grill 里的问题 → 严禁。

## The Process

### Step 1: 先读，再问

不要问你能读到的东西。先检索：

| 要找什么 | 去哪里看 |
|---|---|
| 现有术语 | `CONTEXT.md`（根，或 `CONTEXT-MAP.md` 指向的各语境文件） |
| 现有模型 | `docs/domain/aggregates.md`、`docs/domain/states/`、`docs/data/logical-er.md`、`docs/data/data-dictionary.md` |
| 现有代码与 schema | 仓库源码、ORM 实体、migration、schema 文件 |
| 现有 ADR | `docs/adr/` |

用两行报告找到了什么，然后只问还没答复的部分。

**开工复述门**：把你对用户目标与待解决问题的理解用自己的话复述一遍；用户确认或纠正前，不开始写术语、模型或任何代码。复述只覆盖已获取的信息，不用它代替一次 grill 提问。

### Step 1.5: 陌生领域先学行话（条件触发）

当你不靠猜测无法解释用户使用的领域词时，视为陌生领域（例如同一词在行业内外含义不同）。单纯在当前代码/文档里找不到术语，但你能无歧义解释它，不构成陌生领域。此时先收集行话，再进入拷问循环：

1. 从用户、现有 `CONTEXT.md`、领域文档/标准、代码与 schema 中收集候选术语、定义、来源和反例。
2. 把候选定义连同来源作为**一个确认请求**交给用户（例如「这组定义有需要纠正的吗？」），不拆成逐词问题；用户要求展开某个词时再单独深入。不要编造术语，也不要把未确认的行业词直接当实体名。
3. 确认后以增量写入 `CONTEXT.md` 术语表，仍只记词汇、不记字段名/表名/API 路径。

术语确认按**一个确认请求**计数：一条消息只做这一件事，不叠加设计问题，也不拆成逐词提问。陌生领域不先对齐行话就开始建模，等于用猜测命名。非陌生领域跳过本步，不增加额外提问。

### Step 2: 拷问循环（一次一个问题）

1. 从模糊点中挑出**一个**最关键的问题，向用户提出。
2. 给出**推荐答案**及其理由，但标注“仅供参考，由你拍板”。
3. 用户回答后，把结论（术语、边界、不变量）以增量形式写入 `CONTEXT.md` 术语表，仅记录词汇含义，**不写字段名、表名、API 路径**。
4. 与代码交叉取证：搜索同名实体/字段是否已存在，有则复用其命名，无则确认新命名后再写入。
5. 若某术语解析后触及实体、关系、生命周期，同步增量更新 `docs/domain/aggregates.md`、`docs/domain/states/<entity>.md`、`docs/data/logical-er.md`、`docs/data/data-dictionary.md`。
6. 回到第 1 步，直到设计前沿上的模糊点全部消除或被用户明确搁置。

### Step 2.5: 用场景和反例验证模型

术语成组解析后，不要直接进入 spec。先走查一个真实场景：

1. **正常场景**：谁做了什么，产生了什么业务事实，哪些条件必须始终成立。按时间顺序说，不要按数据结构说。
2. **反例**：挑一个按两种合理解释会得到不同结果的例子，请用户确认预期。例如「退款是否取消已发货的订单」——两种解释都说得通，答案决定聚合边界。
3. **时间语义**：涉及迟到、撤销、补录时，区分业务发生时间（现实世界何时发生）和系统记录时间（系统何时得知）。两者不同就必须是两个字段。
4. **流程型需求用时间线法（event storming lite）**：请用户只列过去式的业务事实（OrderPlaced / PaymentConfirmed / OrderCancelled），再补谁触发、什么条件下触发。事实列表比字段列表更容易暴露缺失的状态。

场景走不通、反例答不上来，说明模型还没解析完，不要进入下一阶段。

### Step 3: ADR 只在三条同时成立时写

- 难以逆转；
- 缺乏背景会让后来者困惑；
- 存在真正的权衡（不是显而易见的正确选择）。

满足时写 `docs/adr/<NN>-<slug>.md`，记录决策、替代方案、权衡、后果。否则不写。

### Step 4: 把控制权交回用户

每到一个门槛（gate）就停下，不替用户回答 grill 的问题，不替用户确认 seam，不自动进入下一阶段。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "需求很明显，不用拷问" | 模糊点不问出来，agent 会把猜测写成代码，返工成本更高 |
| "我心里清楚这个模型" | agent 不清楚，而且它会写掉大部分代码 |
| "先写代码，文档最后补" | 最后补的文档描述的是代码现在什么样，不是模型应该什么样 |
| "术语表顺手把字段也写进去" | 词汇和模型混在一起，两者都读不动，agent 每次加载都多付 token |
| "替用户答一题更快" | 猜错的成本由用户承担，问一个最关键的问题更便宜 |
| "复述目标浪费时间，直接开问" | 目标理解错了，后面每个术语和模型都跟着错；复述只做一次，不是二次访谈 |
| "术语不重要，先写代码" | 行话没对齐，实体/字段名会全部返工；先学词再建模更便宜 |
| "每个困难选择都写 ADR" | 绝大多数选择不是难逆/有权衡的，滥用 ADR 只会让目录失效 |

## Red Flags

- 替用户回答了 grill 里的问题，或替用户确认了 seam。
- 一次给出了五个以上问题，或把整条链一次列完。
- 术语表里出现字段名、表名、API 路径、实现细节。
- 涉及实体/生命周期却没有同步更新 `docs/domain/aggregates.md`、`docs/data/logical-er.md`。
- 不满足“难逆 + 惊人 + 真权衡”却写了 ADR。
- 陌生领域直接开始建模，术语靠猜或自创。
- 设计前沿上还有未消除的模糊点，却自动进入 `sc-model`。

## Verification

- [ ] 每轮只问一个问题，且给出了推荐答案（标注由用户拍板）
- [ ] 开工前已复述目标与问题，且经用户确认或纠正
- [ ] 陌生领域已先收集并确认行话（含来源），再写入 `CONTEXT.md`
- [ ] 已解析的术语以增量写入 `CONTEXT.md`，且不含实现细节
- [ ] 新命名的实体/字段已在代码里搜索确认无冲突后才使用
- [ ] 触及实体/关系/生命周期的术语，已同步增量更新 `docs/domain/aggregates.md`、`docs/domain/states/<entity>.md`、`docs/data/logical-er.md`、`docs/data/data-dictionary.md`
- [ ] 已用一个真实场景走查模型，并用一个反例确认了预期
- [ ] 涉及迟到/撤销/补录时，业务发生时间与系统记录时间已区分
- [ ] ADR 仅在三条条件同时成立时写，并放在 `docs/adr/`
- [ ] 每个门槛处都停下，把控制权交回用户
- [ ] 未消除的模糊点被明确搁置，不沉默跳过

## See Also

- `super-code` — 路由与风险识别，在 classify 之后调用本 skill
- `sc-model` — 领域与结构文档，消费本 skill 的术语增量
- `sc-requirements` — 需求说明 + seam 建议，在模型确认后调用
- 使用方项目的 `docs/agents/domain.md`（如存在）— 仓库域文档使用约定；不是本包自带文件
- 使用方项目的 `docs/agents/issue-tracker.md`（如存在）— 本地问题追踪，grill 的决策可落为 ticket
- `references/agent-prompts.md` — 开工复述 / 学行话的英文原文或改写 + 中文注释（可选注入）。
