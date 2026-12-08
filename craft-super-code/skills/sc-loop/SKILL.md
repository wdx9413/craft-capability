---
name: sc-loop
description: 启动有界自迭代循环（Ralph 模式）：Stop hook 每轮把同一任务提示重新喂回，agent 看到自己上一轮的产出并一轮一轮改进，直到可观察的完成条件满足或达到 max_iterations（默认 10，硬上限 50）。常见完成条件是测试全绿、构建通过或生成物与 schema 一致。Use when 用户说 ralph、ralph-loop、自迭代、循环执行、用同一提示多轮打磨、反复迭代直到满足条件；只在用户明确要求时启动，不用于一次性操作、需要人类判断的设计决策、没有可观察完成条件的任务。
---

# sc-loop: 有界自迭代循环

## Overview

自迭代循环（Ralph 模式）：每轮结束时把**同一个任务提示**重新喂回，agent 在文件与 git 历史里看到自己上一轮的产出，逐轮改进。它适合「成功条件可观察、需要反复打磨」的任务，不适合需要人类判断的设计工作。

本 skill 在原始模式上加了三条硬约束：

1. **必须有限**：`max_iterations` 必须有值，默认 10，硬上限 50。不允许无限循环。
2. **必须可观察**：完成条件必须能用文件、测试、构建或命令结果验证，不能靠 agent 自我感觉。
3. **只能显式启动**：只有用户明确说「跑 ralph / 自迭代 / 循环做」才启动；agent 不得自行进入循环。

## When to Use

用：

- 用户明确要求自迭代循环（ralph / ralph-loop）。
- 任务有明确的完成条件：测试全绿、构建通过、生成物与 schema 一致。
- 需要多轮打磨的独立任务（greenfield 小工具、批量迁移、生成器适配）。

不用：

- 设计决策、需求澄清、架构取舍（需要人）。
- 一次性操作。
- 没有可观察完成条件的任务（会变成无限空转）。
- 需要跨会话或多人协作的任务。

## The Process

### Step 1: 确认三件事

启动前必须写清：

- **任务提示**：每一轮都原样喂回的文本，必须自包含。
- **完成条件**：可观察的检查（命令 + 预期结果），例如 `node --test` 全绿。
- **上限**：`max_iterations`，默认 10，最多 50。

任一项缺失就停下来问，不要猜。

### Step 2: 启动

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/loop.mjs" start --root . \
  --prompt "<任务提示>" --max 10 --promise "<完成条件>"
```

确认状态文件 `.super-code/loop/state.json` 已生成。

### Step 3: 工作，每轮做一件事

每一轮：

1. 读上一轮的产出（文件、git diff、测试结果）。
2. 选一个最关键的未完成项，做一次增量修改。
3. 跑完成条件的检查，记录实际结果。
4. 没完成就正常结束本轮；Stop hook 会把同一提示喂回。

不要在一轮里重写全部；不要声明未验证的完成。

### Step 4: 完成或停止

- 完成条件真的满足：`node scripts/loop.mjs done --root .`，然后结束。
- 用户要求停止 / 发现方向错误：`node scripts/loop.mjs stop --root .`。
- 达到上限：hook 自动停止并把状态标为 `exhausted`；向用户报告剩余未完成项。

### Step 5: 报告

结束时报告：迭代次数、每轮做了什么、最终测试/构建结果、剩余风险。不要只报「完成」。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "设成无限循环，反正完成会自动停" | 没有上限的循环会在方向错误时烧掉大量 token。默认 10，最多 50 |
| "我觉得完成了" | 完成必须用命令结果证明。`loop.mjs done` 之前先跑检查 |
| "这轮顺手把别的也改了" | 一轮一个增量；混在一起无法判断哪一步导致回归 |
| "循环里不用写测试" | 循环的收敛依赖可观察信号；没有测试就是在盲转 |

## Red Flags

- `max_iterations` 缺失、为 0 或超过 50。
- 完成条件不是命令或文件检查，而是「感觉差不多了」。
- agent 自己启动循环，用户没要求。
- 连续两轮没有任何文件或测试结果变化（空转），却继续跑。
- 声明完成但没跑完成条件的检查。

## Verification

- [ ] 用户明确要求过循环
- [ ] 任务提示自包含，完成条件是命令/文件检查
- [ ] `max_iterations` 在 1–50 之间
- [ ] 状态文件 `.super-code/loop/state.json` 存在且 `status=running`
- [ ] 完成时先跑检查再 `loop.mjs done`
- [ ] 报告了迭代次数、每轮改动、最终检查结果

## 与图载体的语义关系

`references/loop-parity-cases.json` 是一张**中立用例表**：同一批语义用例，本 skill 的 loop.mjs 逐条 replay；graph 侧的映射规则记录在表里，但 graph 适配器尚未实现，所以表目前只有 loop 侧的执行证据。表分两层——`shared`（两层共有，只覆盖「有界迭代」）与 `loop-only`（仅 loop.mjs 有：三态终止原因、退出码类别、文本保留）。graph 侧不需要满足 `loop-only`，也不需要满足 `shared` 之外的任何 loop 行为。

本 skill 的 replay 测试：

```bash
node scripts/test-loop-parity.mjs    # 逐条 replay 用例表
```

改动 `loop.mjs` 的终止条件、预算边界或退出码后必须重跑它。

## See Also

- `hooks/loop.mjs` — Stop hook，只在状态文件存在时生效
- `scripts/loop.mjs` — 状态管理（start/status/next/tick/done/stop）
- `scripts/test-loop-parity.mjs` — replay 测试（node:test）：把 `references/loop-parity-cases.json` 的用例逐条跑在 `loop.mjs` 上
- `references/loop-parity-cases.json` — 中立用例表：本 skill 的 loop.mjs replay 的语义用例；graph 侧映射规则已记录，适配器尚未实现
- `sc-tdd` — 循环里的每个增量仍应 test-first
- Craft 的 `craft-common-base/workflow-graph` — 图载体的公共实现（loop/retry/human gate 均有界，反馈边 `max_attempts ≤ 50`）。它与本 skill **不是同一套状态机**：只有「有界迭代」这一层等价，且轮数预算的忠实映射是 `max_attempts = M - 1`（`M = 1` 在图侧没有合法编码）。两边上限同为 50，但计的不是同一件事（反馈边遍历次数 vs 本 skill 的轮数）；缺省预算，以及「预算用尽 / 声明完成 / 取消」三态终止词汇都不同。共有层与仅 loop.mjs 有的期望分别记在用例表的 `shared` / `loop-only` 两层里
