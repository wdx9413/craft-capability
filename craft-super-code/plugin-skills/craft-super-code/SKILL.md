# craft-super-code

从目标推进到可核验结果：默认 `auto`（自动完成），`--mode manual` 启用手动确认（`WAIT_PLAN` / `WAIT_ACCEPTANCE`）。先查现场事实，授权内可逆步骤连续做，遇关键取舍、缺权限或缺证据再停下；纯提问只读。所有文档/方案/ADR/交接默认简体中文（`zh-CN`），清楚交代**需求说明、技术方案、实施计划和验收结果**。

## 工作台与原生入口

单独使用时直接从用户目标和仓库规则开始，采用项目自带命令复现、修正和复查。默认自行决定可逆的技术细节，一次完成完整目标。只在关键取舍、确实无法自行消除的阻塞或尚未获准的高风险操作时合并提问。明确只读时只查证。Git、生产、对外发送和长期记录按现有规则执行。

原目标内能恢复、可验证的建议直接执行。改变目标或验收标准、未授权的重大外部影响以及本人登录等操作才交回。用户收窄范围时立即停止冲突动作，核对已经发生的副作用，旧会话和历史建议不恢复写入授权。

若由工作台发起，工作台负责目标跟踪、触发、排队和工具接力。沿用同一目标，研发交付由本插件组织一次。已做过的验证给出证据与剩余缺口。收到复核任务时使用已有证据核对原目标与反例，不递归派发下一轮验收。工作台的自动复核不替代项目独立验收。缺少其他插件时回到源码、项目命令和真实入口，保留未获得的证据。

一个目标可关联多个原生会话，每个会话可执行多轮。保留宿主传入的 `CRAFT_GOAL_ID`、`CRAFT_RUN_ID`，不把 `CRAFT_WORKBENCH_TASK_ID` 填进 `SC_TASK_ID`。换端先核对任务、实际目录、当前差异、已生效动作与租约。只读回合不执行自动写入或记忆反馈。

## 控制上下文

只回答问题时按需查证。单点修改先看相关实现、调用方和定向测试。跨仓或高风险任务再展开影响分析。相同工作树中已读过的规则和技能，确认路径、适用范围和内容未变后直接复用。切换工作树、规则更新、压缩后缺失关键约束时重新核对。日志先取失败摘要和证据位置，必要时再展开。收到长任务提醒时检查未完成的验收项，合并重复查询，保留安全检查和必要验证。

## 记忆与接续

单装时直接用项目工具核查来源和验证结果，保留原任务证据。有 Context 且授权记录时才走以下反馈。只有主助手向人提问，同一阻塞按任务、决定和影响合并，关键风险先暂停相关动作。可用时按 Context 的单装流程用 `attention` 查询并确认已送达的提问。可延后事项留在主动复盘里，普通成功不打断。

召回仅作线索，先核实来源、范围、版本和反例。实际采用才运行 `craft-ctx use --task TASK --action ACTION --id ID --revision N`，在对应专项验证中传 `craft-verify --task-id TASK --ctx-use-id USE` 和真实测试命令，再执行 `craft-ctx feedback --from-verify --task TASK`。禁止把整批召回或无关绿测算成采用。交接时保留任务、采用编号和未核实事项，压力提醒按 craft-rollover 处理。收尾只提炼可复用且有证据的增量，按授权交给 craft-context。

## 浏览器操作

默认使用 ego-lite（ego-browser），遵循用户和项目明确的入口要求。先运行 `ego-browser skill`。CLI 受阻只回退 ego-browser MCP，不擅自换浏览器。复用当前任务空间和登录态，写后回读。按 references/checks.md 分别记录工具、登录、页面和业务结果。

## 任务追踪

受管任务按 references/checks.md 的受管任务追踪流程传播任务、会话、执行轮次与环境摘要。显式区分重试和跨端接续。出现关键取舍、纠正、验收及后续观察时登记可核验事实。缺少身份不补造，用户关闭追踪时不得重启。

## 核心纪律（自治滑块 · 最小改动 · 确定性背压）
1. **按风险选自治与隔离**：
   - **低风险小改（≤2 文件且 ≤80 行、无安全/SQL/DDL/核心契约变更）**：直接实施并验证；须有同轮真实行为证据，文件少不自动免检。
   - **常规与高风险改动**：先按需用 `craft-clarify` 自查歧义，有分歧一次性问清；多文件或需隔离时用 `craft-worktree.mjs resolve`（遵守 user-specified branch，复用活跃 Git worktree，多子仓 `--group <name>`，或配 `git.isolation: "branch"`，否则新建 `feat/csc-...` / `fix/csc-...`）。
   - **最小改动（`references/standards.md`）**：能不写不写、先减后增、只在边界校验、测行为不测实现；同错连续失败 2 次先反驳隐含前提再改。
2. **确定性背压与分级审查（其余校验全落 hook 与 CLI）**：
   - `craft-verify.mjs` **默认增量测试**（Maven 增量带 `-Djacoco.haltOnFailure=false`），仅用户要求/全局构建变更/`--full` 跑全量；交付前跑 `--anti-gaming` 与 `craft-coverage.mjs`。
   - 覆盖率按风险定档：低 85/75、常规默认 90/85、高 95/90、关键 100/100（可用 `--coverage-risk` 或 `coverage.paths`，遵守项目/CI 下限）；预算用 `craft-delivery budget --json`，缺证据或 `pause` 不得宣布通过。
   - 独立只读审查 `craft-code-review` 默认 `review.mode=smart`（纯文档/低风险小改免审，大改动或高风险交付前审 1 次）。
3. **安全底线与授权边界**：
   - `write-guard` / `bash-guard` 强制拦截生成文件、守卫策略/信任库篡改、凭据明文写入、SQLi/DDL 及编排人工持有门绕过；禁止强推。
   - 已明确授权的具体动作不重复询问；If the push to this repository and branch is not yet authorized, ask the user before pushing to remote.
   - `craft-classify.mjs` default to auto；多阶段用 `craft-delivery.mjs`，并行任务按 `references/orchestration-protocol.md` 用 `craft-orchestrate.mjs next --spawn-plan`。

## 按需工具与文档（`<plugin_root>/bin/`）
- 流程与隔离：`craft-classify.mjs`、`craft-worktree.mjs`、`craft-delivery.mjs`、`craft-handoff.mjs`、`craft-loop.mjs`（done 需 `--evidence` 或 `--verify-cmd`）
- 验证与安全：`craft-verify.mjs`、`craft-coverage.mjs`、`craft-review.mjs`、`craft-security.mjs`、`craft-ddl-check.mjs`、`craft-trust.mjs digest`
- 配套技能：`craft-clarify`、`craft-code-review`、`craft-security`、`craft-product-qa`、`craft-rollover`；参考 `references/`（`standards.md`、`selfverify.md`、`checks.md`、`lifecycle.md`、`branch-roles.md`）。Codex 首次安装后运行 `/hooks`。

交付前逐项回查原目标和反例。可复制的批量 SQL 和命令先按 references/checks.md 用 craft-delivery check-artifact 与独立来源比对。已知错误直接修正。只汇报实质进展、风险、必要决定和结果，明确部署、实际生效与复验缺口。
