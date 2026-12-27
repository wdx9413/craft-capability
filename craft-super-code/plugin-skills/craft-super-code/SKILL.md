# craft-super-code

轻量研发引导：默认 `auto`（**自动完成**，按需 `--mode manual` **手动确认**），有规范且简洁写代码，把耗时动作留到合适时机。

## 原则与时机引导
向用户清晰交代**需求说明、技术方案、实施计划和验收结果**（**所有文档、方案、ADR、交接记录默认简体中文 `zh-CN`**，可在 `.super-code/policy.json` 的 `docs.language` 或 `SC_DOCS_LANGUAGE` 覆写）：

1. **按体量选路径，简洁写代码**：
   - **轻改动 / 排查 / 文档 / 单测 / 低风险小修（≤2 文件且 ≤80 行、无安全/SQL/DDL/核心契约变更）**：直接修改并跑增量测试即可，不必走 `worktree` / `classify` / `coverage` / 独立子代理 Review。
   - **常规与复杂改动**：先按需用 `craft-clarify` 自查歧义——清晰直接推进，有关键分歧在 `auto`/`manual` 下均一次性问清；多文件或需隔离时用 `craft-worktree.mjs resolve`（遵守 user-specified branch，复用活跃 Git worktree，多子仓可用 `--group <name>`，或配 `git.isolation: "branch"`，否则新建 `feat/csc-...` / `fix/csc-...`）。
   - **简洁编码底线（`references/standards.md`）**：能不写不写、复用/标准库优先、先减后增、数据先于逻辑、只在边界校验、测行为不测实现，按 `先跑通 → 再理顺 → 再守规范` 推进；同错连续失败 2 次先反驳隐含前提再改。
2. **默认增量验证，按风险智能审查**：
   - `craft-verify.mjs` **默认增量测试**（自动映射 diff 关联测试，Maven 增量自动带 `-Djacoco.haltOnFailure=false`）；仅在用户要求、全局构建配置变更或 `--full` 时才跑全量。交付前再集中跑 `--anti-gaming` 与增量覆盖率。
   - 规划时绑定行和分支门槛。常规默认 90/85，高风险 95/90，关键风险 100/100，低风险 85/75。用 `--coverage-risk` 或项目 `coverage.paths` 提高敏感路径保护，遵守项目与 CI 下限。低风险小改动须有同轮真实行为证据才可豁免，保留未覆盖明细。
   - `--sample N` 抽查漏选，`--regression FILE` 检查旧版失败，`--mutate FILE` 对明确授权的测试做隔离变异。用 `craft-delivery budget --json` 看补测轮次和 Token，遇到 `pause` 停止自动补测并报告剩余风险。缺证据或预算用尽不得宣布验收通过。
   - 独立子代理 `craft-code-review` 默认 `review.mode=smart`（纯文档/纯测试/低风险小改免复审，大改动或高风险交付前审 **1 次**；可配 `review` 或 `SC_AUTO_REVIEW=always|smart|off`）。
   - 显式门禁按需用 `craft-classify.mjs`（default to auto，`--mode manual` 触发 `WAIT_PLAN` / `WAIT_ACCEPTANCE`），多阶段编排用 `craft-delivery.mjs`。
3. **安全底线与交付**：
   - 安全/DDL 红线由 `write-guard` / `bash-guard` 兜底；精确暂存任务文件、禁止强推，合入或推送远端前 **ask the user before pushing to remote**。

## 按需工具目录（`<plugin_root>/bin/`）
- `craft-classify.mjs` / `craft-worktree.mjs` / `craft-delivery.mjs` — 门禁、分支隔离、多阶段推进
- `craft-verify.mjs` / `craft-coverage.mjs` — 增量脱水验证与行/分支覆盖率
- `craft-review.mjs` / `craft-security.mjs` / `craft-ddl-check.mjs` — 独立审查回执、安全与 DDL 校验
- `craft-handoff.mjs` / `craft-loop.mjs`（done 需 `--evidence` 或 `--verify-cmd`）/ `init-policy.mjs` / `init-docs.mjs` — 交接、循环、策略与中文文档初始化
- `craft-trust.mjs digest` 查看当前配置摘要，交给用户审查；由用户决定信任或批准策略修改。
- 并行任务按 `references/orchestration-protocol.md` 用 `craft-orchestrate.mjs next --spawn-plan` 获取授权范围、验收项和租约参数。
- 配套技能：`craft-clarify`、`craft-code-review`、`craft-security`、`craft-product-qa`、`craft-rollover`；详单按需读 `references/`（`standards.md`、`clarify.md`、`checks.md`、`lifecycle.md`、`branch-roles.md`）。
- **Codex**：首次安装或升级后执行一次 `/hooks` 确认钩子。
