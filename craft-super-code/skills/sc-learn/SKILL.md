---
name: sc-learn
description: Records what a review, incident, or retro taught the team — as either a defect (a fact about the past with a repro and a fix) or a learning record (a hypothesis about future behavior with provenance, confidence, scope, and a TTL). Use when a review found a recurring problem, when a production incident is closed, when retro produced improvement candidates, when an agent keeps repeating the same mistake, or when someone says "remember this for next time" or "we should change how we work". Part of the Super Code pack; not for storing code facts that the repository already records. 中文：把 review、故障或复盘的教训记录为 defect（过去的修复事实）或 learning record（对未来的假设，带证据、置信度、范围与有效期）；当同类问题反复出现、故障关闭、复盘产出候选、或有人说“记住这个”“下次别再这样”时使用。
license: MIT
compatibility: Claude Code, Codex; writes .scratch/ records only
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Write Edit Bash
---

# sc-learn: 缺陷与学习记录

## Overview

**两种记录，不要合并。**

| | Defect | Learning record |
| --- | --- | --- |
| 是什么 | 关于**过去**的事实 | 关于**未来**行为的假设 |
| 生命周期 | open / fixed / wontfix / duplicate | 有置信度，会衰减，需重验 |
| 需要过期吗 | 不需要 | 需要（`ttl_days`） |
| 晋升 | 不晋升，修掉就关 | 按独立证据晋升为规则 |
| 存放 | `.scratch/<effort>/defects/` | `.scratch/super-code-learnings/` |

把两者合并成一个"缺陷记录"台账，会得到一张只增不减的规则垃圾场。研究里有一个刺眼的数据：在世界状态反转的任务上，append-only 记忆的得分（0.210）**低于完全没有记忆**（0.309），而可撤销记忆是 0.950。**不能撤销的规则比没有规则更糟。**

Defect 保持简单；learning 需要 provenance 和衰减。这是本 skill 唯一的核心区分。

## When to Use

用：

- review 反复打回同一类问题。
- 故障关闭后，要留下"下次怎么避免"。
- retro 产出了改进候选。
- agent 重复犯同一个错（例如总在没确认聚合边界时改 schema）。
- 用户说"记住这个""下次别再这样""我们应该改流程"。

不用：

- 记录代码事实（`git log`、类型定义、README 已记录的东西）。
- 记录一次性任务细节（那属于 spec / ticket）。
- 记录业务领域知识（那属于术语表、聚合目录、ADR）。
- 把"这次怎么修的"写成 learning——那是 defect 的 `Fix` 字段。

## The Process

### Step 1: 先判断是 defect 还是 learning

问一个问题：**这是已经发生的事实，还是对未来的假设？**

- "空订单提交返回 500，复现步骤是 X，修复是 Y" → **defect**
- "改 schema 前必须先确认聚合边界，否则 review 会打回" → **learning**

写不出复现步骤的，先记为 learning 的 `observed`，不要伪装成 defect。

**bug → 不变量**：记录 defect 时顺手提取它破坏的不变量。对每条不变量，要么给出属性测试或证明，要么给出一个具体反例；两者都没有时只记录 `observed`，不写成规则。

**要实证**：每条 finding / 候选都写「命令 → 观察到的输出 → 推出什么」；没有可观察输出的写 `observed`，不要包装成结论。

### Step 2a: 写 defect

路径：`.scratch/<effort>/defects/NN-<slug>.md`

```markdown
# 04 提交空订单时服务端 500

Status: open            # open | fixed | wontfix | duplicate
Severity: major         # blocker | major | minor
Found by: incident      # human | ai-review | incident | retro
Where: src/ordering/submit.ts:88
Repro: POST /orders/1/submit 对空订单返回 500
Expected: 返回 422 + 明确错误码 EMPTY_ORDER
Fix: —                  # 修复后填 commit / PR
Owner: @order-owner
```

规则：

- `Repro` 必填。写不出复现的，回到 Step 1 改成 learning。
- 关闭靠修复，不靠"过期"。
- 一个文件一个缺陷。
- `Fix` 填 commit / PR，不填"已修复"。

### Step 2b: 写 learning record

路径：`.scratch/super-code-learnings/<id>.yaml`

```yaml
schema_version: "learn.v1"
id: "lr_20261207_a1b2c3"
fingerprint: "docs/domain/aggregates.md::aggregate-before-schema"
title: "改 schema 前必须先确认聚合边界"
trigger: "L2 任务改动 ≥ 2 个聚合"
action: "先更新 docs/domain/aggregates.md，再动 schema"
domain: "domain-modeling"
scope: project
source_kind: extracted            # extracted | inferred | imported
provenance_tier: repo-source      # repo-source | tool-output | web | user | agent-summary
confidence: moderate              # tentative 0.3 | moderate 0.5 | strong 0.7 | near-certain 0.9
evidence:
  - file: "docs/reviews/412-standards.md"
    line: 12
    quote: "unknown aggregate Order"
  - file: "docs/reviews/418-standards.md"
    line: 9
    quote: "unknown aggregate Payment"
conditions: ["存在多个聚合"]
last_verified_ref: "git:9f3c2a1"
last_verified_at: "2026-12-07T00:00:00Z"
observed_count: 2
contradicted_count: 0
status: candidate
trust: unreviewed
ttl_days: 30
created_at: "2026-12-07T00:00:00Z"
tier_min: L2
counter_example: "单聚合改动不触发；已验证 #390 未出现该问题"
supersedes: null
superseded_by: null
```

**四条硬规则：**

1. **置信度由 provenance 封顶，不由文字语气决定。** `agent-summary` 和 `web` 不能单独触发晋升。研究显示措辞权威的毒化内容能被评到 0.96，而措辞谨慎的真实内容只有 0.25。
2. **evidence 至少一条 `file:line` + 原文引用。** 没有引用的记录不得离开 `observed`。
3. **`observed` 状态不允许有 `action`。** 一条线索不得伪装成一条规则。
4. **`counter_example` 为空时不能进入 `verified`。** 这是晋升门 #3 的证据。

### Step 3: 过写入门

脚本检查（`promote-learnings.mjs`）：

- 拒绝 secret / 凭据。
- `kind` / `scope` / `slug` 合法。
- 至少 1 条 `file:line` + 原文引用。
- 正文有上限。

不通过就停在 `observed`。

### Step 4: 过验证门

派一个**没有写过这条记录的** fresh agent，用当前源码尝试反驳它。返回 `verified` / `replace` / `reject`。

- `verified` → `active_unreviewed`
- `replace` → 补充证据或改写后重试
- `reject` → `revoked`（写 `reason`，保留审计）

### Step 5: 重验与过期

- `last_verified_ref` 与当前源 hash 不一致 → `stale`，必须重建，不能沿用。
- `candidate` / `observed` 超过 `ttl_days` 未晋升 → `expired`。
- 保存的时间戳和 digest 既不能证明新鲜，也不能证明正确。

### Step 6: 晋升（只能人做）

晋升到受治理的规则永远是人的动作，写的是规则文件里的新条目。条件：

1. 同一 `fingerprint` 在 ≥2 个独立项目出现。
2. 平均置信度 ≥0.8。
3. 无未解决矛盾。
4. `counter_example` 非空。
5. **人批准。**

`Fix` 的取值与晋升阶梯的对应：

| Fix | 落到哪 |
| --- | --- |
| `automate` / `tool` | `in-policy`（脚本或 CI 检查） |
| `instruction` | `in-rubric` 或 `in-checklist` |
| `memory` | 留在 `verified`，进检索不进规则 |
| `drop` | `revoked`，写 `reason` |

流程/上下文类候选先跑 `scripts/agent-text-audit.mjs --mode inventory --root . --json` 做 inventory；若候选是「删/改 AGENTS.md、skill 文本」，先按脚本输出的盲测协议让宿主实测，再用 `scripts/agent-text-audit.mjs --mode scorecard --input <scores.json> --json` 生成 scorecard。没有消融证据的文本改动不得晋升为 `in-policy`。

## 状态机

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

## Common Rationalizations

| 借口 | 事实 |
| --- | --- |
| "我把这次的修复步骤记下来就行" | 修复步骤是 defect 的 `Fix`，不是 learning。learning 要说的是"下次怎么避免" |
| "这条很重要，直接写成规则吧" | 没有独立证据和反例的规则会在第一次误触发时被删掉，连带删掉你对整个机制的信任 |
| "一次问题就够说明问题了" | 单次失败给的信息太少，容易得出错误教训。至少要看它是否复发 |
| "我很确定，不用写证据" | 置信度由 provenance 封顶，不由你的确定感决定。没有 `file:line` 的记录不得离开 `observed` |
| "时间戳记着，说明它还是对的" | 时间戳和 digest 既不能证明新鲜，也不能证明正确。要看源 hash |
| "这条已经没用了，删掉吧" | 删历史会导致同一个错误被反复学习。标 `revoked` 或 `superseded`，保留审计 |
| "让 agent 自己提升 trust 就行" | 有 shell 权限的 agent 不能被视为独立的批准边界 |

## Red Flags

- learning record 没有 `file:line` + 原文引用。
- `observed` 状态带了 `action`。
- `confidence: near-certain` 但 `provenance_tier: agent-summary`。
- `counter_example` 为空却到了 `verified`。
- 记录被删除而不是 `revoked` / `superseded`。
- defect 的 `Repro` 是"用户说有问题"。
- 一次 retro 产出 5 条以上候选（多半是没筛选）。
- 晋升发生在一个 session 内，没有跨项目证据。

## Verification

- [ ] 每条记录明确是 defect 还是 learning
- [ ] 每条 finding / 候选带「命令 → 观察到的输出 → 推出什么」；无输出证据的停在 `observed`
- [ ] defect 有可复现步骤、位置、owner
- [ ] defect 提取的不变量有属性测试/证明或具体反例；两者都没有的停在 `observed`
- [ ] learning 有至少一条 `file:line` + 原文引用
- [ ] `provenance_tier` 与 `confidence` 不矛盾
- [ ] 状态与状态机一致，没有跳过门
- [ ] `revoked` / `superseded` 保留了审计和 `reason`
- [ ] 晋升有 owner 批准且跨 ≥2 项目
- [ ] 没有把代码事实或业务领域知识写进 learning
- [ ] 晋升前用 `learnings-aggregate.mjs --strict` 确认没有重复 fingerprint、过期候选或跨项目证据缺口

## See Also

- `sc-retro` — 产出 learning 候选的上游
- `sc-review` — 产出 defect 与 review 证据
- `references/artifact-templates.md` §12 — 两种记录的完整模板
- 设计文档 §9 — provenance、晋升门、覆盖台账
- `references/quality-gates.md` — learnings-aggregate、promote-learnings
- `scripts/agent-text-audit.mjs` — 文本 inventory、盲测协议与消融 scorecard
- `references/agent-prompts.md` — bug → property test / 文档消融的英文原文与中文注释（可选注入）。
