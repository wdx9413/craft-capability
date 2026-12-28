# 实现式任务图编排协议（sc-implement-graph / sc-orchestrate）

本文件补齐原 `implement-spec` 式工作流中**脚本不负责、必须由宿主执行**的部分。`scripts/orchestrate.mjs` 只做确定性状态管理：校验图、发租约、记录状态、门禁依赖、渲染状态。它**不启动代理、不写 Git、不合并、不清理 worktree**。

## 1. 计划格式

将人工确认的 `plan.json` 传给 `init --plan`。默认工作区是当前工作树私有运行目录下的 `orchestration/`，命令返回的 `workspace` 即下文的 `<ws>`。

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
      "host": "claude",
      "scopedGoal": "实现 X，边界是 ...",
      "pathsAllowed": ["src/x/**"],
      "acceptance": ["测试通过", "不修改 src/y/"],
      "blockedBy": []
    },
    {
      "id": "T2",
      "type": "worker",
      "host": "codex",
      "model": "<model-id>",
      "scopedGoal": "实现 Y，边界是 ...",
      "pathsAllowed": ["src/y/**"],
      "acceptance": ["测试通过"],
      "blockedBy": []
    },
    {
      "id": "V1",
      "type": "verifier",
      "verifies": "T1",
      "host": "antigravity",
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
- `baseBranch` 与 `integrationBranch` 只用于校验和展示。脚本只读查询 Git 变更，分支操作由宿主在授权范围内执行。
- `host` 可选，取 `codex | claude | antigravity | human | auto`，在计划里**事前**指定由谁执行。未声明时继承 `--host`；两者都没有时为 `auto`，脚本不替用户猜宿主。`human` 表示该任务由用户本人完成，不出现在派给 agent 的任务单里。
- `model` 可选，且必须与一个明确的 agent 宿主（`codex`、`claude`、`antigravity`）同时声明；`human`、`auto` 或未声明 `host` 时带 `model` 会被 `validate` 拒绝。
- 脚本不根据执行结果改派宿主：任务去哪个宿主只由计划决定。

## 2. 状态机与命令

```text
pending -> running (claim / record running)
running -> done (requires existing handoff; pathsAllowed requires changed files)
running -> failed
failed  -> running (retry; claim)      refused while the task is held for a person
failed  -> pending (record --status failed --resolve-block --owner human)
done    -> terminal
```

```bash
node scripts/orchestrate.mjs validate --plan plan.json
node scripts/orchestrate.mjs init --plan plan.json --root .
node scripts/orchestrate.mjs next --workspace <ws> [--limit N]
node scripts/orchestrate.mjs claim --workspace <ws> --task T1 --owner worker-a --ttl-seconds 900
node scripts/orchestrate.mjs heartbeat --workspace <ws> --task T1 --owner worker-a
node scripts/orchestrate.mjs release --workspace <ws> --task T1 --owner worker-a
node scripts/orchestrate.mjs record --workspace <ws> --task T1 --status done --owner worker-a \
  --handoff <ws>/handoffs/T1.md --changed-files src/x/a.ts,src/x/b.ts
node scripts/orchestrate.mjs record --workspace <ws> --task T1 --status failed --owner worker-a \
  --blocked-by capability --note "宿主没有 apply_patch"
node scripts/orchestrate.mjs status --workspace <ws>
node scripts/orchestrate.mjs render --workspace <ws>
```

- `state.json` 带 `version`；`record/claim` 可传 `--expected-version` 拒绝基于旧版本的写入。
- 状态写入使用锁文件 + 临时文件原子替换；租约过期后任务可被重新 claim。
- `init` 记录 `--root`（默认当前目录），按各任务的 `worktreePath` 确定核验目录。`record --status done` 省略 `--root` 时沿用该目录，拒绝换用无关目录。`--force` 不能代替有效租约和非空交接文件。

### 阻断原因

任务因故做不下去时，用 `record --status failed --blocked-by <原因> --note <说明>` 记录结构化原因；`--blocked-by` 必须带 `--note`。`--force` 可对 pending 任务登记阻断。

| 原因 | 含义 | 之后由谁处理 |
|---|---|---|
| `capability` | 当前宿主缺工具、能力或插件 | 用户决定：改计划把任务指给其他宿主，或修好环境后重新 `claim` |
| `quota` | 配额、限流 | 等待后重新 `claim`，或在计划里指给其他宿主 |
| `credential` | 需要使用凭据、以某个身份行事 | **只能由用户本人处理** |
| `authorization` | 需要尚未获得的授权（推送、发布等） | **只能由用户本人处理** |
| `environment` | 环境、依赖故障 | 修复后重新 `claim` |
| `other` | 以上都不是 | planner 判断 |

`credential` 与 `authorization` 的任务处于**人工持有**状态：不出现在 `next` 和 `spawn-plan`，任何 `owner` 的 `claim` 都被拒绝，换一个宿主认领同样被拒绝。只有用户本人执行下面的命令才解除，解除后任务回到 `pending`，仍然去计划指定的宿主：

```bash
node scripts/orchestrate.mjs record --workspace <ws> --task T1 --status failed --owner human \
  --resolve-block --note "已确认该凭据授权本项目使用"
```

脚本是确定性状态机，无法核实操作者身份，`--owner human` 是约定而非认证；不要替用户执行这条命令。`status` 的 `needsHuman` 列出等待本人处理的任务及原因。

### 宿主任务单

用 `craft-orchestrate next --spawn-plan --root DIR [--workspace DIR] [--host codex|claude|antigravity|auto]` 查看可领取任务。每个任务的去向按 **任务自身的 `host` → `--host` → `auto`** 解析，结果写在 `items[].host`，`--host` 只是未声明 `host` 时的默认值。`--limit` 不能扩大计划并发上限。`items` 提供 `host`、可选 `model`、`worktreePath`（默认当前根）、`pathsAllowed`、`acceptance`、可选 `acceptanceCommands`、依赖、`claimArgv`、`recordDoneArgv`，以及指向该宿主的 `handoffArgv`（`craft-handoff rollover` 的参数数组，`<session-id>` 为占位符）和等价的 `handoffCommand`。`human` 任务放在 `humanTasks`，带步骤和回填参数，不派给任何 agent。先核对路径及每个任务的权限范围；验收命令仅为计划数据，不自动执行。宿主按参数数组调用，替换交接和文件占位符，不拼接成 shell 命令。

领取后以同一 `--owner` 提交结果，过期先重新领取。`record --status done` 需要非空交接文件。指定 `--root` 为该代理的独立工作树；存在工作区差异时，`--changed-files` 必须与 Git 暂存、未暂存及未跟踪文件匹配，重命名含原路径；已提交内容仍需宿主核对提交范围。验证器和合并者分开验收。

## 3. 宿主执行的 Git 协议（原 implement-spec 语义）

脚本不执行以下动作；宿主/agent 必须按顺序做，并把证据写进 handoff：

1. **创建集成分支。** 从 `baseBranch` 创建 `integrationBranch`。涉及推送、PR、合并、清理等动作时须先核对用户授权。
2. **每票一个 worktree/branch。** worker 在独立 worktree 中工作；开始前确认基于 `integrationBranch`，基线不符时停下核对，保留已有改动。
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