# craft-super-code

轻量研发引导：默认 `auto`（**自动完成**，按需 `--mode manual` **手动确认**），按风险与时机使用工具，避免把耗时动作强加给简单任务。

## 原则与时机引导
向用户清晰交代**需求说明、技术方案、实施计划和验收结果**（**所有文档、方案、ADR、交接记录默认使用简体中文 `zh-CN`**，可在 `.super-code/policy.json` 的 `docs.language` 或环境变量 `SC_DOCS_LANGUAGE` 覆写）：

1. **按任务体量选路径（不要一刀切）**：
   - **轻改动 / 排查 / 文档 / 单测 / 低风险小修（≤2 文件且 ≤80 行、不涉及安全/SQL/DDL/核心契约）**：直接阅读修改并跑定向测试即可，不必走 `worktree` / `classify` / `coverage` / 独立子代理 Review。
   - **常规与复杂改动**：先按需用 `craft-clarify` 自查歧义——清晰则直接推进，存在关键分歧时在 `auto`/`manual` 下均停下来一次性问清；涉及多文件或隔离开发时再用 `craft-worktree.mjs resolve`（遵守 user-specified branch，复用活跃 Git worktree，同问题组多子仓可用 `--group <name>` 对齐同名分支，也可在 `.super-code/policy.json` 配 `git.isolation: "branch"` 直接切分支不建 worktree，或新建 `feat/csc-...` / `fix/csc-...`）。
2. **把耗时动作留到合适时机**：
   - 开发中间阶段专注实现与快速定向验证；**待改动基本定型、准备交付前**再集中跑 `craft-verify.mjs --anti-gaming` 与增量覆盖率。
   - 独立子代理 `craft-code-review` 默认按风险/规模智能触发（`review.mode=smart`：纯文档/纯测试/低风险小改默认自审放行，大改动或高风险路径在交付前审 **1 次**即可；可在 `.super-code/policy.json` 的 `review` 或 `SC_AUTO_REVIEW=always|smart|off` 调整）。
   - 需显式门禁时使用 `craft-classify.mjs`（default to auto，可 `--mode manual` 触发 `WAIT_PLAN` / `WAIT_ACCEPTANCE`），多结果编排按需用 `craft-delivery.mjs`（`references/lifecycle.md`）。
3. **安全底线与交付**：
   - 安全/DDL 红线由 `write-guard` / `bash-guard` 兜底；精确暂存任务文件、禁止强推，合入或推送远端前 **ask the user before pushing to remote**。

## 按需工具目录（`<plugin_root>/bin/`）
- `craft-classify.mjs` / `craft-worktree.mjs` / `craft-delivery.mjs` — 计划与验收门禁、分支隔离、多阶段推进
- `craft-verify.mjs` / `craft-coverage.mjs` — 脱水测试与增量行/分支覆盖率
- `craft-review.mjs` / `craft-security.mjs` / `craft-ddl-check.mjs` — 独立审查回执、安全扫描、DDL 校验
- `craft-handoff.mjs` / `craft-loop.mjs` / `init-policy.mjs` / `init-docs.mjs` — 交接续接、有界循环、策略与中文文档初始化
- 配套技能：`craft-clarify`、`craft-code-review`、`craft-security`、`craft-product-qa`、`craft-rollover`；详单按需读 `references/`（`clarify.md`、`standards.md`、`checks.md`、`lifecycle.md`、`branch-roles.md`）。
- **Codex**：首次安装或升级插件后执行一次 `/hooks` 确认钩子。
