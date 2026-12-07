# Super Code 学习记录

配套 [`super-code-design.md`](../docs/design/super-code-design.md) 第 9 章。本文件是 `sc-learn` 在需要展开晋升规则时读取的参考。

## 两种记录

| | Defect | Learning record |
| --- | --- | --- |
| 是什么 | 过去的事实 | 未来的假设 |
| 关闭 | 修好即关 | 衰减、重验、撤销 |
| 晋升 | 不晋升 | 按门槛晋升为规则 |
| 路径 | `.scratch/<effort>/defects/` | `.scratch/super-code-learnings/` |

## Learning record 字段

```yaml
schema_version: "learn.v1"
id: "lr_20261207_a1b2c3"          # 稳定，不复用
fingerprint: "<源>::<主题>"          # 由源派生，跨判定不变
title: "<一句话结论>"
trigger: "<可观察条件>"
action: "<一条动作>"
domain: "<code-style|testing|git|security|domain-modeling|...>"
scope: project                    # project | global
source_kind: extracted            # extracted | inferred | imported
provenance_tier: repo-source      # repo-source | tool-output | web | user | agent-summary
confidence: moderate              # tentative 0.3 | moderate 0.5 | strong 0.7 | near-certain 0.9
evidence:
  - file: "<path>"
    line: 12
    quote: "<原文>"
conditions: ["<适用条件>"]
last_verified_ref: "git:<hash>"
last_verified_at: "<ISO8601>"
observed_count: 2
contradicted_count: 0
status: candidate
trust: unreviewed                 # 只有人能提升
ttl_days: 30
created_at: "<ISO8601>"
tier_min: L2
counter_example: "<不触发的反例>"
supersedes: null
superseded_by: null
```

## 四条硬规则

1. **置信度由 provenance 封顶**，不由文字语气决定。`agent-summary` / `web` 不能单独触发晋升。
2. **taint 要传递**：从不可信来源导入的记录，即使经可信中间人转述，也降级到原始来源档位。
3. **重新验证看源，不看时间戳**：`last_verified_ref` 与当前源 hash 不一致即 stale。
4. **撤销保留审计**：`revoked` 移出检索但保留可读，写 `reason`。

## 晋升状态机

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

## 晋升门

| 门 | 检查 | 谁执行 |
| --- | --- | --- |
| 写入门 | 无 secret；kind/scope/slug 合法；≥1 条 `file:line` + 原文引用 | 脚本 |
| 验证门 | 没写过该记录的新 agent 用当前源反驳 | fresh subagent |
| 晋升门 | 同一 fingerprint 跨 ≥2 独立项目；平均置信度 ≥0.8；`counter_example` 非空 | 脚本 + 人批准 |
| 重验门 | `last_verified_ref` 与源 hash 一致 | 脚本 |
| 撤销门 | 同 key 新证据矛盾 | 人或确定性检查 |
| 过期 | 超 `ttl_days` 未晋升 | 定时任务 |

## 覆盖台账

按 `(领域 × 上下文 × 触发类型)` 给稳定 `coverage_id`，状态：

```text
planned | in_progress | covered | candidate | blocked | deferred | out_of_scope | not_applicable
```

检索为空时必须返回"不完整/未知"，不能返回"没有"。把 `absent` 和 `unknown` 混为一谈，会让系统基于缺失的知识行动。

## 反模式

- append-only、永不重验的规则台账。
- 自动把召回内容写成 skill/规则。
- 全局默认、无项目隔离。
- 给 `needs_validation` 的记录分配 severity。
- 删除被取代的记录而不是归档。
