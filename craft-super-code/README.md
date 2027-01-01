# Craft Super Code

只需选择是否让助手自动完成。无需指定检查等级。

| 模式 | 如何使用 | 执行方式 |
|---|---|---|
| 自动完成（默认） | 直接提出开发任务 | 先按 `craft-clarify` 自查事实与歧义（无歧义直接推进，有实质决策缺口停下按设计前沿提问），在授权范围内执行、复测、独立评审并报告 |
| 手动确认 | “先给方案，等我确认” | 方案和验收时确认，已确认的决定不重复询问 |

两种模式共用验证和评审标准。明确的小改可以复用已批准的目标和验收项，不反复写需求、方案与计划。涉及公共接口、状态、权限或范围变化时重新核对。合并和发布须有明确授权。

`craft-classify` 的 `verificationHints` 告诉你什么检查能发现这次错误，不代表已经执行。普通验证和隔离回归分别留证。用 `craft-review --task-id ID --dry-run` 查看包含已批准验收项的本地审查包；默认不把计划发给外部模型。参见[怎样选择检查和复核 Spec](references/checks.md)。

## 长任务提醒

宿主同时提供会话、轮次和调用标识时，单轮累计 50 次常规工具成功回调后提示一次。失败、编辑、分支切换和待交接通知走原有处理逻辑。提醒不暂停任务，不替代验收。设置 `SC_TURN_CHECKPOINT=off` 可关闭。计数保存在 `$XDG_STATE_HOME/craft/turn-checkpoints`（默认 `~/.local/state/craft/turn-checkpoints`），只写标识摘要和提示标记，不记录命令或返回正文。

当宿主明确给出上下文使用率达到 70% 时，craft-context 每次最多召回一条完整记录，限制在 800 字符内。craft-slim 对符合改写条件的命令使用已有的高占用压缩策略。未提供使用率时采用原预算。

## 命令确认与写入范围

下载、管道解析、单个临时或构建目录清理、恢复单个现有普通文件由宿主处理。复合命令中的其他操作仍逐段检查。执行下载内容的风险由调用方判断。

批量删除、工作区重置、非保护分支强推、数据卷删除和破坏性 SQL 等需要确认。Claude 和 Antigravity 返回 `ask`。有会话标识的 macOS Codex 使用本机对话框展示工作目录和命令，选择「仅允许本次」只继续当前调用。取消、45 秒未响应、无法显示完整命令、缺少会话或不支持对话框时拒绝。保护分支强推、擦盘和自行授信等始终拒绝。以上为默认设置。

项目启用保护路径、必需产物或简报要求后，写入指定目录时才检查 `CONSTRAINTS.md`。策略配置、会话归属、敏感凭据、锁文件、代码安全和通用 SQL 检查独立生效。

## 一次需求怎么完成

- **需求说明**讲清用户要看到的变化、边界和验收例子。
- **技术方案**说明关键选择、影响范围和失败后怎么恢复。
- **实施计划**把能独立验证的结果列为交付项。比如“用户能查到自己的订单”是一项，数据库查询、接口实现和测试属于项内执行步骤。
- **验收结果**列出实际观察、剩余风险和证据。改动使已验收的结果失效时，自动提示重验。

小需求用一条任务记录即可。助手在技术方案完成后自动安排依赖和执行顺序。详见[实施计划与验收](references/lifecycle.md)。

## Doctor 插件健康检查

Doctor 的实现与测试由 `craft-common-base` 统一维护。Super Code 保留命令入口。从市场根目录执行 `node plugins/craft-super-code/bin/craft-doctor.mjs codex plugins/craft-*` 可汇总检查所有插件。将 codex 换成 claude 可检查 Claude Code。不传插件目录时只检查当前包。其他插件独立安装后仍能运行各自包内的同名脚本，无需再安装 Super Code。

Doctor 只读检查声明、Hook 文件和可执行权限，报告事件缺口、重复插件、混用版本和共享事件。共享事件不代表冲突。在项目目录运行时使用绝对路径指向脚本与插件包，设置 SC_TASK_ID 可查看当前任务的协作摘要。最近一天的本地事件可能来自手动调用，不能据此认定宿主已信任、执行或拦截。它不会修复配置或变更权限。

## 安装

```bash
# Claude Code 2.1.275+（插件含 agents/ 只读 reviewer 与 commands/ slash 命令）
/plugin marketplace add <owner>/<repo>
/plugin install craft-super-code --marketplace <owner>/<repo>

# Codex（安装后另行核对信任状态）
codex plugin marketplace add <owner>/<repo>
codex plugin add craft-super-code@<marketplace>
```

安装/升级 Codex 后必须运行 `/hooks` 并人工信任每条 Hook（Codex 按内容哈希信任，升级后需重新信任）；Antigravity 使用插件根 `hooks.json`（清单通过 `${ANTIGRAVITY_PLUGIN_ROOT}` 定位脚本，需在实际宿主复核变量支持）。不要同时装托管 plugin 和 `npx skills add`，否则会得到两套同名 skill。

## 发布技能与状态

市场包使用 `plugin-skills/` 中的 6 个正式技能，15 个斜杠命令将请求转到正式入口；源码 `skills/sc-*` 仅为开发兼容。4 个只读评审代理只获得 Read、Grep、Glob。`bin/craft-trust.mjs` 管理[仓库配置授权](../docs/adr/0005-repository-configuration-trust.md)，授权配置和授权修改策略是两件事。

- `craft-loop start --prompt "目标" --max 10` 与 Stop 共用工作树运行时的 `loop/state.json`。默认 10 轮，最多 50 轮；连续 3 次 Git 指纹无变化会停止。`done --evidence "实测结果"` 记录声明，`done --verify-cmd "命令"` 只接受成功退出。`--force` 只覆盖未勾选的清单项，不能代替证据。
- `craft-orchestrate next --spawn-plan --root DIR --host codex` 输出宿主任务单，不创建代理。`craft-autopilot record` 和 `craft-orchestrate record` 对已领取的任务要求当前 `--owner`，详见[编排协议](references/orchestration-protocol.md)。
- `craft-rework verify` 必须实际执行命令；旧仓库状态不能提供可执行命令。`resolve --verified --evidence "…"` 需要成功回执。新状态不会写回 `.super-code/`。

## 支持的技术栈

**明确承诺支持**（其余语言允许不写）：

| 栈 | 探测入口 | 能识别的命令与框架 |
| --- | --- | --- |
| Java | `pom.xml`、`build.gradle[.kts]`、`mvnw`、`gradlew` | Maven：`verify` / `compile` / `test` / `package` / JaCoCo；Gradle：`check` / `classes` / `test` / `build` / `jacocoTestReport`；Spring Boot / Quarkus |
| JavaScript/TypeScript | `package.json` + 任一 lockfile | lint / typecheck / test / coverage / build / docs；React、Vue、Next、Nuxt、Angular、Svelte、Vite；`tsc` / `vue-tsc` / `svelte-check`；Vitest / Jest / node:test |
| Python | `pyproject.toml`、`requirements*.txt`、`setup.py`、`setup.cfg`、`tox.ini`、`pytest.ini`、`Pipfile` | Ruff / flake8 / pylint / black；mypy / pyright；pytest；Poetry / uv 的 build；Django / Flask / FastAPI |

Go / Rust 目前只做额外探测，不属于承诺范围。

**“支持”的边界**：`detect-stack.mjs` 只读项目清单，报告项目自己声明的命令，并生成 `.super-code/policy.json`；它不打包 linter、不执行工具链、不保证命令在本机一定成功。探测不到的项写 `null` / `# TODO`，不猜。

## 怎么用

**只记一个入口：`/super-code`。** 不知道怎么开始就输它，不带参数也行——会先问你想做哪一类（改个小东西 / 加改功能 / 排故障 / 复盘 / 不确定），然后只给你下一步，不背菜单。

装好后也可以直接说人话，router 会识别风险并选下一步：

```text
/super-code 这个需求该走哪一步
这个改动跨了三个模块，我按什么顺序推进
这个需求需要先写方案吗
```

Claude Code 保留阶段命令。`/sc-grill` 使用 `craft-clarify` 的研发澄清流程。`/sc-implement-graph` 与 `/sc-orchestrate` 复用同一份计划和调度状态。`/sc-retro` 复盘整轮工作，`/sc-learn` 核实一条教训，都按[经验移交](references/learning.md)处理一次。其他宿主直接点名 `craft-super-code` 和要做的阶段。

单装时可按[通用步骤](../shared/goal.md)核对目标，建议命令为 `node <插件目录>/bin/craft-super-code-advice.mjs`。研发快照、分支租约、代码评审、安全与独立 QA 仍由 Super Code 负责。没有 Context 入口时只报告可复验候选，保留研发证据。一般资料整理和会后跟进可单装 [Context](../craft-context/README.md) 使用 `craft-goal`。

## 自动交接和手动接续

每次正常收尾、支持的压缩前事件都会刷新私有交接记录。记录按工作区、分支、任务和会话隔离，保存在用户状态目录的 `craft/briefs` 下。不会把自动记录写成全工作区共用的活动交接。可以用 `SC_CONTINUITY=off` 停用自动记录。详细交接规则见 [工作流](references/workflow.md)。

使用 `brief --from-session <会话标识>` 查看当前磁盘与已保存要点组合出的交接。传入 `--data` 才保存人工或 Agent 补充的内容。交接信息里的约束默认累积，只有用户明确更正时才用 `replaceConstraints` 和完整的约束列表替换。不会自动继承其他工作树里的记录。


随时输入「使用 craft-rollover 准备交接」。Codex 可用 `$craft-rollover`，Claude Code 可用 `/craft-super-code:craft-rollover`。Antigravity 可通过插件建议或上述自然语言调用。

「准备交接」保存快照并展示选项。「换个会话继续」刷新快照后直接请求新会话，无需再次确认。新会话保留启动工作区，只恢复当前任务明确涉及的目录。普通新会话默认忽略共享交接索引。宿主提供原生选项和创建能力时优先使用，缺少能力时回退到文字或命令。前台聚焦由客户端决定。

有占用数据时，默认 60% 提醒整理进度，75% 请求同任务交接。也可由第 3 次压缩或无压缩时 40 轮触发。Stop 只作提示。SC_ROLLOVER_AFTER 调整压缩次数。SC_ROLLOVER_MODE 优先于任务、项目和用户配置。配置在 `$XDG_STATE_HOME/craft/rollover/policy.json`，默认状态目录为 `~/.local/state`。

```json
{"mode":"auto","maxAutomaticHandoffs":3,"projects":{"/absolute/worktree":{"mode":"confirm","tasks":{"demo":{"mode":"suggest"}}}}}
```

auto 在宿主允许时自动请求接续，confirm 先确认，suggest 只提醒，off 关闭策略触发。配置损坏、进度不变或达到连续次数上限时回到确认。手动交接仍可用。自动票据 30 分钟有效，凭来源会话绑定目标回执，目标会话核验工作区和租约后才能接管。只有接管成功才提供打开动作，按钮、前台聚焦及创建权限由宿主决定。具体命令见 [交接技能](plugin-skills/craft-rollover/SKILL.md)。

## 目录

```text
skills/           14 个 SKILL.md（router + 13 个 sc-* 阶段）
commands/         15 个 slash command 包装
agents/           standards/spec/risk/health 四个独立审查 agent
hooks/            hooks.json + guard.mjs（PreToolUse 写入守卫/secret tripwire）
                  + bash-guard.mjs（PreToolUse Bash/PowerShell 破坏性命令 guard）
                  + context-monitor.mjs（会话结束提示，可忽略）
                  + pre-compact.mjs（PreCompact：压缩前静默保存任务检查点）
                  + bootstrap.mjs（SessionStart 注入开工必读 + 交接续作指针）
                  + ddl-post.mjs（PostToolUse：写完 .sql 立即跑 DDL 规范扫描并提示）
                  + bash-audit.mjs（PostToolUse Bash：敏感命令写入账本）
                  + subagent-stop.mjs（SubagentStop：编排任务缺交接时提示/strict 阻断）
                  + session-end.mjs（SessionEnd：记录收尾摘要，保留活动交接）
                  + quality-gate.mjs（Stop 时运行项目质量门，失败要求重修）
                  + stop.mjs（Stop 单一协调器：loop 与质量门只输出一个 block）
                  + loop.mjs（Stop 有界循环）
references/       workflow、artifact-templates、policy、gates、learning、
                  engineering-checks、documentation、quality-gates（可执行质量门）、
                  skill-tools（skill 步骤→工具单一登记表）、principles（工程原则索引）、
                  skill-authoring（skill 编写 TDD 协议）、agent-roster.json（角色登记）、
                  orchestration-protocol（实现式编排的宿主协议）、
                  agent-prompts（英文原文/改写 + 中文注释，可选注入）
scripts/          除下列既有脚本外，新增约束化工具：
                  handoff（交接清单生成/校验/续作/归档）、brief（开工必读）、
                  redlines-check（红线机器校验）、rework（拦截后重修状态机）、
                  classify（评估风险）、craft-delivery（实施计划、依赖及证据校验）、
                  rules-gc（陈旧规则扫描与受控归档）、review-evidence-check（证据门）、
                  gate-edit-check（放宽门检测）、contract-check（声明式完成契约）、
                  task-ledger（append-only 账本）、review-package（diff 单文件化）、
                  pr-evidence（commit/tree 绑定回执）、ddl-check（MySQL DDL 规范扫描，
                  供 pre-commit hook 与 PostToolUse 使用）；各自有 test-* fixture。
                  既有：validate-skills、run-evals、run-holdout、check-artifacts、
                  init-policy、promote-learnings、generate-docs、test-generate-docs、
                  detect-stack、test-detect-stack、test-guard、init-docs、test-init-docs、
                  loop、test-loop、orchestrate、test-orchestrate、run-behavioral-evals，
                  quality-gates、quality-budget、coverage-gate、flaky-quarantine、
                  test-quality-check、mutation-gate、architecture-check、docs-drift、
                  review-report、reviewer-calibration、quality-trend、
                  learnings-aggregate、affected-packages、install-quality-ci、
                  agent-text-audit、usage-report、test-quality-tools，以及 scripts/lib/{lexical,quality}.mjs
evals/cases/      训练集：每 skill 一个 case 文件
evals/holdout/    留出集：冻结、不参与调参
docs/             README 索引 + design/（设计与实现记录）
.claude-plugin/   Claude Code manifest + marketplace + icon
.codex-plugin/    Codex manifest
```

## 验证

独立评测执行器（craft-eval）已为本包建立 regression suite：`craft-eval/{suite,subject,runtime}.json` + `runner.mjs`，覆盖 12 个确定性 case，审计与覆盖检查无 gap。在 `craft-eval` 仓库根目录执行：

```bash
node dist/src/cli.js validate <path>/craft-super-code/craft-eval/suite.json
node dist/src/cli.js audit <path>/craft-super-code/craft-eval/suite.json
node dist/src/cli.js run <path>/craft-super-code/craft-eval/suite.json \
  <path>/craft-super-code/craft-eval/subject.json \
  <path>/craft-super-code/craft-eval/runtime.json \
  --workspace <path>/craft-super-code --output <外部目录> --fail-on-failed
```

本机结果（2026-12-07）：`validate valid (12 cases)`、`audit passed`、`run 12/12 passed`。这不替代真实 agent Tier 2.5/3，也不代表 skill 增益。

`craft-eval/` 是开发/回归资产，随 plugin 根目录一起分发（约几 KB）；`outputs/` 已 gitignore，不会进入包。

包自身 CI：`.github/workflows/self-check.yml` 跑 Tier 1、Tier 2 训练/冻结留出、全部 fixture、quality-tools 与 behavioral dry-run。目标项目的 CI 用 `scripts/install-quality-ci.mjs` 生成。

```bash
node scripts/validate-skills.mjs      # Tier 1 结构 lint
node scripts/run-evals.mjs            # Tier 2 训练集路由
node scripts/run-holdout.mjs --strict-floor --min-rank1 60   # 留出集（冻结，防回退）
node scripts/check-artifacts.mjs      # 产物登记表
node scripts/test-generate-docs.mjs   # 生成器 fixture 测试
node scripts/test-guard.mjs           # hook fixture 测试
node scripts/test-detect-stack.mjs    # 栈探测 fixture 测试
node scripts/test-init-docs.mjs       # 文档骨架 fixture 测试
node scripts/test-loop.mjs            # 循环状态/hook fixture 测试
node scripts/test-loop-parity.mjs     # loop.mjs 侧的中立用例表 replay 测试
node scripts/test-orchestrate.mjs     # 编排调度 fixture 测试
node scripts/run-behavioral-evals.mjs --dry-run   # Tier 2.5/3 评测计划（无需 agent）
node scripts/test-behavioral-evals.mjs # 行为评测运行器 fixture 测试
node scripts/test-quality-tools.mjs   # 可执行质量门 fixture 测试

# 约束化工具 fixture（开工必读/红线/交接/上下文/重修/评估风险/ticket/GC）
node --test scripts/test-{brief,redlines,handoff,craft-gates,rework,quality-gate,classify,delivery-plan,lifecycle,rules-gc}.mjs

# 手动端到端（临时目录，不污染源仓库）
node scripts/brief.mjs generate --root /tmp/sc-demo --json
node scripts/craft-handoff.mjs rollover --root /tmp/sc-demo --host codex --data '{"goal":"示例"}' --json
node scripts/handoff.mjs validate --input "$HANDOFF_PATH" --json # 取上一条命令的 handoffPath，使用绝对路径

claude plugin validate .              # 宿主校验

# 项目侧：执行 policy 里的 fast/full/docs 检查，并接入 CI/git hooks
node scripts/quality-gates.mjs --mode all --check --report .super-code/quality-report.json
node scripts/install-quality-ci.mjs --root . --dry-run

# Tier 2.5/3 真实验收（需要已认证的宿主 CLI；请把模型 id pin 在环境变量里）
node scripts/run-behavioral-evals.mjs \
  --adapter scripts/eval-adapters/claude.mjs \
  --model "$SC_EVAL_CLAUDE_MODEL" --trials 3 --tier all
node scripts/run-behavioral-evals.mjs \
  --adapter scripts/eval-adapters/codex.mjs \
  --model "$SC_EVAL_CODEX_MODEL" --trials 3 --tier all

# 新项目接入：先探测项目自己的命令（只读），再生成 policy 和文档骨架
node scripts/detect-stack.mjs --root .
node scripts/init-policy.mjs --dir . --detect
node scripts/init-docs.mjs --root .
```

本机结果（2026-12-07）：

| 检查 | 结果 |
| --- | --- |
| Tier 1 结构 lint | 13/13 pass，0 warning |
| Tier 2 训练集 rank-1 | 86/86 = 100%（floor 90%） |
| Tier 2 留出集 rank-1 | 13/14 = 92.9%；top-3 14/14 = 100%（v1，本轮用于诊断同义词表，已不是干净对照） |
| Tier 2 新冻结集 v2 rank-1 | 25/26 = 96.2%；top-3 26/26 = 100%（`evals/holdout/routing-v2.json`，同义词表定稿后另写、只测一次） |
| 碰撞余弦（8 对） | 最大 0.290，无警告 |
| 生成器 fixture 测试 | 32/32 pass（SQL DDL + Prisma + JSON Schema + GraphQL/proto 契约视图） |
| hook fixture 测试 | 12/12 pass |
| 栈探测 fixture 测试 | 54/54 pass（Java Maven/Gradle + wrapper/JaCoCo、React/Vue、Python uv/poetry/setup.cfg/tox/FastAPI、Go、monorepo workspaces，以及 init-policy 集成） |
| 文档骨架 fixture 测试 | 19/19 pass |
| 循环 fixture 测试 | 13/13 pass |
| 编排 fixture 测试 | 41/41 pass（状态机、租约、verifier 门禁、handoff/路径校验、并发上限） |
| 行为评测 runner fixture 测试 | 11/11 pass（mock adapter，无需真实 agent） |
| 真实 Claude Tier 2.5（`--plugin-dir`，3 trials） | 6/6 = 100% 触发（2 条 signature 查询） |
| 真实 Codex Tier 2.5 | unobserved（Codex 事件流不暴露 Skill 调用，不冒充通过） |
| 局部变更端到端演练（玩具仓库） | 跑通 9 个阶段，暴露并修掉 3 个真问题（设计 §15c） |
| 真实项目局部变更演练（craft-usage 真实代码副本） | 红→绿、双轴 review、retro、learning 6 道门；发现并修掉 import 即执行 `main()` 的 bug |
| `claude plugin validate` | 通过 |
| Codex 插件安装验证 | 通过（`codex plugin marketplace add .` + `codex plugin add craft-super-code@craft-super-code`，installed/enabled v0.3.0，验证后已清理） |

**别把 100% 当成路由已验证。** 训练集是调参输入，留出集才是对照。2026-12-15 给 `scripts/lib/lexical.mjs` 加了**领域同义词规范化**（算法层：说法→术语、记下→记录、出处→证据…，不改任何 SKILL description），留出集 v1 从 9/14 升到 13/14、训练集保持 86/86、碰撞 0.290 无警告。因为 v1 被用于诊断，它已不是干净对照；同义词表定稿后另写了一份冻结集 `routing-v2.json`（只测一次，25/26）。词法代理仍是短中文查询的粗略代理，真正的泛化门是 Tier 2.5（真实 agent 是否触发），评测框架已实现，并已用真实 Claude CLI 跑出第一批数字：

- 未装插件、`text` 输出：3 trials 下 1/6 = 16.7%（低于 60% 阈值）。
- 加 `--plugin-dir` + `stream-json` 的 `Skill` tool_use + 命名归一化：3 trials 下 6/6 = 100%。

这证明评测链路能真实执行，也说明触发测量依赖“宿主是否真的暴露 skill 调用”。Codex 当前不暴露 Skill 事件，触发只能记为 `unobserved/inconclusive`，不能当作通过。Tier 3 输出质量与 nightly CI 仍未做。详见设计文档 §15c。

## hook 时机与可拆卸性

**什么时候校验什么**（分层，越靠前越快、越靠后越权威）：

| 时机 | 跑什么 | 为什么在这里 | 不要放什么 |
| --- | --- | --- | --- |
| agent 写文件/跑命令时（PreToolUse） | 不可逆动作、secret、受保护路径、Bash 破坏性命令 | 唯一能真正**阻止**的一刻 | 慢检查（每次写入都卡） |
| 写完之后（PostToolUse） | DDL 规范、格式提示 | 即时反馈，错误立刻修 | 硬门（PostToolUse 拦不住写入） |
| 提交前（pre-commit） | DDL 扫描、lint、fast 测试、放宽门检测 | 快、本地、失败便宜 | 全量测试（太慢，人会 `--no-verify`） |
| 推送前（pre-push） | full 测试、覆盖率、mutation | 离开本机前最后一道 | 交互式判断 |
| CI（PR） | 全部权威检查 | **唯一不可绕过**：本地 hook 永远能被 `--no-verify` 跳过 | 依赖本地环境的东西 |
| agent 回合结束（Stop） | 质量门、loop 收敛 | 防止"agent 自称完成" | 长任务 |
| 上下文压缩前（PreCompact） | 保存任务检查点和四段交接 | 压缩前落盘 | 代码校验 |

原则：**pre-commit 必须快（秒级）**，否则会被绕过；重检查放 pre-push 和 CI；本地 hook 是提示和早拦截，CI 才是权威。`install-quality-ci.mjs` 生成的 hook 正是这个分工（pre-commit = DDL + fast，pre-push = full）。

**可拆卸性（portable units）**：每个部件尽量零依赖、可单独拷走。

| 部件 | 单独拷走能用吗 | 说明 |
| --- | --- | --- |
| `hooks/guard.mjs` | ✅ | 只用 Node 内置；读可选 `.super-code/policy.json` |
| `hooks/bash-guard.mjs` | 随插件使用 | 命令分析及本机单次确认，依赖 confirm-command、Git 拓扑与 trace |
| `hooks/bootstrap.mjs` | ✅ | 只读工作区里的交接索引，没有就不输出 |
| `hooks/context-monitor.mjs` | 可选 | 记录压缩次数、回合和明确的任务边界 |
| `hooks/pre-compact.mjs` | 可选 | 复用工作树检查点 |
| `hooks/ddl-post.mjs` | ⚠️ 需 `scripts/ddl-check.mjs` | 缺扫描器时静默放行 |
| `hooks/quality-gate.mjs` | ⚠️ 需 `scripts/quality-gates.mjs` | 调用项目质量门 |
| `hooks/stop.mjs` | ⚠️ 需 `loop.mjs` + `quality-gate.mjs` | 单一协调器 |
| `scripts/*.mjs` | ✅ | 每个都是零依赖 CLI，可单独运行（如 `ddl-check.mjs --files a.sql`） |
| skill | ⚠️ 需同包的 `references/` | SKILL.md 会引用共享参考文档 |

使用构建后的插件包以包含 Hook 的配套模块。

## 文档

- [设计文档](docs/design/super-code-design.md)：目标流程、产物登记表、强约束、知识沉淀、封装方式、落地路线。§15b 是对抗性 review 的 27 条处置，§15c 是实现与评测记录。
- [产物模板](references/artifact-templates.md)：术语表、聚合目录、上下文地图、逻辑 ER / 物理 ERD、数据字典、状态机、C4、ADR、需求说明、交付项、缺陷 与 learning record、CONSTRAINTS.md。
- [工作流参考](references/workflow.md)、[policy](references/policy.md)、[门禁](references/gates.md)、[学习循环](references/learning.md)。
- [工程检查基线](references/engineering-checks.md)：按触发面加载的安全、稳定性、性能、可观测性、契约、迁移、测试有效性清单。摘要自本机 `~/.agents/references/engineering-standards/`，不复制原文。
- [文档规范](references/documentation.md)：中文/英文的分工（人读中文、机器读英文、专名保留英文）、文档放哪里（长期资产 `docs/`、单次需求 `.tmp/craft/`、术语表默认根目录）、推荐目录树。

## 设计要点

- 核心做成可移植 Skill，Plugin 只做团队分发、hooks 和宿主适配。
- 默认按改动确定检查项，不强制每次走完整流程；跳过的阶段必须写原因。
- 文档产物分三类：**派生型**（物理 ERD、渲染文档）由脚本生成，禁止手写；**综合型**（逻辑 ER、数据字典、聚合目录、上下文地图）由 AI 起草、人确认语义；**决策型**（术语、ADR、契约）只能人拍板。
- 强约束分五层：context、principle、policy、hook、platform。
- 所有阶段 skill 用 `sc-*` 命名空间（本机 `~/.agents/skills` 的 115 个目录里有 15 个与上游流程同名）。前缀只解决命令名冲突，路由冲突靠「不要同时启用两个 router」。
- 缺陷事实和修复证据留在原任务。可复验的方法交给 Context。复盘记录不证明经验有效，写入规则需另行确认。

## 还没做

- **真实项目演练**：已在 `craft-usage` 的真实代码副本（26 个文件，含真实库与测试）上跑完一次局部变更：`--host` 过滤、红→绿、双轴 review、retro、learning record 六道门。演练发现并修掉一个真问题（脚本 import 即执行 `main()`）。尚未在 2–3 个不同项目上验证 retro 不产生垃圾规则。
- **Tier 2.5 / Tier 3 真实验收**：Claude Tier 2.5 已完成 3 trials × 2 查询 = 6/6 触发（`--plugin-dir` + `stream-json`）；Codex 因不暴露 Skill 事件记为 unobserved；Tier 3 输出质量与 nightly CI 仍未做。
- **产品/立项层**：不替代 BRD/PRD 流程。业务立项仍用项目自己的流程，Super Code 从「已有软件任务」进入。
- **可执行质量门**：脚本与 fixture 测试已就位（见 `references/quality-gates.md`），但尚未在真实大型仓库上跑出 CI 历史/趋势；reviewer gold set、architecture rules、quality budget 需要每个项目自己配置。
- **属性测试 / 变异测试**：mutation gate 已实现，但默认不启用；property-based testing 仍作为按影响采用的建议，未设为硬门。

已补齐：生成器支持 SQL DDL / Prisma / JSON Schema / GraphQL / proto（后两者为契约视图）；`sc-implement-graph` 作为 `sc-orchestrate` 的别名命令；可执行质量门、CI/git hook 安装器与跨项目学习聚合。


这些是**工具与钩子层**的补齐；真实项目规模与多项目 retro 验证仍见上节「还没做」。
