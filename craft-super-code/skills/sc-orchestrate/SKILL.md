---
name: sc-orchestrate
description: 需要用 orchestrate 并行编排已有的交付项依赖图时使用。把已确认的执行计划变成并行编排：planner 写 plan.json，worker 在隔离工作区执行，verifier 按验收标准核对，handoff 回传；调度脚本只做确定性状态管理，不替宿主 spawn agent，也不自动合并。Use when 用户说 orchestrate、并行分发、把大任务分给多个 agent 同时执行、多 worker 并行、按 ticket graph 或依赖图调度；不用于需求模糊、seam 未确认、任务强耦合或单张票的改动。
---

# sc-orchestrate: 多 Agent 编排（Planner / Worker / Verifier）

## Overview

把一张**已经确认**的 ticket graph 变成可执行计划。四个角色：

- **Planner**（当前会话或独立 agent）：写 `plan.json`，读 handoff，决定下一步。**不写业务代码。**
- **Worker**：一个任务、一个隔离工作区、一份 handoff。不与其他 worker 通信。
- **Verifier**：按验收标准核对 worker 的产出，给结论。
- **Merger**：把一个或多个 worker 的分支合并回集成分支；冲突或测试失败则拒绝合并。

调度脚本 `scripts/orchestrate.mjs` 只负责确定性状态：校验图、发租约、门禁依赖、记录状态、渲染状态。**它不 spawn agent、不运行 git、不合并、不清理 worktree**——这些由宿主能力（Claude Code Task/Workflow、Codex 或人）完成。完整的 Git/PR/清理协议见 [`references/orchestration-protocol.md`](../../references/orchestration-protocol.md)。

## When to Use

用：

- spec 与 ticket graph 都已确认，依赖无环。
- 任务可以切成独立切片，每个切片有验收标准和明确路径边界。
- 用户明确要求并行分发 / orchestrate。

不用：

- 需求模糊、seam 未确认（先走 sc-grill / sc-requirements / sc-plan）。
- 单 ticket 的改动（直接 sc-tdd）。
- 任务强耦合、需要频繁跨切片决策（人会变成瓶颈，不如串行）。
- 自动合并：合并永远是人。

## The Process

### Step 1: 写 plan.json

放到 `.tmp/craft/<effort>/orchestration/plan.json`：

```json
{
  "schema": 2,
  "goal": "<用户目标原文>",
  "baseBranch": "main",
  "integrationBranch": "feature/<effort>",
  "maxConcurrency": 3,
  "eligibility": {
    "userOptedIn": true,
    "specConfirmed": true,
    "seamConfirmed": true,
    "ticketGraphConfirmed": true,
    "independentWork": true,
    "acceptHigherCost": true,
    "finalReviewOwner": "human"
  },
  "tasks": [
    {
      "id": "T1",
      "type": "worker",
      "scopedGoal": "实现 X，边界是 ...",
      "pathsAllowed": ["src/x/**"],
      "acceptance": ["测试 node --test 通过", "不修改 src/y/"],
      "blockedBy": []
    },
    {
      "id": "V1",
      "type": "verifier",
      "verifies": "T1",
      "scopedGoal": "按 T1 的验收标准核对",
      "acceptance": ["逐条给出通过/不通过"],
      "blockedBy": ["T1"]
    },
    {
      "id": "M1",
      "type": "merger",
      "merges": ["T1"],
      "scopedGoal": "把 T1 合并到集成分支",
      "acceptance": ["合并无冲突", "集成分支测试通过"],
      "blockedBy": ["T1", "V1"]
    }
  ]
}
```

规则：

- `schema` 必须是 `2`；schema 1 的旧计划会被拒绝。
- `eligibility` 是 ultracode 式编排的**显式确认门**，缺任一字段或为 `false` 时 `validate` 拒绝；`finalReviewOwner` 必须是 `human`。
- `integrationBranch` 必填。
- `type` 只能是 `worker | verifier | planner | merger`；verifier 必须 `verifies`，merger 必须 `merges`。
- 每个 task 必须有 `id`、`type`、`scopedGoal`、`acceptance`。
- `blockedBy` 引用必须存在且无环。
- `pathsAllowed` 不是建议：标 done 时必须给 `--changed-files`，越界会被拒绝。
- `maxConcurrency` 限制同时持租约的任务数；`next --limit` 可临时收窄。
- `host` 可选（`codex | claude | antigravity | human | auto`），**开工前**指定每个任务由谁执行；未声明时继承 `--host`，再没有则为 `auto`，脚本不猜宿主。`model` 可选，必须与明确的 agent 宿主同时声明。`human` 任务由用户本人完成，列在 `spawn-plan` 的 `humanTasks`，不派给 agent。
- 默认给每个 worker 配一个 verifier；只有纯文档/配置改动可以省。

### Step 2: 校验并初始化

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/orchestrate.mjs" validate --plan .tmp/craft/<effort>/orchestration/plan.json
node "${CLAUDE_PLUGIN_ROOT}/scripts/orchestrate.mjs" init --plan .tmp/craft/<effort>/orchestration/plan.json --workspace .tmp/craft/<effort>/orchestration
```

### Step 3: 调度循环

```bash
node scripts/orchestrate.mjs next --workspace .tmp/craft/<effort>/orchestration
node scripts/orchestrate.mjs claim --workspace <ws> --task <id> --owner <worker-name>
```

对每个 runnable task：

1. `claim` 拿租约（超过 `maxConcurrency` 会被拒绝）；把 `scopedGoal` + `acceptance` + `pathsAllowed` + handoff 契约作为完整 prompt 交给 worker（独立 worktree / 独立上下文）。
2. 长任务定期 `heartbeat` 续租；租约过期后任务可被重新 claim。
3. worker 完成后写 `handoffs/<task-id>.md`：做了什么、改了哪些文件、跑了什么检查、结果、剩余风险、上下文指针。
4. `record --task <id> --status done --owner <worker-name> --handoff handoffs/<id>.md --changed-files <a,b>`。
   - handoff 文件必须真实存在；
   - 声明了 `pathsAllowed` 时 `--changed-files` 必填，越界会被拒绝；
   - 依赖只有在目标与其所有 verifier 都 done 后才放行。
5. 再跑 `next`，直到没有 runnable。

失败：`record --status failed --blocked-by <原因> --note <说明>`，原因为 `capability | quota | credential | authorization | environment | other`。planner 决定重试、拆小或升级给人。不要静默跳过。

- `capability`、`quota`、`environment`：告诉用户当前宿主做不了及原因。是否把任务改指给其他宿主，由用户在计划里决定。
- `credential`、`authorization`：任务转为**人工持有**，任何 agent（包括其他宿主）都 `claim` 不了，只能由用户本人 `--owner human --resolve-block` 解除。写入门因疑似凭据拦截时，提示用户自行执行 `craft-trust approve-credential --root .` 后在原宿主继续。
- 宿主拒绝某个操作后，**不要**把同一件事交给另一个宿主重做，也不要自行 `--resolve-block`。换执行端不改变这件事该不该做。

### Step 4: 验证与合并

- verifier 任务逐条核对 acceptance；不通过就把 worker 标 failed 并写原因。
- merger 任务把通过的 worker 分支合并回 `integrationBranch`；冲突或测试失败就拒绝合并。
- 全部通过后，在 `integrationBranch` 上跑一次 `sc-review`/`sc-audit`；修复发现时开 fresh worker，不在原 ticket 上叠改。
- 人做最终 review 与合并；agent 不得自动合并。合并后清理 implementer worktree、写 PR body、标记 ready。
- 最后 `status` 输出计数、租约、待验证项；`render` 输出 mermaid 图便于复盘。

完整 Git/PR/清理协议见 [`references/orchestration-protocol.md`](../../references/orchestration-protocol.md)。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "直接开十个 agent 并行更快" | 没有 ticket graph 和路径边界，并行只会制造冲突和返工 |
| "worker 之间互相说一下就行" | 横向通信会产生隐式共享状态；handoff 向上传递才是可审计的 |
| "verifier 可以省，worker 自己说完成了" | 没有独立验证的「完成」是自我声明，不是结果；依赖会一直等 verifier |
| "先标 done，handoff 之后再补" | `record done` 要求 handoff 文件已存在；先标 done 会被拒绝 |
| "failed 直接改成 done 就行" | 状态机只允许 running→done；重试要重新 claim，done 是终态 |
| "合并让 agent 做，省时间" | 合并是人的决定；agent 自动合并会把冲突和风险藏起来 |

## Red Flags

- plan 有环、缺 acceptance、或 task 没有路径边界。
- 跳过 `claim` 直接 `record`，或租约过期后没有重新 claim。
- worker 直接修改了 `pathsAllowed` 之外的文件，或在 `--changed-files` 里漏报。
- 没有 verifier，且改动不是纯文档/配置；或 verifier 未 done 就把依赖放行。
- 把 failed 的任务标成 done 继续往下跑；或 done 之后试图重新打开。
- agent 自动合并；合并后没有清理 worktree。
- `state.json` 出现版本冲突时忽略 `--expected-version` 直接覆盖。

## Verification

- [ ] plan 通过 `validate`，无环、字段齐全
- [ ] 每个 runnable task 先 `claim`；长任务有 `heartbeat`
- [ ] 每个 worker 有独立上下文/工作区
- [ ] 每个 done 任务有真实 handoff 文件与 `--changed-files`
- [ ] verifier 逐条核对了 acceptance，且依赖等到了 verifier done
- [ ] merger 合并到 `integrationBranch` 后跑过集成 review
- [ ] 人做最终 review 与合并；worktree 已清理
- [ ] `status` 计数、租约、待验证项与实际一致

## See Also

- `references/orchestration-protocol.md` — Git/PR/worktree/merger 的宿主执行协议
- `sc-plan` — 产出 ticket graph
- `sc-tdd` — worker 在每个切片内仍按 TDD 实现
- `sc-review` / `sc-audit` — 集成分支的最终审查
- `sc-implement-graph` — 本 skill 的实现式别名命令
- `scripts/orchestrate.mjs` — 调度脚本
- Craft 的 `craft-common-base/workflow-graph` — 图载体的公共实现（依赖 DAG + feedback edge + human gate）。本 skill 的 ticket graph 遵守同一组规则（依赖无环、循环必须有界），但 `orchestrate.mjs` **不使用**该载体：运行态由本 skill 自己的 plan / 租约文件管理。两者只在规则层一致，不是同一实现
- `references/quality-gates.md` — monorepo 用 `affected-packages.mjs` 先圈定受影响包，再拆 worker
- DSH Timeline（`timeline_tree` / `timeline_tasks` / `timeline_pull` / `timeline_read` / `timeline_reply`）— 宿主侧任务树/报告/讨论的投影；`plan.json`/`state.json` 仍是唯一事实源，Timeline 只展示，`timeline_reply` 只回复讨论，不参与 handoff、verifier 或完成判定
