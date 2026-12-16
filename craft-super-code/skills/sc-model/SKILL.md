---
name: sc-model
description: Maintains the domain and structural docs a codebase needs before and during implementation — glossary terms in CONTEXT.md, bounded-context canvas and map, aggregate and domain-event catalogs, logical ER model, generated physical ERD and data dictionary, state machines, C4 context/container, and ADRs. Use when a feature changes entities, schema, or lifecycle; when the user says "model this", "write the domain docs", "draw the ER diagram", or "we need a glossary" (CONTEXT.md); when an agent may invent entity or field names that already exist; or when a diff touches persisted state. Part of the Super Code pack; not for one-off scripts or L0 typo fixes. 中文：维护领域与结构文档——术语表、上下文地图、聚合目录、领域事件、逻辑 ER、生成的物理 ERD、数据字典、状态机、C4、ADR；当改动涉及实体、schema 或生命周期，或用户说“画 ER 图”“补个状态机”“写领域文档”时使用。
license: MIT
compatibility: Claude Code, Codex; docs/ and CONTEXT.md
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Write Edit Bash
---

# sc-model: 领域与结构文档

## Overview

AI 写代码的速度已经超过人逐行阅读的速度。如果结构不写下来，每个 session 的 agent 都会重新发明实体、字段和边界，然后在 review 里被人用"这不是我们的模型"打回。

本 skill 把四种不同的文档分开维护，并明确规定**哪些必须生成、哪些必须人确认**：

| 种类 | 回答 | 形态 |
|---|---|---|
| 词汇 | 这个词在这个上下文里是什么意思 | `CONTEXT.md` 术语表 |
| 模型 | 有哪些概念、关系、不变量、集成方式 | `docs/domain/aggregates.md`、`CONTEXT-MAP.md` |
| 结构 | 数据实际怎么存 | 逻辑 ER、物理 ERD、数据字典、状态机 |
| 契约 | 对外承诺什么 | OpenAPI、C4 |

**不要把它们合并。** 术语表里出现字段名或表名就是错误。

## When to Use

用：

- 需求涉及新实体、改字段、改生命周期、跨模块边界。
- 用户说"建个模型""写领域文档""画 ER 图""补个术语表"。
- agent 即将命名一个可能已存在的实体或字段。
- diff 触及 schema 或持久化状态，需要确认模型文档是否过期。
- L2+ 任务的 `model` 阶段。

不用：

- L0 单文件小修、文档错字。
- 纯重构且不改变任何外部可观察结构。
- 只是读 `CONTEXT.md` 查词——那是一行习惯，不是本 skill。

## The Process

### Step 1: 先检测，再问

不要问你能读到的东西。

| 要找什么 | 去哪里看 |
|---|---|
| schema 源 | `prisma/schema.prisma`、`*.sql`、ORM entity、`migrations/` |
| 现有术语 | `CONTEXT.md`、`GLOSSARY.md`、`docs/domain/` |
| 现有模型 | `docs/domain/aggregates.md`、`docs/architecture/` |
| 生成脚本 | `package.json` 的 `docs:generate`、`scripts/` |
| 规模 | 表/实体数量，决定是否需要分文件 |

用两行报告你找到了什么，然后只问剩下的。

### Step 2: 判断 tier 与产物集合

| Tier | 产物 |
|---|---|
| L0 | 无（除非改了术语） |
| L1 | 术语增量；逻辑 ER 增量（若改 schema）；派生物理 ERD；状态机（若有生命周期） |
| L2 | 上列 + 上下文画布 + 上下文地图 + 聚合目录 + 领域事件目录 + C4-1/2 |
| L3 | 上列 + 决策地图（交给 `super-code` 路由到 wayfinder 流程） |

**不要给 L1 任务加上下文地图。** 多写的文档不会被读，只会被维护。

### Step 2.5: 模型盘点（world model，条件触发）

实现前先给出一张可评审的模型盘点表：模型/上下文 → 概念 → 关系。它是 sc-spec 的输入，也是 Model drift 轴的对照。

| 模型/上下文 | 中文名 | 英文名/代码标识 | 包含概念 | 与其他模型的关系 | 关键不变量 | Owner |
|---|---|---|---|---|---|---|
| <模型或上下文> | <中文名> | <英文名或代码标识> | <概念列表> | <关系方向/基数> | <不变量> | <@handle> |

- Tier 规则：L0 跳过，写 `N/A: <理由>`；L1 只列被改动的模型（短表）；L2+ 全量盘点。
- 落盘位置：L2+ 全量盘点写进 `CONTEXT-MAP.md` 的新小节 `## 模型盘点`；单上下文项目（无 `CONTEXT-MAP.md`）写进 `docs/domain/aggregates.md` 的顶部小节 `## 模型盘点`。不新增文件。
- 用户明确要求（"做模型盘点"/"世界模型"/"先把模型讲清楚"）时，即使 L0/L1 也做全量或短表；用户没要求就按 tier。
- 数据来源：`CONTEXT.md` 术语、`aggregates.md`、`CONTEXT-MAP.md`、逻辑 ER、代码/schema 交叉取证；不编造。

### Step 3: 按类型处理

**派生型（物理 ERD、OpenAPI 渲染文档与客户端）——禁止手写。**

```bash
# 生成
pnpm run docs:generate
# 校验（CI 里跑这个）
pnpm run docs:generate --check
```

如果项目没有生成脚本，用 Super Code 自带的 `scripts/generate-docs.mjs`（零依赖，支持 SQL DDL）：

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/generate-docs.mjs" --root .
node "${CLAUDE_PLUGIN_ROOT}/scripts/generate-docs.mjs" --root . --check
```

输出 `docs/data/physical-er.md` 与 `docs/data/data-dictionary.md` 的结构区块，文件头写 `Generated from: <source> at <ref>. Do not edit.`。生成确定性：同样的 schema 字节 + 同样的生成器版本 + 同样的 `--ref` 永远产出同样的字节。`--ref` 默认是稳定标签 `schema`；**不要传 commit SHA**，否则每次提交后 `--check` 都会红。要记“哪个 commit 生成”就写 CI 日志，不要写进一个以字节稳定为契约的文件。Prisma / JSON Schema / GraphQL 目前会被明确拒绝（exit 2），不会产出空文档。

没有 schema 源（比如纯内存模型）时，不生成物理 ERD——**也不要手画**。改在逻辑 ER 里说明"无持久化层"。

**综合型（逻辑 ER、数据字典、聚合目录、上下文地图、C4-1/2、状态机）——AI 起草，人确认语义。**

- 从 grill 的澄清记录、现有代码、schema 三处交叉取证。
- 每个聚合必须列出**不变量**，且每条不变量写明执行点：唯一约束、条件更新、事务边界还是应用层校验。写不出不变量的聚合是数据容器，合并掉；写不出执行点的不变量是愿望。
- 聚合是**一致性边界**，不是分组：逐条标注哪条不变量需要同一事务强制。跨聚合一致性默认最终一致，除非写出必须同事务的理由。聚合保持小，跨聚合只引用标识。
- 逻辑 ER 的每一端必须写可选性（min/max）和对应业务规则，不能只写"一对多"。
- 数据字典的"说明"列优先取 schema comment；没有就留空，不编造。
- 状态机必须列终态和非法迁移。
- **命名审查（人确认）。** 一个概念一个名字：中文名、英文名、代码标识三者能互相对应；同义词/旧名标 deprecated alias 而不是并存；新名字先在代码与 `CONTEXT.md` 搜过再起；与术语表冲突时以术语表为准，改代码要过 spec。
- 写完后逐条问人："这条不变量对吗？"——确认的是语义，不是图好不好看。

**决策型（术语、ADR）——AI 只提议，人拍板。**

- 术语一旦确定立刻写入，不批量。
- ADR 只在同时满足三条时写：难逆、无背景会困惑、真权衡。

### Step 4: 写头部三行

除派生型外，每个产物开头写：

```markdown
Status: current | stale | superseded
Last verified: YYYY-MM-DD
Owner: @handle
```

`Owner` 必须是人。写团队等于没有 owner。

### Step 5: 交叉校验

- 每个新增实体都能在 `docs/domain/aggregates.md` 找到，并写明了身份规则（什么标识它、在什么范围内唯一）。
- 每个持久化字段都能在数据字典找到，并标注了 PII 级别（`none` / `personal` / `payment` / `credential` / `location`）。
- 每个状态枚举值都能在状态机找到。
- 术语表里没有实现细节。
- `docs:generate --check` 通过。
- 有 SQL/DDL 变更时，`node scripts/ddl-check.mjs --staged --root .`（或 `--files <sql>`）通过；规则见 `references/skill-tools.md`「DDL / 数据库规范」。pre-commit hook 会硬拦截不合规的暂存 SQL。

### Step 6: 交给 review

在 spec 或 PR body 里写一行：

```text
Model: 新增 Payment 聚合（3 条不变量），Order 状态机加 Refunded 终态，ER 已重新生成。
```

让 review 知道模型变了什么，而不是让它从 diff 里猜。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "这次改动很小，不用写模型" | 小改动变大的方式，就是没人写过它要做什么 |
| "模型我心里清楚" | agent 不清楚，而且它写掉了大部分代码 |
| "ER 图手画一下就行" | 第一次迁移后它就过期了，而过期的图会被当成事实 |
| "先写代码，文档最后补" | 最后补的文档描述的是代码现在什么样，不是模型应该什么样 |
| "术语表顺手把字段也写进去" | 词汇和模型混在一起，两者都读不动，agent 每次加载都多付 token |
| "没有 schema 源，先手写" | 那就先建 schema 源。手写的 ER 是债务，不是资产 |
| "不变量写不出来，先空着" | 写不出不变量的聚合不是聚合，是 DTO |

## Red Flags

- 一个 L2 任务改了 3 个以上模块，没有任何模型产物。
- `docs/data/physical-er.md` 与 schema 不一致——有人在手改派生件。
- 逻辑 ER 只写"一对多"，没写可选性。
- 聚合没有列出不变量。
- 状态机没有终态。
- 术语表里出现字段名、表名、API 路径。
- 产物没有 `Owner`，或 `Last verified` 超过 90 天。
- 为了通过 `--check` 而修改生成脚本的输出，而不是修改 schema。
- 模型盘点表缺失但改动命中实体/schema/生命周期，且用户没有明确跳过。

## Verification

- [ ] 每个新增/改动的实体在 `docs/domain/aggregates.md` 有定义，且聚合有不变量
- [ ] 逻辑 ER 的关系两端都写了可选性与业务规则
- [ ] `pnpm run docs:generate --check` 通过
- [ ] 数据字典覆盖所有持久化字段，枚举列出全部取值
- [ ] 状态机覆盖所有状态枚举值，含终态与非法迁移
- [ ] 新增术语已进术语表，且不含实现细节
- [ ] 每个产物有 `Status` / `Last verified` / `Owner`
- [ ] 模型盘点表存在（或写了 N/A 理由），每行有 Owner，关系方向/基数与逻辑 ER 一致
- [ ] 命名审查已过：一个概念一个名字，无未声明的同义词/旧名，中英文/代码名对应
- [ ] 语义已由人确认（记录在 spec 的 `Skipped stages` 或 PR body 的 `Model:` 行）

## See Also

- `super-code` — 路由与 tier 判定
- `sc-grill` — 澄清阶段，产出的决策是本 skill 的输入
- `sc-spec` — spec 的 `Model` 一节引用本 skill 的产物
- `references/artifact-templates.md` — 全部模板
- `references/engineering-checks.md` — 新建持久化字段时的 PII 分级与数据治理检查。
