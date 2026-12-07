---
description: 实现式任务图编排入口：等价于 /sc-orchestrate，按 implement-spec 语义跑完整实现流程。
---

# /sc-implement-graph

这是 `/sc-orchestrate` 的实现式别名。用于**已经拆好 ticket graph、准备并行实现整份 spec** 的任务；它不新增第二套调度器。

调用 `sc-orchestrate` skill：见 `${CLAUDE_PLUGIN_ROOT}/skills/sc-orchestrate/SKILL.md`，完整 Git/worktree/merger/PR 协议见 `${CLAUDE_PLUGIN_ROOT}/references/orchestration-protocol.md`。

## 与 /sc-orchestrate 的关系

- 同一个 skill、同一个 `scripts/orchestrate.mjs`、同一份 `plan.json`/`state.json`。
- 本命令只是让“按实现图推进整份 spec”这个意图有独立入口，不改变任何状态机语义。
- 不允许同时维护两套 `plan.json`；已有 orchestration workspace 时直接复用。