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

## 任务边界与恢复

| 事件 | 处理方式 |
| --- | --- |
| 新需求或明确结束本任务 | 建议开空白会话。旧任务交接、审批与发布授权不带入新需求。 |
| 原任务进入新模块 | 依赖前序契约时保留接口、约束和待验证项。切换工作树后由 Agent 在目标树写入已确认的要点。 |
| 连续两次出现相同的验证错误 | 核对最新失败记录和错误摘要，先验证新的根因假设。原有质量门仍生效。 |
| 同一提交下改动文件从至少四个降到原来的四分之一或更少 | 提示核对是否回滚。文件数变化不能证明执行过回滚。 |
| 用户指出遗忘约束、误用旧代码或刚走过弯路 | 先打开磁盘文件核对，更新约束和踩坑，再建议接续。 |
| 用户接受交付 | 区分本地验证、独立验收、合入、配置或迁移、部署和真实运行。逐项标注证据或未验证原因。 |

### 自动保存什么

首次确定计划、用户更正、模块交接、回滚和收尾时，Agent 用 `craft-handoff.mjs brief --from-session ID --data '<已确认事实>'` 更新业务语义。Hook 从任务台账、计划、工作区状态和验证回执补充事实。用户输入仅匹配以「目标」「禁止」「必须」等开头的短句。对长文本、敏感信息和复杂语义，由 Agent 核对后补充安全摘要。不会复制原始对话和工具日志。四段交接如下。

1. **目标与进度** 记录当前目标、完成事实和验证范围。
2. **核心文件** 列出关键路径，恢复时从磁盘重读。
3. **硬约束与踩坑** 保留权限边界、不可更改项和已证伪的做法。
4. **下一步** 给出可执行动作和验收条件。缺少信息时标明待核对。

### 怎么继续

同一任务随时调用 `craft-rollover`。自动提醒或「准备交接」只准备。「换个会话继续」先刷新交接，再创建全新线程。原工作区由 SessionStart 按会话保存，缺失时可用 `--workspace` 明确指定。当前目录用 `--root`，额外仓库用 `--repos`，普通目录、单仓和多仓均可。不要枚举无关工作树。

新会话在原工作区用实际会话标识接管。一次性凭据有效期 30 分钟，接管时核对快照摘要与仓库指纹，对受管任务按顺序锁定台账，保存检查点后转移租约。普通错误会撤销已经写入的台账。跨仓异常断电不保证原子性，遇到遗留锁或状态不一致先停止写入并逐仓用 doctor 复核。启动失败时旧会话保留租约，启动结果不明时先查状态，避免重复启动。旧版共享索引仅在显式设置 SC_LEGACY_HANDOFF=on 时启用。

恢复时核对工作目录、分支、HEAD、未提交差异、任务归属、最新用户指令和有效审批。交接只供参考，过期的通过记录不能替代当前差异的验证。不同需求从空白会话开始，重新确认范围。用户可忽略提醒继续工作。

## 跳过规则

任何被跳过的阶段都要写原因，写进 spec 的 `Skipped stages` 或 PR body：

```text
Skipped: sc-tickets（单 ticket，无需拆）, sc-model（无实体变更）
```

沉默跳过等于删掉流程。
