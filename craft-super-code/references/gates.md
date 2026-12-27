# Super Code 门禁

配套 [`super-code-design.md`](../docs/design/super-code-design.md) §8.1、§8.3。本文件列出所有门，以及每个门的强度与退出方式。

> **执行器（2026-12-07）**：fast/full/docs、指标 ratchet、changed-line 覆盖率、flaky quarantine、测试有效性、架构规则、文档漂移、review 报告与 reviewer 校准都已有脚本，见 [`quality-gates.md`](quality-gates.md) 与 `scripts/install-quality-ci.mjs`。在项目接入 CI/hook 之前，下表的 `hard` 仍是项目侧责任，不是插件自动保证。

## 强度分级

| 强度 | 含义 | 实现 |
| --- | --- | --- |
| `off` | 不检查 | — |
| `hint` | review 时提示，不阻塞 | review 输出一行 |
| `verify` | 检查清单项，任务结束前逐条确认 | Verification |
| `hard` | 阻塞，未通过不得继续 | hook / CI / policy |

强度由 policy 决定，不由 skill 文本决定。skill 只描述门的存在和默认值。
## 方案与验收

默认 manual 在实现前和交付前等待用户确认。用户明确选择 auto 时，由助手核对方案，独立评审和 QA 核查结果。两种模式使用同一套测试、增量覆盖、评审和验收要求。方案中一次说明业务语义、接口边界和任务拆分。已确认的决策无需重复询问。

风险信号决定补充哪些验证。涉及模型时检查语义一致性，涉及公开接口时检查兼容性，涉及持久状态时检查并发和回退。受保护路径使用 protectedPaths，文档一致性使用 checks.docs。出现关键歧义或授权不足时暂停。合并、发布、付款、删除、权限、生产操作均需已有明确授权。

## 自动门

| 门 | 触发 | 失败后果 |
| --- | --- | --- |
| Tier 1 结构 lint | 每个 PR | 阻塞合并 |
| Tier 2 词法路由 | 每个 PR | 阻塞合并（rank-1 < 80） |
| 派生件 `--check` | 任务结束、CI | 阻塞合并 |
| fast checks | 每次编辑后 | 提示 |
| full checks | 任务结束 | 阻塞合并 |
| 增量覆盖率 | 任务结束、CI | 按规划绑定的行与分支风险档和 CI 下限判定。小改动须有行为证据，缺测不放行 |
| learning 写入门 | 创建记录时 | 停在 `observed` |
| learning 验证门 | 晋升前 | 停在 `candidate` |

## 循环与编排

| 门 | 检查 | 强度 |
| --- | --- | --- |
| loop 上限 | `max_iterations` 在 1–50 之间，缺省 10；没有上限不启动 | `hard`（脚本拒绝） |
| loop 完成 | 先跑可观察检查，再 `loop.mjs done`；不得凭感觉声明完成 | `verify` |
| orchestrate 图 | `plan.json` 通过 `validate`：id 唯一、blockedBy 存在且无环、每任务有 acceptance | `hard`（脚本拒绝） |
| orchestrate 验证 | 每个 worker 有 verifier（纯文档/配置改动可省并写明理由） | `verify` |
| 合并 | 编排的最终合并由人做，agent 不得自动合并 | `hard` |

## flaky 测试

同一 commit 复跑约 10 次，既有通过又有失败即判 flaky。处理顺序：

1. 先在同 commit 复现，确认不是本次改动引入（引入的按普通缺陷修，不进 quarantine）。
2. 确认 flaky 后隔离出合并门：加 quarantine 标记，不删除、不静默重跑、不提高超时掩盖。
3. 登记 owner 和到期日（默认 14 天）：修根因或删除并说明损失了什么。
4. 到期未处理按例外过期处理，成为可见的技术债。

## 门的退出与例外

- 每个 `hard` 门必须有明确的退出方式，不能只有"不许"。
- 无法满足时，加例外而不是删门：例外必须有 owner 和到期日。
- 门的拒绝输出必须包含：哪条 policy、为什么、如何申请例外。

## 反模式

- 把 `hint` 当成 `hard` 宣传。
- 加了门却没有检查命令（那是愿望，不是门）。
- 为了让改动通过而调低阈值。
- 例外没有 owner 或到期日超过一年。
