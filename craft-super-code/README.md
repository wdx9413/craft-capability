# Craft Super Code

> 包名 `craft-super-code`，流程名仍叫 Super Code。本目录是 `craft-capability` 下的 skill/plugin 源，不是 npm 子包；打包时由发布流程整体复制到 `craft-marketplace/plugins/craft-super-code`。

把一次研发任务路由到合适的流程阶段，并用**可校验的文档产物**代替「AI 每次都重新发明模型」。轻量、分档、带显式人工门禁。

当前状态：**可安装的 skill 包 + Claude Code / Codex 双宿主 plugin（v0.4.0）**。13 个 skill、14 个 slash command、hooks、校验脚本、两级词法评测、Tier 2.5/3 行为评测框架、工程检查基线（按触发加载）都已就位并通过本机验证。生成器已支持 SQL DDL / Prisma / JSON Schema / GraphQL / proto；Codex 插件安装已在本机验证通过；已在 `craft-usage` 真实代码副本上完成一次 L1 演练。真实项目规模与多项目 retro 验证仍在「还没做」中。

## 安装

```bash
# Claude Code 2.1.275+
/plugin marketplace add <owner>/<repo>
/plugin install craft-super-code --marketplace <owner>/<repo>

# Codex（manifest + openai.yaml overlay，已在本机验证安装）
codex plugin marketplace add <owner>/<repo>
codex plugin add craft-super-code@<marketplace>
```

二选一：不要同时装托管 plugin 和 `npx skills add`，否则会得到两套同名 skill。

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

装好后也可以直接说人话，router 会判定档位并选下一步：

```text
/super-code 这个需求该走哪一步
这个改动跨了三个模块，我按什么顺序推进
要不要写 spec，还是直接改
```

也可以直接点名某个阶段（`/sc-grill`、`/sc-model`、`/sc-spec`、`/sc-tickets`、`/sc-tdd`、`/sc-review`、`/sc-retro`、`/sc-learn`、`/sc-classify`）。

档位：

| Tier | 判据 | 走哪些阶段 |
| --- | --- | --- |
| L0 | 单文件、错字、无行为变化 | 直接改 → lint + focused tests |
| L1 | 2–10 文件、一个模块、有行为变化 | grill → model（增量）→ spec → tdd → review → retro |
| L2 | 跨模块/跨仓、架构、多角色 | 同上，model 走全套，加 tickets |
| L3 | 超大、雾状、多会话、可并行 | 先 wayfinder 决策地图，再回到 L1/L2 |

风险覆盖：schema、迁移、鉴权、契约、infra、PII 相关改动**最低按 L1 走**，不按文件数定档。

## 目录

```text
skills/           13 个 SKILL.md（router + 12 个 sc-* 阶段）
commands/         14 个 slash command 包装
agents/           standards/spec/risk/health 四个独立审查 agent
hooks/            hooks.json + guard.mjs（PreToolUse 写入守卫/secret tripwire）+ bootstrap.mjs（压缩后重注入）+ loop.mjs（Stop 循环）
references/       workflow、artifact-templates、policy、gates、learning、
                  engineering-checks、documentation、quality-gates（可执行质量门）、
                  orchestration-protocol（实现式编排的宿主协议）、
                  agent-prompts（英文原文/改写 + 中文注释，可选注入）
scripts/          validate-skills、run-evals、run-holdout、check-artifacts、
                  init-policy、promote-learnings、generate-docs、test-generate-docs、
                  detect-stack、test-detect-stack、test-guard、init-docs、test-init-docs、
                  loop、test-loop、orchestrate、test-orchestrate、run-behavioral-evals，
                  quality-gates、quality-budget、coverage-gate、flaky-quarantine、
                  test-quality-check、mutation-gate、architecture-check、docs-drift、
                  review-report、reviewer-calibration、quality-trend、
                  learnings-aggregate、affected-packages、install-quality-ci、
                  agent-text-audit、usage-report、spec-review-check、test-quality-tools，以及 scripts/lib/{lexical,quality}.mjs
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
node scripts/init-policy.mjs --dir . --detect --tier L1
node scripts/init-docs.mjs --root .
```

本机结果（2026-12-07）：

| 检查 | 结果 |
| --- | --- |
| Tier 1 结构 lint | 13/13 pass，0 warning |
| Tier 2 训练集 rank-1 | 86/86 = 100%（floor 90%） |
| Tier 2 留出集 rank-1 | 9/14 = 64.3%；top-3 10/14 = 71.4%（冻结对照，不用于调参） |
| 碰撞余弦（8 对） | 最大 0.281，无警告 |
| 生成器 fixture 测试 | 32/32 pass（SQL DDL + Prisma + JSON Schema + GraphQL/proto 契约视图） |
| hook fixture 测试 | 12/12 pass |
| 栈探测 fixture 测试 | 54/54 pass（Java Maven/Gradle + wrapper/JaCoCo、React/Vue、Python uv/poetry/setup.cfg/tox/FastAPI、Go、monorepo workspaces，以及 init-policy 集成） |
| 文档骨架 fixture 测试 | 19/19 pass |
| 循环 fixture 测试 | 13/13 pass |
| 编排 fixture 测试 | 41/41 pass（状态机、租约、verifier 门禁、handoff/路径校验、并发上限） |
| 行为评测 runner fixture 测试 | 11/11 pass（mock adapter，无需真实 agent） |
| 可执行质量门 fixture 测试 | 66/66 pass（quality-gates、budget、coverage、flaky、test-quality、mutation、architecture、docs-drift、review-report、calibration、trend、learnings、affected-packages、agent-text-audit、usage-report、spec-review-check、CI 安装） |
| 真实 Claude Tier 2.5（`--plugin-dir`，3 trials） | 6/6 = 100% 触发（2 条 signature 查询） |
| 真实 Codex Tier 2.5 | unobserved（Codex 事件流不暴露 Skill 调用，不冒充通过） |
| L1 端到端演练（玩具仓库） | 跑通 9 个阶段，暴露并修掉 3 个真问题（设计 §15c） |
| 真实项目 L1 演练（craft-usage 真实代码副本） | 红→绿、双轴 review、retro、learning 6 道门；发现并修掉 import 即执行 `main()` 的 bug |
| `claude plugin validate` | 通过 |
| Codex 插件安装验证 | 通过（`codex plugin marketplace add .` + `codex plugin add craft-super-code@craft-super-code`，installed/enabled v0.3.0，验证后已清理） |

**别把 100% 当成路由已验证。** 训练集是调参输入，留出集才是对照；留出集的 miss 来自词法代理本身的局限（纯语义的提问没有共享词汇就路由不到）。真正的门是 Tier 2.5（真实 agent 是否触发），评测框架已实现，并已用真实 Claude CLI 跑出第一批数字：

- 未装插件、`text` 输出：3 trials 下 1/6 = 16.7%（低于 60% 阈值）。
- 加 `--plugin-dir` + `stream-json` 的 `Skill` tool_use + 命名归一化：3 trials 下 6/6 = 100%。

这证明评测链路能真实执行，也说明触发测量依赖“宿主是否真的暴露 skill 调用”。Codex 当前不暴露 Skill 事件，触发只能记为 `unobserved/inconclusive`，不能当作通过。Tier 3 输出质量与 nightly CI 仍未做。详见设计文档 §15c。

## 文档

- [设计文档](docs/design/super-code-design.md)：目标流程、产物登记表、强约束、知识沉淀、封装方式、落地路线。§15b 是对抗性 review 的 27 条处置，§15c 是实现与评测记录。
- [产物模板](references/artifact-templates.md)：术语表、聚合目录、上下文地图、逻辑 ER / 物理 ERD、数据字典、状态机、C4、ADR、spec、ticket、defect 与 learning record、CONSTRAINTS.md。
- [工作流参考](references/workflow.md)、[policy](references/policy.md)、[门禁](references/gates.md)、[学习循环](references/learning.md)。
- [工程检查基线](references/engineering-checks.md)：按触发面加载的安全、稳定性、性能、可观测性、契约、迁移、测试有效性清单。摘要自本机 `~/.agents/references/engineering-standards/`，不复制原文。
- [文档规范](references/documentation.md)：中文/英文的分工（人读中文、机器读英文、专名保留英文）、文档放哪里（长期资产 `docs/`、单次需求 `.scratch/`、术语表默认根目录）、推荐目录树。

## 设计要点

- 核心做成可移植 Skill，Plugin 只做团队分发、hooks 和宿主适配。
- 默认按复杂度分级（L0–L3），不强制每次走完整流程；跳过的阶段必须写原因。
- 文档产物分三类：**派生型**（物理 ERD、渲染文档）由脚本生成，禁止手写；**综合型**（逻辑 ER、数据字典、聚合目录、上下文地图）由 AI 起草、人确认语义；**决策型**（术语、ADR、契约）只能人拍板。
- 强约束分五层：context、principle、policy、hook、platform。
- 所有阶段 skill 用 `sc-*` 命名空间（本机 `~/.agents/skills` 的 115 个目录里有 15 个与上游流程同名）。前缀只解决命令名冲突，路由冲突靠「不要同时启用两个 router」。
- 人和 AI 的发现分两种记录：defect 记录事实（需修复），learning record 记录假设（带 provenance、可撤销、按门槛晋升）。
- 晋升只能人做。append-only 且不可撤销的规则比没有规则更糟。

## 还没做

- **真实项目演练**：已在 `craft-usage` 的真实代码副本（26 个文件，含真实库与测试）上跑完一次 L1：`--host` 过滤、红→绿、双轴 review、retro、learning record 六道门。演练发现并修掉一个真问题（脚本 import 即执行 `main()`）。尚未在 2–3 个不同项目上验证 retro 不产生垃圾规则。
- **Tier 2.5 / Tier 3 真实验收**：Claude Tier 2.5 已完成 3 trials × 2 查询 = 6/6 触发（`--plugin-dir` + `stream-json`）；Codex 因不暴露 Skill 事件记为 unobserved；Tier 3 输出质量与 nightly CI 仍未做。
- **产品/立项层**：不替代 BRD/PRD 流程。业务立项仍用项目自己的流程，Super Code 从「已有软件任务」进入。
- **可执行质量门**：脚本与 fixture 测试已就位（见 `references/quality-gates.md`），但尚未在真实大型仓库上跑出 CI 历史/趋势；reviewer gold set、architecture rules、quality budget 需要每个项目自己配置。
- **属性测试 / 变异测试**：mutation gate 已实现，但默认不启用；property-based testing 仍作为按影响采用的建议，未设为硬门。

已补齐：生成器支持 SQL DDL / Prisma / JSON Schema / GraphQL / proto（后两者为契约视图）；`sc-implement-graph` 作为 `sc-orchestrate` 的别名命令；可执行质量门、CI/git hook 安装器与跨项目学习聚合。
