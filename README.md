# Craft Capability

面向 Claude Code、Codex 和 Antigravity 的六个独立 CLI 插件，按需通过命令和 Hook 调用，无需后台 MCP 服务。核心领域词汇见 [GLOSSARY.md](GLOSSARY.md)，架构决策见 [docs/adr/](docs/adr/)，统一存储与跨端记忆规格见 [docs/storage-and-memory-spec.md](docs/storage-and-memory-spec.md)。

[六个插件的定位与能力边界](docs/capability-boundaries.md)说明各插件负责的事实和决策。目标系统的运行观测（Runtime）归入 Super Code，供诊断、验证和交付共用，设计上不依赖特定企业平台或 Skill。

| 插件 | 入口 | 用途 |
| --- | --- | --- |
| craft-context | craft-ctx | 跨端记忆总线（`Knowledge` 热知识、`SessionArchive` 冷档案、`EnvProfile` 本机环境）与 `sync-hosts` / `env` |
| craft-super-code | craft-classify、craft-verify、craft-coverage、craft-review、craft-worktree、craft-handoff | 默认增量验证、本机环境自学习、多模块覆盖率合并、一步工作树、安全/DDL 门禁与反过度设计澄清 |
| craft-codebase | craft-cb | 符号级切片、依赖、调用影响面与热点扫描（索引隔离于 `~/.craft_data/`） |
| craft-slim | craft-slim | 命令输出脱水压缩，保留关键错误与退出码（原文缓存隔离于 `~/.craft_data/`） |
| craft-usage | craft-usage | 三端 Token、费用估算、Trace 和会话审计 |
| craft-datasec | hook | 默认仅自动脱敏手机号与邮箱（不阻塞），支持自定义规则与 TTL 暂停 |

所有插件遵循**零污染工作树原则**：自动产物全部收口于 `~/.craft_data/{global,projects/<name>-<8位hash>,runtime}`，不在代码仓库或 worktree 内自动建 `.craft/` 或 `.tmp/craft/`。`craft-memory`、`craft-knowledge`、`craft-experience` 与 `craft-notes` 保留为 `craft` 内核 npm 依赖，面向三端宿主统一由 [Context](craft-context/README.md) 提供入口。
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

Node.js ≥23，pnpm 版本见 package.json。使用已配置的 craft-common 包，先构建内部依赖和 DataSec，再执行以下命令。

```sh
pnpm run typecheck:local
pnpm test:slim
pnpm build:plugins
pnpm test:plugins
node --test scripts/test-v043-architecture.mjs craft-context/tests/*.test.ts craft-codebase/tests/*.test.ts craft-usage/tests/*.test.ts craft-datasec/tests/*.test.ts craft-super-code/scripts/test-*.mjs
```

六包由 scripts/build-cli-plugins.mjs 写入 dist/plugins。市场仓库负责同步、校验、打包与发布。构建和同步本身不会安装到宿主或推送远端。

### Worktree 任务接续

跨会话先用 craft-worktree recent 查看任务，再按任务 ID 恢复。新分支默认使用本地日期和任务名，例如 `feat/csc-20261219-context-evolution`。重名时依次追加 `-2`、`-3`。`--ticket` 仅用于关联任务。要在分支名中包含需求编号，可在 `.craft/config.local.yaml` 的 `git` 下设置 `includeTicketInBranch: true`。共享台账、租约、私有快照、恢复边界和清理规则见 [任务接续说明](craft-super-code/references/cli-tools.md#task-continuity)。

[任务建议与自主协作](docs/advice.md)提供六个独立包的标准输入示例。Super Code 可通过 craft-delivery run --file 串联诊断、经验、重验和成本建议。
