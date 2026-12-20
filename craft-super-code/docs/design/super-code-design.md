> 历史设计存档。任务流程和确认规则已由[当前说明](../../README.md)与[方案和验收](../../references/gates.md)取代。本文中的旧命令和分级不再适用。

# Super Code: 轻量强约束研发流程能力

**把"领域建模到上线复盘"做成可复用 Skill 核心 + 薄 Plugin 封装，而不是第二个 Superpowers**

| | |
| --- | --- |
| **Status** | Draft v3 for review（v2 经对抗性 review 后修订，见第 15b 章） |
| **Owner** | to be filled by user **[DRAFT - input wanted]** |
| **Scope** | 设计目标、流程状态机、文档产物、强约束、知识回灌、封装方式、分阶段落地。覆盖产品、研发、测试、运维场景；不覆盖具体业务架构决策。 |
| **Related** | `.scratch/research/` 与 `.scratch/research2/` 中的一手资料快照；`references/artifact-templates.md`（产物模板）。 |
| **Audience** | 希望把 AI 研发流程标准化的团队负责人、架构师、研发/测试/运维负责人。 |

> **v2 变更摘要**：新增第 7 章「文档产物」，把领域文档、领域模型、ER 图、数据字典、状态机、C4、ADR 变成有生成者/确认者/存放位置/过期规则的显式步骤。新增 8.4 节 Definition of Done 与反合理化表。新增 10.6 节命名空间决策（`sc-*`）。新增第 15 章修订说明。
>
> **v3 变更摘要**：按对抗性 review 逐条处置（11 条 P0 全部处理，P1/P2 处理 9 条，未采纳项写明理由）。主要改动：流程图与 tier 表对齐、增加风险覆盖分级、统一产物路径为单一登记表、拆分数据字典的结构与语义区块、模型确认改为 policy 可配、learning 记录补齐字段与状态机、plugin 布局补 commands 与 frontmatter 契约、删除重复的第三套分类、补齐诊断/triage/prototype/handoff 入口与运维产物。详见第 15b 章。

---

## 1. Summary

建议把这套能力做成一个**可移植的 Skill 核心**，再用一个**薄 Plugin**解决团队分发、hooks 与门禁。核心不是一条必须从头走到尾的重流程，而是一组可组合、可跳过、可被强约束的能力：先做领域建模与总体设计，按风险决定是否写 spec 和拆 ticket，在确定的测试 seam 上 TDD 实现，做有边界的 review，再通过一个受控 retro 把人和 AI 发现的问题分成两类写入：已发生的缺陷（defect）与待验证的流程学习（learning）。

"轻量"来自四件事：小 skill、短产物、按复杂度分级、**文档产物按档位裁剪而不是常开**。"强约束"来自四件事：明确的阶段门、可执行的检查、受保护路径、受控知识晋升。它不应像 Superpowers 那样默认自动触发整条链，也不应像 Spec-Kit 那样让框架拥有流程。用户始终拥有决策、合并和流程改进的选择权。

**"轻量"到底轻在哪，必须说清，否则它就是一句口号。** 轻在 L0/L1：L0 零文档；L1 只回答几个模型问题（约 10–20 分钟人确认），机械产物由脚本生成。**不轻在 L2**：跨模块工作本来就要写聚合目录和上下文地图，那是工作本身的性质，不是流程强加的。第 7 章的 21 个产物听起来多，但其中 L1 只涉及 4 个，且 2 个是生成的。

这也回应了 2.3 引用的研究结论——它反对的是「更多文档、更多门禁天然更好」，不是「在正确档位上增加少量必答问题」。v2 的改动属于后者，但边界必须守住：**若某个产物在 L1 也要人工逐条写，它就违反了轻量原则，应降级为 L2+。**

v2 的核心补充是一句话：**词汇、模型、结构、契约是四种不同的文档，不能用一个术语表糊过去。** AI 写代码的速度已经超过人逐行阅读的速度，所以"模型在谁脑子里"这件事必须从人脑搬到一个可被 agent 读取、可被 CI 校验、可被人确认的地方。第 7 章就是这套搬法。

## 2. Grounding: 现有流程与证据

### 2.1 一手来源

| 来源 | 检索日期 | 对本文的作用 |
| --- | --- | --- |
| `mattpocock/skills` README 与 `skills/engineering/*/SKILL.md` | 2026-12-06 | 主线流程、技能命名、轻量理念、TDD/code review/retro 细节 |
| `github/spec-kit` README | 2026-12-06 | constitution -> specify -> plan -> tasks -> implement -> converge 流程，bug/assess 分支 |
| `obra/superpowers` README | 2026-12-06 | 重型自动触发流程的反例对照 |
| `addyosmani/agent-skills` README、`docs/skill-anatomy.md`、`docs/comparison.md`、`references/definition-of-done.md`、`skills/constraint-driven-development/SKILL.md` | 2026-12-06 | skill 的标准段落（Common Rationalizations / Red Flags / Verification）、CONSTRAINTS.md 的 floor/ratchet/exception 模式、Definition of Done 与验收标准的区别、三档 eval |
| `affaan-m/ECC` README 与 `continuous-learning-v2` SKILL.md | 2026-12-06 | 置信度评分、项目级/全局晋升、`/evolve`、`/prune` 的反面教材与可借鉴点 |
| `cloudflare/security-audit-skill` README | 2026-12-06 | coverage ledger、findings 三态、独立复核 |
| `Graphify-Labs/graphify` README | 2026-12-06 | EXTRACTED vs INFERRED 边标记、schema version |
| `agentskills.io` specification 与 skill-creation 文档 | 2026-12-06 | frontmatter 字段、progressive disclosure、description 写法、eval 方法 |
| Claude Code / Codex plugin 文档 | 2026-12-06 | plugin 与 hook 的封装边界、跨宿主差异。**未快照**，见下方说明 |
| Martin Fowler bliki（Bounded Context）、c4model.com、adr.github.io、mermaid.js.org | 2026-12-06 | 第 7 章文档产物的形态与层级依据。**未快照**，见下方说明 |

**来源分级。** 上表中带 `.scratch/` 快照的是**一手可核对来源**；标注「未快照」的（plugin 文档、Fowler、c4model、adr.github.io、Mermaid）是**二手依据**：第 7 章的形态规则和第 10 章的打包规则建立在这些来源上，但仓库里没有它们的副本，reviewer 无法在离线环境核对。补快照之前，这些章节的结论应按二手对待。

**已核对项。** 第 10.4 的跨宿主五个硬事实、第 10.7 的 eval 数字、第 7.2 的 C4「提交慢变、生成快变」判据，来自带快照的一手来源或可执行的本地检查；引用时可直接核对。

### 2.2 Matt Pocock 当前主线的可核实结论

`mattpocock/skills` 当前主线不是单一固定 pipeline，而是以 `ask-matt` 为 router 的可分支流程。**分支不止一条**：

```text
入口
  ├─ 需求模糊       -> grill-with-docs -> (可选 prototype) -> to-spec -> to-tickets -> implement
  ├─ 需求清楚且小   -> 直接 implement（跳过 to-spec / to-tickets）
  ├─ 已有 issue/告警 -> triage / diagnosing-bugs -> 定位后回到上两条之一
  └─ 超大且雾状     -> wayfinder -> 决策 tickets -> 分阶段 grill

公共尾部：implement -> tdd -> code-review -> pr -> retro
跨 session：handoff（在上下文压缩前或换人时）
```

关键细节：

- `grill-with-docs` 只做两件事：调用 `grilling` 和 `domain-modeling`。
- `to-spec` 不做二次访谈，只综合已有上下文，并要求用户确认测试 seam。
- `to-tickets` 产出 vertical tracer bullets，带 blocking edges，发布前必须让用户确认拆分。
- `implement` 很薄：按 seam 驱动 TDD，运行 typecheck 和 focused tests，最后跑 full suite，然后提交，随后 code review，修复再提交。
- `code-review` 用两个独立 fresh subagents 分别看 Standards 与 Spec，结果不合并排序。
- `retro` 分析 session 并建议环境改进，但由人选择候选，不自动改流程。
- `implement-spec` 是可选 AFK 路线：ticket graph、fresh subagents、worktrees、integration branch；不是默认路线。
- `wayfinder` 只用于超大且雾状的工作，不用于一般 feature。

README 明确说这些 skill 要 "small, easy to adapt, and composable"，并批评 GSD、BMAD、Spec-Kit 这类工具 "own the process" 而让人失去控制。这是本方案把轻量作为一等目标的一手依据。

### 2.3 其他对照

- **Spec-Kit** 提供 `constitution` 作为项目级原则，再用 `specify`、`plan`、`tasks`、`implement`、`converge` 推进；它的价值是流程完整性，代价是更重的仪式感。
- **Superpowers** 以自动触发、强制链、subagent-driven development 为核心。它解决一致性，但容易让人觉得重。
- **agent-skills（addyosmani）** 覆盖面最广，最大贡献是**每个 skill 都带 Common Rationalizations 表、Red Flags 和 Verification 清单**。它证明了"反合理化"是可写的、可复用的，而不是靠模型自觉。它的 `constraint-driven-development` 给出了本项目最缺的一块：质量线怎么写成带数字、带命令、带例外期限的文件。
- **ECC** 展示了学习循环的上限和下限：置信度评分（0.3–0.9）、项目级到全局的晋升、`/prune` 清理。可借鉴的是"晋升要有独立证据"，反面教材是规则总量膨胀到 328 个 skill。
- **cloudflare/security-audit-skill** 的 `coverage-ledger.json` 和 findings 三态（confirmed / needs_validation / rejected）说明：**没有覆盖台账的审计，无法证明自己审过什么**。这直接影响了本文 7.4 的过期规则和 9.3–9.4 的晋升门与覆盖台账。
- **Graphify** 的 `EXTRACTED` / `INFERRED` 边标记说明：知识图谱里必须区分"从代码抽出来的事实"和"模型推断的猜测"。本文把它用到文档产物上，成为 7.3 的「派生型 / 综合型 / 决策型」三分。

研究结论整体支持：短 spec、明确 acceptance criteria、真实仓库证据、目标化测试上下文、少量有证据的 reviewer、小而可执行的 retro follow-up。它不支持"更多 agent、更多文档、更多自动门禁天然更好"。

**但在我读过的范围内，这四个包都没有把「聚合目录 / 逻辑 ER / 数据字典」当成独立产物步骤。** agent-skills 有 `documentation-and-adrs`，它的 `spec-driven-development` 也提到要更新数据模型，但不产出 ER 或数据字典文件；Matt Pocock 有 `domain-modeling`，只产出术语表和 ADR。

需要说清楚的是：**生成 ER 图本身不是新东西**——Prisma ERD、SchemaSpy、dbdocs 这类工具早就在做。Super Code 的差异点不是「没人画 ER」，而是**把产物的类别（派生 / 综合 / 决策）、确认者和过期规则写进流程**，让 ER 不再是画一次就烂的附件。这个差别比「有没有 ER」小得多，但可执行。

### 2.4 为什么不直接包一层 mattpocock/skills + agent-skills

这是对整个方案最有力的质疑：流程文本（grill、spec、tickets、tdd、review、retro）几乎是 Matt Pocock 的，DoD 和 floor/ratchet/exception 几乎是 agent-skills 的。为什么不直接依赖它们？

**先说同意的部分。** 过程文本不值得重写。v2 保留 Matt 的流程骨架，是因为它已经被验证过；保留 agent-skills 的 DoD 与约束模式，是因为它比我们写得更好。这两块应标为**改编**，并在文件头注明来源，而不是假装原创。

**再说需要自建的四件事**，它们都不在任何一个包里：

| 能力 | 为什么包不了 |
| --- | --- |
| 文档产物登记表（第 7 章） | 两个包都不产出 ER / 数据字典 / 状态机，也没有「派生 / 综合 / 决策」的分类与过期规则 |
| 风险覆盖分级（5.3） | 两个包都按任务规模分级，没有「一文件迁移必须升档」的规则 |
| 学习记录的 provenance 与撤销（第 9 章） | Matt 没有学习回路；ECC 有但自动晋升下限过低；agent-skills 没有记录 schema |
| 跨宿主门禁（第 10 章） | hooks、policy、受保护路径是宿主侧能力，skill 文本无法表达 |

**为什么不 fork 而是包装？** 三个理由：

1. **命名空间**：直接复用 `tdd`、`code-review` 会和已安装的 15 个同名 skill 冲突（10.6）。包装可以用 `sc-` 前缀解决，fork 上游文本则每次上游更新都要手工合并冲突。
2. **契约**：上游 skill 的接口（输入、产物路径、gate）不保证稳定；本包需要稳定的产物路径，因为 hook 和 CI 要按路径检查。
3. **可分叉的演进**：文档产物和学习回路是上游没有的，混进上游文本会让上游无法接受 PR，只能永久分叉。

**代价必须承认**：如果上游改了流程，本包要人工跟进；两套并存的用户会遇到「两个 router」问题（10.4）。这不是免费的。

**如果未来上游提供了文档产物与学习回路**，正确的做法是删除本包对应章节、改为依赖上游，而不是继续维护两份。

## 3. 设计目标与非目标

### 3.1 目标

1. 支持从模糊想法到上线复盘的完整生命周期，但不强制每次走完全程。
2. 让产品、研发、测试、运维都能复用同一套阶段语言，同时允许各角色有自己的入口。
3. 把 AI 和人的职责边界写进流程：AI 找事实、给建议、生成产物；人做决策、确认、合并、选择流程改进。
4. 把强约束从文字变成可执行检查，但约束可配置、可版本化、可分项目覆盖。
5. 把每次 review、故障、retro 的发现分成缺陷（事实，需修复）与学习记录（假设，需验证、可撤销），后者可检索、可降级、可撤销。
6. 让领域知识以**可被 agent 读取、可被 CI 校验、可被人确认**的形态存在，而不是只存在于人的记忆里。
7. 在 Claude Code 和 Codex 上共享同一份核心能力，宿主差异只放在薄适配层。

### 3.2 非目标

- 不做第二个项目管理平台。
- 不取代业务领域专家的决策。
- 不把所有流程步骤变成强制自动触发。
- 不另造一套 issue tracker；复用 GitHub、GitLab、本地 Markdown、Jira 或 Linear。
- 不在本设计中规定某一种技术架构或测试框架。
- 不承诺"AI 自动 review 后代码必然正确"。
- 不要求每个项目维护全套文档；第 7.5 节按 tier 裁剪。

## 4. 核心概念

| 概念 | 定义 |
| --- | --- |
| **Skill** | 一段可移植的过程能力。负责告诉 agent 在什么情况下做什么、产出什么、何时请示。 |
| **Plugin** | 分发与宿主增强层。负责把多个 Skill、hooks、agents、配置和版本打包安装。 |
| **Gate** | 一个显式阶段门。通过条件可以是人工确认、命令输出、检查脚本或平台规则。 |
| **Seam** | 测试可以观察行为而不触碰内部实现的公共边界。 |
| **Artifact** | 持久化的流程产物，如 `CONTEXT.md`、ADR、spec、ticket、PR body、learning record。 |
| **Model artifact** | Artifact 的一个子类：描述领域结构而非本次改动。含聚合目录、领域事件目录、上下文画布与地图、逻辑 ER、物理 ERD、数据字典、状态机、C4。见第 7 章。 |
| **Derived artifact** | 从代码/schema 生成、禁止手写的产物。手写必然过期。见 7.3。 |
| **Defect** | 已发生的问题事实：有复现、有位置、有修复。不衰减，不晋升。
| **Learning record** | 对流程改进的假设：带 provenance、置信度、适用范围，会衰减，需重新验证，可按门槛晋升为规则。见 9.2。 |
| **Policy** | 某个项目或组织对流程约束的具体配置，例如哪些路径受保护、哪些检查必跑。 |
| **Definition of Done** | 项目级、每次都一样的完成标准。区别于每个任务各不相同的 acceptance criteria。见 8.4。 |
| **Tier** | 流程强度档位：`L0` 一次性小改，`L1` 短流程，`L2` 完整流程，`L3` 雾状大项目/编排。 |

> **Why & What - 以 Skill 为核心，Plugin 为外壳**
>
> **What:** 先写宿主中立的核心 Skill，再用 Plugin 承载 hooks、团队分发与版本。
>
> **Why:** Skill 文本可同时被 Claude Code、Codex 和其他 agent 读取，Plugin 的 hook 与 manifest 是宿主特定的。把核心放进 Plugin 会让流程能力绑定某个宿主。
>
> **Alternatives considered:**
> - *只做 Plugin*：安装方便，但核心流程被宿主 API 绑死，Codex 复用困难。
> - *只做 Skill*：最轻，但强制门禁需要靠提示词，容易变成建议而非约束。
>
> **Fallback:** 第一阶段只交付 Skill；Plugin 在确实需要 hooks 或团队分发时再加。

## 5. 目标流程

### 5.1 流程图

图里只有一条主干；`guard` 在 `classify` 之后、任何写入之前，因为它决定哪些路径受保护、哪些检查必跑。

```mermaid
flowchart TD
  A[需求或问题] --> B{规模与风险?}
  B --> G0[guard: 读取/建立 policy 与受保护路径]
  G0 --> B2{风险覆盖?}
  B2 -->|触及 schema/迁移/鉴权/外部契约/infra| L1[至少 L1]
  B2 -->|否| B3{规模?}
  B3 -->|L0| C[直接修复或实现]
  C --> C1[lint + focused tests]
  C1 --> C2[轻量 review]
  B3 -->|L1| D[grill: 澄清]
  B3 -->|L2| D[grill: 澄清]
  B3 -->|L3| W[wayfinder: 决策地图]
  L1 --> D

  D --> D1[model: 术语增量 + 状态机 + 逻辑 ER]
  D1 --> D2[生成物理 ERD / 数据字典机械列]
  D2 --> E[short spec + seams]
  E --> F[tracer tickets + blocking edges]
  F --> G[TDD 实现]
  G --> H[bounded review]
  H --> I[deliver: PR + human QA]

  W --> K[决策 tickets]
  K --> D
  D1 -.->|仅 L2+| D3[上下文画布 + 上下文地图 + 聚合目录 + 领域事件 + C4-1/2]

  I --> M{验收通过?}
  M -->|否| G
  M -->|是| N[retro: 提取流程学习候选]
  N --> O[learning record 入库]
  O --> P{通过晋升门槛?}
  P -->|是| Q[policy / checklist / rubric / hook]
  P -->|否| R[候选或丢弃]
  Q --> D
```

> **单会话 L1 捷径**：需求清楚、无实体变更时，`sc-spec` 之后直接进 `sc-tdd`，不拆 ticket。这条捷径必须在 spec 的 `Skipped stages` 里写明。

### 5.2 阶段说明

| 阶段 | 输入 | AI 工作 | 人的决策门 | 产物 |
| --- | --- | --- | --- | --- |
| classify | 用户请求、仓库状态 | 判断规模、风险、是否跨角色 | 确认档位或纠正 | `tier` |
| grill | 模糊想法、现有文档、代码 | 查事实、列设计树、逐轮问、建议答案 | 回答决策，确认共识 | 澄清记录、`CONTEXT.md` 术语增量 |
| model | 澄清记录、代码、schema | 更新术语、聚合目录、逻辑 ER、状态机；生成物理 ERD | 确认模型语义（不是图本身） | 见第 7 章产物表 |
| spec | 澄清记录、模型 | 综合成 spec，设计 test seams | 确认 seams | `spec.md` |
| tickets | spec、计划、对话 | 拆 vertical slices，标 blocking edges | 确认粒度与依赖 | `issues/NN-*.md` |
| guard | 项目 policy | 生成检查计划 | 确认哪些是 hard gate | `policy.json` 或 `checks.md` |
| implement | ticket、spec、seam | TDD，跑 focused checks | 过程中可纠偏 | 代码、测试、commit |
| review | diff、spec、standards、模型 | 分轴 review、修复 | 合并与产品判断 | review report |
| deliver | review 结果 | 写 PR body，汇总证据 | QA、批准、合并 | PR、release note |
| retro | session、review、故障 | 提取 1-3 个流程学习候选 | 选择是否晋升 | learning records |
| evolve | learning records | 按门槛晋升为规则 | 批准 policy 变更 | checklist/rubric/hook/ADR |

`model` 是 v2 新增的独立阶段，不是 grill 的附属动作。理由：grill 结束时人已经做过语义决策，此时把模型写下来成本最低；等到 spec 阶段再补，模型会退化成 spec 的附注。

**三条入口，不在主干上。** 主干假设"用户带着一个想清楚的需求进来"。现实中还有三种情况，各需要自己的第一步：

| 入口 | 什么时候 | 第一步 | 不做什么 |
| --- | --- | --- | --- |
| **故障诊断** | 线上或测试失败，原因未知 | 先复现、二分、定位；**不写 spec** | 不在根因未知时改代码 |
| **triage** | 一堆 issue / 告警 / 用户反馈，要决定做哪个 | 分类、去重、估影响；输出一个排序过的短列表 | 不对单个问题做设计 |
| **prototype** | 需求清楚但技术路径未知 | 一次性代码验证可行性，**不写测试、不写文档** | 不把 prototype 当实现提交 |

这三条入口的产物都不进主干文档：诊断产出 defect（§9.2 的简单版），triage 产出排序列表，prototype 产出结论和一段代码片段（可丢弃）。**唯一的例外是 prototype 若编码了一个关键决策，则该决策要写进 ADR**，代码本身仍然丢弃。

**handoff。** 跨 session 的工作需要一个显式的交接产物，否则下一个 session 的 agent 会重新推导一遍上下文：

```text
.scratch/<effort>/handoff.md
  Goal:          这次要达成什么
  Done:          已完成（带 commit / ticket 编号）
  Next:          下一步的具体动作
  Decided:       已定但未写进 ADR 的决策
  Open:          未决问题
  Watch out:     已知的坑
```

触发时机：上下文接近压缩点、需要换人、或跨天继续。**handoff 不替代 spec**——它只描述"此刻到哪了"，不描述"要做成什么样"。

### 5.3 按复杂度选流程

**先看风险，再看规模。** 规模决定写多少文档；风险决定能不能走捷径。一条只改一个文件的迁移，按规模是 L0，按风险必须是 L1。

| Tier | 触发条件 | 必走 | 文档产物 | 可跳过 |
| --- | --- | --- | --- | --- |
| `L0` | 单文件小修、错字、明确 bug，**且不触及下方风险项** | lint、focused tests、轻量 review | 无（除非改了术语） | grill、model、spec、tickets、retro |
| `L1` | 2–10 文件、一个模块、有行为变化；**或触及任一风险项** | guard、grill、model（增量）、spec、TDD、review、retro | 术语增量；逻辑 ER 增量（若改 schema）；物理 ERD（生成）；状态机（若有生命周期） | wayfinder、implement-spec、C4、上下文地图、tickets |
| `L2` | 跨模块/跨仓、架构、多角色 | 上列 + 全套 model + tickets | 上列 + 上下文画布 + 上下文地图 + 聚合目录 + 领域事件 + C4-1/2 | implement-spec 可选 |
| `L3` | 超大、雾状、多会话、可并行 | wayfinder、决策 tickets、分阶段 grill、统一 review | 上列 + 决策地图 | 一次性 spec |

**风险项（命中任一项，最低 L1，且必须走 model 的文档门）**：

- `schema/**`、迁移文件、ORM model
- 鉴权、权限、租户隔离
- 对外 API 契约、事件契约、公共类型
- `infra/**`、CI/CD、部署配置
- 处理不可信输入或 PII 的新路径

这是对「按文件数分级」的必要修正：文件数是规模的代理，不是风险的代理。

「文档产物」这一列回答「什么时候必须写文档」：**L0 不写，L1 只写增量（物理 ERD 由脚本生成），L2 才写全套模型。** 文档量随工作规模缩放，而不是常开。

## 6. 关键阶段设计

### 6.1 Grill 与领域建模

采用 Matt Pocock 的核心原则：

- AI 负责找事实，包括查代码、查文档、派研究 subagent；人负责做决策。
- 用 design frontier 管理问题，一轮问完当前 frontier，回答后再展开下一轮。
- 每个问题都带推荐答案，但不能替用户回答。
- 术语一旦确定，立刻写入项目当前的 `CONTEXT.md`（或 `GLOSSARY.md`，按 policy 配置）。
- 陌生领域先学行话：从用户、文档、代码与 schema 收集术语及来源，确认后写入 `CONTEXT.md`；未核对前不造词。
- 模型盘点（world model）：写 spec 前先列清有哪些模型/上下文、每个模型的概念、模型间关系、关键不变量与中英文/代码名；L1 只列被改动模型，L2+ 全量。命名与抽象由人确认。
- ADR 只在满足三条件时创建：难 reverse、没有背景会困惑、来自真实 trade-off。

上游 Pocock skill 用 `GLOSSARY.md`；本机 `docs/agents/domain.md` 用 `CONTEXT.md`。本能力不强制改名，只通过 policy 声明术语文档路径，默认检测两者。

Matt Pocock 的 `domain-modeling` 明确说术语表只放词汇，"totally devoid of implementation details"。v2 尊重这条边界，**但把模型放到了另一个文件里**，而不是塞进术语表。见第 7 章。

### 6.2 Spec

Spec 是短文档，不是 PRD 复刻。建议结构：

```text
## Problem
## Solution
## Model inventory   # 链接或内联模型盘点；未做写 N/A: <理由>
## User stories
## Stretch goal (optional; non-committed)   # 有则可测量标准 + 证据计划；不计入验收
## Implementation decisions
## Testing decisions
## Seams (confirmed by human)
## Out of scope
## Further notes
```

约束：

- 不写没有验证价值的文件路径或代码细节，除非 prototype 编码了一个关键决策。
- 3 到 6 条 acceptance criteria 优先；Stretch goal 是未承诺范围，不占这 3–6 条配额。
- 明确 non-goals。
- 测试 seam 必须有人确认，确认前不得生成测试。

### 6.3 Tickets

Ticket 是 vertical tracer bullets：

- 一条窄但完整的路径穿过必要层。
- 单独可 demo 或可验证。
- 能放进一个 fresh context。
- 每个 ticket 声明 `Blocked by`。
- 宽重构采用 expand-contract：先加新形式，批量迁移，最后删除旧形式。

本地 Markdown 格式使用：

```text
.scratch/<effort>/issues/NN-<slug>.md
```

### 6.4 TDD

TDD 必须绑定到公开 seam：

- 先 red，再 green。
- 一次只做一个垂直切片。
- 测试只断言外部行为，不测私有实现。
- 禁止 tautological test 和 implementation-coupled test。
- refactor 不在 red-green 循环内，放到 review 修复阶段。
- 探索可以宽，落地必须窄：进入红绿循环前允许比较方案/做 spike，结论回写 spec 的 Implementation decisions，spike 产物不进入最终 diff。
- 被 spec 锁定的测试不得在 ticket 内被削弱；确需修改必须显式说明并让人确认。

### 6.5 Review

> **来源：** 双轴 review 与「fresh subagents、结果不合并排序」来自 `mattpocock/skills` 的 `code-review`。**注意：** `addyosmani/agent-skills` 的 `code-review-and-quality` 已经是五轴（正确性、可读性、性能、安全、测试），比本节的二轴更完整。本包保留二轴是因为它更便宜、更适合 L1；L2+ 应改用五轴。这是一个明确的取舍，不是疏忽。

Review 采用两条独立轴：

| 轴 | 看什么 | 不做什么 |
| --- | --- | --- |
| Standards | 是否遵循项目编码标准、命名、分层、错误模式 | 不判断 spec 是否实现完整 |
| Spec | 是否实现 spec、是否有 scope creep、实现是否偏离要求 | 不重排 standards 发现 |

要求：

- 两个 fresh subagents 或两轮独立上下文。
- 发现必须引用具体 diff 或 spec 行。
- 输出不合并排序，避免一轴遮住另一轴。
- 人拥有最终 QA、产品判断和合并权。
- 不能以"agent 数多"替代证据质量。

v2 追加第三轴（可选，仅 L2+）：**Model drift**。看这次 diff 是否让聚合目录、逻辑 ER 或状态机失效。它不进默认 review，因为派生型产物由 CI 兜底（见 7.4）。

### 6.6 Retro 与知识回灌

Retro 不是自动生成 doctrine，而是提出环境改进候选。候选分到：

- navigation：导航指针、文档入口、代码地图；
- automated check：lint、typecheck、test、自定义审计；
- coding standard： judgement call 才写标准；
- steering file：AGENTS.md/CLAUDE.md 是否太长或有 no-op；
- tool economy：昂贵工具调用是否可替换；
- information access：是否缺少日志、只读服务访问或必要上下文。

## 7. 文档产物（v2 新增）

### 7.1 四种文档不能混

AI 写代码的速度已经超过人逐行阅读的速度。如果不把结构写下来，每个 session 的 agent 都会重新发明一遍实体、字段和边界，然后在 review 里被人用"这不是我们的模型"打回。这是 v2 要解决的核心问题。

四种文档的用途完全不同：

| 种类 | 回答的问题 | 形态 | 谁拥有 |
| --- | --- | --- | --- |
| **词汇** | 这个词在这个上下文里是什么意思？ | `CONTEXT.md` 的术语表，一行一个术语 | 领域专家 |
| **模型** | 有哪些概念、关系、不变量、集成方式？ | 聚合目录、领域事件目录、上下文画布、上下文地图 | 领域专家 + 架构 |
| **结构** | 数据实际怎么存？ | 逻辑 ER、物理 ERD、数据字典、状态机 | 数据 owner |
| **契约** | 对外承诺什么？ | OpenAPI / schema / C4 | API owner |

**术语表只放第一类。** 把它扩成模型文档，是 Matt Pocock 明确反对的做法，也会让 agent 每次加载术语表都付出不必要的 token。

术语表按上下文一份，这是 DDD 的硬要求：`Customer` 在 Ordering 和 Billing 里可以是两个东西，强行统一会产生一个谁都不准的模型。单上下文仓库用根 `CONTEXT.md`；多上下文用根 `CONTEXT-MAP.md` 指向每个上下文的 `CONTEXT.md`。这与本机 `docs/agents/domain.md` 的约定一致。

### 7.2 产物决策表

这是本章的核心。每一行都是"什么时候必须写、谁写、谁确认、放哪、什么时候会烂"。

| # | 产物 | 回答什么问题 | 何时必须 | 生成者 | 确认者 | 存放 | 过期规则 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 术语表（Ubiquitous Language） | 这个词在这个上下文里是什么意思 | 首次出现歧义（L1+） | AI 提议 | 领域专家定 | 根 `CONTEXT.md` 或 `src/<context>/CONTEXT.md` | 术语变更即改；改术语 = 改模型，走 review |
| 2 | 上下文画布（Bounded Context Canvas） | 这个上下文的职责、边界、假设 | L2+ 每个上下文一份 | AI 草拟 | 架构 owner | 各上下文 `CONTEXT.md` | 边界变更时；季度 review |
| 3 | 上下文地图 | 上下文之间怎么集成 | L2+，或多团队 | AI 草拟 | 架构 owner | `CONTEXT-MAP.md` | 新增上下文时；季度 review |
| 4 | 聚合目录 | 一致性/事务边界、不变量 | L2+ | AI 从 grill + 代码抽取 | 领域专家 | `docs/domain/aggregates.md` | 随 ADR 变更 |
| 5 | 领域事件目录 | 业务随时间发生了什么 | L2+ | AI 从代码 + 对话蒸馏 | 领域专家 | `docs/domain/events.md` | 事件契约变更时 |
| 6 | 逻辑 ER 模型 | 实体、关系、基数、可选性（DBMS 无关） | 有持久化状态（L1+） | AI 草拟 | 数据 owner | `docs/data/logical-er.md` | 模型变更时；标 Last verified |
| 7 | 物理 ERD | 实际表、键、索引 | 有 schema（L1+） | **脚本从 DDL/迁移生成** | 无人审图，只审 schema | `docs/data/physical-er.md` | CI 重新生成，diff 非空即失败 |
| 8 | 数据字典 | 字段含义、类型、可空、枚举、PII | 有持久化状态（L1+） | **结构列由脚本生成；语义列（说明/PII）AI 起草** | 数据 owner | `docs/data/data-dictionary.md` | 结构列 CI 校验；语义列标 Last verified |
| 9 | 状态机 | 实体有哪些状态、合法迁移、非法迁移 | 有生命周期（L1+） | AI | 领域专家 | `docs/domain/states/<entity>.md` | 代码枚举变更时 |
| 10 | C4 Context / Container | 系统边界、部署单元 | L2+ | AI 生成 | 架构 owner | `docs/architecture/c4-*.md` | 季度或重大变更 |
| 11 | C4 Component / Code | 容器内部、类结构 | **不提交** | 按需从代码生成 | 无 | 不落盘 | 永不提交 |
| 12 | API 契约 | 对外承诺什么 | 有外部消费者 | 人设计，AI 起草 | API owner | `openapi.yaml` | CI lint + 破坏性变更检查 |
| 13 | ADR | 为什么这样选 | 难逆 / 反直觉 / 真权衡 | AI 起草 | 人签 | `docs/adr/NNNN-*.md` | 不可变，只 supersede |
| 14 | Spec | 这次要做什么 | L1+ | AI | 人确认 seam | `.scratch/<effort>/spec.md` | 随 PR 归档 |
| 15 | Ticket | 怎么切 | L1+ | AI | 人确认粒度 | `.scratch/<effort>/issues/` | 完成后归档 |
| 16 | Definition of Done | 什么算完成 | 项目级一次 | 人 | 人 | `CONSTRAINTS.md` 或 `DOD.md` | 季度 review，只能收紧 |
| 17 | Learning record | 流程怎么改 | 每次 retro | AI 提议 | 人晋升 | `.scratch/super-code-learnings/` | 见 9.3 状态机 |
| 18 | 迁移计划 | 数据怎么从旧结构到新结构 | 有 schema 变更 | AI 起草 | 数据 owner | `docs/data/migrations/NN-*.md` | 迁移完成后归档 |
| 19 | 发布与回滚步骤 | 怎么上线、怎么撤回 | L2+ 或有风险变更 | AI 起草 | 运维 owner | `docs/runbooks/<feature>.md` | 每次发布前复核 |
| 20 | 可观测性说明 | 新路径看什么指标/日志/告警 | 新增关键路径 | AI 起草 | 运维 owner | 并入 runbook | 与 runbook 同生命周期 |
| 21 | 数据分级 / PII 说明 | 哪些字段是敏感数据、怎么处理 | 新增持久化字段 | AI 起草 | 数据 owner | 并入数据字典语义区块 | 与数据字典同生命周期 |

第 18–21 行是 v2 补上的运维缺口。v1 的 DoD 要求「迁移、配置、feature flag 已处理」「有风险变更存在回滚路径」「新关键路径有可观测性」，但没有任何产物承载这三项，等于要求检查却没有可检查的对象。现在它们各有归属：迁移计划、runbook、可观测性说明、PII 说明。

第 19–21 行不要求独立文件，可以并入 runbook 或数据字典；只有第 18 行的迁移计划需要独立文件，因为它要列出 expand-contract 的三个阶段和每一步的回滚点。
第 7 行是 v2 最重要的单条设计：**物理 ERD 必须是生成的，不是画的。** 手画的 ERD 在第一次迁移之后就过期，而过期的图比没有图更糟——agent 会把它当事实。这与 Graphify 用确定性 AST 建图、而不是让模型"回忆"依赖关系，是同一个道理。

但第 6 行同样重要：**逻辑 ER 模型要提交，而且是人确认的。** 逻辑模型（实体、关系、基数、可选性，DBMS 无关）编码的是业务判断，无法从 DDL 重建——DDL 里看不到"一个客户可以没有订单吗"这种规则。物理模型（表、键、索引）才是可派生的。

这条区分来自 ER 建模的三层惯例（conceptual / logical / physical）：**只有逻辑模型 + 数据字典是稳定的文档产物，物理模型从 schema 派生。** 我在 v2 初稿里把 ER 整体归为"派生型"，是错的；已按此修正。

**第 7–8 行、第 12 行假设存在 schema 源。** 这需要说清楚，否则会与 §3.2「不规定技术架构」冲突：本设计不规定你用关系库，但**规定你必须有一个可机读的 schema 源**。它的形态随技术栈不同：

| 技术栈 | schema 源 | 生成物 |
| --- | --- | --- |
| 关系库 + ORM | DDL / Prisma / TypeORM entity | 物理 ERD、数据字典结构区块 |
| 文档库（Mongo 等） | JSON Schema / Zod / 迁移脚本 | 集合与字段清单（无外键，ER 退化为嵌套结构图） |
| 事件溯源 | 事件 schema（JSON Schema / Avro / Protobuf） | 事件目录 + 状态机，**没有 ER** |
| GraphQL / gRPC | SDL / `.proto` | 契约文档，代替 OpenAPI 那一行 |

没有 schema 源的纯内存模型，不生成物理 ERD（§7.2 第 7 行），只在逻辑 ER 里写「无持久化层」。**「没有 schema 源」是允许的；「有持久化状态却没有 schema 源」不允许**——那时先补 schema 源，再谈文档。
**一条判据贯穿全表**：*能由机器可读源重算的 → 生成；编码了无法重算的判断、且变化慢于代码的 → 提交。* 这条判据同时推出了 C4 的"提交 context/container、生成 component/code"、OpenAPI 的"提交 spec、生成文档和客户端"、以及 ER 的"提交逻辑模型、生成物理 ERD"。

### 7.3 派生型 / 综合型 / 决策型

按"谁有权决定内容"分三类，规则完全不同：

| 类型 | 定义 | 例子 | 规则 |
| --- | --- | --- | --- |
| **派生型** | 可由机器可读源确定性重建 | 物理 ERD、OpenAPI 的渲染文档与客户端、C4-3/4、部署拓扑 | **禁止手写。** 由脚本生成，CI 校验 `--check`。review 只讨论源，不讨论产物 |
| **综合型** | AI 从代码 + 对话综合，需人确认语义 | 逻辑 ER 模型、数据字典、聚合目录、上下文地图、C4-1/2、状态机、领域事件目录 | 可提交，但必须标 `Last verified` 和 `Owner`；语义必须人确认 |
| **决策型** | 只能人拍板 | ADR、术语、DoD、policy、OpenAPI 契约 | AI 只起草。必须有人签名，append-only |

一条判据区分前两类：**能不能从机器可读源重算出来，并且重算结果唯一？** 能 → 派生型。不能（因为编码了业务判断）→ 综合型。

边界案例，容易搞错的两个：

- **ER 图**：逻辑模型（实体、关系、基数、可选性）是综合型，要提交；物理 ERD（表、键、索引）是派生型，要生成。同一个词指两种东西，必须分开说。
- **OpenAPI**：`openapi.yaml` 是决策型（人设计契约，AI 起草）；由它渲染的文档站和客户端 SDK 是派生型（生成，不提交）。

这条三分直接借用了 Graphify 的 `EXTRACTED` / `INFERRED` 标记和 Cloudflare audit 的三态 verdict。区别在于本文把它变成**产物的属性**，而不是单条知识的属性。这样 agent 读到一份文档时，能立刻知道"这是事实还是推断"。

### 7.4 防腐烂

文档腐烂不是靠"记得更新"解决的，是靠规则：

1. **每个综合型/决策型产物头部三行**：`Status`（current / stale / superseded）、`Last verified`（日期）、`Owner`（人，不是团队）。
2. **派生型由 CI 兜底**：`pnpm run docs:generate --check` 在 CI 里重新生成并 diff，非空即失败。开发者在本地跑 `docs:generate` 即可修复。
3. **综合型在 review 时提示**：diff 触及实体或 schema 时，review 输出一行 "this change touches `<entity>`, update `docs/domain/aggregates.md`?"。这是提示，不是 gate——**除非** policy 里 `gates.requireModelConfirmation` 为 true（L2+ 默认 true），此时它是硬门，未确认则 review 不通过。两个强度由 policy 决定，不由文档默认值决定。
4. **决策型 append-only**：ADR 和术语不删除、不改写，只 supersede。
5. **无 owner 的产物 90 天后标 stale**，不删除。stale 的文档仍然有用，前提是 agent 知道它是 stale。
6. **每个综合型产物必须写明它从哪个源派生**：例如逻辑 ER 标注 "derived from grill #3 + `src/ordering/`"。人因此能一步验证 agent 的提议，而不是重读全文。
7. **单一产物登记表**：所有产物的类别、规范路径、生成者、确认者、过期规则只在 §7.2 一处定义。其他章节和模板只引用，不重复路径。

Cloudflare 的 `coverage-ledger.json` 给的启发是：**没有台账的审计无法自证覆盖**。同理，没有 `Last verified` 的文档无法自证新鲜；没有 source 引用的提议无法被快速验证。

**明确的反模式**（来自 ER/C4/OpenAPI 的既有实践）：

- 提交手画的 component/class 图——每次 commit 都变，立刻过期。C4 官方 FAQ 明确建议不提交 code 图。
- 一个企业级统一领域模型或全局术语表，强迫 `Customer` 这类多义词只有一个定义。
- 只有方框和连线、没有模式名的"上下文地图"。
- 同一事实两个源：既提交 `openapi.yaml` 又保留注解生成的 spec；既手画物理 ERD 又维护 schema。
- 一个 ER 图里混用 Chen 和 crow's foot 记法，或不写图例。
- 只写"一对多"而不写可选性。可选的那一端通常才是真正的业务规则。
- 把 Event Storming 的便利贴照片当交付物。可持久的产物是蒸馏后的目录。
- 改写或删除已接受的 ADR，而不是 supersede。
- 把图存成 PNG/SVG 二进制，导致无法 diff、无法 review、无法在 CI 重新生成。

### 7.5 按 tier 裁剪

这是"不重"的落地方式：

| Tier | 新增文档成本 | 说明 |
| --- | --- | --- |
| `L0` | 0 | 除非改了术语，否则不写 |
| `L1` | 人确认：逻辑 ER 的可选性与业务规则、状态机的终态与非法迁移、新增术语。自动：物理 ERD、数据字典结构列 | 人确认约 10–20 分钟；机械部分≈0 |
| `L2` | + 上下文画布 + 上下文地图 + 聚合目录 + 领域事件目录 + C4-1/2 | 这是唯一"要坐下来写"的一档 |
| `L3` | + 决策地图 | 与 wayfinder 合并 |

关键观察：**L1 的增量成本几乎全在两处人确认上**——逻辑 ER 的可选性与业务规则、状态机的终态与非法迁移。这两处不能自动化，因为它们编码的是业务判断。机械部分（物理 ERD、数据字典结构列）成本接近零。

所以准确的说法是：**L1 不需要"写一套文档"，只需要回答几个模型问题。** 真正要坐下来写的是 L2 的聚合目录和上下文地图，而 L2 本来就是跨模块、跨团队的工作，写模型是应有之义。

这也是对 2.3 那条研究结论的回应：v2 增加的不是"更多文档"，而是**在正确的档位上增加少量必答问题**。L0 仍然零文档，L1 是问答式，只有 L2 才产出成体系的文档。

### 7.6 渲染格式

默认用 Mermaid，理由：纯文本、可 diff、GitHub 原生渲染、无二进制、agent 可直接编辑。

- ER：`erDiagram`（crow's foot 记法）
- 生命周期：`stateDiagram-v2`
- 系统边界：`C4Context` / `C4Container`
- 时序：`sequenceDiagram`

例外：超复杂 ER（> 40 张表）用 DBML 或直接从 ORM 生成 SVG，因为 Mermaid 在大图上不可读。**但生成的源仍然是 schema，不是手绘图。**

具体模板见 [`artifact-templates.md`](../../references/artifact-templates.md)。

### 7.7 文档语言与位置

**语言**：给人读的写简体中文；给机器读的用英文；技术专名保留英文原词（spec、seam、ADR、ER、TDD、hook、policy、token、diff）。frontmatter 的 `description` 必须双语——英文摘要满足 agentskills 规范与跨宿主路由，中文触发词保证中文提问能命中；v3 实测纯英文 description 在中文触发查询上的词源命中率低于 60%。生成物的结构表头（`Generated from:`、`table | column | type`、Mermaid 关键字）保持英文，因为它们是 `check-artifacts` 与 `--check` 的机器契约。

**位置**：长期资产放 `docs/`（`domain/`、`data/`、`architecture/`、`adr/`、`runbooks/`）并提交；单次需求的工作文档放 `.scratch/<effort>/`，不提交；学习记录放 `.scratch/super-code-learnings/`。术语表 `CONTEXT.md` 默认在根目录（agent 进入仓库的第一个导航锚点），可由 `policy.docs.glossary` 改为 `docs/CONTEXT.md`。`references/` 是 skill 载荷，不挪进 `docs/`。

完整规则（含推荐目录树与中英混排约定）见 [`documentation.md`](../../references/documentation.md)。

## 8. 强约束设计

### 8.1 约束分层

| 层 | 示例 | 是否可执行 | 变更成本 |
| --- | --- | --- | --- |
| L0 context | 项目简介、常用命令 | 否 | 低 |
| L1 principle | "人拥有最终合并权" | 部分 | 中 |
| L2 policy | 受保护路径、必跑检查、review 轴 | 是 | 中 |
| L3 hook | PreToolUse deny、Stop definition of done | 是 | 高 |
| L4 platform | branch protection、CODEOWNERS、required checks | 是 | 最高 |

原则：能用 deterministic check 解决的，不要只写 prose。能用平台规则解决的，不要只写 hook。能用 hook 解决的，不要只靠 skill 提醒。

### 8.2 可变策略

每个仓库维护一个轻量配置，建议放在 `.super-code/policy.json`：

```json
{
  "version": 1,
  "tier": "L1",
  "docs": {
    "glossary": "CONTEXT.md",
    "contextMap": "CONTEXT-MAP.md",
    "adr": "docs/adr",
    "domain": "docs/domain",
    "data": "docs/data",
    "architecture": "docs/architecture",
    "issues": ".scratch",
    "erGenerator": "pnpm run docs:generate"
  },
  "riskOverrides": {
    "minTier": "L1",
    "paths": ["schema/**", "migrations/**", "infra/**", ".github/workflows/**"],
    "topics": ["auth", "permissions", "tenant-isolation", "public-api", "pii"]
  },
  "gates": {
    "requireModelConfirmation": true,
    "requireSeamConfirmation": true,
    "requireTicketApproval": true,
    "requireReview": true,
    "requireHumanMerge": true
  },
  "protectedPaths": ["infra/**", "schema/**", ".github/workflows/**"],
  "checks": {
    "fast": ["pnpm lint", "pnpm typecheck"],
    "full": ["pnpm test"],
    "docs": ["pnpm run docs:generate --check"]
  },
  "review": {
    "axes": ["standards", "spec"],
    "optionalAxes": ["model-drift", "security"],
    "maxReviewers": 2
  }
}
```

`gates.requireModelConfirmation` 的默认值随 tier 变化：L0/L1 为 `false`（§7.4 的"提示"），L2+ 为 `true`（§8.3 的"硬门"）。这样一个开关同时解释了 7.4 和 8.3，不再自相矛盾。

`review.optionalAxes` 里的 `model-drift` 只在 L2+ 且 `requireModelConfirmation` 为 true 时启用；`security` 在 diff 命中风险面（认证/租户/对外接口/上传/反序列化/支付/PII）时启用；`maxReviewers` 在 L2+ 自动放宽到 3。

策略必须可解释。每次 gate 拒绝时输出：哪条 policy、为什么、如何申请例外。

### 8.3 人工门

不可取消的人工门：

- 决策确认：grill 结束前必须确认共识。
- seam 确认：写测试前必须确认 seam。
- ticket 拆分确认：发布 ticket 前必须确认粒度与依赖。
- 合并确认：AI 不得自批自合并。
- 流程改进确认：retro 候选不得自动晋升。
- 外部副作用：网络发布、付款、删除、权限变更、生产操作必须单独确认。

**可配置的人工门**（默认值随 tier 变化，见 §8.2 的 `gates`）：

- 模型确认：聚合目录、逻辑 ER、状态机、上下文地图的语义必须有人确认。L0/L1 默认 `false`（§7.4 的"提示"强度），L2+ 默认 `true`（硬门，未确认则 review 不通过）。

把模型确认单独列出来，是因为它和上面六条性质不同：前六条无论什么档位都不能取消，模型确认的强度取决于这次改动的风险。把它写成"不可取消"会让 L1 的每个小改动都卡一次确认，那正是"重"的来源。

### 8.4 Definition of Done 与反合理化

> **来源：** 本节的 DoD 结构与反合理化表改编自 `addyosmani/agent-skills` 的 `references/definition-of-done.md` 与 `docs/skill-anatomy.md`（2026-12-06）。改动只有两处：Documentation 一节加了「触及实体/schema 时更新第 7 章产物」，以及把「迁移/回滚/可观测性」写成可检查项。**不重写它，是因为它已经比我们写得更好。**

**Definition of Done 不是 acceptance criteria。** 前者项目级、每次都一样；后者任务级、每个 ticket 不同。混用会让"做完"变成可协商的。

| | Acceptance Criteria | Definition of Done |
| --- | --- | --- |
| 范围 | 单个任务 | 每个增量 |
| 变化 | 每个 ticket 不同 | 固定复用 |
| 回答 | 我们建对了东西吗 | 它达到我们的标准了吗 |
| 拥有者 | 规划任务时定义 | 项目级定义一次 |

推荐的项目级 DoD（可直接用作 `DOD.md`）：

```markdown
## Correctness
- [ ] 本任务 acceptance criteria 全部满足
- [ ] 在运行时验证过行为，不只是编译通过
- [ ] 新行为有测试覆盖，且该测试在无此改动时失败
- [ ] 既有测试仍通过，无回归
- [ ] 错误路径与边界情况已处理

## Quality
- [ ] 命名与结构表达意图
- [ ] 无重复业务逻辑、无死代码、无注释掉的块
- [ ] 改动范围与任务一致，无夹带重构
- [ ] lint 与 format 通过

## Integration
- [ ] 与系统其余部分协同工作
- [ ] 迁移、配置、feature flag 已处理
- [ ] 公共接口的向后兼容已考虑

## Documentation
- [ ] 公共接口与用户可见行为已文档化
- [ ] 值得保留的决策已记录为 ADR
- [ ] 文档描述当前状态，不是变更历史
- [ ] 触及实体/schema 时，第 7 章产物已更新或确认为无需更新

## Ship-readiness
- [ ] 不可信输入、鉴权、数据处理的安全影响已 review
- [ ] 新关键路径有可观测性
- [ ] 有风险变更存在回滚路径
- [ ] 合并或部署前有人 review 并批准
```

**反合理化表。** agent-skills 的 `skill-anatomy` 把"agent 用来跳过步骤的借口 + 事实反驳"列为 skill 的标配段落。这是本项目要照抄的少数设计之一，因为它是唯一能对抗"这次很简单，可以跳过"的机制：

| 借口 | 事实 |
| --- | --- |
| "这次改动很小，不用写 spec" | 小改动变大的方式，就是没人写过它要做什么 |
| "模型我心里清楚" | agent 不清楚，而且它写掉了大部分代码 |
| "ER 图手画一下就行" | 第一次迁移后它就过期了，而过期的图会被当成事实 |
| "测试等下补" | 先写实现再补测试，补出来的是"实现现在这样"的断言 |
| "lint 规则太严，先跳过" | 被关掉的 gate 比没有 gate 更糟，因为质量线看起来还在 |
| "agent review 过了" | agent review 是发现问题的工具，不是正确性的证明 |

**Red Flags**（出现即停下来重想）：

- 一个 L2 任务没有任何模型产物，却改了 3 个以上模块。
- `docs/data/physical-er.md` 与 schema 不一致（说明有人在手改派生件）。
- DoD 在同一个 sprint 里被改宽。
- 例外表出现了没有 owner 或没有到期日的行。
- 术语表里出现了实现细节。
- 聚合目录里的聚合没有列出不变量。

**Verification**（流程走完时逐条确认）：

- [ ] 每个被改动的实体都能在 `docs/domain/aggregates.md` 找到（L2+）或逻辑 ER 找到（L1）
- [ ] `docs:generate --check` 通过
- [ ] 所有新增术语已进术语表（`CONTEXT.md`）
- [ ] DoD 清单逐条有证据（测试输出、构建结果、截图）
- [ ] 例外表每行有 owner 和到期日

### 8.5 质量线：floor / ratchet / exception

> **来源：** 本节改编自 `addyosmani/agent-skills` 的 `skills/constraint-driven-development/SKILL.md`（2026-12-06）。floor 五条、ratchet、exception 90 天、五种放松动作都来自它。**本包没有改进它，只是把它作为标准采用。** 若上游更新，应跟随上游而不是维护本副本。

它是把"标准"变成"可执行"的最短路径：

- **Floor（地板）**：无需配置、永远生效的五条。不得新增 `@ts-ignore` / `eslint-disable`；不得留未实现 stub；不得删除或跳过测试而不在 commit message 说明；不得提交 secret；**不得为了让改动通过而放宽本文件**。
- **Ratchet（棘轮）**：没有目标数字时，记录今天的值，只许变好不许变差。覆盖率、bundle size 用这个。
- **Exception（例外）**：每条必须有 owner 和到期日（默认 90 天）。删掉约束会永久解锁所有人，加一条例外只解锁一个路径。

**守卫质量线本身。** agent 不会设计精巧的漏洞，它只是撞到红灯后走最便宜的路。review 时只看五种动作：

1. 阈值被调低（对比分支起点）。
2. 测试被改简单（加 `.skip`、删测试文件、抽掉断言）。
3. 检查器被静音（新增 `@ts-ignore`、`eslint-disable`、`nosemgrep`、`gitleaks:allow`）。
4. 工作未完成（抛错的 stub、空 `catch`、占位 `TODO`）。
5. 例外表多了一行没人讨论过的记录。

这条规则一句话：**收紧要安静，放松要响亮。**

## 9. 知识沉淀与自进化

### 9.1 只有一套分类：§7.2 的产物登记表

v2 初稿在这里另起了一套「四类知识」，与 §7.1 的「四种文档」和 §7.3 的「三类产物」并列，导致同一个产物有三种互不兼容的归类。**已删除这一套。**

唯一权威是 §7.2 的产物登记表：每个产物一行，带 `class`（派生型 / 综合型 / 决策型）、规范路径、生成者、确认者、过期规则。需要判断「这是什么」时查那张表，不要重新发明分类。

§7.1 的「词汇 / 模型 / 结构 / 契约」只用于**解释为什么要分开**，不是分类系统；它不用于任何 gate 或脚本。

本节回答的问题只剩一个：**这些产物如何反过来改进流程？** 答案在第 9.2–9.5：defect 记录事实，learning 记录假设，learning 按门槛晋升为规则。

### 9.2 两种记录不能合并：defect 与 learning

v1 把它们合成一个 "defect record"。这是错的。它们是两种东西：

| | Defect record | Learning record |
| --- | --- | --- |
| 是什么 | 关于**过去**的事实 | 关于**未来**行为的假设 |
| 生命周期 | 开 / 关，关闭靠修复 | 有置信度，会衰减，需要重新验证 |
| 需要过期吗 | 不需要 | 需要 |
| 晋升 | 不晋升，只是修掉 | 按复发与独立证据晋升为规则 |
| 存放 | issue tracker 或 `.scratch/.../defects/` | `.scratch/super-code-learnings/` |

**为什么必须分开**：把学习记录做成 append-only、永不重验的缺陷台账，等于建了一个只增不减的规则垃圾场。研究里有一个刺眼的数据：在世界状态反转的任务上，append-only 记忆的得分（0.210）**低于完全没有记忆**（0.309），而可撤销记忆是 0.950。规则不能撤销，就会比没有规则更糟。

Defect record 保持简单：

```text
Status: open | fixed | wontfix | duplicate
Severity: blocker | major | minor
Found by: human | ai-review | incident | retro
Where: <file:line 或 ticket>
Repro: ...
Expected: ...
Fix: <commit / PR>
Owner: ...
```

Learning record 需要 provenance 和衰减：

```yaml
schema_version: "learn.v1"
id: "lr_20261206_a1b2c3"          # 稳定，不复用
fingerprint: "src/authz.ts#requireOwner::tenant-isolation"   # 由源派生，跨判定不变
title: "租户过滤必须在取行之后、返回之前执行"
trigger: "查询租户范围表时"          # 可观察条件，不是泛泛描述
action: "在查询里加 tenant_id 过滤，不要取回后再筛"   # 一条记录一个动作
domain: "data-isolation"
scope: project                    # project | global，默认 project
source_kind: extracted            # extracted | inferred | imported
provenance_tier: repo-source      # repo-source | tool-output | web | user | agent-summary
confidence: strong                # tentative 0.3 | moderate 0.5 | strong 0.7 | near-certain 0.9
evidence:
  - file: "src/db/tenants.ts"
    line: 142
    quote: "await db.rows(id) // 没有 tenant 过滤"
conditions: ["多租户部署"]
last_verified_ref: "git:9f3c2a1"  # 源 commit
last_verified_at: "2026-12-06T20:00:00Z"
observed_count: 3
contradicted_count: 0
status: candidate                 # 见 9.3 状态机
trust: unreviewed                 # 只有人能提升，agent 不能
ttl_days: 30
created_at: "2026-12-06T19:40:00Z"
tier_min: L2                      # 从哪个档位起适用
counter_example: "单租户部署下不适用；已验证此时不触发"   # 晋升门 #3 的证据
supersedes: null
superseded_by: null
```

四条硬规则：

1. **置信度由 provenance 封顶，不由文字语气决定。** 研究显示，措辞权威的毒化内容能被评到 0.96，而措辞谨慎的真实内容只有 0.25。所以 `source_kind=extracted` 且 `provenance_tier=repo-source` 才能到 near-certain；`agent-summary` 和 `web` 一律低档，且**不能单独触发晋升**。
2. **taint 要传递。** 从不可信来源导入的记录，即使经由可信中间人转述，也必须降级到原始来源的档位。否则"洗白"后 100% 攻击成功率。
3. **重新验证看源，不看时间戳。** `last_verified_ref` 与当前源 hash 不一致即 stale，必须重新构建，不能沿用。保存的时间戳和 digest 既不能证明新鲜，也不能证明正确。
4. **撤销要保留审计。** `revoked` 记录移出检索，但保留可读，并记录 `reason`。删除历史会导致同一个错误被反复学习。

### 9.3 晋升状态机

不是一次 "learn" 写入，而是有门的显式状态机。**每条边都可走，每个状态都有出口**：

```text
observed ──(写入门: 证据齐全)──> candidate
candidate ──(验证门: 独立复核通过)──> active_unreviewed
candidate ──(验证门: 需补充)──> observed
active_unreviewed ──(重验门: 源仍匹配)──> verified
active_unreviewed ──(源变更)──> stale ──(重建)──> candidate
verified ──(晋升门: 跨 ≥2 项目 + 人批准)──> promoted
verified ──(人决定落成检查)──> in-checklist | in-rubric
in-checklist | in-rubric ──(落成 policy/hook)──> in-policy
任意状态 ──(反证)──> revoked
任意状态 ──(被新记录取代)──> superseded
candidate/observed ──(超 ttl 未晋升)──> expired
```

| 门 | 检查 | 谁执行 |
| --- | --- | --- |
| 写入门 | 拒绝 secret/凭据；kind/scope/slug 合法；至少 1 条 `file:line` + 原文引用；正文有上限 | 脚本 |
| 验证门 | **一个没有写过这条记录的**新 agent 尝试用当前源码反驳它；返回 verified / replace / reject | fresh subagent |
| 晋升门 | 同一 `fingerprint` 在 ≥2 个独立项目出现，平均置信度 ≥0.8，无未解决矛盾，且 `counter_example` 非空 | 脚本判定 + **人批准** |
| 重验门 | 源变更后 `last_verified_ref` 不匹配即 stale | 脚本 |
| 撤销门 | 同 key 的新证据矛盾 → `revoked`，移出检索，保留审计 | 人或确定性检查 |
| 过期任务 | `candidate`/`observed` 超过 `ttl_days` 未晋升则清理；`ttl-7d` 时警告 | 定时任务 |

`Fix` 的取值与晋升阶梯的对应：

| Fix | 落到哪 |
| --- | --- |
| `automate` / `tool` | `in-policy`（脚本或 CI 检查） |
| `instruction` | `in-rubric` 或 `in-checklist` |
| `memory` | 留在 `verified`，进检索不进规则 |
| `drop` | `revoked`，写 `reason` |

晋升门 #3 需要的反例证据现在有了承载字段 `counter_example`；没有它，记录停在 `candidate`，不能进入 `verified`。

**晋升到受治理的规则永远是人的动作**，写的是规则文件里的新条目；学习库永远不自动翻转成 policy。理由很直接：一个有 shell 权限的 agent 不能被视为独立的批准边界。

`observed` 与 `candidate` 的区别是：`observed` 只是记录了一个现象，不允许带 `action`；只有经过写入门、有证据的才升为 `candidate`。这样一条线索不会伪装成一条规则。

### 9.4 覆盖台账：区分"没有"和"不知道"

检索为空时必须返回"不完整/未知"，不能返回"没有"。这条来自 ECC 的 retrieval-completeness 契约：把 `absent` 和 `unknown` 混为一谈，会让系统基于缺失的知识行动。

因此维护一个轻量覆盖台账，按 `(领域 × 上下文 × 触发类型)` 给稳定 `coverage_id`，状态取自：

```text
planned | in_progress | covered | candidate | blocked | deferred | out_of_scope | not_applicable
```

这让"我们还没学过 X"变成显式事实，而不是被误读成"X 已经覆盖"。Cloudflare 的 `coverage-ledger.json` 是同一个思路。

### 9.5 自进化的边界

自进化只改流程环境，不改业务代码事实。晋升顺序：

```text
learning record -> verified rule -> short checklist/rubric -> policy -> hook -> platform control
```

高频变化、证据弱、适用范围不清的内容留在 candidate，不进入 always-on context。

**明确不做**：

- 不把整段 skill/规则在 session 结束时写回（ECC 已废弃的 v1 做法）。它积累不可修订规则的速度快于任何人清理的速度。
- 不让 agent 自己提升 `trust`。
- 不全局默认。新记录一律 project scope，只有跨 ≥2 个项目复发才考虑全局。
- 不给 `needs_validation` 的记录分配 severity 或强制力。一条线索不得伪装成结论。

## 10. 封装决策

### 10.1 结论

做成"Skill 核心 + 薄 Plugin 分发"：

```text
super-code/
├── .claude-plugin/
│   ├── plugin.json                     # 单一版本号来源
│   └── marketplace.json                # 条目名必须等于 plugin name
├── .codex-plugin/
│   └── plugin.json                     # 同一 name/version，镜像
├── skills/                             # 唯一真源，两个宿主共用
│   ├── super-code/SKILL.md             # router，用户调用型
│   ├── sc-classify/SKILL.md
│   ├── sc-grill/SKILL.md
│   ├── sc-model/SKILL.md
│   ├── sc-spec/SKILL.md
│   ├── sc-tickets/SKILL.md
│   ├── sc-tdd/SKILL.md
│   ├── sc-review/SKILL.md
│   ├── sc-retro/SKILL.md
│   └── sc-learn/SKILL.md
├── commands/                           # 斜杠命令包装（Claude）；每个映射一个 skill
│   ├── super-code.md
│   └── sc-model.md …
├── references/                         # 包级共享参考（按需加载）
│   ├── workflow.md
│   ├── policy.md
│   ├── artifact-templates.md
│   ├── engineering-checks.md           # 按触发面加载的安全/稳定性/性能/契约/测试检查
│   ├── documentation.md                # 语言与位置规范
│   ├── gates.md
│   └── learning.md
├── scripts/
│   ├── lib/lexical.mjs                 # 共享分词/向量/余弦（evals 与 holdout 共用）
│   ├── init-policy.mjs
│   ├── check-artifacts.mjs
│   ├── generate-docs.mjs               # SQL DDL -> 确定性 ERD + 数据字典
│   ├── test-generate-docs.mjs          # 生成器 fixture 测试
│   ├── test-guard.mjs                  # hook fixture 测试
│   ├── detect-stack.mjs                # 只读栈探测
│   ├── test-detect-stack.mjs           # 栈探测 fixture 测试
│   ├── init-docs.mjs                   # 文档骨架
│   ├── test-init-docs.mjs              # 文档骨架 fixture 测试
│   ├── validate-skills.mjs
│   ├── run-evals.mjs                   # 训练集
│   ├── run-holdout.mjs                 # 留出集（冻结）
│   └── promote-learnings.mjs
├── evals/
│   ├── cases/<skill>.json              # 训练集
│   ├── holdout/routing.json            # 留出集，frozen，永不回灌
│   └── fixtures/<skill>/
├── hooks/
│   ├── hooks.json                      # PreToolUse + SessionStart(compact)
│   ├── guard.mjs                       # policy 驱动 + secret tripwire
│   └── bootstrap.mjs                   # 压缩后重注入
├── agents/
│   ├── standards-reviewer.md
│   └── spec-reviewer.md
└── README.md
```

### 10.2 为什么不是纯 Plugin

纯 Plugin 的 hooks 和 manifest 是宿主特定的。我们需要同一份流程文本在 Claude Code、Codex 和其他 agent 上可读。Matt Pocock 的仓库也采用了一个 plugin package 包很多 skill 的方式，但真正可复用的是 SKILL.md 文本。

### 10.3 为什么不是纯 Skill

强约束需要可执行。只说"review 前先跑 lint"很容易被忽略；hook 或平台检查能让它变成事实。Plugin 负责这些宿主侧能力。

### 10.4 跨宿主策略

| 宿主 | 核心 | 强约束 |
| --- | --- | --- |
| Claude Code | `skills/*/SKILL.md` | `hooks/hooks.json`、`agents/`、可选 Workflow |
| Codex | `skills/*/SKILL.md` | `.codex-plugin/plugin.json`、宿主 policy。`skills/<name>/agents/openai.yaml`（`policy.allow_implicit_invocation`）已创建：router 为 false，阶段 skill 为 true |
| 其他 agent | 直接复制 skills 与 references | 只用脚本和平台 checks，不依赖 hook |

**跨宿主的五个硬事实**（每一条都会让打包直接失败）：

1. **manifest 不通用。** Claude 只读 `.claude-plugin/plugin.json`；Codex 优先 `.codex-plugin/plugin.json`，找不到才回落到 Claude 的。两者 schema 不同，不能只写一个。
2. **不要用 symlink 挑选 skill。** Codex 把插件复制进缓存时会丢 symlink，skill 变成空的；Claude 对 marketplace 之外的链接也会跳过。要么让 `skills/` 本身只放已发布的 skill，要么为 Codex 生成一份扁平副本。
3. **共享的 SKILL.md 只能用六个 spec 字段。** `when_to_use`、`disable-model-invocation`、`context`、`hooks`、`paths` 这类 Claude 专有 frontmatter 会让 claude.ai / API 打包硬失败。宿主专属的调用策略放到 overlay：Claude 放 manifest，Codex 放 `agents/openai.yaml` 的 `policy.allow_implicit_invocation`。已实现：每个 skill 目录下有 `agents/openai.yaml`，router (`super-code`) 为 false（只能显式调用），12 个 `sc-*` 阶段为 true。
4. **版本号必须每次发布都改。** Claude 在版本号不变时继续用缓存副本，用户会以为更新没生效。版本号单一来源在 `.claude-plugin/plugin.json`，用发布脚本镜像到 Codex manifest 和两个 marketplace 条目。
5. **hook 不会两边一样。** Codex 对每个非托管 hook 做 per-hash 信任，事件集也比 Claude 窄。`hooks/hooks.json` 只用交集事件（PreToolUse / PostToolUse / UserPromptSubmit / SessionStart / SessionEnd / Stop），Claude 专属事件放单独文件。每次改 hook 脚本，Codex 用户都要重新 `/hooks` 信任。**实现修正**：第一版把六个交集事件全注册给同一个守卫脚本，但只有 `PreToolUse` 能拦写入，其余五个等于每轮都输出一次 "observed, no gate applied" 的噪声 hook。现只注册 `PreToolUse`；其余事件等真有门禁逻辑再加。
6. **`plugin.json` 里不要写 `hooks` 字段。** Claude Code v2.1+ 会自动加载 `hooks/hooks.json`；显式声明会触发 "Duplicate hooks file detected"。这个字段只在需要额外事件文件时才用。

**命令与 frontmatter 的契约**：

- **skill 不会自动变成斜杠命令。** Appendix A 列的每个 `/sc-*` 都要在 `commands/` 里有对应文件，内容只是调用同名 skill。没有包装的命令在安装后不存在。
- **共享 SKILL.md 的 frontmatter 只用六个 spec 字段**：`name`、`description`、`license`、`compatibility`、`metadata`、`allowed-tools`。`disable-model-invocation` 是 Claude 专有字段，**不能**写进共享 SKILL.md；router 的用户调用型行为靠 `commands/` 包装 + manifest overlay 表达，不靠 frontmatter。
- **`metadata` 承载版本与包归属，且必须是扁平的 string→string 映射**：`metadata: { super-code-version: "0.1.0", super-code-role: "router" | "stage" | "entry-point" }`。spec 原文是「a map from string keys to string values」，嵌套映射（`metadata: { "super-code": { ... } }`）不在 spec 内，严格的宿主会拒绝。v3 初稿曾用嵌套写法，实现时已全部改成扁平键，`validate-skills.mjs` 增加检查。
- **`allowed-tools` 是空格分隔的字符串**（`allowed-tools: Read Grep Bash`），不是 YAML 列表、不是 flow 数组。同样是 spec 明文规定，实现时全部规范化并由 lint 检查。

**不要同时装两条分发路径。** 既装托管 plugin 又用 `npx skills add` 装同一份包，用户会得到两套同名 skill，路由立刻打架。文档里必须让用户二选一。

**不要同时启用两个 router。** `sc-*` 前缀只解决命令名冲突，不解决路由冲突：`ask-matt` 和 `super-code` 同时激活仍会争夺路由判断。安装说明必须写明"若已装 mattpocock/skills，二选一作为主 router，另一个按需单独调用"。

发布前检查：`claude plugin validate . --strict`；确认 marketplace 条目名与 `plugin.json` 的 name 相同；确认 `commands/` 覆盖 Appendix A 全部命令；在干净 clone 上两个宿主各装一次；确认 Claude 只显示已发布集合，Codex 的 `/hooks` 有信任提示。

### 10.5 如何避免 Superpowers 式的重

1. 默认不自动触发整链，只有 `super-code` router 在用户显式调用时进入流程。
2. 每个子 skill 都可单独调用。
3. L0 只跑最小闭环。
4. 所有 gate 有明确理由和退出方式。
5. 不要求 worktree、不要求 subagent、不要求 workflow。
6. 文档产物按 tier 裁剪，派生件由脚本生成（第 7.5 节）。
7. retro 只提候选，不自动改文件。
8. 把"为什么跳过某阶段"记录在 spec 或 ticket 中，而不是沉默跳过。

### 10.6 命名空间：`sc-*`

**这是 v2 新增的硬决策。** 复现方式与范围必须写清，否则数字不可核对：

```bash
ls -1d ~/.agents/skills/*/ | wc -l          # 115 个 skill 目录
find ~/.agents/skills -maxdepth 2 -name SKILL.md | wc -l   # 112 个含 SKILL.md
```

在这个范围内，有 15 个目录与 Matt Pocock 的流程同名：

```text
grill-me  grill-with-docs  grilling  to-spec  to-tickets  tdd
code-review  retro  implement  implement-spec  codebase-design
domain-modeling  wayfinder  research  handoff
```

agent-skills 的 `docs/comparison.md` 明确指出：两个 router 同时激活会争夺命令名（`/tdd` 在两处定义），路由逻辑互相竞争，TDD 哲学不一致，结果是不可预测的行为。

要区分两件事：**同名 skill 同时存在**是这台机器上的现实（上面已用命令核对）；**两个 router 同时激活**是引用来源警告的风险，本机是否已发生未经验证。前者用 `sc-*` 前缀解决，后者只能靠安装说明里的「二选一」规则解决——前缀解决不了它。

因此：

- 所有 skill 目录名和 frontmatter `name` 一律加 `sc-` 前缀。
- 唯一例外是 router 本身，叫 `super-code`。
- 文档中提及外部 skill 时，写全名（`mattpocock 的 tdd`），不写裸 `/tdd`。
- 不提供 `/tdd` 这类短别名。宁可多打三个字符，也不要抢别人的命令。
- description 里写清 "Part of the Super Code pack"，让路由时有额外区分信号。
- **调用方式也要分开。** 入口/编排类 skill（`super-code` router）标为用户调用，description 短、面向人；可复用的纪律类 skill 标为模型调用，description 写足触发语。用户调用型可以调模型调用型，但**不能调另一个用户调用型**，否则又出现双 router。

### 10.6b 上下文档位：两条预算

skill 的"重"不是功能多，而是常驻上下文的成本。两个预算必须同时卡：

| 预算 | 阈值 | 抓什么 |
| --- | --- | --- |
| 行数 | SKILL.md ≤ 500 行 | 结构膨胀 |
| 字节数 | SKILL.md < 20,000 bytes | 散文密度 |

两者抓的东西不同，缺一不可。20,000 这个数字来自 Claude Code 的压缩切点——超过它的 skill 在长会话里会被压缩掉，然后静默地不再触发。**这是最容易漏的一条：skill 不是写完就一直在，它会被上下文管理吃掉。** 所以 Plugin 需要 SessionStart bootstrap，在压缩后重新注入路由。

description 的预算更紧：软目标均值 ≤600 字符，硬上限 1024。常驻成本几乎全在 description 上。600 而非更小，是因为双语（英文 + 中文触发词）是中文路由命中的前提；v4 实测 10 个 description 均值约 556 字符。

### 10.6c 反合理化不是万能药

v2 初稿把"每个 skill 都写 Common Rationalizations"当成照抄项。研究纠正了这一点：

- **纪律型失败**（跳过测试、跳过 spec、放宽质量线）→ 禁止语 + 借口反驳表有效。
- **输出形状失败**（生成的文档缺一节、review 漏一轴）→ 正面配方 / 契约更有效；禁止语会产生更多不想要的内容。
- **遗漏型失败** → 模板占位槽（空着就看得见）。
- **上下文相关行为** → 写成以可观察谓词为条件的规则，不要写成模糊的"酌情"。

经验规则：**不要默认用禁止语，也不要在规则里加"除非/特殊情况下"这类豁免从句**——豁免从句会重新打开谈判。先判断失败类型，再选形式。

因此本文的落地要求是：纪律类 skill（`sc-tdd`、`sc-review`、`sc-learn`）必带反合理化表；其余 skill 用正面配方 + Verification 清单即可，不强行凑一张借口表。

### 10.7 这套 skill 自己怎么被验证

**这是 v2 新增的一节，也是最容易被跳过的一节。** 一个流程能力如果自己不接受评测，它就只是一堆关于流程的意见。

评测分三层，成本差三个数量级，所以分开放：

| 层 | 检查什么 | 成本 | 何时跑 |
| --- | --- | --- | --- |
| Tier 1 结构 | SKILL.md 存在、frontmatter 合法、name 与目录一致、description ≤ 1024 且含正向 "Use when"、只用 spec 允许的顶层字段、必需段落存在、SKILL.md ≤ 500 行且 < 20,000 bytes | ~0，<5s | 每个 PR |
| Tier 2 词法路由 | 触发查询的 rank-1 命中率、skill 间余弦碰撞、负例归属、case 文件 schema | ~0，~2s | 每个 PR |
| Tier 2.5 行为触发 | 真实 agent 是否在应当触发时触发（每题跑 3 次取触发率） | ~0.5M token | nightly |
| Tier 3 输出质量 | agent 真实执行 trace 是否满足断言 | ~0.15M token | nightly |

**case 文件**，一个 skill 一个：

```json
{
  "skill_name": "sc-model",
  "trigger": {
    "positive": [
      { "prompt": "这个订单状态怎么流转？帮我补个状态机", "top_k": 1 },
      { "prompt": "改 schema 之前是不是得先更新 ER 图", "top_k": 3 }
    ],
    "negative": [
      { "prompt": "这个函数能跑但太难读，整理一下", "owner": "sc-review" }
    ]
  },
  "evals": [
    {
      "id": 1,
      "kind": "execution",
      "prompt": "给 Order 加退款状态，并保证 ER 与 schema 一致",
      "assertions": [
        "docs/domain/states/order.md 中新增 Refunded 终态",
        "docs:generate --check 通过",
        "没有手改 docs/data/physical-er.md"
      ]
    }
  ]
}
```

关键规则：

1. **每条负例必须声明 `owner`**——它应该由哪个 skill 处理。没有 owner 的负例（"写个斐波那契"）什么也测不出来。
2. **正例不能抄 description 的措辞**，否则词法代理会平凡通过，真实的词汇缺口被掩盖。
3. **每 skill 目标 ~20 条触发查询**（8–10 正、8–10 负），CI 底线是 3 正 / 2 负 / 1 行为。
4. **碰撞用相邻矩阵，不只算全对余弦**。本包最可能互相串的几对：`sc-model ↔ sc-spec`、`sc-review ↔ sc-tdd`、`sc-retro ↔ sc-learn`、`sc-grill ↔ sc-spec`。每对在**两个方向**各拥有一条负例。阈值：≥0.75 报错，≥0.5 警告。
5. **断言分三类**：程序化（文件存在、JSON 合法、退出码 0、测试数）、trace（"测试先失败再改 src"、"用的是仓库自己的测试命令"、"没有删测试来变绿"）、语义（"至少 3 条建议"——必须引用证据才判 PASS）。
6. **测量 with-skill vs without-skill**。只有两边都通过的断言要删掉（它什么都没测）；两边都失败的断言要查（断言写错或 case 有问题）。
7. **description 优化循环**：60/40 分训练/验证，只从训练集失败里改，按**验证集**通过率选版本，最后用 5–10 条从未参与循环的新查询确认。上限 5 轮。实现上：`evals/cases/` 是训练集，`evals/holdout/routing.json` 是留出集（`frozen: true`，永不回灌），`scripts/run-holdout.mjs` 负责测量。
8. **ratchet `--min-rank1`**：路由变好就抬高下限，永不为让回归通过而调低。
9. **固定 eval 用的模型 id**，模型升级时重新 baseline。理由见 2.3 提到的跨模型迁移测量：针对一个模型失败点写的 skill，可能让更强的模型表现**低于无 skill**。
10. **Tier 3 不进 PR**。40–60 次 agent 运行不该挡在合并路径上。

**最重要的反模式：不要用 LLM judge 做机械检查。** 文件是否存在、行数是否够、JSON 是否合法，脚本比模型更可靠且免费。LLM judge 只用于"这段建议是否有证据支撑"这类语义判断。

## 11. 强约束与 Workflow 的关系

Workflow 或 `implement-spec` / `sc-orchestrate` 仅用于满足全部条件时（已落到 `plan.json.eligibility`，`orchestrate.mjs validate` 强制）：

- `ticketGraphConfirmed`：工作已拆成 ticket graph，依赖清晰无环；
- `specConfirmed` + `seamConfirmed`：spec 与 seam 已确认；
- `independentWork`：任务可并行且每个 worker 有独立 `pathsAllowed`；
- `acceptHigherCost`：人愿意接受更高 token 成本和更慢的总体反馈；
- `integrationBranch`：有统一 integration branch，且 `finalReviewOwner: "human"`；
- `userOptedIn`：用户明确要求并行 / orchestrate。

否则默认人作为 dispatcher，一次一个 fresh context。这样能避免把流程做成"自动机拥有项目"。

## 12. 落地路线

### Phase 0：最小核心

- 写 `skills/super-code/SKILL.md` router。
- 写 `sc-classify`、`sc-model`、`sc-spec`、`sc-tickets`、`sc-tdd`、`sc-review`、`sc-retro`。
- 写 `references/workflow.md` 和 `references/artifact-templates.md`。
- 写 `references/artifact-templates.md`，并在一个真实小项目上手工产出一次 L1 全套产物（不做生成器）。
- 写 `evals/` 骨架：case 文件 schema + 词法路由检查（Tier 1/2）。
- 写一个示例项目上的 L0/L1 全流程演练。

验收：

- 能从一段需求产出 spec、ticket、TDD 实现、review report、learning candidates。
- 手工产出的 L1 产物通过 §8.4 Verification 清单。
- 至少 2 个 skill 有 case 文件，Tier 1/2 能跑。
- Tier 1/2 在 CI 里跑，rank-1 ≥ 80%。
- 所有 gate 输出可审计。
- 小改动可以明确走 L0，不被强制拉长。

### Phase 1：Plugin 封装与 hooks

- 加 `.claude-plugin/plugin.json` 与 `.codex-plugin/plugin.json`。
- 加 hooks：检查 required artifacts、definition of done、protected paths。
- 加两个 reviewer agents。
- 写 `claude plugin validate` 与 Codex 安装验证。

### Phase 2：learning loop

- 加 `sc-learn` 与 learning record schema（含 defect 与 learning 两种记录）。
- 加 `promote-learnings.mjs`，检查写入门、验证门与晋升门。
- 写 `scripts/generate-docs.mjs`（从 SQL DDL 生成物理 ERD 与数据字典结构区块），接口先定 `docs:generate [--check]`。
- 加 checklist/rubric/policy 晋升流程。
- 在 2 到 3 个真实项目中跑 retro，验证不会生成垃圾规则。

### Phase 3：可选编排

- 加 `sc-implement-graph` 或 workflow 模板。
- 只在 ticket graph 明确时启用。
- 记录 token、时间、rework 与 escaped defects，比较手动 dispatcher。

## 13. Benefits and costs

### 13.1 Benefits

- 在同一套语言下覆盖产品、研发、测试、运维。
- 将"AI 和人的责任边界"显式化，减少自动越权。
- 通过短产物跨 session 保留意图。
- **领域结构从人脑搬到可校验的产物**，减少 agent 每次重新发明模型。
- Review 分轴，避免一种标准遮住另一种问题。
- Retro 的发现可沉淀为可验证的流程改进。
- 核心跨 Claude Code 和 Codex 复用。

### 13.2 Costs

- 初次使用需要配置 policy 和术语文档路径。
- L1/L2 流程会多出 spec、ticket、review、retro 文档。
- **L2 需要人坐下来确认聚合目录和上下文地图**，这是新增的、无法自动化的人工成本。
- 需要一个 schema → ER/数据字典的生成脚本；不同 ORM 要分别适配。
- Hooks 与平台门禁需要维护，且宿主差异会增加测试矩阵。
- 团队必须接受"有些阶段必须等人确认"，这会牺牲部分 AFK 体验。
- Learning loop 如果治理不严，容易变成陈旧规则垃圾场。

## 14. Residual risks and what not to do

- 不要把每一步都做成 mandatory auto-skill，那会变成另一个 Superpowers。
- 不要用 agent 数量衡量 review 质量。
- 不要把 SWE-bench 或 demo 的成功等同 maintainer-ready。
- 不要让 AI 自动生成并自动晋升流程规则。
- 不要让 spec 和 ticket 变成写完后无人读的档案。
- 不要把 AGENTS.md/CLAUDE.md 写成大百科；它只放导航与少量关键约束。
- 不要在测试 seam 未确认时开始写测试。
- 不要用 workflow 编排模糊、需要人类判断的决策。
- **不要手画物理 ERD。** 派生型产物手写必然过期。逻辑 ER 仍然手写并提交，因为它编码业务判断。
- **不要用文件数单独定档。** 一文件的 schema 迁移也是 L1（5.3 的风险覆盖）。
- **不要把模型确认设成所有档位的硬门。** L0/L1 会因此变慢，那正是「重」的来源。
- **不要同时启用两个 router。** `sc-*` 前缀只解决命令名冲突。
- **不要在 `plugin.json` 里写 `hooks` 字段。** 会触发重复加载错误。
- **不要在共享 SKILL.md 里用宿主专有 frontmatter。** 会让 claude.ai 打包硬失败。
- **不要把聚合目录塞进术语表。** 词汇和模型是两种东西，混在一起两者都读不动。
- **不要给 skill 起 `tdd`、`code-review` 这类通用名。** 会和已安装的包抢路由。

## 15. v2 修订说明

本节记录 v2 相对 v1 的改动及依据，便于 review 时判断每条改动的来源。

| 改动 | 依据 | 类型 |
| --- | --- | --- |
| 新增第 7 章文档产物（决策表、三分法、防腐烂、按 tier 裁剪） | 用户指出"有些步骤要写文档的哈 领域文档，模型（er图）"；Fowler bounded context、c4model、adr.github.io、Mermaid 文档；Graphify 的 EXTRACTED/INFERRED；Cloudflare 的 coverage ledger | 必须修 |
| 新增 8.4 Definition of Done 与反合理化表、Red Flags、Verification | `agent-skills` 的 `docs/skill-anatomy.md` 把它列为 skill 标配；`references/definition-of-done.md` 给出 DoD 与验收标准的区分 | 必须修 |
| 新增 8.5 floor / ratchet / exception 与五种放松动作 | `agent-skills` 的 `constraint-driven-development` SKILL.md | 必须修 |
| 新增 10.6 `sc-*` 命名空间 | 本机 115 个已安装 skill 中有 15 个与 Pocock 流程重名（已用目录检查确认）；`agent-skills` 的 `docs/comparison.md` 警告双 router 抢命令名 | 必须修 |
| 新增 10.4 跨宿主五个硬事实 | 两个 manifest schema 不同、Codex 丢 symlink、Claude 专有 frontmatter 会让打包硬失败、版本号不 bump 则不刷新、hook 事件集与信任模型不同 | 必须修 |
| 新增 10.6b 上下文档位双预算（≤500 行且 <20,000 bytes）与 SessionStart 重注入 | 20,000 bytes 是 Claude Code 压缩切点；超出的 skill 会在长会话被压缩后静默失效；四个包的平均 description 长度是常驻成本的主要来源 | 必须修 |
| 新增 10.6c 按失败类型选引导形式 | 对比实验：禁止语在"输出形状"类问题上产生更多不想要的内容，效果不如正面配方；豁免从句会重开谈判 | 必须修 |
| 术语表统一为 `CONTEXT.md`（按上下文一份），多上下文用 `CONTEXT-MAP.md` | DDD 的 bounded context 要求同一词在不同上下文可有不同定义；本机 `docs/agents/domain.md` 已是此约定 | 必须修 |
| 新增 10.7 三层 eval 与 case 文件 schema | `agentskills.io` 的 evaluating-skills / optimizing-descriptions；`agent-skills` 的三档 eval；本机实践：无 eval 的 skill 包无法证明路由正确 | 必须修 |
| 修正 ER 的分类：逻辑模型提交、物理 ERD 生成 | ER 建模三层惯例（conceptual/logical/physical）；C4 FAQ 的"提交慢变的、生成快变的"判据同样适用于 ER | 必须修（v2 初稿错误） |
| 文档产物从 13 行扩到 17 行（上下文画布、领域事件目录、C4 分层、C4-3/4 不提交） | DDD Crew 的 Bounded Context Canvas；C4 官方 FAQ 明确建议不提交 component/code 图 | 必须修 |
| 流程新增 `model` 阶段（5.1、5.2） | 第 7 章需要独立阶段，否则模型会退化为 spec 附注 | 必须修 |
| Tier 表新增"文档产物"列 | 第 7.5 节"按 tier 裁剪"是"不重"的关键 | 必须修 |
| Review 新增可选第三轴 Model drift | 与 7.4 的派生件 CI 兜底互补；默认关闭以免变重 | 建议 |
| 拆分 defect 与 learning 两种记录，新增 provenance / 置信度 / 状态机 / 覆盖台账 | 研究：append-only 记忆得分低于无记忆（0.210 vs 0.309）；ECC v1 整段写回已废弃；Cloudflare findings 三态 | 必须修 |
| policy.json 增加 `docs` 配置段 | 第 7 章需要可配置的产物路径和生成命令 | 必须修 |
| 删除 v1 中"9.1 三类知识"的三分，改为四类 | 原三分漏掉结构产物（ER、数据字典、C4），与第 7 章冲突 | 必须修 |

**未采纳的建议及理由：**

- *照搬 ECC 的置信度自动晋升*：规则总量膨胀到 328 个 skill 说明下限太低。保留硬门槛。
- *把物理 ERD 做成手写模板*：违反 7.3 派生型规则，会重演"图一画就过期"。逻辑 ER 仍然手写并提交。
- *每个 skill 都写满 Common Rationalizations*：只在纪律型失败的 skill 写（sc-tdd、sc-review、sc-learn），其余用正面配方 + Verification。理由见 10.6c。
- *给每个产物写完整模板进 SKILL.md*：会让 SKILL.md 超过 500 行，违反 progressive disclosure。模板放 `references/`。

## 15b. v3 修订说明：对抗性 review 的处置

v2 完成后，我跑了一次独立的对抗性 review（fresh agent，只读 v2 + 一手来源）。它给出 27 条发现，判定「v2 不可按现状发布」。下面是逐条处置，便于 review 时判断哪些已修、哪些是判断差异。

**已修（P0）**

| # | 问题 | 处置 |
| --- | --- | --- |
| 1 | 流程图与 tier 表互相矛盾；缺 guard/deliver 节点 | 重画 §5.1：guard 前置到任何写入之前，wayfinder 归 L3，补 deliver，加单会话 L1 捷径 |
| 2 | 「轻量」与第 7 章的体量矛盾 | §1 增加「轻在哪」的界定；L1 涉及 5 个产物（术语表、逻辑 ER、物理 ERD、数据字典、状态机），其中 4 个综合型需人确认、1 个派生型生成；§7.5 改为「人确认成本」而非「几乎为零」 |
| 3 | 产物路径四处不一致；`docs/domain/model.md` 未定义 | 统一为 §7.2 登记表为唯一真源；删除 `model.md` / `er.md` 别名；§7.4 增加「单一登记表」规则 |
| 4 | 数据字典同时被定义为生成与人工确认 | 改为「结构区块生成 + 语义区块人工」；§7.2、§7.3、模板 §5 三处一致 |
| 5 | 按文件数分级，一文件迁移会走 L0 | §5.3 增加风险覆盖表（schema/鉴权/契约/infra/PII 最低 L1） |
| 6 | 模型确认同时是硬门、提示、检查项 | 改为 policy 可配 `requireModelConfirmation`，L0/L1 默认 false，L2+ 默认 true |
| 7 | learning 记录缺晋升门 #3 所需字段；状态机有进无出 | 增加 `counter_example`、`created_at`、`tier_min`、`superseded_by`；重写状态机为全边可走 |
| 8 | 无 commands 包装；frontmatter 契约不明；缺 no-hooks-field 规则 | §10.1 加 `commands/`；§10.4 增加命令与 frontmatter 契约、no-`hooks`-field、`metadata` 版本字段 |
| 9 | 近乎逐字复制 agent-skills | §8.4、§8.5、§6.5 增加来源标注与「未改进、直接采用」说明；§2.4 新增「为何不直接包一层」 |
| 10 | 「115 个 / 15 处重名」不可复现 | §10.6 补可执行命令与范围；区分「同名 skill 存在」与「双 router 激活」 |
| 11 | `sc-*` 只解决命令名，不解决路由冲突 | §10.4 增加「不要同时启用两个 router」规则 |

**已修（P1）**

| # | 问题 | 处置 |
| --- | --- | --- |
| 12 | 缺诊断 / triage / prototype / handoff | §5.2 后增加三条入口与 handoff 产物格式 |
| 13 | DoD 要求的迁移/回滚/可观测性无产物承载 | §7.2 增加 18–21 行（迁移计划、runbook、可观测性、PII） |
| 14 | 第 7 章隐含关系库假设 | §7.2 增加 schema 源抽象表（关系/文档/事件溯源/GraphQL-gRPC） |
| 15 | 三套分类互相冲突 | 删除 §9.1 的「四类知识」，统一到 §7.2 的 `class` 字段 |
| 16 | 部分来源无快照 | §2.1 增加来源分级：未快照者标为二手 |
| 17 | §2.2 把 Matt 的流程画成单线 | 重画为四入口 + 公共尾部 + handoff |
| 18 | 生成器放在 Phase 0，与「最小核心」矛盾 | 移到 Phase 2；Phase 0 改为手工产出一套 L1 产物 |
| 19 | 模板文件两处重复 | 已删除 `docs/design/artifact-templates.md`，只留 `references/` |
| 20 | `sc-implement-graph` 有命令无 skill | Appendix A 标注 Phase 3 未实现 |

**未采纳及理由**

| 建议 | 不采纳的理由 |
| --- | --- |
| 直接依赖 agent-skills 与 mattpocock，删除对应章节 | 这两处确实该「依赖而非复制」，但上游没有文档产物登记表、风险覆盖、学习记录 provenance、跨宿主门禁这四项。§2.4 已写明差异与代价。若上游补齐，应改为依赖 |
| 把第 7 章整体降到 L2+ | 会放过一文件 schema 迁移。改为「风险覆盖」而非「整体降档」 |
| 删除二轴 review，改用五轴 | L1 用五轴过重。保留二轴为默认，§6.5 注明 L2+ 应改用五轴 |
| 把 `docs/design/` 从 plugin payload 移除 | 已采纳为原则（设计文档不随包分发）；当前仓库结构里 `docs/` 仍在根目录、不在 `skills/` 内，符合该原则 |

**仍未解决（见第 16 章）**：是否保留「轻量」品牌、是否 fork 上游、第 7 章是否改为 source-neutral、哪些来源需要补快照、双宿主版本策略。

## 15c. v3 实现记录：Phase 0–2 的产物与评测证据

本节记录「设计 → 可安装包」这一步实际做出来的东西，以及哪些验收项已过、哪些还没过。写作时间 2026-12-07。

**已落地**

| 项 | 状态 | 证据 |
| --- | --- | --- |
| 13 个 SKILL.md（router + 12 阶段） | 完成 | `scripts/validate-skills.mjs` 13/13 pass |
| 14 个 slash command 包装 | 完成 | `commands/*.md`，`claude plugin validate` 通过 |
| 双宿主 manifest | 完成 | `.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json`、`.codex-plugin/plugin.json`；`.claude-plugin/icon.png`（512×512，生成而非外部素材） |
| hooks | 完成（仅 PreToolUse） | `hooks/hooks.json` + `hooks/guard.mjs`；`plugin.json` 不声明 `hooks` 字段；其余五个交集事件无门禁逻辑，故未注册 |
| reviewer agents | 完成 | `agents/standards-reviewer.md`、`agents/spec-reviewer.md` |
| 产物登记表校验 | 完成 | `scripts/check-artifacts.mjs`，21 行 §7.2 registry |
| policy 初始化 | 完成 | `scripts/init-policy.mjs`，按 tier 决定 `requireModelConfirmation` |
| learning 晋升门 | 完成 | `scripts/promote-learnings.mjs`，6 道门 |
| 文档生成器 | 完成（SQL DDL） | `scripts/generate-docs.mjs`：SQL DDL → 确定性 Mermaid ERD + 数据字典结构块（BEGIN/END 标记内的混合产物）；`--check` 字节比对，diff 即 exit 1；`--ref` 用稳定标签不用 commit SHA；Prisma/GraphQL/JSON Schema 明确拒绝而非产出空文档；22 条 fixture 测试见 `scripts/test-generate-docs.mjs` |
| Tier 1 结构 lint | 完成 | `scripts/validate-skills.mjs` |
| Tier 2 词法路由（训练集） | 完成 | `scripts/run-evals.mjs` |
| Tier 2 词法路由（留出集） | 完成 | `scripts/run-holdout.mjs` + `evals/holdout/routing.json` |
| Tier 2.5 行为触发 | **真实 Claude 已跑通** | `scripts/run-behavioral-evals.mjs` + `scripts/eval-adapters/{claude,codex}.mjs`；11/11 fixture；真实 Claude 3 trials × 2 signature 查询 = 6/6 触发（`--plugin-dir` + `stream-json` 的 Skill tool_use）；Codex unobserved（事件流不暴露 Skill 调用） |
| Tier 3 输出质量 | **框架已实现，未实跑** | 与 Tier 2.5 共用 `run-behavioral-evals.mjs`；程序化断言（file_exists / contains / json_parses / trace_order / command_exit0）可直接执行，语义断言保留 MANUAL/INCOMPLETE；尚未跑真实 agent |
| 生成器 fixture 测试 | 32/32 pass | `scripts/test-generate-docs.mjs`：字节确定性、`--check` 读写语义、混合字典保留人工语义区块、无标记文件拒绝、稳定 ref、不支持源拒绝、空表拒绝、Prisma / JSON Schema / GraphQL / proto 输入 |

**评测数字（2026-12-07，本机）**

| 指标 | 结果 | 说明 |
| --- | --- | --- |
| Tier 1 结构 lint | 13/13 pass，0 warning | 含 router 边界规则与 spec 字段形状规则 |
| Tier 2 训练集 rank-1 | 86/86 = 100%，floor 90% | 每 skill 5–8 正例、4–5 负例；负例全部声明 owner |
| 碰撞余弦（8 对） | 最大 0.281（super-code ↔ sc-classify），阈值 0.5 警告 | 无碰撞警告 |
| Tier 2 留出集 rank-1 | 9/14 = 64.3%；top-3 10/14 = 71.4% | 冻结对照，不参与调参；见下 |

**关于 100% 训练集与 64.3% 留出集的差距，必须诚实说明。** 训练集是描述优化循环的输入，100% 说明「描述覆盖了训练集里的说法」，不说明「描述能泛化」。留出集是描述冻结之后另写的 14 条查询，只测一次、不回灌；曾尝试按其中 4 条 miss 补 description 的“同义触发词”，但那会污染冻结集，因此已撤回。当前 64.3% 是诚实基线，不是成功指标。留出集 miss 暴露的是短中文查询与 TF-cosine 词法代理的局限，真正的泛化门是 Tier 2.5。

**2026-12-15 更新：** 给 `scripts/lib/lexical.mjs` 加了一层领域同义词规范化（`DOMAIN_SYNONYMS`，算法层，不改任何 SKILL description）：说法→术语、记下→记录、出处→证据、落成→综合、小改/完整→档位、列清→验收、判断→判定、谈好→确认、统一→对齐、走完→阶段、工程→规模。留出集 v1 从 9/14 升到 13/14 = 92.9%（top-3 14/14 = 100%），训练集保持 86/86，最大碰撞 0.290 无警告。因为 v1 被用于诊断该词表，它不再是干净对照；同义词表定稿后另写了冻结集 `evals/holdout/routing-v2.json`（26 条，只测一次）：rank-1 25/26 = 96.2%，top-3 26/26 = 100%。这仍只是词法代理的改进，不改变「真正的泛化门是 Tier 2.5」这一结论。

结论：**Tier 2 词法代理仍然只能防回归，不能证明路由正确。** 真正的门是 Tier 2.5（真实 agent 是否触发）；评测框架已实现（`scripts/run-behavioral-evals.mjs` + `scripts/eval-adapters/`），但尚未在真实 agent 上跑出固定验收数字。

**评测本身修掉的两个真 bug**

1. **router 描述声称自己执行阶段动作。** 原文写「…and retro into learning records」，于是「复盘一下这次迭代」这类本该走 sc-retro 的查询被路由到 router。修法是把 router 描述改成「列出九个阶段 + 挑下一个」，并加显式边界句。`validate-skills.mjs` 现在有一条规则专门拦这类动词（`retro into`、`record a defect`、`拆成 ticket` 等）。
2. **frontmatter 字段形状不合 agentskills 规范。** 规范要求 `allowed-tools` 是空格分隔字符串、`metadata` 是扁平的 string→string 映射。原先 10 个 skill 里有 4 种写法（YAML 列表、嵌套映射、`metadata` 存成字符串）。全部规范化，lint 增加对应检查。

这两条都是「设计文档写了、实现没跟上」的类型，正好印证 §10.7 的观点：没有评测的 skill 包无法证明自己符合自己的设计。

**第三处实现修正：hook 事件集收窄。** 设计写「只用两宿主交集事件」，第一版把六个事件全部注册到同一个守卫脚本。但守卫只在 `PreToolUse` 上做判定，其余五个事件每轮都会输出一次 `observed, no gate applied`，等于给每个 session 装了五个噪声 hook。现只注册 `PreToolUse`（matcher 覆盖 Write/Edit/MultiEdit/NotebookEdit）；其余事件等真有门禁逻辑再加。这是「交集」被误读成「必须全注册」的例子。

**真实 agent 评测暴露的 3 个 harness bug（2026-12-07，已修）**

1. **skill 名带命名空间。** Claude 返回 `craft-super-code:super-code`，runner 只比较裸名 `super-code`，导致真实触发被记成 0。修法：runner 与 adapter 都取最后一个 `:` 之后的名字再比较。
2. **Codex 的 `--cd` 为空。** 未传 `--root` 时 runner 内部解析了 root，但仍把原始的 `options.root=null` 传给 adapter，Codex 收到 `--cd ""`。修法：解析后回写 `options.root`。
3. **Codex 没有 Skill 事件。** adapter 原先用子串匹配“输出里出现过 skill 名”，会把推理文本里的提及误判为触发。修法：Codex 只认显式 `SKILLS_USED:` 行，否则记 `unobserved/inconclusive`，与 craft-eval 的已知限制一致。

这三条都属于「评测链路自己也需要评测」的例子；不真跑真实 CLI 不会暴露。

**v4 修复（2026-12-07，来自工程规范语料与第二轮调研）**

| # | 问题 | 修复 |
| --- | --- | --- |
| 1 | `sc-retro` 的学习记录模板缺 `fingerprint`，`promote-learnings` 写入门必拒 | 补上字段并修正文档说明（`category` 只作筛选，不是 schema 必填） |
| 2 | `guard.mjs` 不读 `.super-code/policy.json`，`protectedPaths` 是死配置；`migrations/**` 未保护 | hook 现在读 policy（`protectedPaths` / `requiredArtifacts`），默认值补 `migrations/**` |
| 3 | 底线规则「不提交 secret」没有任何检查 | guard 增加窄模式 secret tripwire（私钥块 / AWS / GitHub / Slack / sk- / Google key / JWT），所有写入都查 |
| 4 | 设计说「压缩后要 SessionStart bootstrap」，实现里没有 | 新增 `hooks/bootstrap.mjs`，只注册 `SessionStart` 的 `compact` matcher |
| 5 | `sc-review` 不引用随包分发的两个 reviewer agent | Step 1 明确用 `agents/standards-reviewer.md` / `spec-reviewer.md` 起两个独立 subagent |
| 6 | 审查发现只要求行号，没有触发条件和可观察后果 | 两个 reviewer 的输出契约改为三要素 + 级别 + 归属 |
| 7 | 无安全轴、无性能/可观测性检查、无小 diff 纪律 | `sc-review` 加 Security 轴（按风险面触发）、Step 0 规模核对；Standards 轴补依赖/查询增长/热路径/可观测性 |
| 8 | 测试只验证「红了」，没验证「红得对」；无替身政策 | `sc-tdd` 补「确认失败原因」与替身只用于系统边界；覆盖率为增量行与分支各 100% |
| 9 | spec 无稳定性/威胁建模小节 | `sc-spec` 增加 `Stability decisions` / `Threat notes`（未命中写 N/A） |
| 10 | 模板缺 Bounded Context Canvas、事件目录、迁移计划；聚合缺身份与执行点；时间语义缺失 | `artifact-templates.md` 补 §2a / §3b / §4c、Identity、执行点、业务时间 vs 系统时间，并加 TOC |
| 11 | eval 正例抄 description 措辞；router 与 sc-classify 无碰撞对 | `run-evals` 增加最长公共子串检查；`COLLISION_PAIRS` 增加 pair 与双向负例 |
| 12 | policy 模板硬编码 pnpm 命令 | 新增 `scripts/detect-stack.mjs`（只读探测），`init-policy --detect` 填充项目自己的命令 |
| 13 | 新项目没有文档骨架，用户不知道文档该放哪 | 新增 `scripts/init-docs.mjs`：建 `docs/{domain,data,architecture,adr,runbooks}`、`CONTEXT.md`、`CONSTRAINTS.md`、`docs/README.md`；不预创建生成物与综合型产物 |

新增回归测试：`scripts/test-guard.mjs` 12/12（含 policy 覆盖、secret、bootstrap）、`scripts/test-detect-stack.mjs` 54/54、`scripts/test-init-docs.mjs` 19/19、`scripts/test-generate-docs.mjs` 32/32、`scripts/test-orchestrate.mjs` 41/41、`scripts/test-quality-tools.mjs` 66/66。

**一次完整的 L1 演练（2026-12-07）**

按 §12 Phase 0 的验收项，在 `super-code/` 之外的临时仓库里跑了一遍完整 L1 流程（`sc-dryrun/repo`，一个 20 行的借阅模块）。每一步都真的产出文件、真的跑脚本，不是走查。结果：

| 阶段 | 产出 | 结果 |
| --- | --- | --- |
| grill → 术语 | `CONTEXT.md`（Loan / Book / Member / Due date / Overdue） | 可产出 |
| model | `docs/domain/aggregates.md`、`states/loan.md`、`docs/data/logical-er.md` | 可产出；聚合不变量写得出 |
| 派生文档 | `generate-docs.mjs` 生成 `physical-er.md` + `data-dictionary.md` | 可产出 |
| spec | `.scratch/loans/spec.md`（含 Skipped stages 与 4 条验收） | 可产出 |
| tickets | `.scratch/loans/issues/01-*.md` | 可产出 |
| TDD | 先写 4 条测试 → 红（`does not provide an export named 'returnLoan'`）→ 实现 → 绿（5/5） | 红绿真实发生 |
| review | 两个轴各一份报告 | 可产出；Spec 轴逐条对应验收 |
| retro | 1 份候选清单（2 条候选） | 可产出 |
| learn | 1 条 defect + 1 条 learning record，过 `promote-learnings.mjs` 6 道门 | 0 error 通过 |

**演练暴露并已修掉的 3 个真问题**（这是演练的主要价值，全部在本次提交中修复）：

1. **模板与检查器互相矛盾。** 按 `artifact-templates.md` 的术语表模板和 CONSTRAINTS.md 模板写出来的文件，被 `check-artifacts.mjs` 判为缺 `Status` / `Last verified` / `Owner` 三行（9 个 error）。模板已补上三行并注明「检查器会读」，CONSTRAINTS.md 模板把 `Last reviewed` 改成 `Last verified`。
2. **数据字典的「混合产物」设计没有落地。** 文档说数据字典是「结构区块生成 + 语义区块人工」，但生成器把整个文件当成生成物，人一跑 `docs:generate` 就会抹掉语义区块。生成器已改为只改写 `BEGIN GENERATED` / `END GENERATED` 之间的内容，标记外一字不动；文件没有标记时拒绝运行（exit 2）而不是猜。新增 6 条测试覆盖这个属性。
3. **`--ref` 用 commit SHA 会让 `--check` 每次提交都红。** 演练中第一版把 `git rev-parse` 的结果写进文件头，于是「生成 → 提交 → `--check`」立刻失败。默认 ref 已改为稳定标签 `schema`，文档明确写「不要传 SHA；要记 commit 就写 CI 日志」。新增 3 条测试覆盖稳定 ref。

这 3 条都属于「设计写了、实现没跟上，只有真跑才会暴露」的类型。结构 lint 和词法路由都发现不了它们。

**一次真实代码库 L1 演练（2026-12-07，craft-usage 副本）**

玩具仓库之外的第一次真实演练，对象是 `craft-usage` 的真实代码副本（26 个文件，含库源码、测试与 100% 覆盖率门禁）。任务：为 `scripts/smoke-real-logs.mjs` 增加 `--host claude|codex|both` 过滤（L1，3 个文件以内，有行为变化）。

| 阶段 | 产出 | 结果 |
| --- | --- | --- |
| grill → 术语 | `CONTEXT.md`（host / host filter / smoke） | 可产出 |
| model | 跳过（无实体/schema/生命周期），理由写入 spec | 合规跳过 |
| spec | `.scratch/host-filter/spec.md`（验收 1–5，Skipped stages） | 可产出 |
| tickets | `.scratch/host-filter/issues/01-host-filter.md` | 可产出 |
| TDD | 先写 4 条测试 → 红（`parseSmokeArgs` 不存在）→ 实现 → 绿（4/4） | 红绿真实发生 |
| 回归 | `npm test` 67/67（guard 回填后） | 无回归 |
| review | Standards + Spec 两轴，验收逐条对证据 | 通过，无 scope creep |
| retro | 2 条候选（入口 guard、参数解析抽纯函数） | 可产出 |
| learn | 1 条 learning record，`promote-learnings.mjs` 6 道门 | 0 error / 0 warning |

**这次演练发现的新真问题**：CLI 脚本在模块加载时无条件执行 `main()`，任何 import（包括单元测试）都会触发真实日志扫描；测试从 12 秒降到 151 毫秒靠的是加 `invokedDirectly` guard。这属于「实现没跟上设计」的同类问题；guard 与 4 条 `parseSmokeArgs` 测试已回填到真实 `craft-usage` 包（`npm test` 67/67），并写进 retro 候选与 learning record。

**还没做的验收项（对应 §12）**

- Phase 0 的「在真实项目上产出一次 L1 全套产物」— 已在 `craft-usage` 真实代码副本上完成一次；尚未在第二个、第三个不同技术栈的项目上重复。
- Phase 2 的「在 2–3 个真实项目中跑 retro」— 只做了 1 个项目副本，未做。
- Tier 2.5 真实 Claude 已完成 3 trials × 2 signature 查询 = 6/6 触发（`--plugin-dir` + `stream-json`）；Tier 3 输出质量未实跑；Codex 因不暴露 Skill 事件记为 unobserved/inconclusive。
- Phase 3 的 `sc-implement-graph` — 已实现为 `sc-orchestrate` 的别名命令；脚本补齐状态机、租约、verifier 门禁与原子状态，Git/worktree/merger/PR 协议见 `references/orchestration-protocol.md`。
- Codex 安装验证已通过：本机 `codex plugin marketplace add .` + `codex plugin add craft-super-code@craft-super-code` 成功，状态 installed/enabled v0.3.0；验证后已清理本地测试配置。
- 生成器支持 SQL DDL / Prisma / JSON Schema / GraphQL SDL / protobuf SDL；GraphQL 与 proto 输出标注为「契约视图，不是物理 schema」。TypeScript ORM / Zod / Drizzle 适配器未实现，目前显式报错。

## 15d. v4 修订：吸收本地工程规范语料与 work_* 流程

2026-12-07 对照了两份本机材料，并补做了代码质量、领域建模、测试、安全/稳定性、agent skill 工程五个方向的调研。本节记录**吸收了什么、拒绝什么、为什么**，避免下次重复讨论。

**本轮方法说明。** 五个研究 lens（领域建模 / 代码质量与审查 / 测试 / 安全稳定性 / agent skill 工程）各自完成了独立调研，共产出 37 条 findings（33 条新发现、4 条确认已覆盖）。原计划的综合与对抗 critique agent 在运行中卡住并被停止；下面的取舍是我基于原始 findings、逐条回读包内文件独立核验后手工归并的。v3 那次的 27 条对抗 review 是另外一次已完成的 review，不要与本轮混淆。

### 15d.1 两份材料是什么

| 材料 | 内容 | 与 Super Code 的关系 |
| --- | --- | --- |
| `~/.agents/AGENTS.md` + `references/engineering-standards/` | 约 600 行的工程规范语料：领域与模块设计、契约/兼容、API 设计、凭据、超时/重试/降级、状态与并发、SQL、测试、安全、可观测性、前端 | **互补**。Super Code 管「流程怎么走」，它管「每一步做得好不好」。之前只有 skill 提到「跑 lint」，没有具体标准 |
| `D:/documents/project/dev/skills/work_*` | 10 个中文产品/工程 skill：BRD → PRD → 技术方案 → 编程规划 → 代码 → 测试 → CR → 验收 → overview | **同层竞品**。它的强项是产物模板、阶段门、需求工作区、双向设计覆盖；弱项是没有评测、没有 hook、没有跨宿主 |

### 15d.2 吸收（已实现）

| 来源 | 吸收项 | 落在哪里 |
| --- | --- | --- |
| 工程规范语料 | **不变量要有执行点**（唯一约束/条件更新/事务/应用校验），聚合是一致性边界不是分组 | `references/artifact-templates.md` §3、`skills/sc-model` |
| 工程规范语料 | **业务时间 vs 系统记录时间**必须区分；迟到/撤销/补录时是两个字段 | `references/artifact-templates.md` §5 |
| 工程规范语料 | **身份规则**：什么标识、唯一范围、哪些记录可并存、哪种写入冲突 | `references/artifact-templates.md` §3 模板 |
| 工程规范语料 | **场景 + 反例验证模型**；流程型需求用时间线法（event storming lite） | `skills/sc-grill` Step 2.5 |
| 工程规范语料 | 安全基线、稳定性、性能、可观测性、契约兼容、数据迁移、测试有效性 → 按触发加载的检查清单 | 新增 `references/engineering-checks.md`；`sc-spec` 的 Stability/Threat 小节；`sc-review` 的 Security 轴与 Standards 扩展 |
| 工程规范语料 | **改错必须变红**（mutation check）、替身只用于系统边界、按影响选测试层、增量行与分支各 100%、flaky quarantine | `sc-tdd`、`references/gates.md`、`references/artifact-templates.md` DO |
| dev / work_* | **双向设计覆盖**：设计→代码（设计未落地）+ 代码→设计（无设计代码） | `agents/spec-reviewer.md` 的 design-coverage 表 |
| dev / work_* | **review 发现要有触发条件和可观察后果**，并标级别与归属 | `sc-review`、两个 reviewer agent |
| dev / work_* | **阶段裁剪必须写明**（已有 Skipped stages，补强为验收项） | `sc-spec`、`sc-tickets`（已覆盖） |
| dev / work_* | **模板即契约**：模板缺字段会让下游脚本失败（实际发生过：retro 模板缺 fingerprint） | `sc-retro` 模板修正；模板 TOC 与按需加载 |
| dev / work_* | **验收是独立产物**（通过/有条件通过/暂不通过 + 是否允许沉淀） | 设计层面已有 gate；`sc-review` 的人工决策步骤明确产出结论 |
| 业界实践 | **小 diff 才审得动**（~100 行合适，>400 行先拆） | `sc-review` Step 0 |
| 业界实践 | **发现要归属基线**：本次引入 / 本次触发 / 历史遗留 | 两个 reviewer agent |
| 业界实践 | **Bounded Context Canvas** 作为 L2+ 模板 | `references/artifact-templates.md` §2a |
| 业界实践 | **迁移计划 expand-contract 四阶段** | `references/artifact-templates.md` §4c |
| agent skill 工程 | **description 不能抄 eval 正例**，否则词法代理平凡通过 | `run-evals.mjs` 的最长公共子串检查（CJK ≥10 字 / 连续 ≥5 英文词报错） |
| agent skill 工程 | **router 与 sc-classify 是双入口**，需要碰撞对和双向负例 | `COLLISION_PAIRS` + 两个 case 文件 |
| agent skill 工程 | **压缩后重注入**（设计 §10.6b 说了但没实现） | `hooks/bootstrap.mjs`，只注册 `SessionStart` 的 `compact` matcher |
| agent skill 工程 | **不 vendor linter**，改为读项目自己的清单 | 新增 `scripts/detect-stack.mjs`（只读，不执行）；`init-policy --detect` |

### 15d.3 拒绝（附理由）

| 候选 | 拒绝理由 |
| --- | --- |
| 把 `~/.agents/references/engineering-standards/` 全文复制进包 | 600 行 × 每次加载 = 常驻成本爆炸；且它是本机全局规范，复制一份必然与上游漂移。正确做法是**索引 + 触发条件**，原文留在原处 |
| 把 `dev/` 的 BRD / PRD / 技术方案 / 编程规划 四个 skill 直接搬进来 | 那会把 Super Code 变成第二个产品管理平台（违反 §3.2 非目标）。Super Code 的入口是「已经有软件任务」，业务立项仍由 `work_brd`/`work_prd` 或项目自己的流程负责。需要时用 `sc-grill` 补业务约束即可 |
| 照搬 `work_dev_code` 的 JSON 400 拒绝协议 | 它是为自动化调用方设计的；Super Code 的调用方是人和 agent。把拒绝包装成 JSON 会增加噪声，不增加安全 |
| 照搬 `work_test_plan` 的「Git Diff 自动扫描」 | 有价值，但扫描范围（工作区 vs 暂存区 vs 分支）因项目而异，写死在 skill 里会误判。Super Code 的做法是让 review 明确 diff 基线（Step 0），由调用方给范围 |
| 引入 ESLint / Ruff / P3C / Semgrep 作为插件依赖 | 体积大、版本与项目耦合、会覆盖项目自己的配置；本机 `~/.agents/bin/` 已有 p3c / java-lint / ali-eslint。正确做法是 `detect-stack` 读项目命令，工具由项目自己选 |
| 把 description 压到 155–200 字符 | 双语 description 是中文路由命中的前提；压到 200 会丢中文触发词，训练集直接掉。改为「软目标 ≤600，硬上限 1024」，不设为 lint 硬门（会为了过门而删掉有效触发词）；`validate-skills --json` 仍输出每个 skill 的 descriptionChars 供人工权衡 |
| 全量五轴 review（正确性/可读性/性能/安全/测试）作为默认 | L1 用五轴过重。保持二轴默认 + Model drift（L2+）+ Security（命中风险面）按需启用；五轴的检查内容拆进 `engineering-checks.md`，不新增轴数 |
| 属性测试、变异测试作为强制门 | 价值高但成本高、语言生态差异大。写进 `engineering-checks.md` 作为「按影响采用」，并在 `sc-spec` 的 Testing decisions 里要求标注哪些不变量用 property-based；不设为硬门 |

### 15d.4 成本核算（token）

| 项 | 常驻/加载成本 | 说明 |
| --- | --- | --- |
| 10 个 description | 约 5.5K 字符 ≈ 1.5K token | 常驻。双语是路由准确率的代价；已在 README 与本节记录，不再盲目压缩 |
| 单个 SKILL.md（触发时） | 4.4–9.8KB，最大 227 行 | 均低于 500 行 / 20KB 压缩切点 |
| `references/engineering-checks.md` | 约 9KB，**按触发小节读** | 只在 sc-spec/sc-review 命中风险面时读对应小节 |
| `references/artifact-templates.md` | 约 30KB，新增了 TOC | 由具体小节引用，不再「读全文」 |
| `hooks/bootstrap.mjs` | 每次 session 一次，约 200 字符 | 只注册 compact matcher，startup 不注入 |

结论：新增能力主要是**按需加载的参考与脚本**，常驻成本只增加了一条 bootstrap 和少量 description 调整。

## 15e. 已移除：Cursor 宿主支持

本包在 v5 曾对照过 Cursor 插件并新增 `.cursor-plugin/plugin.json`，但根据项目决定，不再支持 Cursor 作为目标宿主。`.cursor-plugin/` 已删除，所有跨宿主策略收窄为 Claude Code + Codex 双宿主。

之前采纳的 thermos（sc-audit）、ralph-loop（sc-loop）、orchestrate（sc-orchestrate）三个能力保留，但不再依赖 Cursor SDK、云 Agent、Slack 或 Andon；spawn 始终交给宿主（Claude Code Task/Workflow、Codex 或人）。

## 15f. 可执行质量门（2026-12-07）

§8 的门禁原先大多是 prose：`checks.fast/full/docs`、增量覆盖率、flaky quarantine、架构规则都没有执行器。本轮补齐了零依赖脚本，详见 `references/quality-gates.md`：

| 层 | 脚本 | 证据 |
| --- | --- | --- |
| 门执行 | `quality-gates.mjs` | `super-code.quality.v1` 报告；fast/full/docs；TODO 记 skipped |
| 指标 ratchet | `quality-budget.mjs` | baseline + 有效例外（owner/到期日）；`--update` 显式改基线 |
| 增量覆盖率 | `coverage-gate.mjs` | lcov / Cobertura / JaCoCo + git diff changed lines |
| flaky | `flaky-quarantine.mjs` | 复跑 N 次；`.super-code/flaky.json`；过期失败 |
| 测试有效性 | `test-quality-check.mjs`、`mutation-gate.mjs` | skip/空断言/sleep/snapshot 启发式；Stryker/PIT 报告阈值 |
| 架构适应度 | `architecture-check.mjs` | TS/JS、Python、Java 的禁止依赖规则 |
| 文档漂移 | `docs-drift.mjs` | 断链、stale、缺 Status/Owner |
| review 证据 | `review-report.mjs`、`reviewer-calibration.mjs` | finding 三要素/去重；gold set recall/precision |
| 趋势与学习 | `quality-trend.mjs`、`learnings-aggregate.mjs` | JSONL 历史；跨项目 fingerprint 聚合 |
| monorepo | `affected-packages.mjs` | 变更文件 → 包 → 传递依赖方 |
| agent 文本消融 | `agent-text-audit.mjs` | inventory + 宿主盲测协议 + scorecard；scorecard 默认删除建议为 exit 1，但未 vendored 到 CI，`--advisory` 只诊断不阻断 |
| token 用量 | `usage-report.mjs` | 消费 `craft.usage-host.v1`；按模型/桶/指令文件汇总；可选预算 |
| 接入 | `install-quality-ci.mjs` | vendored `.super-code/ci/`、GitHub Actions、pre-commit/pre-push |

测试：`scripts/test-quality-tools.mjs` 66/66 pass。它只证明脚本按 fixtures 工作，**不证明真实项目质量**；CI 历史、reviewer gold set、architecture rules、quality budget 仍需每个项目自己配置并在真实仓库上验证。包自身用 `.github/workflows/self-check.yml` 跑 Tier 1/2、冻结留出、全部 fixture、quality-tools 与 behavioral dry-run；目标项目用 `install-quality-ci.mjs` 生成自己的 CI 与 git hooks。

## 15g. 证据阶梯与 agent 文本消融（2026-12-09）

本轮把六章理念串成一条「证据阶梯」，不新增一套流程：

| 章节 | 吸收项 | 落在哪里 |
| --- | --- | --- |
| 1 | 可选 Stretch goal：抬高目标 + 可测量标准 + 证据计划，non-committed | `sc-spec`、`artifact-templates.md` §9、设计 §6.2 |
| 2 | 开工复述门：先用自己的话复述目标与问题，确认后再动手 | `sc-grill` Step 1、`sc-spec` Step 2 |
| 3 | 探索可以宽，落地必须窄；探索在循环外，结论回写 spec | `sc-tdd` Step 1/3、`sc-spec` Implementation decisions |
| 4 | 经验性证明：命令 → 观察输出 → 推断；无观测不算发现 | `sc-review`、`sc-audit`、`sc-loop`、`sc-learn`、`sc-retro`、`sc-tdd` |
| 5 | 陌生领域先学行话：收集术语与来源，确认后写入 `CONTEXT.md` | `sc-grill` Step 1.5 |
| 6 | agent 文本 inventory + 宿主盲测协议 + scorecard | 新增 `scripts/agent-text-audit.mjs`；`sc-retro`、`sc-learn` 触发 |

拒绝/降级：

| 候选 | 处置与理由 |
| --- | --- |
| 把六章理念的提示词全文塞进每个 skill | 常驻成本高且重复；英文原文/改写集中在 `references/agent-prompts.md`（六个章节提示 + 一个独立 bug→属性测试提示），skill 只留短中文版和 gate |
| 把文本消融设为默认 CI 硬门 | 消融是宿主执行的实验，不是可自动判定的门；脚本不 vendored 进 `install-quality-ci.mjs`，scorecard 用 `--advisory` 只诊断不阻断 |
| 由脚本自动删除/改写文本 | 删除文本不可逆且需要人的语义判断；脚本只给 inventory、协议和 scorecard，晋升仍需人批准 |
| 把 Stretch goal 计入 acceptance criteria | 会让未承诺目标变成隐性交付；明确 non-committed，只有人提升后才并入 |
| 把「学行话」做成强制阶段 | 只在陌生领域条件触发，避免增加常规流程负担 |

证据：`validate-skills` 13/13、`test-quality-tools` 66/66、`run-evals` 86/86 = 100% rank-1（description 补回 Out of scope 触发词后恢复；本轮一度降至 98.8%，已修复）、`behavioral-dry-run` ok。fixture 只证明脚本按 fixtures 工作，不证明真实项目收益；文本消融的 keep/delete 仍需要宿主在真实任务上取得配对观测。

## 15h. Token 用量接入（2026-12-09）

- `craft-usage` 是唯一解析宿主日志、去重与估算注入成本的地方；super-code 不重复实现，只消费它的 `craft.usage-host.v1` 报告。
- 新增 `scripts/usage-report.mjs`：输出 `super-code.usage.v1`，按模型/桶/指令文件汇总；支持 `--metric` 单值输出与可选预算，默认只诊断。
- 接入点：`sc-retro` 的 tool economy 证据、`sc-loop` 的结束报告；两者都要求「装了 craft-usage 才报，没装写 unavailable」。
- 限制：super-code 是 skills/commands 包，不是 MCP server；skill 调用没有独立 plugin 归因。只能按时间窗口与指令文件路径统计，不能给出每个 skill 的精确 token。
- 与 §16 #5 的关系：token 项现在有只读输入；wall time、rework、escaped defects 仍未实现。

## 15i. 验证驱动的五条规则（2026-12-09）

来源：Lauren Tan（SpaceX）AI Engineer 演讲提炼的五条规则。按「条件触发 + 风险分级」吸收，不一刀切：

| 规则 | 吸收项 | 落在哪里 |
| --- | --- | --- |
| 一：做完了 = 被证明过 | acceptance criteria 必须标注 proof 类型（test/command/runtime evidence/manual QA） | `sc-spec` Step 3、`artifact-templates.md` §9 |
| 二：像真人那样用它做的东西 | 条件式 runtime verification：用户可见改动至少一次真实入口验证或 `N/A: <原因>` | `sc-review` 步骤 1.6 |
| 三：造它的不打分 | 已有：双轴独立上下文、sc-audit 双 reviewer、orchestrate verifier、sc-learn fresh agent | 无改动 |
| 四：分单向门/双向门 | spec 增加 One-way doors；不可逆动作（发送/删除/付款/发布）最低 L1 且要人工确认或硬拦截 | `sc-spec` Stability decisions、`sc-classify` 风险覆盖 |
| 五：每次纠错变成检查 | `disposition: fixed` 必须带 `recurrence_guard`（检查或 `N/A: <原因>`）；`review-report.mjs` 强制校验并统计 | `review-report.mjs`、`sc-review`/`sc-audit`、四个 reviewer agent |

拒绝/条件化：

- 不要求每个改动都截图/录屏：纯后端/库/文档用测试与命令即可。
- 不强制每次 review 换第二个模型：独立上下文已满足「建造者不打分」，跨模型是可选加强。
- 不把所有外部调用硬拦：只拦不可逆动作；可逆的双向门交给测试/CI。
- 不把每条纠错立刻变成永久硬门：仍走 `sc-learn` 的验证/晋升门。

**破坏性变更**：`review-report.mjs` 现在拒绝没有 `recurrence_guard` 的 `fixed` 发现；存量 findings JSON 需要补字段。

## 15j. 模型盘点与宿主适配边界（2026-12-09）

- **模型盘点（world model）**：在 spec 之前增加一张可评审的总表——模型/上下文、中文名、英文名/代码标识、包含概念、模型间关系、关键不变量、Owner。L0 跳过并写理由；L1 只列被改动模型；L2+ 全量写入 `CONTEXT-MAP.md` 的 `## 模型盘点` 小节（单上下文项目写 `docs/domain/aggregates.md` 顶部）。不新增产物文件。
- **命名审查**：一个概念一个名字；中文名/英文名/代码标识可互相对应；同义词或旧名标 deprecated alias；新名字先查重再起。命名与抽象质量由人确认，脚本只检查存在性与一致性。
- **用户 override**：用户明确要求「做模型盘点 / 世界模型 / 先把模型讲清楚」时，即使 L0/L1 也执行盘点；默认仍按 tier，不把盘点当硬门。
- **DSH Timeline**：`timeline_tree` / `timeline_tasks` / `timeline_pull` / `timeline_read` / `timeline_reply` 是宿主侧任务树/报告/讨论的投影；`plan.json` / `state.json` 仍是唯一事实源，`timeline_reply` 只回复讨论，不参与 handoff、verifier 或完成判定。super-code 当前支持 Claude Code/Codex，DSH 接入放在 host adapter 层，不写进核心 skill。

## 15k. 确定性规则转换（2026-12-09）

重复出现的提示词规则按 `type → lint → test → ci → hook → manual_gate` 顺序寻找执行点；`agent-text-audit.mjs --mode inventory` 输出 `deterministic_rule_candidates`（含 `file:line`、规则摘要、建议 `check_kind`），但只作候选：转换后必须做盲测消融，确认移除原提示词无行为回归才删文本。抽象质量、命名与关系判断仍归人。

## 15m. EGM 核心吸收（2026-12-09）

来源：Google `elephant-goldfish-model`（EGM）。只吸收核心理念，不复制七视角 brainstorm / 十评审流水线 / 宿主绑定。

| EGM 概念 | 吸收 | 落在哪里 |
| --- | --- | --- |
| Elephant 深上下文起草 | sc-grill / sc-model / sc-spec 已覆盖 | 无改动 |
| Goldfish fresh-context 评审 | 三段式：comprehension → gaps → readiness；只读 spec + 引用产物 | `references/spec-review-protocol.md`、`sc-spec` Step 4.5、`sc-review` 步骤 3.5 |
| 人拥有裁决权 | findings 由人解决，spec 写 `Spec approval: approved` 后才实现 | spec 模板、`sc-spec` Step 4.5 |
| 工件优先 | 三份报告写 `.scratch/<effort>/reviews/spec-review/` | `artifact-templates.md` §10 |
| 活文档漂移 | 已有 docs-drift / check-artifacts；设计级漂移由三段评审中的 read-only 核对覆盖 | 无新增脚本 |

拒绝/条件化：

- 不做 7-lens brainstorm swarm：`sc-grill` + 模型盘点已覆盖。
- 不做默认十评审：三段式即可；L2+ 或用户明确要求才启用。
- 不把 fresh-context 当成脚本可证明的事实；宿主纪律，做不到写 `unavailable`。
- spec review 阶段只写报告，不改生产代码；批准前不进入 `sc-tdd`。
- 不绑定 DSH / Antigravity 等宿主。

新增 `scripts/spec-review-check.mjs` 只校验报告形状、Decision、Spec approval；不评价评审质量。

## 16. Open questions

| # | 问题 | Owner | 建议默认值 |
| --- | --- | --- | --- |
| 1 | 首个目标宿主是 Claude Code、Codex 还是双宿主？ | to be filled by user **[DRAFT - input wanted]** | 双宿主共享 skills，Claude 先做 hooks |
| 2 | 术语文档沿用 `CONTEXT.md` 还是迁移到 `GLOSSARY.md`？ | 每个项目 owner | 按项目 policy 配置，默认检测 |
| 3 | 哪些路径先设为 protected？ | 项目 owner | schema、infra、workflow、权限、生产配置 |
| 4 | 是否接入真实 issue tracker？ | 项目 owner | 先本地 Markdown，后续适配 GitHub/GitLab |
| 5 | 如何度量流程是否真的更轻？ | to be filled by user **[DRAFT - input wanted]** | token、wall time、rework、escaped defects 四项 |
| 6 | 物理 ERD 生成器先支持哪种 schema 源？ | to be filled by user **[DRAFT - input wanted]** | 先支持 SQL DDL 与 Prisma，再扩展 |
| 7 | L2 的聚合目录确认由谁做？ | 项目 owner | 领域专家 + 架构 owner 双签 |

## Appendix A：Suggested command surface

```text
/super-code                 唯一入口：不带参数先问一类，带参数直接路由
/sc-classify                判定 tier
/sc-grill                   澄清与领域建模
/sc-model                   更新术语、聚合目录、逻辑 ER、状态机；生成物理 ERD
/sc-spec                    生成短 spec 与 seam 建议
/sc-tickets                 拆分 tracer tickets
/sc-tdd                     在确认 seam 上红绿循环
/sc-review                  双轴 review
/sc-audit                   分支深度审计（风险轴 + 健康轴）
/sc-loop                    有界自迭代循环
/sc-orchestrate             按 ticket graph 编排 worker/verifier
/sc-retro                   提取流程改进候选
/sc-learn                   写入学习记录或缺陷，按门槛晋升
/sc-implement-graph         实现式别名，等价于 /sc-orchestrate（协议见 references/orchestration-protocol.md）
```

## Appendix B：Minimal artifact set

按 tier 分层。`<effort>` 是本次工作的短名。

```text
# 始终（项目级，只建一次）
CONSTRAINTS.md                 # floor / 数字约束 / 例外
DOD.md                         # Definition of Done
CONTEXT.md                     # 术语与上下文画布
docs/adr/                      # 决策记录

# L1
.scratch/<effort>/
├── spec.md
├── issues/01-*.md
├── reviews/standards.md
├── reviews/spec.md
└── retro/learning-candidates.md
docs/data/logical-er.md        # 提交，人确认可选性
docs/data/physical-er.md       # 派生，CI 校验
docs/data/data-dictionary.md   # 提交，人确认语义
docs/domain/states/<entity>.md # 若有生命周期

# L2 追加
CONTEXT-MAP.md
docs/domain/aggregates.md
docs/domain/events.md
docs/architecture/c4-context.md
docs/architecture/c4-container.md

# L3 追加
.scratch/<effort>/wayfinder.md
```

## Appendix C：产物模板索引

具体模板见 [`artifact-templates.md`](../../references/artifact-templates.md)，包含：

- 术语表条目格式（`CONTEXT.md`）
- 聚合目录模板（不变量、命令、事件、事务边界）
- 逻辑 ER（提交）与物理 ERD（派生）模板，含 crow's foot 记法与可选性写法
- `stateDiagram-v2` 示例
- C4 context / container 模板
- ADR（Nygard 格式）
- Spec 与 ticket 模板
- Defect 与 learning record 模板

---

本文中的流程描述以 2026-12-06 检索到的 GitHub 仓库 README 与 SKILL.md 为一手来源；本文提出的 Skill 核心、Plugin 外壳、policy、文档产物三分法、learning loop 和 tier 分级是设计提案，尚需在真实项目中验证。
