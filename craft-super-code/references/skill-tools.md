# Skill → 工具登记表

单一登记入口：每个确定性步骤该调哪个脚本、失败退出码是什么、什么时候必须人来判断。skill 正文引用本表，不把工具清单复制进每个 SKILL.md（复制会成为陈旧规则源）。

> 强度说明：`hard` = 脚本非零退出即阻断当前流程；`advisory` = 只输出建议；`human` = 人决定，工具只提供信号。任何 `hard` 门都必须有明确退出方式（见 `gates.md`「门的退出与例外」）。

## 开工前（所有 tier）

| Step | 确定性判据 | 工具命令 | 失败 | 人工兜底 |
| --- | --- | --- | --- | --- |
| 开工必读 | BRIEF.md 存在、四节齐全、红线非空 | `node scripts/brief.mjs check --root . --json` | 默认 advisory；项目开启 `SC_REQUIRE_BRIEF=true` 或 `policy.gates.requireBrief=true` 后，guard 在写受保护路径前执行并按退出码 block（exit 1 → 先 `brief.mjs generate --root .`） | 人确认红线内容 |
| 红线不弱化 | 红线 id 不删、例外有 owner/到期、无 secret | `node scripts/redlines-check.mjs --root . --json` | exit 1 → 修复 CONSTRAINTS.md 或申请例外 | 人批准例外 |
| 判档信号 | 仓库产物/CI/测试/风险路径机械可判 | `node scripts/classify.mjs --root . --json --files <list> --keywords <list>` | advisory | **人确认档位**，工具不拍板 |
| 长会话提示 | 3 次压缩或无事件时 40 轮 | `hooks/context-monitor.mjs` | 可忽略 | `SC_CONTEXT_MONITOR=off` 关闭 |

## sc-classify / super-code（入口）

两个入口 skill 只引用本节，不复制命令行与字段清单（避免陈旧副本）：

- Step 1 仓库状态：调用 `classify.mjs`（命令见上表），把输出中的 `artifacts` / `protectedHits` / `riskHits` 作为事实源，不要肉眼重复扫描。
- Step 2 判档：引用 `tierFloor`，但**最终档位由人确认**（`human_confirmation_required: true`）。
- 重复规则治理：tier 表只在 `sc-classify/SKILL.md` 保留人可读摘要；`super-code/SKILL.md` 的 tier 表写"走哪些阶段"，sc-classify 的写"产物集合"，二者口径不同且**各自只服务本 skill 的路由说明**，不是同一张表的两份副本。这份差异是刻意保留的，不得再复制第三份。

## sc-grill / sc-model / sc-spec

| Step | 工具 | 失败 | 说明 |
| --- | --- | --- | --- |
| sc-model 派生件 | `node scripts/generate-docs.mjs ... --check` | hard | 派生型禁止手写，已有实现 |
| sc-spec 结构（当前） | `node scripts/spec-review-check.mjs --spec <spec.md> --reviews <dir> --json`（Goldfish 三报告 + 批准状态） | hard | 当前已有的 spec 门；缺报告/结构不全/no-go/未批准都会失败，需三个 fresh-context 报告齐备 |
| sc-spec 正文结构（规划） | `node scripts/spec-check.mjs --spec <path> --json`（尚未实现，勿当作已交付的门） | — | 必填节、3–6 验收、proof 齐全；实现前用 sc-spec SKILL 的 Verification 人工核对 |

## DDL / 数据库规范（MySQL）

- 有新增或修改的 SQL/DDL 时：`node scripts/ddl-check.mjs --staged --root . --json`（暂存）或 `--files a.sql` / `--base origin/main` / `--all`。规则覆盖一表一条 DDL、InnoDB + utf8mb4、表/列 COMMENT、显式 NOT NULL（JSON/TEXT/BLOB 例外必须 NULL 且无 DEFAULT）、主键 BIGINT UNSIGNED AUTO_INCREMENT、禁物理外键/触发器/存储过程/视图、索引命名 idx_/uniq_、类型约定（cfrnid/uid/duid 等）。失败 exit 1 列出 file:line 与规则 id。
- pre-commit 由 `install-quality-ci.mjs` 生成的 hook 自动对暂存 SQL 跑该项（硬拦截）；`git commit` 属于 Bash 命令，也被 `hooks/bash-guard.mjs` 覆盖（force-push 主干等会 deny）。
- 规则来源：`~/.agents/references/engineering-standards/sql.md` 与 `references/engineering-checks.md` §6。设计或评审 schema 时用 `database-schema-designer` skill。

## sc-tickets

- 发布 ticket 前硬门：`node scripts/tickets-check.mjs --root . --issues .scratch/<effort>/issues --json`。失败（编号断档、缺字段、acceptance 无效、悬空依赖、环）→ 修 ticket 后重跑，再进入人确认粒度。

## sc-tdd

- 红→绿循环：人/agent 按 SKILL.md 执行；完成后硬门：`node scripts/quality-gates.mjs --mode all --check --report .super-code/quality-report.json` 与 `node scripts/coverage-gate.mjs`。
- 量具失败由 `hooks/quality-gate.mjs` 在 Stop 时自动 block 并给出重修指令，**不要**只在 Verification 复选框里打勾。

## sc-review / sc-audit

- diff 规模：`node scripts/review-package.mjs --root . --base <ref> --json` 把 commit + stat + 完整 diff 打成单文件供 reviewer 读（不塞进主上下文）；超 `--max-bytes` 会截断并注明。
- 证据门：`node scripts/review-evidence-check.mjs --root . --input findings.json --json` 在 review-report 之外校验每条发现都有可复现证据锚点（file:line、命令+输出、或 digest），`disposition=fixed` 必须有 recurrence_guard。
- 发现汇总：`node scripts/review-report.mjs --input findings.json --fail-on blocker --output review.json`。没有 `--fail-on` 时 blocker 仍 exit 0，**硬门必须显式带 `--fail-on`**。
- 放宽门检测：`node scripts/gate-edit-check.mjs --root . --base <ref> --strict` 检出本次 diff 是否新增 skip/only、注释断言、eslint-disable、降低阈值、continue-on-error 等"为了让门变绿而放宽门"的行为。
- PR 证据：`node scripts/pr-evidence.mjs --root . --base origin/main --command "node --test" --out .super-code/pr-evidence.json` 生成 commit/tree 绑定的证据回执；`--verify` 复核。
- 人工门：两轴独立上下文、最终 QA/合并仍是人，工具不代替。

## spec 生命周期（交付后）

- 归档：`node scripts/spec-archive.mjs --root . --spec .scratch/<effort>/spec.md --json` 把已交付 spec 归档到 `docs/specs/archive/<date>-<slug>/` 并追加 INDEX。
- 收敛：`node scripts/spec-converge.mjs --root . --spec <spec> --issues .scratch/<effort>/issues --unmet "未满足项"` 把未实现项 append-only 生成为新 ticket（不改写已批准 spec），生成的 ticket 必须过 tickets-check。

## 任务账本

- `node scripts/task-ledger.mjs add --root . --kind ruling --what "..." --why "..." --evidence "file:line"` 追加裁决/决策/证据行到 `.super-code/ledger.tsv`（append-only）；`list` / `show --last N` 读取。执行期裁决记在这里，结束时交回人。

## sc-loop / sc-orchestrate（已有良好样板）

- loop：`scripts/loop.mjs start/tick/done/stop`，完成条件必须命令可观察；Stop hook 重喂提示。跨会话/多人协作**不用** sc-loop，改用交接清单。
- orchestrate：`scripts/orchestrate.mjs validate/init/next/claim/record`，eligibility 七项硬门、handoff 存在性门禁已实现。

## 拦截后重修（所有 hard 门）

量具失败 → `hooks/quality-gate.mjs` block → `node scripts/rework.mjs start --gate <name> --reason <原因> --command <检查命令> --exit-code <N>` → 修复 → `rework.mjs verify` → `rework.mjs resolve --verified --evidence <证据>`。**未 resolve 不得声明完成/合并。**

## 陈旧规则清理

- 扫描：`node scripts/rules-gc.mjs scan --root . --json`（只读候选）。
- 执行：`node scripts/rules-gc.mjs apply --root . --manifest <人确认的 JSON>`；无 `confirmed_by`/`confirmed_at` 拒绝。晋升/撤销仍由人通过 `promote-learnings.mjs` 决定。

## 交接与续作（上下文压缩防护）

| 场景 | 工具 | 产出 |
| --- | --- | --- |
| 压缩前 | `hooks/pre-compact.mjs` | 静默保存受管任务检查点 |
| 更新当前任务 | `node scripts/craft-handoff.mjs brief --from-session ID --data JSON` | 私有四段交接，省略数据时只读 |
| 用户请求 | `node scripts/craft-handoff.mjs rollover --host codex --root .` | 独立快照和同工作区启动命令 |
| 校验交接 | `node scripts/handoff.mjs validate --input <快照路径>` | 核对四段交接或既有交接格式 |
| 选定接续 | 新线程执行 `node scripts/craft-handoff.mjs rollover --accept TICKET --from-session NEW_ID --json` | 核对并接管，保留旧会话 |
| 回读状态 | `node scripts/craft-handoff.mjs rollover --status TICKET --json` | pending、accepted 或 expired |

## 不应工具化的步骤（显式标注，避免"工具化一切"）

- 需求澄清、架构取舍、模型语义确认、ticket 粒度确认、最终合并、rule 晋升——这些是 `human` 门，工具最多提供信号，不得自动拍板。
- 证据性判断（review 发现是否真实、runtime evidence 是否充分）靠独立上下文与人对抗核实，脚本只能校验结构与存在性。
