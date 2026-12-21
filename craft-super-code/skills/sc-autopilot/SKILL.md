---
name: sc-autopilot
description: Runs a confirmed multi-task plan unattended across sc-orchestrate's task graph, one actionable step at a time, with hard budgets and escalation instead of silent drift. It dispatches tasks, feeds failures into the rework loop, keeps an append-only ruling ledger, and stops at a budget or round limit, a broken plan, or an irreversible action. Use when the user says autopilot, run unattended, 无人值守, 我睡觉了你继续, or hands over a confirmed plan with several tasks and expects them executed without step-by-step prompts. Boundary: does not merge, deploy, push, or touch production data on its own; it keeps the repo's human gates and escalates those actions. Not for a single task's red-green iteration (use sc-loop) or open design questions. 中文：按已确认的多任务计划无人值守地逐项执行，带硬预算、失败进重修、裁决记账、超限即停并升级；当用户说 autopilot、无人值守、我睡了继续跑、整份计划自动执行时使用；单任务的反复迭代用 sc-loop；不自动合并/部署/推主干。
license: MIT
compatibility: Claude Code, Codex; drives the orchestration workspace under .super-code/
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Bash
---

# sc-autopilot: 无人值守运行

## Overview

把一份**已确认**的计划跑到完成，中间不再逐条问人。它不是新的执行引擎，而是 `sc-orchestrate` 任务图之上的一层薄状态机：每轮只问「下一步是什么」，执行它，用质量门验证，记录结果，然后继续。所有状态落在 `.super-code/autopilot/state.json`，决策落在账本，所以压缩或换会话后仍可续作。

三类东西必须有界，否则无人值守会变成无人看管的空转：

1. **预算**：token 上限（`--budget-tokens`）与轮数上限（`--max-rounds`，默认 20）。
2. **升级**：只有四种情况停下来交给人（见 The Process）。
3. **证据**：每一步的完成必须是命令/测试的可观察结果，不是 agent 自报。

## When to Use

用：

- 计划已确认（`plan.json` 通过 `orchestrate validate`），ticket 已过 `tickets-check`。
- 用户明确要求无人值守、连续执行、跑到完成。
- 任务可拆成独立 `pathsAllowed` 的并行单元。

不用：

- 需求或设计还没定（先走 `sc-grill` / `sc-spec`）。
- 需要人类判断的取舍（合并、发布、产品决策）。
- 涉及不可逆动作（改生产数据、部署、付款）而没有事先授权。
- 单文件小改（直接 `sc-tdd` 即可）。

## The Process

### Step 0: 前置门（脚本强制）

```bash
node scripts/autopilot.mjs start --root . --plan <plan.json> \
  --issues .tmp/craft/<effort>/issues --budget-tokens <N> --max-rounds 20
```

`start` 会拒绝：计划未通过 `orchestrate validate`、ticket 未通过 `tickets-check`、存在未闭环的 `rework` 状态。任一失败就先修再启动。

### Step 1: 每轮只做一件事

```bash
node scripts/autopilot.mjs next --root .
```

按其 `action` 执行：

| action | 你做什么 |
| --- | --- |
| `dispatch` | 把列出的任务分发给 worker（`sc-orchestrate` 的 claim 流程） |
| `monitor` | 等 running/claimed 任务；检查它们有真实交接文件 |
| `rework` | 对 failed 任务运行 `rework.mjs start …`，修复后 `verify`、`resolve` |
| `final-review` | 整分支双轴 review（`sc-review` / `sc-audit`），完成后 `autopilot.mjs final` |
| `stop` | 按原因停下：写交接清单（`handoff.mjs generate`），生成报告，升级给人 |
| `done` | 结束，输出报告 |

每完成一个任务：

```bash
node scripts/autopilot.mjs record --root . --task <id> --result done \
  --handoff <path> --changed-files a.ts,b.ts
```

质量门在 Stop hook 自动运行；失败按 `rework` 流程闭环，不要打勾跳过。

### Step 2: 执行期裁决（Rulings, not stalls）

只有以下四种情况停下问人：

1. 不可逆或破坏性操作（合并、推送、发布、删除、改生产数据、付款）。
2. 安全敏感动作（凭据、权限、PII 外发）。
3. worktree 之外的副作用。
4. 计划已破碎到每条路都是猜。

其余冲突、歧义、小缺陷由你以 spec 为权威裁决，并记：

```bash
node scripts/autopilot.mjs ruling --root . --text "<决定>" --why "<理由>" --cost "<错了的代价>"
```

结束时把所有 ruling 与 deferred minor 一次性交回人，不要逐条打断。

### Step 3: 预算与收尾

- 每轮把实际消耗记入：`node scripts/autopilot.mjs budget --root . --add <tokens>`。
- 达到预算或轮数上限，`next` 会返回 `stop`：停止新任务，等在飞任务落地或释放，写交接，`autopilot.mjs stop --reason budget`。
- 完成后：`autopilot.mjs report --root .` 生成 `.super-code/autopilot/report.md`（Goal、最终状态、每任务、rulings、deferred、预算）。

## Common Rationalizations

| 借口 | 事实 |
| --- | --- |
| "无人值守就是不用停" | 有四种情况必须停：不可逆、安全、worktree 外副作用、计划破碎。其余才裁决继续 |
| "预算快满了，再跑一轮就好" | 超预算由脚本判定 stop；继续就是绕过自己设的阀 |
| "测试还没绿，先标 done 回头补" | done 需要真实交接 + 质量门；未闭环不得声明完成 |
| "这个裁决我顺手改了 spec" | 裁决记 ruling，改 spec 是另一件事，且要人确认 |
| "失败的票直接跳过" | 失败进 rework；跳过必须显式 deferred 并写理由 |
| "最后再说规矩，先把活干完" | 每条 ruling 当场记；事后补记等于没记 |

## Red Flags

- 在预算/轮数上限之后仍启动新任务。
- 无交接文件就 `record --result done`。
- 未跑质量门就声明任务完成。
- 自动执行了合并、推送、部署或数据修改。
- spec 与实现冲突时悄悄改 spec 而不是记 ruling。
- 连续多轮没有推进（空转）却继续。
- 结束时没有报告 rulings / deferred。

## Verification

- [ ] `autopilot.mjs start` 的前置门全部通过（plan validate、tickets-check、无未闭环 rework）。
- [ ] 每个 `record --result done` 都有真实交接文件且质量门为绿。
- [ ] 每次停下问人都属于四种升级情况之一，或由 `stop`（预算/轮数）触发。
- [ ] 所有执行期裁决都写进 `rulings`，deferred 项都写进 `deferred`。
- [ ] 结束时 `report.md` 已生成，并包含每条 ruling 与 deferred。
- [ ] 未自动执行任何不可逆动作。

## See Also

- `sc-orchestrate` — 任务图、租约、`pathsAllowed`、verifier 门；autopilot 在其上编排
- `sc-loop` — 单个任务内的有界自迭代；autopilot 是跨任务的外层循环
- `references/skill-tools.md` — 工具登记（autopilot、rework、handoff、quality gates）
- `references/principles.md` — 裁决不停摆、声明需要证据、载荷分流
