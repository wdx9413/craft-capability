# Super Code 工作流

配套 [`super-code-design.md`](../docs/design/super-code-design.md) 第 5 章。本文件是 `super-code` router 在需要展开流程时读取的参考，不常驻上下文。

## 分支

```text
入口
  ├─ 需求模糊       -> sc-grill -> (可选 prototype) -> sc-spec -> sc-tickets -> sc-tdd
  ├─ 需求清楚且小   -> 直接 sc-tdd（在 spec 的 Skipped stages 写明跳过）
  ├─ 已有 issue/告警 -> triage / 诊断 -> 定位后回到上两条之一
  └─ 超大且雾状     -> wayfinder -> 决策 tickets -> 分阶段 sc-grill

公共尾部：sc-tdd -> sc-review -> deliver(PR + human QA)
跨 session：handoff（上下文压缩前或换人时）
```

## 阶段与门

| 阶段 | 技能 | 人的门 | 产物 |
| --- | --- | --- | --- |
| classify | `sc-classify` | 确认档位或纠正 | tier + 理由 |
| guard | policy | 确认受保护路径与 hard gate | `.super-code/policy.json` |
| grill | `sc-grill` | 回答决策、确认共识 | 术语增量、模型草案 |
| model | `sc-model` | 确认模型语义（L2+ 硬门） | 聚合目录、逻辑 ER、状态机、物理 ERD |
| spec | `sc-spec` | 确认 seam；命中风险面时确认 Stability / Threat 结论 | `spec.md` |
| tickets | `sc-tickets` | 确认粒度与依赖 | `issues/NN-*.md` |
| tdd | `sc-tdd` | 过程中可纠偏 | 代码、测试、commit |
| review | `sc-review` | 合并与产品判断；命中风险面时看 Security 轴 | review report |
| audit | `sc-audit` | 深度审计结论与分歧 | `reviews/audit.md` |
| loop | `sc-loop` | 确认任务提示、完成条件与上限 | `.super-code/loop/state.json` |
| autopilot | `sc-autopilot` | 确认计划、预算与轮数上限；升级四种情况 | `.super-code/autopilot/state.json` 与 `report.md` |
| orchestrate | `sc-orchestrate` | 确认 plan 与合并 | `orchestration/plan.json`、`state.json` |
| deliver | — | QA、批准、合并 | PR、release note |
| retro | `sc-retro` | 选择是否晋升 | learning candidates |
| learn | `sc-learn` | 批准晋升 | defect / learning record |

loop 阶段的有界迭代语义与 Craft 图载体的关系，见中立用例表 [`loop-parity-cases.json`](loop-parity-cases.json)：`loop.mjs` 逐条 replay 这批用例，分 `shared`（两层共有）与 `loop-only`（仅 loop.mjs 有）两层；graph 侧的映射规则记录在表里，适配器尚未实现。loop 侧的 replay 测试是 `scripts/test-loop-parity.mjs`。

## 工程检查

`sc-spec` 与 `sc-review` 按本次改动的触发面读 [`engineering-checks.md`](engineering-checks.md) 的对应小节（安全 / 稳定性 / 性能 / 可观测性 / 契约 / 迁移 / 测试有效性），不要通读。未命中的小节在 spec 里写 `N/A: <理由>`。

## 三条入口

| 入口 | 什么时候 | 第一步 | 不做什么 |
| --- | --- | --- | --- |
| 故障诊断 | 线上/测试失败，原因未知 | 复现、二分、定位 | 不在根因未知时改代码 |
| triage | 一堆 issue/告警要排序 | 分类、去重、估影响 | 不对单个问题做设计 |
| prototype | 需求清楚但技术路径未知 | 一次性代码验证 | 不把 prototype 当实现提交 |

## handoff 格式

执行工具：`node scripts/handoff.mjs generate --root . --reason <context-threshold|compact|manual|handover>`（尖括号表示从四个取值中选一个，不要照抄竖线），产出 `.scratch/super-code-handoff/handoff.md` 与索引 `.super-code/handoff-index.json`。新会话由 `hooks/bootstrap.mjs` 在 SessionStart 自动注入续作指针（先读交接清单，不要从零重做）。**handoff.md 正文用 `super-code.handoff.v1` frontmatter；索引另用 `{schema,path,status,generated_at,reason}`，其中 path 是相对 root 的交接文件路径**。下方格式仅作人工阅读对照，**不得再手写为交接入口**。

```text
.scratch/super-code-handoff/handoff.md  （由 handoff.mjs 生成，不要手写）
  schema: super-code.handoff.v1 (+ reason/status/generated_at/tier/branch/head)
  ## Goal          这次要达成什么
  ## Done          已完成（带 commit / ticket 编号）
  ## Next          下一步的具体动作
  ## Decided       已定但未写进 ADR 的决策
  ## Open          未决问题
  ## Watch out     已知的坑
  ## Context snapshot（自动采集：git/loop state/policy/spec 路径）
```

上下文用量达到 `SC_CONTEXT_THRESHOLD`（默认 0.8）时，`hooks/context-guard.mjs` 会 block 并要求先生成交接清单；完成后用 `node scripts/handoff.mjs clear --root .` 归档。详见 `references/skill-tools.md`。

## 跳过规则

任何被跳过的阶段都要写原因，写进 spec 的 `Skipped stages` 或 PR body：

```text
Skipped: sc-tickets（单 ticket，无需拆）, sc-model（无实体变更）
```

沉默跳过等于删掉流程。
