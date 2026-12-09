---
name: sc-retro
description: Extracts 1-3 environment improvement candidates from a completed session for human review. Use when a Super Code session, a review, or an incident is over and flow-level learnings need capturing. This skill only suggests candidates; it never auto-promotes them to rules. Part of the Super Code pack. 中文：在会话或迭代结束后提取 1-3 条流程改进候选供人选择；当一次 Super Code 会话、review 或故障结束、需要复盘流程、找出流程中该改进的地方、把流程教训沉淀成候选时使用。
license: MIT
compatibility: Claude Code, Codex; read-only review
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Edit Bash
---

# sc-retro: 会议复盘与学习候选

## Overview

复盘不是"总结发生了什么"，而是"下一轮怎么避免重复犯同样的环境问题"。本 skill 把已结束的会议、review 或故障拆成 1–3 条环境改进候选，写入 `.scratch/super-code-learnings/`，等待人决定是否晋升为规则。

本 skill 只做候选提取，**不**自动晋升、**不**修改任何现有规则、**不**写回 skill 或 policy。晋升的动作属于 `sc-learn`，人做决策。复盘的输出是"建议"，不是"结论"。

候选只落在六类里：navigation、automated check、coding standard、steering file、tool economy、information access。不在六类里的发现（业务缺陷、代码 Bug）走 defect 记录，不进本 skill。

## When to Use

用：

- Super Code 会议结束，进入 `retro` 阶段，要把本轮发现沉淀为可验证的学习候选。
- review 或 incident 暴露了环境层面的问题（找不到文件、没有自动检查、工具调用昂贵、关键信息缺失）。
- 需要区分"要修的 Bug"（defect）和"要改的流程"（learning candidate）。

不用：

- L0 级小修，没有流程层面的发现。
- 要把候选直接变成规则（那是 `sc-learn` + 人批准，本 skill不做）。
- 代码缺陷、业务 Bug、安全漏洞（走 defect 记录，不是学习候选）。

## The Process

### Step 1: 收集会议证据

读取会议的可核对来源：review 报告、PR body、diff、测试失败记录、故障日志。不要凭记忆复盘，每条候选必须至少带一条 `file:line` 引用或可观察的现场描述。写候选时附「命令 → 观察到的输出 → 推出什么」；没有输出证据的不要写成结论。

### Step 1.5: Token 用量（装了 craft-usage 时）

若宿主装了 craft-usage，调用 `craft_usage_host_report`（`from`/`to` 覆盖本次会话），把返回的 `craft.usage-host.v1` 存到 `.scratch/<effort>/usage-host.json`，再运行：

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/usage-report.mjs" --input .scratch/<effort>/usage-host.json --json
```

把 token 总量、按模型分布与指令注入成本作为 `tool economy` 候选的证据。不要把它当成每个 skill 的精确归因；token 数 ≠ 成本，指令注入是字符估算。未装 craft-usage 时写 `unavailable`，不要估造。

### Step 2: 分类候选

把每条发现归入以下类之一：

| 类别 | 含义 | 触发情形 |
|---|---|---|
| navigation | 找文件/依赖困难，需导航指针 | 会议花很长时间才定位到一段代码或配置 |
| automated check | 缺失或失效的自动守护 | agent 犯的错本可被 lint / typecheck / 测试捕获，或 repo 无任何 guardrail |
| coding standard | 审核员需要新规则或废除旧规则 | 审核员漏掉了机械可判定的违规（固定句式、禁用 API、引入形状、文件位置） |
| steering file | AGENTS.md / CODING_STANDARDS.md 需精简或拆分 | 导航指令不再改变行为，或文件过大冗余 |
| tool economy | 昂贵工具调用可被精简 | 会议里出现可合并的重复或高 token 成本的工具调用 |
| information access | 关键信息对 agent 不可见 | 需要的日志、第三方服务只读权限、构建产物缺失 |

### Step 2.5：文档消融审计（命中 steering file / automated check 时）

当候选涉及 AGENTS.md / skill 文本是否值得占上下文，或某条指令本可写成 lint/test 时，运行 `scripts/agent-text-audit.mjs --mode inventory --root . --json` 做 inventory；把输出作为证据，不要凭感觉判断文本价值。盲测消融由宿主按脚本输出的协议执行，本 skill 不自动删除文本。

### Step 3: 写入学习候选

每条候选写成一条 YAML 学习记录，放到 `.scratch/super-code-learnings/`，文件名 `lr_YYYYMMDD_<slug>.yml`：

```yaml
schema_version: "learn.v1"
id: "lr_20261207_a1b2c3"
fingerprint: "src/db/tenants.ts#queryRows::tenant-filter"
title: "租户过滤必须在取行之后、返回之前执行"
trigger: "查询租户范围表时"
action: "在查询里加 tenant_id 过滤，不要取回后再筛"
domain: "data-isolation"
category: "automated check"
scope: project
source_kind: extracted
provenance_tier: repo-source
confidence: strong
evidence:
  - file: "src/db/tenants.ts"
    line: 142
    quote: "await db.rows(id) // 没有 tenant 过滤"
conditions: ["多租户部署"]
last_verified_ref: "git:<commit>"
last_verified_at: "2026-12-07T00:00:00Z"
observed_count: 1
contradicted_count: 0
status: candidate
trust: unreviewed
ttl_days: 30
created_at: "2026-12-07T00:00:00Z"
tier_min: L1
counter_example: "单租户部署下不适用"
supersedes: null
superseded_by: null
```

`fingerprint` 是 `promote-learnings.mjs` 写入门必填项，格式 `<path>#<symbol>::<topic>`——漏了它，候选会在第一道门就被拒。`category` 只用于本 skill 的六类归类，不是 `learn.v1` 的必填字段，但保留它便于人筛选。`status` 一律写 `candidate`（由 `sc-learn` 的验证门推进）；`trust` 一律写 `unreviewed`（只有人能提升）；`ttl_days` 默认 30；`tier_min` 从哪个档位起适用，默认 `L1`。

每个会议最多输出 3 条候选，按严重性降序排列。没有候选时写一行"无学习候选"并结束，不要凑数。

### Step 4: 移交 sc-learn

把候选列表交给人，说明每条为什么属于该类、证据在哪。人选择是否通过 `sc-learn` 写入并按门槛晋升。本 skill 的职责到此结束。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "复盘直接改规则更快" | 没人验证的候选直接变规则，等于往规则垃圾场里扔垃圾 |
| "没发现什么，跳过复盘" | 没发现不等于没有环境问题，通常是没仔细看证据 |
| "业务 Bug 也写进 learning" | 缺陷是事实，学习是假设，混在一起两者都不可信 |
| "候选多写几条，人自己挑" | 超过 3 条就稀释注意力，人不会看完 |
| "不带证据也行，下次再说" | 没有 `file:line` 的候选无法被 `sc-learn` 验证，永远卡在 candidate |

## Red Flags

- 复盘输出超过了 3 条候选。
- 候选没有 `evidence` 或 `file:line` 引用。
- `category` 不在六类之内，或自创第七类。
- `status` 不是 `candidate`（被提前晋升或标记为已生效）。
- 业务缺陷或代码 Bug 被当成学习候选写入。
- 本 skill 自动修改了任何规则、skill 或 policy 文件。
- 同一候选在多个会议重复出现，却从未进入验证门。

## Verification

- [ ] 会议已结束，证据可核对（review 报告 / diff / 日志）
- [ ] 装了 craft-usage 时已附本次会话的 token 用量；未装写 `unavailable`，未估造
- [ ] 每条候选带「命令 → 观察到的输出 → 推出什么」；无输出证据的不写成结论
- [ ] 命中 steering file / automated check 时已跑 `agent-text-audit.mjs` inventory，盲测由宿主执行
- [ ] 每条候选带至少一条 `file:line` 或可观察的现场描述
- [ ] 每条候选的 `category` 在六类之内
- [ ] 候选数量 ≤ 3，按严重性降序
- [ ] 所有记录 `status: candidate`、`trust: unreviewed`
- [ ] 输出目录为 `.scratch/super-code-learnings/`
- [ ] 未自动晋升任何规则，未修改现有 skill / policy
- [ ] 业务缺陷未混入学习候选
- [ ] 新增候选前跑过 `learnings-aggregate.mjs`，没有重复 fingerprint 或过期记录被忽略

## See Also

- `sc-learn` — 写入学习记录、按门槛晋升，人批准
- `super-code` — 路由，`retro` 是流程末端阶段
- `docs/design/super-code-design.md` 第 9 章（defect 与 learning、晋升状态机、覆盖台账）
- `references/artifact-templates.md` — 学习记录模板
- `references/quality-gates.md` — learnings-aggregate（跨项目重复、过期、晋升候选）
- `scripts/agent-text-audit.mjs` — 面向 agent 文本的 inventory 与消融 scorecard
- `references/agent-prompts.md` — 文档消融审计的英文原文与四步协议（可选注入）。
