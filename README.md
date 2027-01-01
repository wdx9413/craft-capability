# Craft Capability

面向 Claude Code、Codex 和 Antigravity 的六个独立 CLI 插件，按需通过命令和 Hook 调用，无需后台 MCP 服务。核心领域词汇见 [GLOSSARY.md](GLOSSARY.md)，架构决策见 [docs/adr/](docs/adr/)，统一存储与跨端记忆规格见 [docs/storage-and-memory-spec.md](docs/storage-and-memory-spec.md)。

[六个插件的定位与能力边界](docs/capability-boundaries.md)说明各插件负责的事实和决策。目标系统的运行观测（Runtime）归入 Super Code，供诊断、验证和交付共用，设计上不依赖特定企业平台或 Skill。

| 插件 | 入口 | 用途 |
| --- | --- | --- |
| craft-context | craft-goal、craft-ctx | 接续当前任务，按原目标核对结果。另可召回知识、复盘经验并核实采用效果 |
| craft-super-code | craft-classify、craft-verify、craft-coverage、craft-review、craft-worktree、craft-handoff | 默认增量验证、本机环境自学习、多模块覆盖率合并、一步工作树、安全/DDL 门禁与反过度设计澄清 |
| craft-codebase | craft-cb | 符号级切片、依赖、调用影响面与热点扫描（索引隔离于 `~/.craft_data/`） |
| craft-slim | craft-slim | 命令输出脱水压缩，保留关键错误与退出码（原文缓存隔离于 `~/.craft_data/`） |
| craft-usage | craft-usage | 三端 Token、费用估算、Trace 和会话审计 |
| craft-datasec | hook | 默认仅自动脱敏手机号与邮箱（不阻塞；设计范围见 [ADR-0004](docs/adr/0004-datasec-default-contact-pii-scope.md)），支持自定义规则与 TTL 暂停 |

自动工作文件（门禁、日志、循环、交接、索引）默认写到 `~/.craft_data/`（可用 `CRAFT_DATA_DIR` 指定私有目录），不在项目下创建 `.craft/tmp` 或 `.tmp/craft`。临时项目使用 `runtime/ephemeral/`。Git 工作树注册表和用于恢复暂存区的快照仍绑定 Git 公共目录；会话状态可由 `XDG_STATE_HOME` 指定。旧仓库状态只作兼容读取。详见[存储规格](docs/storage-and-memory-spec.md)。

## 不写代码时怎么用

只装 Context 就可以直接说「用 `craft-goal` 接着整理讲义。两份同名文件都要保留，逐份核对内容，最多再试两轮」。助手会先查原任务，沿用已确认的决定。若只看到文件列表，原件内容仍记为未验证。只要求验收时直接报告结果，不再启动另一轮任务。

`craft-goal` 是技能名。Claude Code 可指定 `/craft-context:craft-goal`，Codex 可指定 `$craft-goal`，其他宿主直接点名技能。进度、待答问题和轮次由原会话、工单或工作台保存。想复用经过验证的方法时，再按 [Context 单装流程](craft-context/standalone.md) 处理。

## 第一次使用仓库配置

按 [ADR-0005](docs/adr/0005-repository-configuration-trust.md)，仓库提供的 LSP、验证命令、评审端点、质量门和自定义脱敏规则不会自动获得执行权。用户在目标仓库核对来源后，按用途和当前摘要显式信任。例如在 Super Code 插件的 `bin` 目录下找到 `craft-trust.mjs`，在项目根目录执行：

```sh
node <插件目录>/bin/craft-trust.mjs digest --kind quality-gate --root .
# 核对实际的 checks 和上一步的摘要，再由用户决定是否执行：
node <插件目录>/bin/craft-trust.mjs trust --kind quality-gate --root . --digest <sha256:…>
```

信任绑定用途、仓库真实路径和内容摘要，不绑定分支名。没有对应授权时，验证和评审拒绝运行，LSP 改用静态索引，自定义规则不加载，Stop 提示 `skipped_untrusted`。策略编辑是另一项限时授权：`craft-trust approve-policy --root . --minutes 15`。PreToolUse 不自动 `allow`；DataSec 和 Slim 只重写受支持的参数，Super Code 守卫仍可要求确认或拒绝写入。

[两仓建设与验收记录](docs/capability-and-eval.md)第 8 节给出 Personal Brain 固定目录、Obsidian 模板、腾讯文档新建、WebDAV 发现、增量测试质量和补测预算的实际入口。长期设计见[理想态与实现规格](docs/ideal-state-and-implementation-spec.md)。

## 工作模式

只需选择是否让助手自动完成。无需指定检查等级。

| 模式 | 如何使用 | 执行方式 |
|---|---|---|
| 自动完成（默认） | 直接提出开发任务 | 先按 `craft-clarify` 自查事实与歧义（无歧义直接往下走，有实质决策缺口停下按设计前沿提问），在授权范围内执行、复测、独立评审并报告 |
| 手动确认 | “先给方案，等我确认” | 方案和验收时确认，已确认的决定不重复询问 |

两种模式共用验证和评审标准，按实际变更补充检查。合并和发布须有明确授权。

[交付命令](craft-super-code/references/cli-tools.md) · [工具选择](craft-super-code/references/ecosystem-routing.md)

## 依赖边界

本仓库**不依赖 Craft 内核源码**（`core/` 零引用）。子能力只引用 `craft-common-*`
公共包（含 `craft-common-ontology` 共享概念分类），或以包名引用本仓库内的其他子能力；
`craft` 内核通过 npm 包依赖这些能力，不产生循环依赖。

## 本地验证

Node.js ≥23，pnpm 版本见 `package.json`。构建需要同级 `craft-common` 的已构建包和 doctor 入口；先按其说明构建，再安装本仓已锁定的依赖。缓存齐全时可以离线安装。

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm run build
pnpm run typecheck:local
pnpm test:slim
pnpm build:plugins
pnpm test:plugins
node scripts/eval-context-memory.mjs
node --test --test-concurrency=3 scripts/test-*.mjs shared/*.test.mjs craft-context/tests/*.test.ts craft-codebase/tests/*.test.ts craft-usage/tests/*.test.ts craft-datasec/tests/*.test.ts craft-super-code/scripts/test-*.mjs
```

正式插件的三端版本都取自仓库根 `package.json`。子包版本、旧缓存和宿主当前加载的版本分别核对。构建将六个插件写入 `dist/plugins`，同时生成 `dist/agent-skills/<技能名>/`。后者可按需复制到宿主技能目录，每项自带 `SKILL.md`、`scripts/` 和必要的 `references/`，不会自动安装 Hook。自定义导出目录 `CRAFT_AGENT_SKILLS_DIR` 应为空，已有同名技能会被保护。不要同时安装同名插件和便携技能。

可选 `node scripts/build-cli-plugins.mjs --with-mcp` 为 Context、Codebase 添加指向已有 `craft-mcp --product context|codebase` 的 stdio 声明。只在宿主 PATH 中已有可信 `craft-mcp` 时使用；默认构建没有此依赖。Claude 的 Super Code 清单将可选 `review_api_key` 标记为敏感配置；仅在配置评审模型及可信端点后使用，不写入仓库。构建和本地同步都不会安装到宿主或推送远端。

Antigravity 从插件根目录的 `hooks.json` 加载 Hook。三端通用包中的 `commands/` 和 `hooks/hooks.json` 供 Claude Code 使用，Antigravity 的严格校验会提示它们没有加载。需要执行 `agy plugin validate --strict` 时，运行 `node scripts/build-cli-plugins.mjs --export-antigravity`，在 `dist/antigravity-plugins/<插件名>` 下校验专用目录。它保留根 Hook、技能、只读评审代理和运行脚本。命令别名通过正式技能调用。

### Worktree 任务接续

跨会话先用 craft-worktree recent 查看任务，再按任务 ID 恢复。新分支默认使用本地日期和任务名，例如 `feat/csc-20261219-context-evolution`。重名时依次追加 `-2`、`-3`。`--ticket` 仅用于关联任务。要在分支名中包含需求编号，可在 `.craft/config.local.yaml` 的 `git` 下设置 `includeTicketInBranch: true`。共享台账、租约、私有快照、恢复边界和清理规则见 [任务接续说明](craft-super-code/references/cli-tools.md#task-continuity)。

[任务建议与自主协作](docs/advice.md)提供六个独立包的标准输入示例。Super Code 可通过 craft-delivery run --file 串联诊断、经验、重验和成本建议。
