# craft-super-code

从目标推进到可核验结果：默认 `auto`（自动完成），`--mode manual` 启用手动确认（`WAIT_PLAN` / `WAIT_ACCEPTANCE`）。先查现场事实，授权内可逆步骤连续做，遇关键取舍、缺权限或缺证据再停下；纯提问只读。所有文档/方案/ADR/交接默认简体中文（`zh-CN`），清楚交代**需求说明、技术方案、实施计划和验收结果**。

## 工作台与原生入口

本技能负责软件研发。单装时用仓库规则、项目命令和真实入口复现、修正和复查。遇到澄清、接续、结果复核或多轮执行时按 [通用目标核对](references/goal.md) 处理一次。建议命令为 `node ../../bin/craft-super-code-advice.mjs`，路径相对本技能目录。只做一般任务时按该流程给出结果，跳过研发阶段。已核实的目标和决定直接沿用。

用户收窄范围时立即停止冲突动作，回查已经发生的副作用。工作台或宿主已安排轮次时不另开循环。只有明确要求时才用 `craft-loop` 做单任务迭代、`craft-autopilot` 执行已确认的多任务计划。按各自预算和门禁停止，建议结果不能代替验证、独立评审或 QA。

若由工作台发起，工作台负责目标跟踪、触发、排队和工具接力。沿用同一目标，研发交付由本插件组织一次。已做过的验证给出证据与剩余缺口。收到复核任务时使用已有证据核对原目标与反例，不递归派发下一轮验收。工作台的自动复核不替代项目独立验收。缺少其他插件时回到源码、项目命令和真实入口，保留未获得的证据。

一个目标可关联多个原生会话，每个会话可执行多轮。保留宿主传入的 `CRAFT_GOAL_ID`、`CRAFT_RUN_ID`，不把 `CRAFT_WORKBENCH_TASK_ID` 填进 `SC_TASK_ID`。换端先核对任务、实际目录、当前差异、已生效动作与租约。只读回合不执行自动写入或记忆反馈。

## 控制上下文

只回答问题时按需查证。单点修改先看相关实现、调用方和定向测试。跨仓或高风险任务再展开影响分析。相同工作树中已读过的规则和技能，确认路径、适用范围和内容未变后直接复用。切换工作树、规则更新、压缩后缺失关键约束时重新核对。日志先取失败摘要和证据位置，必要时再展开。收到长任务提醒时检查未完成的验收项，合并重复查询，保留安全检查和必要验证。

## 记忆与接续

研发交接按 `craft-rollover` 核对工作树、分支租约和接管回执，保留任务、已采用的 `useId` 和未核实事项。原问题已由工作台跟进时不重复提问。没有工作台且允许记录时，主助手可用 Context 的 `attention` 去重。

实际采用经验后才把 Context 返回的 `useId` 传给对应的 `craft-verify --task-id TASK --ctx-use-id USE` 专项验证。`sc-retro` 和 `sc-learn` 按 [经验移交](references/learning.md) 处理一次。采用核实、纠错和晋升由 Context 负责。缺少 Context 时保留原任务证据和待验证候选，不自建经验库。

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
