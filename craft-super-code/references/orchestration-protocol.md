# 实现式任务图编排协议（sc-implement-graph / sc-orchestrate）

本文件补齐原 `implement-spec` 式工作流中**脚本不负责、必须由宿主执行**的部分。`scripts/orchestrate.mjs` 只做确定性状态管理：校验图、发租约、记录状态、门禁依赖、渲染状态。它**不 spawn agent、不运行 git、不合并、不清理 worktree**。

## 1. 计划格式

`plan.json` 放在 `.tmp/craft/<effort>/orchestration/plan.json`：

```json
{
  "schema": 2,
  "goal": "<用户目标原文>",
  "baseBranch": "<configured-trunk>",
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
      "acceptance": ["测试通过", "不修改 src/y/"],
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

- `schema` 必须是 `2`；schema 1 的旧计划会被 `validate` 拒绝（本轮新增 `eligibility` 与必填 `integrationBranch`，属破坏性契约变更）。
- `eligibility` 七项必须齐全且为 `true`（`finalReviewOwner` 为 `"human"`）；这是 opt-in 硬门，不是建议。
- `type` 只能是 `worker | verifier | planner | merger`。
- `verifier` 必须声明 `verifies`；`merger` 必须声明 `merges`。
- `blockedBy` 必须无环；依赖只有在**目标与它的所有 verifier 都 done** 后才算满足。
- `pathsAllowed` 一旦声明，worker 标 done 时必须提供 `--changed-files` 且全部落在范围内。
- `maxConcurrency` 限制同时持有租约的任务数；`next --limit` 可临时收窄。
- `baseBranch` 与 `integrationBranch` 只是被校验和展示，脚本不执行 git。

## 2. 状态机与命令

```text
pending -> running (claim / record running)
running -> done (requires existing handoff; pathsAllowed requires changed files)
running -> failed
failed  -> running (retry; claim)
done    -> terminal
```

```bash
node scripts/orchestrate.mjs validate --plan plan.json
node scripts/orchestrate.mjs init --plan plan.json --workspace .tmp/craft/<effort>/orchestration
node scripts/orchestrate.mjs next --workspace <ws> [--limit N]
node scripts/orchestrate.mjs claim --workspace <ws> --task T1 --owner worker-a --ttl-seconds 900
node scripts/orchestrate.mjs heartbeat --workspace <ws> --task T1 --owner worker-a
node scripts/orchestrate.mjs release --workspace <ws> --task T1 --owner worker-a
node scripts/orchestrate.mjs record --workspace <ws> --task T1 --status done --owner worker-a \
  --handoff <ws>/handoffs/T1.md --changed-files src/x/a.ts,src/x/b.ts
node scripts/orchestrate.mjs status --workspace <ws>
node scripts/orchestrate.mjs render --workspace <ws>
```

- `state.json` 带 `version`；`record/claim` 可传 `--expected-version` 拒绝基于旧版本的写入。
- 状态写入使用锁文件 + 临时文件原子替换；租约过期后任务可被重新 claim。
- `record --status done` 要求 handoff 文件真实存在；`--force` 只用于人工纠正，不用于绕过验收。

## 3. 宿主执行的 Git 协议（原 implement-spec 语义）

脚本不执行以下动作；宿主/agent 必须按顺序做，并把证据写进 handoff：

1. **创建集成分支。** 从 `baseBranch` 创建 `integrationBranch`。有 issue tracker 时，在第一次合并后开 draft PR。
2. **每票一个 worktree/branch。** worker 在独立 worktree 中工作；开始前确认基于 `integrationBranch`，否则 reset 到它。
3. **票内先 TDD。** worker 调用 `sc-tdd`，在确认的 seam 上红绿循环；只改 `pathsAllowed` 内文件。
4. **汇报前合并集成分支最新提交。** worker 在自己分支上 merge `integrationBranch` 的最新 tip，解决冲突后再报 done。
5. **merger 任务。** `type: merger` 的任务把已完成 worker 的分支合并回 `integrationBranch`；失败则记录 `failed` 并交回 planner。
6. **最终 review。** 全部 worker/verifier 完成后，在 `integrationBranch` 上跑一次 `sc-review`（或 `sc-audit`），修复发现时开一个 fresh worker，不在原 ticket 上叠改。
7. **收尾。** 写 PR body（保留 closing 引用）、评论 review 报告、标记 ready；清理所有 implementer worktree。

每一步的完成标准写进对应 task 的 `acceptance`；没有可观察证据的 `done` 视为未完成。

## 4. Handoff 契约

`handoffs/<task-id>.md` 至少包含：

```text
Done:       做了什么（带 commit / ticket 编号）
Changed:    改了哪些文件（与 --changed-files 一致）
Checks:     跑了什么检查、结果、复跑命令
Open:       未决问题与剩余风险
Pointers:   spec / ticket / research notes / 上游 commit 的路径，不复制正文
```

跨 subagent 通信以**上下文指针**为主：指向 spec、ticket、研究笔记和 commit，不重复已经存在的正文。

## 5. 与 craft 平台编排的边界

craft 主仓已有 `craft_orchestration_*`（Agent Profile、lease/TTL、trial/evidence/outcome）与 `craft_task_graph_*`（Workbench 协作图）。本包的文件版编排是**可移植的轻量实现**，不写 Craft store、不产生 Trial。二者不要混用同一份 `state.json`：

- 在 Craft 管理的项目里，优先用 `craft_orchestration_*`；
- 在非 Craft/纯宿主项目里，用本协议；
- 需要把本协议的 plan 迁到 Craft 时，把 `tasks[]` 映射为 orchestration nodes，`pathsAllowed`/`acceptance` 保留在 node 元数据里。