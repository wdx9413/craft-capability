---
name: sc-tickets
description: Use when a spec is confirmed and seams are human-confirmed; splits it into vertical tracer tickets at .tmp/craft/<effort>/issues/NN-<slug>.md (target, acceptance, seam, blocked-by, not-do) and marks blocking edges before publishing. Boundary: does not write code, confirm seams, or publish without user approval of ticket granularity and dependencies. Part of the Super Code pack; model-invoked. 中文：把已确认的 spec 拆成垂直 tracer ticket 并标注阻塞关系；当 spec 与 seam 已确认、准备开工拆票时使用。
license: MIT
compatibility: Claude Code, Codex; writes .tmp/craft/ issues
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Write Edit
---

# sc-tickets: 把确认后的 spec 拆成垂直 tracer ticket

## Overview

`sc-tickets` 是 Super Code 的 ticket 阶段 skill（模型调用，非 router）。它把一份已确认的 spec 拆成若干**垂直 tracer bullet**：每条 ticket 是穿过必要层的一条窄而完整的路径，单独可 demo 或可验证，能放进一个 fresh context，并在文件顶部声明 `Blocked by`。

产物是本地 Markdown 票据：`.tmp/craft/<effort>/issues/NN-<slug>.md`，从 `01` 开始编号，永远是一份文件一条 ticket，不合并成单一文件。

每条 ticket 的字段：
- `target`：本条要达成什么（面向行为的目标，不是文件清单）
- `acceptance`：可直接映射成测试的验收条目
- `seam`：可观察行为的公共边界，测试只断言外部行为
- `blocked-by`：依赖的 ticket 编号，无依赖写 `none`
- `not-do`：明确的非目标，防止 scope creep

宽重构采用 **expand-contract**：先加新形式，批量迁移，最后删除旧形式。

## When to Use

用：
- spec 已确认，seam 已由人确认，要把工作拆成可独立验证的单元
- 需要标清票据之间的阻塞边缘，再交给实现阶段
- 用户要求在发布前确认 ticket 粒度与依赖关系

不用：
- spec 或 seam 尚未确认（先走 sc-spec，再来这里）
- 文案单文件小修，直接改即可，无需拆 ticket
- 替用户做粒度与依赖的决策（这项必须由人确认）

## The Process

### Step 1: 读 spec，划垂直切片

按 spec 的 acceptance criteria 和 seam 划分，每条 ticket 覆盖从入口到可观察行为的完整路径，不要按“层”拆（不要一条票做 controller、一条票做 service）。每条单独可 demo。

### Step 2: 写 ticket 字段

每条 ticket 必填：
- `target`：一句话行为目标
- `acceptance`：3–6 条可测试条目。每个设计点至少覆盖正常、边界、失败路径中的两类；失败路径必须显式列出，不能只写 happy path
- `seam`：公共边界签名或观察点
- `blocked-by`：ticket 编号或 `none`
- `not-do`：明确排除的范围

可选但推荐（可验证单元）：`unit_bracket: start=<绿态> -> change=<单一变更> -> check=<检查命令> -> end=<绿态>`。一条 ticket 展开成一个"绿态→单变更→检查→绿态"的括号；实现时每完成一个括号就跑 check，绿了才进下一个。`tickets-check.mjs` 对声明了该字段的 ticket 强制四段齐全；不声明时保持向后兼容。详见 `references/principles.md`「可验证单元序列」。

### Step 3: 标阻塞边缘

按依赖关系在 `blocked-by` 里引用前序 ticket。一条票只有全部前序 resolved 才算 unblocked，按编号从前往后实现。

### Step 4: 要求用户确认粒度与依赖

在发布票据（写入 `.tmp/craft/<effort>/issues/`）前，把拆分方案和阻塞边缘给用户看，确认：
- 粒度是否合适（不大不小，一条 ticket 一会话可完成）
- 依赖方向是否正确
- 有无遗漏的非目标（not-do）

用户确认后才落盘发布；不自动发布。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "spec 已经清楚，直接写代码，不用拆 ticket" | 没拆票，下一个 agent 会重新推断边界，实现会彼此重叠 |
| "按层拆票更清晰：先 controller 再 service" | 单层票不能单独 demo，阻塞边缘也看不清 |
| "blocked-by 写 none 更快，反正最后都能做" | 依赖不明会导致前序未完成时就开始后序工作，做废 |
| "不写 not-do，范围自然收得住" | 不写 not-do 就是默认 scope creep |

## Red Flags

- ticket 没有 `seam`，或 seam 指向私有实现
- `blocked-by` 形成环（循环依赖）
- 发布前未经用户确认粒度与依赖就落盘
- 一条 ticket 跨多个模块、无法在 fresh context 里验证
- 把宽重构当成一条票实施，没有 expand-contract 三阶段

## Verification

- [ ] 每条 ticket 都有 `target`、`acceptance`、`seam`、`blocked-by`、`not-do`
- [ ] 每条 acceptance 覆盖正常、边界、失败路径中的至少两类
- [ ] `blocked-by` 无环，且引用的编号都存在
- [ ] 每条 ticket 单独可 demo / 可验证，且能放进 fresh context
- [ ] 用户已确认粒度与依赖（记录在 spec 或 ticket 评论中）
- [ ] 宽重构若存在，已按 expand-contract 拆阶段
- [ ] 票据文件位于 `.tmp/craft/<effort>/issues/NN-<slug>.md`，从 01 开始

## See Also

- `super-code` — 路由与 ticket 阶段的入口
- `sc-spec` — ticket 的输入，seam 在此确认
- `sc-tdd` — 在确认的 seam 上按 ticket 红绿循环
- 使用方项目的 `docs/agents/issue-tracker.md`（如存在）— 本地 Markdown 票据约定；不是本包自带文件
