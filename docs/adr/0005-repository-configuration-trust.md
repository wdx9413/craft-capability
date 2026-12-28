---
status: accepted
date: 2026-12-26
---

# 仓库配置信任模型与不可信数据隔离

`craft-capability` 会在目标仓库目录中运行 CLI 与 Hook。仓库内的 `.craft/config.yaml`、`.super-code/policy.json`、`.craft/datasec-rules*.md`、`.super-code/loop/state.json`、脚本文件以及记忆文本都来自仓库作者或上游提交者，对当前执行机器而言属于**不可信数据**，不能自动获得执行命令、访问凭据或向模型下达指令的权限。

## 决策

1. **内容摘要信任**：所有会影响本机执行的仓库配置（LSP 二进制与参数、验证命令、review 端点、质量门脚本/命令、DataSec 自定义正则）按 `(kind, realpath(repoRoot), sha256(content))` 存入用户私有信任库 `~/.craft_data/global/trust.json`。未命中当前摘要时**拒绝执行**，返回明确的 `untrusted_configuration` 或降级到无外部执行的静态路径。
   - 文件被改动一个字节，摘要改变，原信任立即失效。
   - `CRAFT_DATA_DIR` 用于隔离存储。环境变量和测试进程标记均不能代替摘要授权。
2. **用户当场命令与仓库配置区分**：用户在终端里手动执行的 `craft-verify --cmd "..."` 视为用户当场授权执行该命令；`craft-verify` 自动从仓库配置推断出的命令在自动调度（如 Stop/loop）场景必须满足信任。
3. **策略文件写入保护**：agent 工具写入 `.super-code/policy.json`、`.craft/config.yaml`、`.craft/config.json`、`.craft/datasec-rules*` 时，除有效的人工授权票据（`craft-trust approve-policy --root DIR`，TTL ≤60 分钟）外一律 `deny`。`protectedPaths` 与默认清单取并集。
4. **按宿主协议改写参数**。只有 Codex 的 PreToolUse 实际改写参数时，才将 `updatedInput` 与 `permissionDecision: "allow"` 一起返回。Claude 使用 `updatedInput`，Antigravity 使用 `overwrite`。未改写时不返回授权决定。 该字段不作为其他操作的审批回执。
5. **仓库内脚本不自动作为门禁执行**：Stop 质量门只执行插件包内自带的检查脚本，不优先执行目标仓库的 `scripts/quality-gates.mjs`。
6. **不可信文本包壳**：任何写入模型上下文的历史记忆、仓库文本、命令 stdout/stderr 片段都使用 `<untrusted-data>` 标签包裹并附“仅作数据”的前导说明，过滤伪造的 metadata/role 行。
7. **工作树保持干净**。信任库、loop、autopilot、rework 和交接快照存放在 `~/.craft_data/`。跨 worktree 的注册表和租约由 Git 公共元数据目录管理，恢复点使用 Git 引用。会话简报和一次性交接票据沿用 `$XDG_STATE_HOME/craft/`，缺省为 `~/.local/state/craft/`。这些操作不在项目工作树中生成状态文件。

## 后果

- 新克隆的仓库第一次运行需要信任的自动能力时，会明确提示需要信任的 kind 与命令（例如 `node <plugin>/bin/craft-trust.mjs trust --kind ... --digest ...`），而不是静默失败或静默执行。
- 自动化测试使用隔离的 `CRAFT_DATA_DIR` 和显式 `recordTrust()` 验证授权路径，同时覆盖未授权、内容变化和撤销。
