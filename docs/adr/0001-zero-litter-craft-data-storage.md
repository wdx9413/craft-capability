---
status: accepted
date: 2026-12-24
---

# 零污染工作树与 `~/.craft_data/` 唯一本机存储

Craft 所有插件的自动产物（知识、本机环境画像、代码符号索引、验证与覆盖率回执、脱水日志、交接快照）统一收口到 `~/.craft_data/`，严禁在代码仓库、工作树、子目录或临时目录中自动创建 `.craft/` 与 `.tmp/craft/`；仓库内只允许工具只读人工显式创建并准备提交的配置（如 `.super-code/policy.json`）。

同时按「项目锚点共享层（`projects/<name>-<8位hash>/`）」与「工作树隔离层（`projects/<name>-<8位hash>/worktrees/<wtHash>/`）」拆分资产：前者按 `git rev-parse --git-common-dir` 归一化，供主仓与所有工作树共享 `env.json` 与 `knowledge/`；后者隔离强绑定分支行号的 `code-index.sqlite` 与瞬态 `tmp/` 回执，随工作树清理一并回收。

## Considered Options

- **继续在仓库内写 `.craft/tmp/` 并写入 `.git/info/exclude`**：仍会在多 worktree 与多子仓备份目录中散落目录，且删 worktree 时容易误删知识或交接状态，故否决。
- **所有状态共用单一 `projects/<slug>/` 不区分工作树**：并行打开两个 worktree 时，不同分支的代码符号索引和 `verify-last.json` 会互相覆盖并导致 `stop-gate` 误放行，故否决。

## Consequences

- 代码仓库与 worktree 的 `git status` 彻底零污染，删除工作树不会丢失任何知识或本机环境画像。
- 通用容器目录（如 `project/`、`work/`）与临时备份目录（如 `.scratch/`）被硬黑名单拦截，仅落 `runtime/ephemeral/<pathHash>/`（7 天 TTL），避免无限裂变无效项目目录。
- 受限沙箱若无法写入 `~/.craft_data/`，通过 `CRAFT_DATA_DIR` 或降级 `os.tmpdir()/craft-data/` 兜底，不崩溃且不回写仓库；历史 `.craft/tmp/` 与 `~/.craft-context/` 保留只读/迁移兼容。
