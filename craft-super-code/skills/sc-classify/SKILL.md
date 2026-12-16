---
name: sc-classify
description: Classifies an incoming task into tier L0/L1/L2/L3 and decides the next Super Code stage. Use when: the user gives a feature, refactor, bug fix, or release task without naming a stage; the user asks which step to take; the router must pick the first skill without running the whole chain; the user describes a problem without naming any domain or subsystem; or repo state such as CONTEXT.md, docs/adr/, tests, or CI must be read before deciding. Not for pure questions, lookups, or tasks already assigned to a specific sc-* skill. 中文：判定任务档位 L0/L1/L2/L3 并决定下一个阶段；当用户给出功能、重构、修 bug、发布任务但没说走哪步，或问“该从哪开始”“要不要写 spec”时使用。
license: MIT
compatibility: Claude Code, Codex; read-only repo inspection
metadata:
  super-code-version: "0.3.0"
  super-code-role: entry-point
allowed-tools: Read Grep Glob Bash
---

# sc-classify: 档位判定与下一阶段

## Overview

本 skill 是 Super Code 的入口分流技能。它只做三件事：判定档位（L0/L1/L2/L3）、决定下一步阶段、写下判定理由。它**不**替用户做决策，也不自动跑完整链。每个阶段是一个独立 skill，可以单独调用；本 skill 只负责在“用户没说清要哪一步”时选对第一步，而不是把九个 skill 串成一条不可跳过的流水线。

判定依据两方面：用户请求的内容，以及仓库现有状态（是否存在 CONTEXT.md、docs/adr/、测试命令、CI 配置）。判完后把档位和理由用一句话说出来，供用户纠正：`Tier: L1（改了 4 个文件，Ordering 模块内，有行为变化）`。

## When to Use

用：

- 用户给了一个完整的 feature / 重构 / bug 修复 / 发布任务，但没说走哪一步。
- 用户问“这个需求该走哪一步”“要不要写 spec”“该怎么拆”。
- router 需要在多个 sc-* skill 里选一个作为第一步，且不应一次列出整条链。
- 需要先读仓库状态（CONTEXT.md、docs/adr/、tests、CI）再决定。

不用：

- 用户已经点名某个阶段（直接调那个 sc-* skill）。
- L0 级的小修（直接改，跑 lint 和 focused tests 即可）。
- 纯问答、查资料、解释代码。

## The Process

### Step 1: 读仓库状态，不要问能查到的东西

**先跑工具，不要肉眼扫描**：调用 `classify.mjs`（完整命令与参数见 `references/skill-tools.md`，不在本文件复制）。它一次性给出 `artifacts` / `ci` / `tests` / `protectedHits` / `riskHits` / `tierFloor` / `reasonCodes` 与粗粒度 `nextStageSuggestion`，这些是本步的事实源；工具不替人拍板（`human_confirmation_required: true`）。

下表只是人工核对用的说明，不再逐项目手扫：

| 要找什么 | 去哪里看 | 用途 |
|---|---|---|
| 术语表 | `CONTEXT.md` | 判断是否已有领域词汇沉淀 |
| ADR | `docs/adr/` | 判断架构决策是否已留痕 |
| 聚合目录 | `docs/domain/aggregates.md` | 判断模型是否已建立 |
| 逻辑 ER | `docs/data/logical-er.md` | 判断数据模型是否已提交 |
| 物理 ERD | `docs/data/physical-er.md` | 判断持久化结构是否已生成 |
| 数据字典 | `docs/data/data-dictionary.md` | 判断字段语义是否已定义 |
| 状态机 | `docs/domain/states/<entity>.md` | 判断生命周期是否已建模 |
| 领域事件 | `docs/domain/events.md` | 判断事件契约是否已定义 |
| 上下文地图 | `CONTEXT-MAP.md` | 判断多上下文关系是否已梳理 |
| C4 架构图 | `docs/architecture/c4-*.md` | 判断容器/组件视图是否存在 |
| spec | `.scratch/<effort>/spec.md` | 判断是否已有短 spec |
| 问题/issue | `.scratch/<effort>/issues/` | 判断是否已记录缺陷或待办 |
| 学习记录 | `.scratch/super-code-learnings/` | 判断是否已有 retro 产出 |

只记录你能读到的东西，然后只问剩下的。

### Step 2: 判定档位

| Tier | 判据 | 产物集合 | 典型场景 |
|---|---|---|---|
| L0 | 单文件、错字、明确 bug、无行为变化 | 无模型产物 | 改错字、修一个空指针、调常量 |
| L1 | 2–10 文件、一个模块、有行为变化 | 术语增量 + 逻辑 ER 增量 + 物理 ERD 生成 + 状态机 | 改一个模块里的字段和生命周期 |
| L2 | 跨模块/跨仓、架构、多角色 | L1 产物 + 上下文画布 + 上下文地图 + 聚合目录 + 领域事件目录 + C4-1/2 | 新增跨模块的订单-计费流程 |
| L3 | 超大、雾状、多会话、可并行 | 先 wayfinder 决策地图，再分阶段回到 L1/L2 | 重构整个领域、多团队并行 |

**风险覆盖（硬性最低档位）：** 只要触及以下任一，无论文件多少，最低档位为 L1：

- `schema/**`、数据库迁移文件
- 认证/鉴权（auth / permissions）
- 外部 API 契约
- `infra/**`
- 不可信输入（untrusted input）或 PII
- 状态机、并发控制、分布式一致性、租约/锁协议

例如：只改 1 个文件，但该文件是迁移脚本，直接判 L1，不得降为 L0。

**单向门（不可逆动作）同样抬档：** 改动新增发送邮件/消息、删除数据、付款、发布、不可逆迁移等外部动作时，最低 L1，并在判定理由里标出「one-way door」，要求人工确认或硬拦截。可逆的双向门（能撤回的改动、原型试错）交给测试/CI 自动处理，不抬档。

**Ultracode 式编排资格（只建议，不自动启动）：** 当任务满足全部条件——ticket graph 已确认且无环、spec/seam 已确认、任务可拆成独立 `pathsAllowed`、已有或能建立统一 `integrationBranch`、`finalReviewOwner` 为 `human`、用户明确接受更高 token 成本与更慢反馈——判定理由里加一句「可考虑 `sc-orchestrate`」，并仍由人确认。任何条件缺失就走默认单 dispatcher，不把重型编排当默认路线。

**Goldfish spec review（用户强制 / L2+ 建议）：** 用户说「EGM / Goldfish / 先审方案 / spec review / 评审设计文档」时，下一步建议 `sc-spec` 的 Goldfish spec review（Step 4.5）或 `sc-review` 的 spec review 模式；L2+ 未明确要求时也建议考虑。默认 L0/L1 跳过，审批前不进入 `sc-tdd`。

**模型盘点 override（用户强制）：** 用户说「做模型盘点 / 世界模型 / 先把模型讲清楚」时，即使任务判为 L0/L1，下一步也建议 `sc-model` 并注明用户要求了盘点；默认仍按 tier，不把盘点当硬门。

**形式化验证提示（新增维度）：** 当改动触及状态机、并发控制、租约/锁或分布式一致性时，判定理由里要写明哪些不变量适合用确定性检查或模型检查表达（例如「终态不可重开」「反馈边预算不超过上限」「取消之后不再推进」）。若项目已有 TLA+/Kani/Verus/类型状态机设施，优先复用；没有则不强行引入新工具，改为用可执行断言把这些不变量固化到测试里。形式化验证只覆盖已写明的 spec，不能替代对 spec 本身是否符合现实的人工判断。

### Step 3: 选阶段并说明理由

只选**下一步**，不要一次列出整条链：

| 用户的处境 | 下一步 |
|---|---|
| 想法模糊、需求有歧义 | sc-grill |
| 需求清楚，但要改实体/schema/生命周期 | sc-model |
| 模型已确认，要写清做什么 | sc-spec |
| 有 ticket，要写代码 | sc-tdd |
| 代码写完，要审 | sc-review |
| 合并前要深度审计整条分支 | sc-audit |
| 要反复迭代直到完成 | sc-loop |
| 多张已确认的 ticket 要并行分发 | sc-orchestrate |
| 已合并，要沉淀 | sc-retro → sc-learn |
| 不确定档位 | 停在这里，问一个最关键的问题 |

### Step 4: 声明跳过（不可沉默）

任何被跳过的阶段都要写原因，写进 spec 的 `Skipped stages` 一节或 PR body：

```text
Skipped: sc-tickets（单 ticket，无需拆）, sc-model（无实体变更）
```

**不得不写原因地跳过。** 沉默跳过会让下一次 agent 以为流程本来就没这一步。

### Step 5: 把控制权交回人

本 skill 不替用户回答 grill 的问题、不替用户确认 seam、不替用户批准 ticket 拆分。每到一个 gate 就停下，等人确认。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| “这个任务很明显，不用判档位” | 判档位只花一句话；判错的代价是多写或少写一整轮文档 |
| “顺手把整条链跑完吧” | 自动跑完整链就是重型流程；本包的存在理由就是不做这件事 |
| “跳过 model 阶段，代码里能看出来” | 代码只显示“现在是什么”，不显示“应该是什么”；agent 会把现状当规范 |
| “只改一个文件，判 L0 就行” | 只要触碰 schema/迁移/auth/权限/外部契约/infra/PII，最低就是 L1，与文件数无关 |
| “用户没说清楚，我猜一个” | 猜错的成本由用户承担。问一个最关键的问题更便宜 |
| “这个阶段没用，直接跳过” | 可以跳过，但必须写原因。沉默跳过等于删掉流程 |

## Red Flags

- 没有说明档位就直接开始写代码。
- 一次列出了五个以上阶段（应只选下一步）。
- 触碰 `schema/**`、迁移、auth、权限、外部 API 契约、`infra/**`、不可信输入或 PII，却被判为 L0。
- 新增不可逆动作（发送/删除/付款/发布）却没有标出 one-way door，也没有要求人工确认。
- 替用户回答了 grill 的问题，或替用户确认了 seam。
- 跳过了某个阶段却没写原因。
- 把阶段 skill 写成了另一个 router（阶段 skill 不应再路由到别的阶段）。

## Verification

- [ ] 已声明 tier 和判定理由（一句，可被用户纠正）
- [ ] 已读取 CONTEXT.md、docs/adr/、tests、CI 等仓库状态，未向用户问已有答案
- [ ] 只指定了下一步，没有列出整条链
- [ ] 触碰受保护路径（schema/迁移/auth/权限/外部契约/infra/PII/不可信输入）时，档位不低于 L1
- [ ] 不可逆动作（发送/删除/付款/发布）已标为 one-way door，档位不低于 L1
- [ ] 跳过的阶段都写了原因并记录在 `Skipped stages`
- [ ] 需要人决策的 gate 没有被越过
- [ ] 编排资格只在全部条件满足时建议，未自动启动 `sc-orchestrate`
- [ ] 未与已安装的同名 skill 抢命令（所有阶段用 `sc-` 前缀）

## See Also

- `super-code` — 唯一 router，本 skill 可由其内联完成 tier 判定
- `sc-grill` — 澄清阶段，产出的决策是下一步的输入
- `sc-model` — L1/L2 的模型产出（术语、逻辑 ER、物理 ERD、状态机）
- `sc-spec`、`sc-tickets`、`sc-tdd`、`sc-review`、`sc-retro`、`sc-learn` — 后续阶段
- `references/artifact-templates.md` — 全部文档产物模板
- 设计文档：`docs/design/super-code-design.md` 第 5 章（流程）与第 10 章（封装）
