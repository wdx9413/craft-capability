---
status: accepted
date: 2026-12-24
---

# 默认增量验证、本机环境自学习与多模块覆盖率防陈旧合并

`craft-verify` 默认采用增量模式（按 `git diff` 与未跟踪文件映射受影响测试；Maven 增量自动追加 `-Djacoco.haltOnFailure=false` 以避免全量 `jacoco:check` 误伤未测类），仅在用户显式 `--full`、`policy.verify.scope=full` 或全局构建清单（`pom.xml`/`package.json`/`go.mod` 等）变更时运行全量套件；无映射测试时执行快速编译/类型检查并提示补测，不再静默触发全量回归。

本机 JDK 路径（`JAVA_HOME`）与 Maven 离线/Aether 过滤参数属于强本机依赖，**绝不写入代码仓库**，统一存入 `~/.craft_data/projects/<slug>/env.json` 由 `craft-verify` 程序化注入与失败自愈学习（0 Prompt Token），每次使用前核验路径存在性与 `pom.xml` 目标 JDK 版本防止缓存过期。`craft-coverage` 原生支持 `--coverage auto` 与多文件合并，并在检测到覆盖率报告早于改动源码时输出 `STALE_COVERAGE` 警告以防陈旧报告误判。

## Considered Options

- **把 `JAVA_HOME` 或 Maven `-o` 参数写入仓库 `.super-code/policy.json` 或 `AGENTS.md`**：不同开发者机器 JDK 路径与网络环境各异，进 Git 会破坏他人构建，且放文档仍浪费 Prompt Token，故否决。
- **无条件追加 `-o`（离线）或盲合并所有历史 `jacoco.xml`**：新增依赖需要联网时无脑 `-o` 会掩盖缺包；盲合并旧模块 XML 会导致行号错位产生假覆盖率，故否决。

## Consequences

- 同一单仓下所有 worktree 与三端 CLI 共享一份 `env.json`，消除每次新会话重复排查 JDK 版本与 Aether 离线过滤的 5–15 轮损耗。
- `craft-verify` 在同类错误连续失败第 2 次时触发 `STRIKE 2 (Attack the Premise)` 反驳隐含前提，并在通过时附加非阻断的增量简洁度提示，将 `ponytail` / `ub-mode` 的核心约束程序化落地。
