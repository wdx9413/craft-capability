---
name: super-code
description: Routes a software task to the right Super Code stage (classify, grill, model, spec, tickets, tdd, review, audit, loop, orchestrate, retro, learn) and picks only the next step. This is the pack's only router; stage skills use the sc- prefix to avoid name collisions. Use when the user invokes Super Code, asks how to start or which stage/order to use, or wants the lightweight-but-guarded development flow for a feature, refactor, bug fix, test, or release. Not for a request that already names a stage, nor for post-merge retro or lesson capture (use sc-retro / sc-learn). 中文：把研发任务路由到合适的 Super Code 阶段（判档、澄清、建模、写 spec、拆票、TDD、审查、收尾）；当用户调用 Super Code、不知道怎么开始、问这套能力或流程怎么用、从哪开始用、该走哪一步、先做什么、按什么顺序、要不要写 spec、还是直接改、该从哪一步开始，或想要整套轻量但有约束的研发流程时使用。当用户纠结某个阶段要不要做、能不能跳过、还是直接动手，或说按 Super Code 的流程跑一遍、用这套流程做这个重构时使用。
---

# super-code: 路由

## Overview

本 skill 是 Super Code 的唯一入口。它只做三件事：判定档位、选阶段、把控制权交回人。它**不**替用户做决策，也**不**自动跑完整链。

每个阶段是一个独立 skill，可以单独调用。router 的价值在于让 agent 在"用户没说清要哪一步"时选对第一步，而不是把九个 skill 串成一条不可跳过的流水线。

## 零基础入口

不知道怎么用这套能力时，只需要记住一个入口：**`/super-code`**（斜杠命令）或直接说「Super Code 怎么开始」。

- **不带参数**：先问一个问题，不要背菜单。菜单只有五类：改个小东西 / 加或改功能 / 排查故障 / 复盘沉淀 / 不确定帮我判断。问完就停。
- **带参数**：直接进 Step 1，判档 → 只选下一步 → 声明跳过 → 交回人。
- **已经点名阶段**：不要经过入口，直接调那个 `sc-*` skill。

为什么是「一个命令 + 一个 skill」而不是两个入口：斜杠命令负责**被发现**（用户输入 `/` 能看到），skill 负责**被路由**（用户自然语言描述时匹配）。两者共用同一套 Step 1–4，不存在第二个 router。

## When to Use

用：

- 用户显式调用 `/super-code`。
- 用户问"这个需求该走哪一步""要不要写 spec""该怎么拆"。
- 用户给了一个完整 feature / 重构 / 跨模块任务，但没说流程。
- 一个任务跨了多个阶段，需要先定顺序。

不用：

- 用户已经点名某个阶段（直接调那个 `sc-*` skill）。
- L0 级的小修（直接改，跑 lint 和 focused tests 即可）。
- 纯问答、查资料、解释代码。

## The Process

本流程的工程原则索引见 `references/principles.md`：可验证单元序列、载荷分流、不重做继承状态、结构优先、可证伪、设计形状先于实现。引用某条前先读它的正文，不要只喊口号。工具与命令的登记见 `references/skill-tools.md`。

### Step 1: 判定档位

先读仓库状态，不要问你能查到的东西。**确定性扫描与检查必须调用工具**（判档信号、开工必读、红线校验的完整命令与失败语义见 `references/skill-tools.md`），把工具输出作为事实源，不要肉眼重复扫一遍，也不要在本文件复制命令行。工具明确标注 `human_confirmation_required: true`——最终档位由人确认，工具只提供信号。

| Tier | 判据 | 走哪些阶段 |
| --- | --- | --- |
| `L0` | 单文件、错字、明确 bug、无行为变化 | 直接改 → lint + focused tests → 轻量 review |
| `L1` | 2–10 文件、一个模块、有行为变化 | `sc-grill` → `sc-model`（增量）→ `sc-spec` → `sc-tdd` → `sc-review` → `sc-retro` |
| `L2` | 跨模块/跨仓、架构、多角色 | 上列，`sc-model` 走全套，加 `sc-tickets` |
| `L3` | 超大、雾状、多会话、可并行 | 先 wayfinder 决策地图，再分阶段回到 L1/L2 |

判完把档位和理由用一行说出来，让用户可以纠正：`Tier: L1（改了 4 个文件，Ordering 模块内，有行为变化）`。

### Step 2: 选阶段并说明理由

只选**下一步**，不要一次列出整条链。

| 用户的处境 | 下一步 |
| --- | --- |
| 想法模糊、需求有歧义 | `sc-grill` |
| 需求清楚，但要改实体/schema/生命周期 | `sc-model` |
| 模型已确认，要写清做什么 | `sc-spec` |
| spec 已确认，要拆工作 | `sc-tickets` |
| 有 ticket，要写代码 | `sc-tdd` |
| 代码写完，要审 | `sc-review` |
| 合并前要深度审计整条分支 | `sc-audit` |
| 要反复迭代直到完成 | `sc-loop` |
| 整份已确认计划无人值守执行 | `sc-autopilot` |
| 多张已确认的 ticket 要并行分发（满足下面清单） | `sc-orchestrate` |
| 已合并，要沉淀 | `sc-retro` → `sc-learn` |
| 不确定档位 | 停在这里，问一个最关键的问题 |

进入 `sc-orchestrate` 前只做建议，不自动启动；确认清单：ticket graph 无环、spec/seam 已确认、每个 worker 有独立 `pathsAllowed` 与 acceptance、有统一 `integrationBranch`、`finalReviewOwner` 为 `human`、用户明确接受更高 token 成本与更慢反馈。缺任一项就按默认单 dispatcher 走。该清单在 `sc-orchestrate` 的 `plan.json eligibility` 中由脚本强制。

用户明确要求「先做模型盘点 / 世界模型」时，即使小任务也建议 `sc-model` 的模型盘点（按 tier 做短表或全量）；这是用户 override，不是默认门。

用户明确要求「EGM / Goldfish / 先审方案 / spec review / 评审设计文档」时，L2+ 或即使小任务也建议 `sc-spec` 的 Goldfish spec review（Step 4.5）或 `sc-review` 的 spec review 模式；没批准前不进入 `sc-tdd`，L0/L1 默认跳过。

### Step 3: 声明跳过

任何被跳过的阶段都要写原因，不能沉默跳过。写进 spec 的 `Skipped stages` 一节或 PR body：

```text
Skipped: sc-tickets（单 ticket，无需拆）, sc-model（无实体变更）
```

理由：沉默跳过会让下一次 agent 以为流程本来就没这一步。

### Step 4: 把控制权交回人

router 不替用户回答 grill 的问题、不替用户确认 seam、不替用户批准 ticket 拆分。每到一个 gate 就停下。

## 阶段地图

```text
sc-classify   判定 tier（也可由本 router 内联完成）
sc-grill      澄清 + 术语增量
sc-model      聚合目录 / 逻辑 ER / 状态机 / 派生 ERD
sc-spec       短 spec + seam 建议
sc-tickets    tracer tickets + blocking edges
sc-tdd        在确认的 seam 上红绿循环
sc-review     Standards 轴 + Spec 轴（可选 Model drift / Security 轴）
sc-audit      分支深度审计：风险轴 + 健康轴并行，汇总去重
sc-loop       有界自迭代循环（默认 10 轮，硬上限 50）
sc-orchestrate 按 ticket graph 编排 worker/verifier
sc-retro      提取 1–3 条学习候选
sc-learn      写 defect / learning record，按门槛晋升
```

## Common Rationalizations

| 借口 | 事实 |
| --- | --- |
| "这个任务很明显，不用判档位" | 判档位只花一句话；判错的代价是多写或少写一整轮文档 |
| "顺手把整条链跑完吧" | 自动跑完整链就是 Superpowers 的重，本包的存在理由就是不做这件事 |
| "跳过 model 阶段，代码里能看出来" | 代码只显示"现在是什么"，不显示"应该是什么"；agent 会把现状当规范 |
| "用户没说清楚，我猜一个" | 猜错的成本由用户承担。问一个最关键的问题更便宜 |
| "这个阶段没用，直接跳过" | 可以跳过，但必须写原因。沉默跳过等于删掉流程 |

## Red Flags

- router 一次列出了五个以上阶段。
- 没有说明档位就直接开始写代码。
- 替用户回答了 grill 的问题，或替用户确认了 seam。
- 跳过了某个阶段却没写原因。
- 把 `sc-*` 阶段 skill 写成了另一个 router（阶段 skill 不应再路由到别的阶段）。

## Verification

- [ ] 已声明 tier 和判定理由
- [ ] 只指定了下一步，没有列出整条链
- [ ] 跳过的阶段都写了原因
- [ ] 需要人决策的 gate 没有被越过
- [ ] 没有与已安装的同名 skill 抢命令（所有阶段用 `sc-` 前缀）

## See Also

- `sc-grill`、`sc-model`、`sc-spec`、`sc-tickets`、`sc-tdd`、`sc-review`、`sc-retro`、`sc-learn`
- 设计文档：`docs/design/super-code-design.md` 第 5 章（流程）与第 10 章（封装）
