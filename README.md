# Craft Capability 0.39.0

[Super Code 交付流程](craft-super-code/references/lifecycle.md)按需求场景安排交付项，核对实现、测试、增量覆盖率和独立验收。可绑定原始需求清单。受保护 CI 可进一步核验修复前后的断言与评审、验收签名。

Super Code 支持带交接的「换个会话继续」。默认压缩三次后提醒，保留原工作区，新会话核验成功才移交受管租约。原生选项和自动打开取决于宿主支持。

面向 Claude Code、Codex 和 Antigravity 的六个独立 CLI 插件。宿主通过命令和 Hook 按需调用。无需后台 MCP 服务。

[六个插件的定位与能力边界](docs/capability-boundaries.md)说明各插件负责的事实和决策。目标系统的运行观测（Runtime）归入 Super Code，供诊断、验证和交付共用，设计上不依赖特定企业平台或 Skill。

| 插件 | 入口 | 用途 |
| --- | --- | --- |
| craft-context | craft-ctx | 记忆、笔记、经验和知识的检索、采用、验证、晋升和撤销 |
| craft-super-code | craft-classify、craft-verify、craft-coverage、craft-review、craft-delivery | 分级、授权、验证、评审、独立验收和交接，含 craft-git、craft-contract、craft-diagnose |
| craft-codebase | craft-cb | 语义位置、依赖、变更影响与测试定位 |
| craft-slim | craft-slim | 对受支持的命令输出分级压缩，保留错误和退出状态 |
| craft-usage | craft-usage | 三端 Token、费用估算、Trace 和会话审计 |
| craft-datasec | hook | 默认仅检查手机号和邮箱，附件和扩展规则按需开启 |

Context 统一调用四个内部包的相关能力。memory、knowledge、experience 和 notes 保留内部领域实现，对外由 [Context](craft-context/README.md) 提供统一入口。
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
pnpm typecheck
pnpm test:slim
pnpm build:plugins
pnpm test:plugins
node --test craft-context/tests/*.test.ts craft-codebase/tests/*.test.ts craft-usage/tests/*.test.ts craft-datasec/tests/*.test.ts craft-super-code/scripts/test-*.mjs
```

六包由 scripts/build-cli-plugins.mjs 写入 dist/plugins。市场仓库负责同步、校验、打包与发布。构建和同步本身不会安装到宿主或推送远端。

### Worktree 任务接续

跨会话先用 craft-worktree recent 查看任务，再按任务 ID 恢复。新分支默认使用本地日期和任务名，例如 `feat/csc-20261219-context-evolution`。重名时依次追加 `-2`、`-3`。`--ticket` 仅用于关联任务。要在分支名中包含需求编号，可在 `.craft/config.local.yaml` 的 `git` 下设置 `includeTicketInBranch: true`。共享台账、租约、私有快照、恢复边界和清理规则见 [任务接续说明](craft-super-code/references/cli-tools.md#task-continuity)。

[任务建议与自主协作](docs/advice.md)提供六个独立包的标准输入示例。Super Code 可通过 craft-delivery run --file 串联诊断、经验、重验和成本建议。
