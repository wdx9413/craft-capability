---
status: accepted
date: 2026-12-24
---

# `craft-context` 作为跨端记忆总线并实行热冷分层

`craft-context` 不替代 Codex、Claude Code 等宿主自带记忆，而是作为跨端统一记忆总线（Hub），以**只读单向采集**方式经 `craft-datasec` 脱敏后增量吸收 Codex（`~/.codex/memories_v2/`）与 Claude Code（`~/.claude/projects/*/memory/`）的记忆，使三端（Codex / Claude / Antigravity）及未来新 CLI 均可无缝继承历史上下文。

对外资产模型正式取消不需要的 `team` 共享层与 `Memory / Knowledge / Experience / Notes` 四分法，收口为 **`Knowledge`（热知识）**、**`SessionArchive`（冷档案）** 与 **`EnvProfile`（本机环境画像）**。Codex 的 `memory_summary.md` 偏好与 Claude 持久记忆进入热层参与自动召回；Codex 的大量历史 `rollout_summaries` 进入冷层，仅在显式 `--history` 检索时命中，绝不自动注入 Hook。同源宿主召回时自动过滤自身来源条目（如在 Codex 内跳过 `sourceHost=codex`），避免与宿主原生记忆重复占用上下文。

## Considered Options

- **把全部 Codex `rollout_summaries` 直接导入热知识库**：数百份一次性排查流水会迅速稀释 BM25 召回信噪比并造成无界膨胀，故否决。
- **双向回写宿主私有记忆目录**：耦合宿主内部格式变化且有污染宿主状态的风险，默认不采用（跨端消费统一走 `craft-ctx` Hook 与 CLI）。
- **让 `craft-context` 放弃包含 Codex 记忆**：会导致用户记忆被锁定在单一宿主，无法平滑迁移至 Claude Code 或 Antigravity，故否决。

## Consequences

- 增量同步仅在 `SessionStart` 按单个水印文件 `mtime` 节流触发（无变更 <1ms）或由 `craft-ctx sync-hosts` 显式执行，不拖慢每轮 `UserPromptSubmit`。
- 单仓检索热知识时自动穿透其直接合法 `Workspace`（如 `omni-bench` 自动穿透 `eval-all`）与 `global/`，解决多仓父目录与子仓知识割裂。
