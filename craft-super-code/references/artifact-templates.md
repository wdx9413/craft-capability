# 文档产物模板

配套 [`super-code-design.md`](../docs/design/super-code-design.md) 第 7 章。本文件是模板库，不进入 agent 常驻上下文；`sc-model` skill 在需要时按需读取对应小节。

所有产物头部统一三行：

```markdown
Status: current | stale | superseded
Last verified: YYYY-MM-DD
Owner: @handle（人，不是团队）
```

派生型产物（ER、数据字典、OpenAPI）不写这三行，改由生成脚本在文件头写入 `Generated from: <source> at <ref>`（`<ref>` 用稳定标签，如 `schema`；不要用 commit SHA）。手改会被 `--check` 覆盖。

## 目录（按需读取，不通读）

- §1 术语表 `CONTEXT.md`
- §2 上下文地图 `CONTEXT-MAP.md`
- §2a 上下文画布 `<context>/CONTEXT.md`（仅跨模块变更）
- §3 聚合目录 `docs/domain/aggregates.md`
- §3b 领域事件目录 `docs/domain/events.md`
- §4 逻辑 ER `docs/data/logical-er.md`
- §4b 物理 ERD `docs/data/physical-er.md`（派生）
- §4c 迁移计划 `docs/data/migrations/NN-<slug>.md`
- §5 数据字典 `docs/data/data-dictionary.md`（混合）
- §6 状态机 `docs/domain/states/<entity>.md`
- §7 C4 `docs/architecture/c4-*.md`
- §8 ADR `docs/adr/NNNN-*.md`
- §9 Spec `.tmp/craft/<effort>/spec.md`
- §10 Ticket `.tmp/craft/<effort>/issues/NN-<slug>.md`
- §11 Defect 与 learning record
- §12 CONSTRAINTS.md

---

## 1. 术语表 `CONTEXT.md`

一个术语一条。只放含义，不放实现。

`check-artifacts.mjs` 把术语表当作 decision 类产物，要求文件头三行；缺了会报 error，不是 warning。

```markdown
# 术语表

Status: current
Last verified: 2026-12-07
Owner: @domain-owner

## Order
一次购买意图的完整记录。一个 Order 可以包含多个 OrderLine。
不是 Cart：Cart 是可放弃的暂存，Order 一旦提交即进入履约。
See also: OrderLine, Fulfillment

## OrderLine
Order 中的一行商品。数量与单价在提交时冻结。
```

规则：

- 每个术语 1–3 句。
- 有歧义时写 "不是 X"。
- 不写字段、不写表名、不写 API。
- 术语消失时保留条目并标 `Deprecated:`，不要删除（agent 需要知道旧词指向哪里）。

---

## 2. 上下文地图 `CONTEXT-MAP.md`

````markdown
Status: current
Last verified: 2026-12-06
Owner: @arch-owner

# 上下文地图

| Context | 负责什么 | 不负责什么 | 代码位置 |
|---|---|---|---|
| Ordering | 下单、改单、取消 | 支付、发货 | `src/ordering/` |
| Billing | 计费、发票、退款 | 履约状态 | `src/billing/` |
| Fulfillment | 拣货、发货、物流 | 价格 | `src/fulfillment/` |

## 关系

```mermaid
flowchart LR
  Ordering -->|"OrderPlaced (event)"| Billing
  Ordering -->|"OrderPlaced (event)"| Fulfillment
  Billing -->|"ACL: InvoiceDTO"| Ordering
```

| 上游 | 下游 | 模式 | 说明 |
|---|---|---|---|
| Ordering | Billing | Published Language | 领域事件，契约见 `events/order-placed.md` |
| Billing | Ordering | Anti-Corruption Layer | 不把发票模型泄漏进 Ordering |

## 共享内核

无。若有，必须列出共享的具体类型和它的 owner。

## 模型盘点

| 模型/上下文 | 中文名 | 英文名/代码标识 | 包含概念 | 与其他模型的关系 | 关键不变量 | Owner |
|---|---|---|---|---|---|---|
| Ordering | 订单 | Order / `ordering` | Order, OrderLine | 发布 OrderPlaced 给 Billing | 订单总额 = 行小计之和（事务内） | @order-owner |
````

规则：

- 只有一个上下文时**不写本文件**。单上下文是常态。
- 每对关系必须标模式：Shared Kernel / Partnership / Customer-Supplier / Conformist / ACL / Published Language / Separate Ways。
- 选择依据：团队能否一起改（Partnership）、上游是否愿意照顾下游（Customer-Supplier）、下游能否接受上游模型（Conformist）、是否需要隔离上游模型（ACL）、是否只通过事件/契约通信（Published Language）、是否干脆不集成（Separate Ways）。
- 没有模式标注的关系视为未定义。
- `## 模型盘点` 小节由 `sc-model` Step 2.5 维护：跨模块变更全量，局部变更只列被改动模型；每个模型/上下文一行，Owner 必须是人。

---

## 2a. 上下文画布 `<context>/CONTEXT.md`（仅跨模块变更）

每个限界上下文一份；只有一个上下文时不写。用途：逼出「这个上下文负责什么、不负责什么」，防止把组织架构图画成领域模型。

````markdown
Status: current
Last verified: 2026-12-07
Owner: @arch-owner

# Billing 上下文画布（Bounded Context Canvas）

| 项 | 内容 |
| --- | --- |
| 名称 | Billing |
| 职责 | 计费、发票、退款记账 |
| 不负责 | 订单状态、履约、库存 |
| 上游依赖 | Ordering（订阅 OrderPlaced 事件） |
| 下游消费者 | Reporting（发布 InvoiceIssued） |
| 关键术语 | Invoice、Charge、Refund（见 `CONTEXT.md`） |
| 聚合 | Invoice、Payment |
| 业务规则 | 见 `docs/domain/aggregates.md#Billing` |
| 团队/负责人 | @billing-owner |

## 边界判断
- 为什么是一个独立上下文：<语言/规则/变更节奏上的实质差异>
- 如果合并到 X 会怎样：<具体冲突>
````

规则：写不出「不负责」的上下文，通常不是上下文，是模块。

---
## 3. 聚合目录 `docs/domain/aggregates.md`

只写结构和不变量，不写持久化细节（那是 ER 的职责）。

````markdown
Status: current
Last verified: 2026-12-06
Owner: @domain-owner

# 领域模型

## 模型盘点（单上下文项目在此维护）

| 模型/上下文 | 中文名 | 英文名/代码标识 | 包含概念 | 与其他模型的关系 | 关键不变量 | Owner |
|---|---|---|---|---|---|---|
| Ordering | 订单 | Order / `ordering` | Order, OrderLine | 发布 OrderPlaced 给 Billing | 订单总额 = 行小计之和（事务内） | @order-owner |

## Ordering

### Aggregate: Order
- **Root**: Order
- **Entities**: Order, OrderLine
- **Value objects**: Money, Address, OrderId
- **Invariants**
  - 已提交的 Order 不得修改 OrderLine 的单价。
  - Order 总额 = Σ(OrderLine.quantity × OrderLine.unitPrice)，使用提交时汇率。
  - 一个 Order 至少有一条 OrderLine 才能提交。
- **Identity**: 什么标识这个实体（业务键 / 代理键）、在什么范围内唯一（全局 / 租户内 / 上下文内）、哪些记录可以并存、哪种写入会冲突
- **Lifecycle**: 见 `state-order.md`

### Domain events
| 事件 | 何时 | 载荷（概念层） |
|---|---|---|
| OrderPlaced | Order 从 Draft 进入 Placed | orderId, lines, total, placedAt |
| OrderCancelled | Placed/Paid 进入 Cancelled | orderId, reason, cancelledAt |

### 关系
```mermaid
classDiagram
  Order "1" *-- "1..*" OrderLine
  Order --> Money : total
  Order --> Address : shipping
```
````

规则：

- 每个聚合必须列出**不变量**。没有不变量的聚合，说明它只是数据容器，应合并到别的聚合。
- 不变量要写**执行点**：唯一约束、条件更新、同一事务还是应用层校验。写不出执行点的不变量是愿望。
- 聚合是**一致性边界**，不是分组。跨聚合一致性默认最终一致，除非写出必须同事务的理由。跨聚合只引用标识。
- 事件名用过去式。
- 不在本文件写表名、列名、索引。
- 引用术语表，不重复定义。

---

## 3b. 领域事件目录 `docs/domain/events.md`

聚合目录里的事件表只列「哪些事件」；本文件列「事件契约」。只有跨模块变更且事件跨上下文时才写。

````markdown
Status: current
Last verified: 2026-12-07
Owner: @domain-owner

# 领域事件

| 事件 | 触发条件 | 发布者 | 消费者 | 载荷（概念层） | 幂等键 | 顺序要求 |
| --- | --- | --- | --- | --- | --- | --- |
| OrderPlaced | Order 从 Draft 进入 Placed | Ordering | Billing, Fulfillment | orderId, lines, total, placedAt | orderId | 同一 orderId 内有序 |
| InvoiceIssued | Invoice 从 Open 进入 Issued | Billing | Reporting | invoiceId, orderId, amount | invoiceId | 无 |

## 契约规则
- 事件名用过去式，含义是「已经发生的事实」，不是命令。
- 载荷只放消费者真正需要的字段；不放数据库行。
- 每个事件写明幂等键和顺序要求；没有就写 `none`，不要留空。
````

---
## 4. 逻辑 ER 模型 `docs/data/logical-er.md`（提交）

逻辑模型描述实体、关系、基数、可选性，与具体 DBMS 无关。它编码业务判断（"一个客户可以没有订单吗"），**无法从 DDL 重建**，所以必须提交、必须人确认。

````markdown
Status: current
Last verified: 2026-12-06
Owner: @data-owner
Derived from: grill 记录 #3、`src/ordering/`、`prisma/schema.prisma`@abc1234

# 逻辑 ER

记法：crow's foot。`--` 标识关系（子不能脱离父存在），`..` 非标识关系。
每端读法：外侧字符 = 最大基数，内侧字符 = 最小基数。

```mermaid
erDiagram
  CUSTOMER ||--o{ ORDER : places
  ORDER ||--|{ ORDER_LINE : contains
  PRODUCT |o..o{ ORDER_LINE : "appears in"
  ORDER ||--o| INVOICE : "billed by"
```

| 关系 | 基数 | 可选性 | 业务规则 |
|---|---|---|---|
| Customer–Order | 1 : 0..* | 客户可以没有订单 | 允许匿名浏览，下单才建 Customer |
| Order–OrderLine | 1 : 1..* | 订单至少一行 | 空订单不能提交 |
| Product–OrderLine | 1 : 0..* | 商品可以从未被下单 | 下架商品不影响历史订单行 |
````

规则：

- 逻辑模型里**不画外键字段**；关系已经表达了关联，外键属于物理层。
- 每一端必须写出可选性，不能只写"一对多"。
- 可选性那一列写业务规则，因为那通常才是真正需要确认的东西。
- 必须写 `Derived from`，让人能一步验证。
- 一个图只用一个记法，并写图例。

---

## 4b. 物理 ERD `docs/data/physical-er.md`（派生，不手写）

由 `scripts/generate-docs.mjs` 从 SQL DDL 生成（当前唯一支持的源；Prisma/JSON Schema/SDL 会被明确拒绝）。手改会被 `--check` 覆盖。

````markdown
# 物理 ERD（自动生成）

Generated from: db/schema.sql at schema. Do not edit.
Generator: generate-docs.mjs v0.2.0.

```mermaid
erDiagram
  ORDER {
    string id PK
    string customer_id FK
    string status
    timestamp placed_at
    decimal total_amount
  }
  ORDER_LINE {
    string id PK
    string order_id FK
    string product_id FK
    int quantity
    decimal unit_price
  }
  ORDER ||--|{ ORDER_LINE : contains
  ORDER }o--|| CUSTOMER : "placed by"
```
````

规则：

- 主键标 `PK`，外键标 `FK`，唯一标 `UK`。
- 大图（> 40 表）按聚合分文件生成 `physical-er-<aggregate>.md`，另生成一个只含表名和关系、不含字段的总览。
- 生成脚本的输入是 schema，输出必须确定性（同样的 schema 永远产出同样的字节）。

---

## 4c. 迁移计划 `docs/data/migrations/NN-<slug>.md`

涉及 schema 变更、回填、切换读写或删除旧结构时写。expand-contract 四阶段，每阶段写清进入条件和回滚路径。

````markdown
Status: current
Last verified: 2026-12-07
Owner: @data-owner

# 迁移计划：orders.status 枚举拆分

| 阶段 | 做什么 | 进入条件 | 回滚 | 验证 |
| --- | --- | --- | --- | --- |
| expand | 加 `payment_status` 列，双写 | 本次发布 | 删列 | 新旧列值一致率 100% |
| backfill | 按 `created_at` 分批回填，可断点续跑 | expand 完成并观察 1 天 | 停止任务，保留已回填 | 行数与分布核对 |
| switch | 读新列，写新列，旧列只写不读 | backfill 完成且差异为零 | 切回读旧列 | 灰度 10% → 100% |
| cleanup | 删除旧列与双写代码 | 连续 7 天无回滚需求 | 无（不可逆） | 全量回归 |

## 风险
- 回填期间新写入的兼容方式：<双写 / 触发器 / 应用补偿>
- 回滚后已回填数据的归属：<保留 / 重算>
````

---
## 5. 数据字典 `docs/data/data-dictionary.md`（混合）

一个文件，两个区块，规则不同：

- **结构区块**：脚本从 schema 生成，`docs:generate --check` 校验。生成器只改写 `BEGIN GENERATED` / `END GENERATED` 之间的内容，标记外一字不动。手改结构区块会被覆盖。文件已存在但没有标记时，生成器拒绝运行（exit 2），不猜哪些行是生成的。
- **语义区块**：人维护。必须带 Status / Last verified / Owner 三行，`check-artifacts.mjs` 会读。

新文件由生成器创建，语义区块先写成 `Status: stale` + 空表，等人填完后改成 `current`。

```markdown
<!-- BEGIN GENERATED: from db/schema.sql at schema. Do not edit this block. -->

| table | column | type | nullable | default | key |
| --- | --- | --- | --- | --- | --- |
| order | id | string | no | cuid() | PK |
| order | customer_id | string | no | — | FK→customer.id |
| order | status | enum | no | 'draft' |  |
| order | placed_at | timestamp | yes | null |  |
| order_line | unit_price | decimal | no | — |  |

<!-- END GENERATED -->

## 语义

Status: current
Last verified: 2026-12-06
Owner: @data-owner

| 字段 | 业务含义 | 取值 / 枚举 | PII | 备注 |
|---|---|---|---|---|
| order.id | 订单主键 | — | 否 | — |
| order.customer_id | 下单客户 | — | 是 | FK → customer.id |
| order.status | 订单生命周期状态 | draft / placed / paid / shipped / cancelled / refunded | 否 | 与 `states/order.md` 一致 |
| order.placed_at | 提交时间，进入 Placed 时写入 | — | 否 | 提交后不再变更 |
| order_line.unit_price | 提交时冻结的单价 | — | 否 | 不受商品改价影响 |
```

规则：

- 结构区块不写语义；语义区块不重复类型和可空（结构区块已有）。
- 语义区块的枚举列必须与状态机一致；不一致时以状态机为准并修正字典。
- 语义区块的"业务含义"若能从 schema comment 取到，生成脚本填初值；之后由人维护。
- `PII` 列必填：`none` / `personal` / `payment` / `credential` / `location`。不确定时写 `unknown`，不要留空。
- 时间字段必须注明语义：**业务发生时间**（现实世界何时发生）还是**系统记录时间**（系统何时得知）。存在迟到、撤销、补录时，两者必须拆成两个字段。
- 大表（> 40 字段）可按聚合拆成多个语义区块，结构区块保持一份。
- 级联行为如果 schema 里有，进结构区块；如果只是业务约定，进语义区块的备注。

---

## 6. 状态机 `docs/domain/states/<entity>.md`

````markdown
Status: current
Last verified: 2026-12-06
Owner: @domain-owner

# Order 生命周期

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Placed: submit
  Placed --> Paid: payment.confirmed
  Placed --> Cancelled: cancel(reason)
  Paid --> Shipped: fulfillment.dispatched
  Paid --> Refunded: refund
  Shipped --> Delivered: carrier.delivered
  Delivered --> [*]
  Cancelled --> [*]
  Refunded --> [*]
```

| 状态 | 含义 | 允许的操作 | 终态 |
|---|---|---|---|
| Draft | 可编辑 | addLine, removeLine, submit | 否 |
| Placed | 待支付 | cancel, pay | 否 |
| Paid | 已支付 | ship, refund | 否 |
| Shipped | 已发货 | deliver | 否 |
| Delivered | 已送达 | — | 是 |
| Cancelled | 已取消 | — | 是 |
| Refunded | 已退款 | — | 是 |

## 非法迁移
- `Draft -> Paid`：必须先 submit。
- `Shipped -> Cancelled`：发货后只能退款，不能取消。
````

规则：

- 必须列出终态。没有终态的状态机通常意味着建模不完整。
- 非法迁移要显式写，因为这是测试最该覆盖的部分。
- 状态名与代码枚举保持一致，大小写也一致。

---

## 7. C4 图 `docs/architecture/c4-context.md` / `c4-container.md`

````markdown
Status: current
Last verified: 2026-12-06
Owner: @arch-owner

# 系统上下文

```mermaid
C4Context
  title Craft — System Context
  Person(dev, "开发者", "使用 CLI 或 Workbench")
  System(craft, "Craft", "AI 研发上下文与流程运行时")
  System_Ext(git, "Git 托管", "GitHub / GitLab")
  System_Ext(llm, "模型服务", "Claude / Codex")

  Rel(dev, craft, "使用")
  Rel(craft, git, "读取仓库、提交 PR")
  Rel(craft, llm, "调用模型")
```
````

层级选择：

| 层级 | 何时提交 | 何时不提交 |
|---|---|---|
| C4-1 Context | 跨模块变更，有多方外部系统 | 单机工具 |
| C4-2 Container | 跨模块变更，有多个部署单元 | 单进程 |
| C4-3 Component | 很少手写；由代码图生成 | 手写必然过期 |
| C4-4 Code | 不写；用 IDE / 代码图 | 永远 |

---

## 8. ADR `docs/adr/NNNN-<slug>.md`

Nygard 格式，append-only。

```markdown
# 0007 使用本地 SQLite 作为默认存储

Status: accepted
Date: 2026-12-06
Deciders: @arch-owner

## Context
默认安装不应要求用户先起一个数据库服务。评测与本地开发需要零配置启动。

## Decision
默认实现使用 `node:sqlite`，通过 StorePort 暴露。其他后端作为独立包实现同一端口。

## Consequences
- 正面：零配置；单文件便于备份；评测可离线。
- 负面：并发写受限；需要为多进程场景提供显式迁移路径。
- 风险：SQLite 版本差异导致行为不一致，需在 CI 固定版本。

## Alternatives considered
- Postgres：需要服务，违背零配置目标。
- 纯文件 JSON：无事务，无法支撑并发评测。
```

规则：

- 状态：`proposed` / `accepted` / `deprecated` / `superseded by NNNN`。
- 不改写已接受的 ADR。要改就写新的并 supersede 旧的。
- 只有满足三条件才写：难逆、无背景会困惑、真权衡。

---

## 9. Spec `.tmp/craft/<effort>/spec.md`

```markdown
# Spec：<一句话目标>

Status: draft | confirmed
Spec approval: pending | approved   # Goldfish review 启用时，approved 才能进入实现
Mode: manual

## Problem
用户/系统现在遇到什么。

## Solution
打算怎么做，一段话。

## Model inventory
链接或内联模型盘点结果（见 `CONTEXT-MAP.md` 的 `## 模型盘点` 或 `docs/domain/aggregates.md` 顶部小节）；未做写 `N/A: <理由>`。

## User stories
- 作为 <角色>，我要 <行为>，以便 <价值>。

## Stretch goal (optional; non-committed)
- 抬高的目标：<故意离谱的目标，例如 100x / 砍一半代码>
- 可测量标准：<如何判定接近或达到>
- 证据计划：<跑什么命令、采集什么输出>
- 状态：exploratory；只有人明确提升后才可并入 Acceptance criteria。

## Implementation decisions
- ...

## Testing decisions
- 按影响选层：<unit / integration / e2e，及为什么>
- 覆盖：<正常 / 边界 / 失败路径>
- 不变量用 property-based 的：<列出，或 none>

## Stability decisions
- 未命中外部调用/消息/定时任务/并发写入时写：`N/A: <理由>`
- 否则：超时 / 重试预算 / 幂等键 / 并发控制 / 降级行为
- One-way doors：<发送邮件/消息、删除数据、付款、发布、不可逆迁移 → 人工确认或硬拦截；没有写 none>

## Threat notes
- 未命中认证/支付/PII/对外接口/上传/反序列化时写：`N/A: <理由>`
- 否则：STRIDE 过一遍，列出防护点

## Seams (confirmed by human)
- [ ] <seam 名> — 观察什么行为，不观察什么

## Acceptance criteria
1. <criterion> — proof: test | command | runtime evidence | manual QA
2. ...

## Out of scope
- ...

## Skipped stages
- wayfinder：不需要，工作不雾状。
```

`Skipped stages` 是强制的：跳过的阶段要写原因，不能沉默跳过。

---

## 10. Goldfish spec review 报告（EGM 精简版）

三段式报告均放在 `.tmp/craft/<effort>/reviews/spec-review/`，由 fresh-context 评审者只依据 spec + 引用产物写出；宿主无法提供 fresh context 时写 `unavailable`，不要伪造。

```markdown
# spec-comprehension.md
## Goal
## Scope
## Architecture intent
## Acceptance
```

```markdown
# spec-gaps.md
## Findings
- [ ] <位置> — <未声明假设/边界条件/隐藏依赖/与代码或模型不一致> — <证据>
## Evidence
- <spec 行号、引用产物路径、代码或 CI 命令输出>
```

```markdown
# spec-readiness.md
## Checks
- [ ] seam 已确认
- [ ] 文件边界与 Target Scope 明确
- [ ] acceptance criteria 都有 proof
- [ ] One-way doors 有人工确认或硬拦截
- [ ] Model inventory 存在或写了 N/A
## Decision

Decision: go
```

`Decision: no-go` 时人先解决问题；`spec.md` 写 `Spec approval: approved` 且 `scripts/spec-review-check.mjs` 通过后才能进入实现。

---

## 11. Ticket `.tmp/craft/<effort>/issues/NN-<slug>.md`

```markdown
# 03 实现 Order 提交

Blocked by: 01
Mode: manual

## 目标
用户可以把 Draft 状态的 Order 提交为 Placed。

## 验收
- [ ] submit 后状态变为 Placed
- [ ] 空 Order 提交返回明确错误
- [ ] 已提交 Order 修改单价被拒绝
- [ ] 发出 OrderPlaced 事件

## Seam
`OrderService.submit(orderId): Result<Order, SubmitError>`

## 不做
- 支付集成
- 通知
```

规则：

- 一个 ticket 一条垂直路径。
- `Blocked by` 必填，无依赖写 `none`。
- 验收条目可被测试直接映射。
- `不做` 必填，防止 scope creep。

---

## 12. Defect 与 learning record

两种记录，不要合并。Defect 是过去的事实，Learning 是对未来的假设。

### 11a. Defect `.tmp/craft/<effort>/defects/NN-<slug>.md`

```markdown
# 04 提交空订单时服务端 500

Status: open            # open | fixed | wontfix | duplicate
Severity: major
Found by: incident      # human | ai-review | incident | retro
Where: src/ordering/submit.ts:88
Repro: POST /orders/1/submit 对空订单返回 500
Expected: 返回 422 + 明确错误码 EMPTY_ORDER
Fix: —                  # 修复后填 commit / PR
Owner: @order-owner
```

规则：

- 关闭靠修复，不靠"过期"。
- 一个文件一个缺陷。
- `Repro` 必填；写不出复现的，先降级为 learning record 的 `observed`。

### 11b. Learning record `.tmp/craft/super-code-learnings/<id>.yaml`

```yaml
schema_version: "learn.v1"
id: "lr_20261206_a1b2c3"
fingerprint: "docs/domain/aggregates.md::aggregate-before-schema"
title: "改 schema 前必须先确认聚合边界"
trigger: "跨模块任务改动 ≥ 2 个聚合"
action: "先更新 docs/domain/aggregates.md，再动 schema"
domain: "domain-modeling"
scope: project
source_kind: extracted
provenance_tier: repo-source
confidence: moderate
evidence:
  - file: "docs/reviews/412-standards.md"
    line: 12
    quote: "unknown aggregate Order"
  - file: "docs/reviews/418-standards.md"
    line: 9
    quote: "unknown aggregate Payment"
conditions: ["存在多个聚合"]
last_verified_ref: "git:9f3c2a1"
last_verified_at: "2026-12-06T20:00:00Z"
observed_count: 2
contradicted_count: 0
status: candidate
trust: unreviewed
ttl_days: 30
created_at: "2026-12-06T19:40:00Z"
counter_example: "单聚合改动不触发；已验证 2026-11 的 #390 未出现该问题"
supersedes: null
superseded_by: null
```

状态机（见设计文档 9.3）：

```text
observed ──(写入门)──> candidate
candidate ──(验证门通过)──> active_unreviewed
candidate ──(需补充证据)──> observed
active_unreviewed ──(源仍匹配)──> verified
active_unreviewed ──(源变更)──> stale ──(重建)──> candidate
verified ──(跨 ≥2 项目 + 人批准)──> promoted
verified ──(人决定落成检查)──> in-checklist | in-rubric
in-checklist | in-rubric ──(落成 policy/hook)──> in-policy
任意状态 ──(反证)──> revoked
任意状态 ──(被新记录取代)──> superseded
candidate/observed ──(超 ttl)──> expired
```

规则：

- `evidence` 至少一条 `file:line` + 原文引用；没有引用的记录不得离开 `observed`。
- `observed` 状态不允许有 `action`。
- `confidence` 由 `provenance_tier` 封顶：`agent-summary` / `web` 不能单独触发晋升。
- `counter_example` 为空时不能进入 `verified`——这是晋升门 #3 的证据字段。
- `trust` 只能由人提升。
- `revoked` 保留文件并写 `reason`，只移出检索。
- `last_verified_ref` 与当前源 hash 不一致即 stale，需重建而不是沿用。

---

## 13. CONSTRAINTS.md

`check-artifacts.mjs` 把它当作 decision 类产物，同样要求 Status / Last verified / Owner 三行。`Last reviewed` 是给人看的，机器读的是 `Last verified`。

```markdown
# 约束

Status: current
Last verified: 2026-12-07
Owner: @owner

## Floor（永远生效，无需配置）
- 不新增 `@ts-ignore` / `eslint-disable` / `# noqa`
- 不留未实现 stub（`throw new Error("Not implemented")`、空 `catch`）
- 不删除或跳过测试而不在 commit message 说明
- 不提交 secret
- 不得为了让改动通过而放宽本文件

## Enforced with numbers
| 维度 | 规则 | 检查命令 | 运行时机 |
|---|---|---|---|
| 类型 | 零类型错误 | `tsc --noEmit` | 每次编辑 |
| Lint | 零 error | `biome check` | 每次编辑 |
| 覆盖率 | 增量可执行行与分支各 100%（排除生成代码/配置/纯样式/纯转发胶水，排除项写明理由） | 项目覆盖率命令 + git diff | 任务结束、CI |
| 文档 | 派生件与 schema 一致 | `pnpm run docs:generate --check` | 任务结束、CI |

## Measured, not yet enforced
| 指标 | 今天 | 方向 |
|---|---|---|
| 项目覆盖率 | 62.4% | 不得下降 |

## Exceptions
| ID | 规则 | 路径 | 原因 | Owner | 到期 |
|---|---|---|---|---|---|
| E1 | no-explicit-any | `src/legacy/**` | 重写跟踪 ENG-441 | @owner | 2027-03-01 |
```

规则：

- 每个数字必须有理由。
- 每个维度必须有能产出判决的命令。没有命令的维度是愿望，不是约束。
- 例外必须有 owner 和到期日，默认 90 天。
- 收紧要安静，放松要响亮：放宽本文件的改动必须在 PR 描述里单独说明。
