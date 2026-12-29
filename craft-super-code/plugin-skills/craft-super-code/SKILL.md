# craft-super-code

从目标推进到可核验结果：默认 `auto`（自动完成），`--mode manual` 触发人工确认门禁（`WAIT_PLAN` / `WAIT_ACCEPTANCE`）。先查现场事实，授权内可逆步骤连续做，遇关键取舍、缺权限或缺证据再停下；纯提问只读。所有文档/方案/ADR/交接默认简体中文（`zh-CN`），清楚交代**需求说明、技术方案、实施计划和验收结果**。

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
