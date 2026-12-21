# Skill 编写 TDD 协议

> 借鉴 Superpowers / Anthropic skill-creator 的 eval 驱动迭代思路，结合 craft-super-code 的行为评测基础设施。

## 1. 总则

编写或修改 `SKILL.md` 之前，必须用 **baseline pressure test** 建立对照基线，然后以最小修改迭代，再用 micro-test 和无指引对照验证效果。所有评测数据写入 `.tmp/craft/skill-evals/`，不污染源目录。

## 2. 流程

### 2.1 步骤 0 — 准备评测沙箱

```bash
# 在仓库根目录执行
mkdir -p .tmp/craft/skill-evals/sc-<skill-name>
```

### 2.2 步骤 1 — Baseline Pressure Test（无 skill 基线）

在 **不带目标 skill** 的场景下，用 `evals/cases/<skill-name>.json` 中的 `trigger.positive` prompts 跑一次 `--baseline` 评测：

```bash
node scripts/run-behavioral-evals.mjs \
  --root . \
  --tier 2.5 \
  --adapter scripts/eval-adapters/claude.mjs \
  --trials 3 \
  --baseline \
  --filter sc-<skill-name> \
  --json \
  > .tmp/craft/skill-evals/sc-<skill-name>/baseline.json
```

记录每个 prompt 的 `baselineRate`（无 skill 时的触发率）和 agent 的 **失败原话**（`trials[].error` 或 `skillsUsed` 为空时的输出片段）。这是后续判断 skill 是否真正有效的对照。

### 2.3 步骤 2 — 最小修改

基于 baseline 结果，只修改 `SKILL.md` 中 **能解释失败原因** 的部分：

| 失败类型 | 修改策略 |
| --- | --- |
| 纪律失败（agent 不加载 skill / 加载了不用） | 加 **禁止规则 + 反合理化表**（见 §4.1） |
| 形状失败（加载了但输出结构不对） | 加 **正面配方 / 契约**（见 §4.2） |
| 遗漏（某些场景没覆盖） | 加 **模板槽位**（见 §4.3） |
| 条件行为（某些前置条件才触发） | 加 **可观察谓词**（见 §4.4） |

### 2.4 步骤 3 — 带 skill 场景复测

```bash
node scripts/run-behavioral-evals.mjs \
  --root . \
  --tier 2.5 \
  --adapter scripts/eval-adapters/claude.mjs \
  --trials 3 \
  --filter sc-<skill-name> \
  --json \
  > .tmp/craft/skill-evals/sc-<skill-name>/with-skill.json
```

对比 `with-skill.json` 和 `baseline.json` 的 `rate` 差异（lift）。

### 2.5 步骤 4 — Micro-test（5+ 次）

对 `trigger.positive` 中 **每个** prompt 至少跑 5 次 trial，记录方差：

```bash
node scripts/run-behavioral-evals.mjs \
  --root . \
  --tier 2.5 \
  --adapter scripts/eval-adapters/claude.mjs \
  --trials 5 \
  --filter sc-<skill-name> \
  --json \
  > .tmp/craft/skill-evals/sc-<skill-name>/micro-test.json
```

### 2.6 步骤 5 — 无指引对照（No-guidance Control）

用 `--blind` 模式跑一次，确认 trigger 判定不依赖 `SKILLS_USED` 自报：

```bash
node scripts/run-behavioral-evals.mjs \
  --root . \
  --tier 2.5 \
  --adapter scripts/eval-adapters/claude.mjs \
  --trials 3 \
  --blind \
  --filter sc-<skill-name> \
  --json \
  > .tmp/craft/skill-evals/sc-<skill-name>/blind-control.json
```

### 2.7 步骤 6 — 人工读每条命中

打开 `.tmp/craft/skill-evals/sc-<skill-name>/micro-test.json`，逐条检查：

1. `skillsUsed` 是否包含 `sc-<skill-name>`
2. `trials[].error` 是否有可归因的失败模式
3. `rate` 是否 ≥ `--min-trigger-rate`（默认 0.6）
4. 方差：同一 prompt 多次 trial 的 `ok` 是否一致

## 3. 输出与存储

所有评测产物放在 `.tmp/craft/skill-evals/sc-<skill-name>/` 下：

| 文件 | 内容 |
| --- | --- |
| `baseline.json` | 步骤 1 的 `--baseline` 结果 |
| `with-skill.json` | 步骤 3 的带 skill 结果 |
| `micro-test.json` | 步骤 4 的 5+ 次 micro-test |
| `blind-control.json` | 步骤 5 的 `--blind` 对照 |
| `summary.md` | 人工读条后的结论（可选） |

## 4. SKILL.md 正文编写规范

### 4.1 纪律失败 → 禁止 + 反合理化表

当 agent 加载了 skill 但行为偏离时，在 SKILL.md 中加 **禁止规则** 和 **反合理化表**：

```
## 禁止
- 不要在没有确认 seam 的情况下开始实现
- 不要在红绿循环内做重构

## 反合理化
| 常见借口 | 为什么不行 | 正确做法 |
| --- | --- | --- |
| "先写个 prototype 验证" | 这超出了 skill 的范围 | 先完成当前 ticket |
| "顺手重构一下" | 红绿循环内重构会引入无关变更 | 等绿之后进入独立重构阶段 |
```

### 4.2 形状失败 → 正面配方 / 契约

当 agent 加载了 skill 但输出结构不对时，在 SKILL.md 中加 **正面配方**（应该做什么）和 **契约**（输入/输出格式）：

```
## 正面配方
1. 先读 spec.md 确认 seam
2. 写一条只走公共接口的失败测试
3. 写最小实现使测试通过
4. 确认无重构动作

## 契约
- 输入: spec.md 中的 seam 定义
- 输出: tests/ 下的测试文件 + src/ 下的实现文件
```

### 4.3 遗漏 → 模板槽位

当某些场景没被覆盖时，在 SKILL.md 中加 **模板槽位**：

```
## 模板
- [ ] 已确认 seam: <seam 路径>
- [ ] 测试文件: <tests/xxx.test.ts>
- [ ] 实现文件: <src/xxx.ts>
- [ ] 测试运行失败（红）: <确认>
- [ ] 实现通过测试（绿）: <确认>
```

### 4.4 条件行为 → 可观察谓词

当某些行为只在特定前置条件下触发时，在 SKILL.md 中加 **可观察谓词**：

```
## 触发条件（Use when...）
- 用户提到 "红绿循环"、"测试先行"、"TDD"、"先写测试"
- 用户提到 "seam 确认了" 或 "spec 有了"
- 用户提到 bug 修复且要求先写复现测试

## 不触发
- 代码写完了，帮我对 diff 做双轴审查 → sc-review
- 把澄清结果写成短 spec → sc-spec
- 把 spec 拆成 ticket → sc-tickets
```

### 4.5 description 只写触发条件

`SKILL.md` 顶部的 `description` 字段 **只写 "Use when..." 触发条件**，不总结 workflow：

```
Use when 用户提到 "红绿循环"、"测试先行"、"TDD"、"先写测试"、"seam 确认了"、"spec 有了"、"bug 先写测试"。
```

### 4.6 正文长度限制

- SKILL.md 正文 **< 500 行 / < 20000 bytes**
- 长参考内容放 `references/` 目录下，SKILL.md 中按需引用
- 脚本优于内联代码：能用 `scripts/` 下脚本完成的，不在 SKILL.md 中写内联代码

## 5. 与现有 evals 对接

### 5.1 evals/cases 的 trigger prompts

每个 skill 的 `evals/cases/sc-<name>.json` 中已定义 `trigger.positive` 和 `trigger.negative` prompts。编写 SKILL.md 时应确保：

1. `trigger.positive` 中的 prompt 能触发该 skill
2. `trigger.negative` 中的 prompt **不** 触发该 skill（避免误触发）
3. 至少有一个 `top_k === 1` 的 prompt 用于精确判定

### 5.2 run-behavioral-evals --blind 与 --baseline

- `--blind` 模式：不告诉 agent 这是评测、不给 skill 列表、不要求自报 `SKILLS_USED`，trigger 判定只用真实 `tool_use` 事件。用于验证 trigger 是否真正依赖 skill 内容而非评测提示。
- `--baseline` 模式：对每个 trigger positive prompt 额外跑一次 `skills: []`（无 skill 加载）的 blind trial，报告 `baselineRate`（单次基线 trial，0 或 1）和 `lift`（rate - baselineRate）。用于量化 skill 的实际贡献。

### 5.3 对接命令

```bash
# 带 skill 评测
node scripts/run-behavioral-evals.mjs --root . --tier 2.5 --adapter scripts/eval-adapters/claude.mjs --trials 5 --filter sc-<name> --json

# 无 skill 基线
node scripts/run-behavioral-evals.mjs --root . --tier 2.5 --adapter scripts/eval-adapters/claude.mjs --trials 5 --filter sc-<name> --baseline --json

# 盲测对照
node scripts/run-behavioral-evals.mjs --root . --tier 2.5 --adapter scripts/eval-adapters/claude.mjs --trials 3 --filter sc-<name> --blind --json
```

## 6. 引用真实脚本与路径

| 脚本 | 路径 | 用途 |
| --- | --- | --- |
| 行为评测运行器 | `scripts/run-behavioral-evals.mjs` | 跑 Tier 2.5/3 评测 |
| 评测测试 | `scripts/test-behavioral-evals.mjs` | 验证评测运行器 |
| Claude 适配器 | `scripts/eval-adapters/claude.mjs` | Claude Code 适配器 |
| Codex 适配器 | `scripts/eval-adapters/codex.mjs` | Codex 适配器 |
| 用例定义 | `evals/cases/sc-<name>.json` | 每个 skill 的 trigger/eval 定义 |
| 技能工具表 | `references/skill-tools.md` | skill → 工具登记 |
| 工作流 | `references/workflow.md` | 阶段与门、跳过规则 |

## 7. 验收清单

在声明 SKILL.md 编写完成前，确认：

- [ ] baseline.json 已生成，记录了无 skill 时的失败原话
- [ ] with-skill.json 已生成，rate 相比 baseline 有提升
- [ ] micro-test.json 已生成，每个 prompt ≥ 5 次 trial
- [ ] blind-control.json 已生成，trigger 不依赖自报
- [ ] SKILL.md description 只写 "Use when..."，不总结 workflow
- [ ] SKILL.md 正文 < 500 行 / < 20000 bytes
- [ ] 长参考内容已移至 `references/` 目录
- [ ] 无内联代码，使用 `scripts/` 下的脚本
- [ ] `evals/cases/sc-<name>.json` 的 trigger prompts 与 SKILL.md 一致