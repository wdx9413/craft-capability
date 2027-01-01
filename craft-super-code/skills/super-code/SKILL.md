---
name: super-code
description: Routes a software task to the right Super Code stage (classify, grill, model, requirements, planning, tdd, review, audit, loop, orchestrate, retro, learn) and picks only the next step. This is the pack's only router; stage skills use the sc- prefix to avoid name collisions. Use when the user invokes Super Code, asks how to start or which stage/order to use, or wants the lightweight-but-guarded development flow for a feature, refactor, bug fix, test, or release. Not for a request that already names a stage, nor for post-merge retro or lesson capture (use sc-retro / sc-learn). 中文：把研发任务路由到合适的 Super Code 阶段（评估风险、澄清、建模、写需求说明、规划交付项、TDD、审查、收尾）；当用户调用 Super Code、不知道怎么开始、问这套能力或流程怎么用、从哪开始用、该走哪一步、先做什么、按什么顺序、要不要写需求说明、还是直接改、该从哪一步开始，或想要整套轻量但有约束的研发流程时使用。当用户纠结某个阶段要不要做、能不能跳过、还是直接动手，或说按 Super Code 的流程跑一遍、用这套流程做这个重构时使用。
---

# super-code: 路由

## Overview

本 skill 是 Super Code 的唯一入口。它只做三件事：识别风险、选阶段、按本次模式核对方案和验收。它**不**替用户做决策，也**不**自动跑完整链。

每个阶段是一个独立 skill，可以单独调用。router 的价值在于让 agent 在"用户没说清要哪一步"时选对第一步，而不是把九个 skill 串成一条不可跳过的流水线。

## 零基础入口

不知道怎么用这套能力时，只需要记住一个入口：**`/super-code`**（斜杠命令）或直接说「Super Code 怎么开始」。

- **不带参数**：先问一个问题，不要背菜单。菜单只有五类：改个小东西 / 加或改功能 / 排查故障 / 复盘沉淀 / 不确定帮我判断。问完就停。
- **带参数**：直接进 Step 1，自动分析风险并按当前模式执行。
- **已经点名阶段**：不要经过入口，直接调那个 `sc-*` skill。

为什么是「一个命令 + 一个 skill」而不是两个入口：斜杠命令负责**被发现**（用户输入 `/` 能看到），skill 负责**被路由**（用户自然语言描述时匹配）。两者共用同一套 Step 1–4，不存在第二个 router。

## When to Use

用：

- 用户显式调用 `/super-code`。
- 用户问"这个需求该走哪一步""要不要写需求说明""该怎么拆"。
- 用户给了一个完整 feature / 重构 / 跨模块任务，但没说流程。
- 一个任务跨了多个阶段，需要先定顺序。

不用：

- 用户已经点名某个阶段（直接调那个 `sc-*` skill）。
- 不改变行为的小修（直接改，跑 lint 和 focused tests 即可）。
- 纯问答、查资料、解释代码。

## The Process

本流程的工程原则索引见 `references/principles.md`：可验证单元序列、载荷分流、不重做继承状态、结构优先、可证伪、设计形状先于实现。引用某条前先读它的正文，不要只喊口号。工具与命令的登记见 `references/skill-tools.md`。

### Step 1: 选择交互方式并自动判断风险

只需选择是否让助手自动完成。无需指定检查等级。

| 模式 | 如何使用 | 执行方式 |
|---|---|---|
| 自动完成（默认） | 直接提出开发任务 | 先按 `craft-clarify` 自查事实与歧义（无歧义继续，有实质决策缺口停下提问），在授权范围内执行、复测、独立评审并报告 |
| 手动确认 | “先给方案，等我确认” | 方案和验收时确认，已确认的决定不重复询问 |

两种模式共用验证和评审标准，按实际变更补充检查。合并和发布须有明确授权。

运行 classify 读取仓库、影响范围、调用方及风险信号，按 checks 执行。保留用户要求的额外评审和建模步骤。

### Step 2: 选阶段并说明理由

只选**下一步**，不要一次列出整条链。

| 用户的处境 | 下一步 |
| --- | --- |
| 想法模糊、需求有歧义 | `sc-grill` |
| 需求清楚，但要改实体/schema/生命周期 | `sc-model` |
| 模型已确认，要写清做什么 | `sc-requirements` |
| 技术方案已确定，需要制定实施计划 | `sc-plan` |
| 有交付项，要写代码 | `sc-tdd` |
| 代码写完，要审 | `sc-review` |
| 合并前要深度审计整条分支 | `sc-audit` |
| 要反复迭代直到完成 | `sc-loop` |
| 整份已确认计划无人值守执行 | `sc-autopilot` |
| 多个已确认的交付项 要并行分发（满足下面清单） | `sc-orchestrate` |
| 研发复盘或记录具体教训 | 按[经验移交](../../references/learning.md)处理一次，两个兼容入口不串调 |
| 范围不明 | 先核对仓库和调用方，仍有关键歧义时只问影响验收的问题 |

进入 `sc-orchestrate` 前只做建议，不自动启动；确认清单：交付项依赖图 无环、需求和验证入口已明确、每个 worker 有独立 `pathsAllowed` 与 acceptance、有统一 `integrationBranch`、`finalReviewOwner` 为 `human`、用户明确接受更高 token 成本与更慢反馈。缺任一项就按默认单 dispatcher 走。该清单在 `sc-orchestrate` 的 `plan.json eligibility` 中由脚本强制。

用户明确要求「先做模型盘点 / 世界模型」时，即使小任务也建议 `sc-model` 的模型盘点（按改动范围做短表或全量）；这是用户 override，不是默认门。

### Step 3: 规划实施并验收

遵循[阶段交付](../../references/lifecycle.md)。用户要求先审方案时，在完成独立评审和必要的确认前不进入实现。其余任务按风险触发评审。按可观察结果分组，自动检查依赖。在授权内执行并复验完整需求，默认展示需求说明、技术方案、实施计划与验收结果。

## 阶段地图

```text
sc-classify   识别变更风险（也可由本 router 内联完成）
sc-grill      澄清 + 术语增量
sc-model      聚合目录 / 逻辑 ER / 状态机 / 派生 ERD
sc-requirements       需求说明 + seam 建议
sc-plan    交付项及其依赖
sc-tdd        在确认的 seam 上红绿循环
sc-review     Standards 轴 + Spec 轴（可选 Model drift / Security 轴）
sc-audit      分支深度审计：风险轴 + 健康轴并行，汇总去重
sc-loop       有界自迭代循环（默认 10 轮，硬上限 50）
sc-orchestrate 按 交付项依赖图 编排 worker/verifier
sc-retro      复盘本轮结果，最多提出三条改进
sc-learn      核实具体教训，与复盘共用同一条 Context 移交路径
```

## Common Rationalizations

| 借口 | 事实 |
| --- | --- |
| "这个任务很明显，不用评估风险" | 评估风险只花一句话；判错的代价是多写或少写一整轮文档 |
| "顺手把整条链跑完吧" | 自动跑完整链就是 Superpowers 的重，本包的存在理由就是不做这件事 |
| "跳过 model 阶段，代码里能看出来" | 代码只显示"现在是什么"，不显示"应该是什么"；agent 会把现状当规范 |
| "用户没说清楚，我猜一个" | 猜错的成本由用户承担。问一个最关键的问题更便宜 |
| "这个阶段没用，直接跳过" | 可以跳过，但必须写原因。沉默跳过等于删掉流程 |

## Red Flags

- router 一次列出了五个以上阶段。
- 没有检查改动风险就直接开始写代码。
- 替用户回答了 grill 的问题，或替用户确认了 seam。
- 跳过了某个阶段却没写原因。
- 把 `sc-*` 阶段 skill 写成了另一个 router（阶段 skill 不应再路由到别的阶段）。

## Verification

- [ ] 已说明检查范围和理由
- [ ] 只指定了下一步，没有列出整条链
- [ ] 跳过的阶段都写了原因
- [ ] 需要人决策的 gate 没有被越过
- [ ] 没有与已安装的同名 skill 抢命令（所有阶段用 `sc-` 前缀）

## See Also

- `sc-grill`、`sc-model`、`sc-requirements`、`sc-plan`、`sc-tdd`、`sc-review`、`sc-retro`、`sc-learn`
- 设计文档：`docs/design/super-code-design.md` 第 5 章（流程）与第 10 章（封装）
