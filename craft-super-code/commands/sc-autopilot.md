---
description: 按已确认的计划无人值守执行，记录裁决，失败时重修，达到预算或轮次上限就停下交接。换计划请用 --workspace 指定新的空目录。
---

# /sc-autopilot

按 `${CLAUDE_PLUGIN_ROOT}/skills/sc-autopilot/SKILL.md` 执行。每轮只做一件事，遇到不可逆操作先停下请人决定。

- 继续原计划：用原来的 `--root`、`--plan` 和 `--workspace` 再次执行 `start`。原先用默认工作区的，继续省略 `--workspace`。暂停前的任务进度、轮次、已用预算和裁决都会保留。
- 切换计划：先 `stop`，再用 `start --plan <新计划文件> --workspace <新的空目录>`。即使任务编号没变，调整验收要求也属于新计划。`--force` 不能让新计划接管旧工作区。
- `start` 被拒绝或 `next` 返回 `blocked` 时，不要派发任务或手改状态。先核对项目根目录、原计划和工作区里的 `plan.json`、`state.json`。
