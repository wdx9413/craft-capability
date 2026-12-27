# Craft 两仓建设：可迁移知识、可信交付和真实效果评测

## 0.46 追加设计 · 2026-12-27

本轮在 0.45 的基础上补齐三条日常流程。第 7 节保留上版实测记录。新一轮以此节及文末的新验收记录为准。

1. **固定目录与个人知识筛选**。`root` 固定 Git 工作树或笔记库，`folder` 固定专用子目录。可配置按类型、项目和年份分目录，并用标题、稳定 ID 或修订摘要命名。保持旧镜像兼容。普通 Markdown、Obsidian 元数据和 Personal Brain 笔记分别适配。允许筛选标签、项目、类别、可信状态和明确选择的条目。项目经验须经本人重写、核对来源、反例和复查方法才能成为个人笔记。公开仓库默认只向 `local/craft` 投放已选的个人草稿，公开另需逐篇确认，Git 写文件、审差异、提交和推送分开授权。
2. **按风险验证行为**。普通改动行和分支默认 90/85，高风险 95/90，关键风险 100/100，低风险 85/75。保留更严格的项目和 CI 约束。低风险、小分母改动在具备真实行为证据时可改为逐项核对；报告原始分母、未覆盖项和理由，关键路径及缺测不得豁免。默认最多补测两轮，支持 Token 预算，耗尽时保留失败和未知。识别无效断言、重复测试、过度 Mock、专为测试引入的生产分支。缺陷回归先证明旧实现失败，再核对新实现通过。高风险按需做有界变异验证。
3. **比较五种测试策略**。A 仅原 CI，B 双 100%，C 固定 90/85，D 风险分级，E 分级加有效断言、选择性变异和预算。相同任务、宿主、模型、初始代码和验收标准下，按独立任务比较成功成本、测试和补测 Token、隐藏验收、缺陷检出、低价值测试、生产代码膨胀、人工审查及后续回归。合成用例只验证机制。真实账号、外发、付费执行与公开发布须另有授权。

补充依据包括 [SonarQube 默认门禁及小改动规则](https://docs.sonarsource.com/sonarqube-server/quality-standards-administration/managing-quality-gates/introduction-to-quality-gates)、[指标定义](https://docs.sonarsource.com/sonarqube-server/user-guide/code-metrics/metrics-definition) 和 [Meta TestGen-LLM](https://arxiv.org/abs/2402.09171)。Sonar 的 80% 是综合覆盖率，不能直接换算为分别计算的行、分支门槛。这里的分级数值是可评测的产品选择。

2026-12-27 · 适用 `craft-capability` 与 `craft-eval`。本文件是本轮设计和验收记录。下文先定义目标；实际支持范围、命令和未验证项以末节为准。本地候选 0.44.1 的起点是 Capability `5527a95`、Eval `76c1651` 上已有未提交改动的工作区。`5527a95` 只在本地保留。复建正式版请按市场 `release.json` 的 `build_inputs` 选择源码提交。

## 1. 用户要完成什么

以“给订单系统增加退款补偿”为例：先定位当前仓库、支付契约和已授权的需求版本。历史事故可以提示排查幂等性，不证明这次事故的根因。文档或源码已经改变时，标出旧结论，必要时拒答。完成改动后，分别回答哪些文件检查过、哪些用例运行过、哪个行为被断言、谁独立验收过、还有哪些未知。下次遇到类似任务，先核对这条经验仍适用，再衡量是否真的减少返工。

保留六个独立插件，不新增常驻插件、向量服务或多 Agent 平台。连接外部知识、统一证据和策略效果分析是内部能力。当前两仓必须独立可用，不依赖 `craft` 内核或 Workbench；不修改 `craft-common`、`craft-marketplace` 或宿主配置。正式分发采用 **Git Marketplace + 自包含插件目录**。不生成、分发或要求 ZIP，不自动提交、推送、安装、发布或变更用户的知识库。

## 2. 设计依据与边界

- [LongMemEval](https://arxiv.org/abs/2410.10813) 区分提取、多会话推理、时间推理、更新和拒答。[Copilot Memory](https://docs.github.com/en/copilot/concepts/agents/copilot-memory) 关联来源并核对相关性。[LangGraph](https://docs.langchain.com/oss/python/langgraph/memory) 将会话检查点与长期存储分开。**结论**：记忆类型、作用域、来源、生命周期是四个独立维度。保留 [ADR-0002](adr/0002-cross-cli-memory-hub.md) 的热知识、冷档案和本机环境三个入口，不把团队文档变成全局偏好。
- [MINJA](https://arxiv.org/abs/2503.03704)、[AgentDojo](https://arxiv.org/abs/2406.13352) 提示持久化会放大不可信内容的影响。文档、仓库、历史会话和模型输出不是授权来源；隔离、撤销和实际任务效果分别评测。遵守 [ADR-0004](adr/0004-datasec-default-contact-pii-scope.md) 和 [ADR-0005](adr/0005-repository-configuration-trust.md)：日常 DataSec 只默认改写大陆手机号和邮箱，外发另行授权。
- [Anthropic 长任务实践](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)、[SWE-agent](https://arxiv.org/abs/2405.15793)、[Aider Repo Map](https://aider.chat/docs/repomap.html) 支持把有限上下文留给当前任务的证据。小修改走快速路径；复杂任务按依赖、所有权和验收拆分。宿主负责派发，Craft 不自行启动代理。
- [RTK 缺失错误细节的反馈](https://github.com/rtk-ai/rtk/issues/86) 是反例线索，不是统计结论。压缩要算后续展开和重跑成本。[OTel GenAI](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/) 的总输入应含缓存，不用一个宿主的原始字段解释所有宿主。
- [Google 覆盖率实践](https://testing.googleblog.com/2020/08/code-coverage-best-practices.html)、[ICSE 2014](https://www.cs.ubc.ca/~rtholmes/papers/icse_2014_inozemtseva.pdf)、[Google 变异测试](https://research.google/pubs/state-of-mutation-testing-at-google/)、[Meta 测试选择](https://engineering.fb.com/2018/11/21/production-engineering/predictive-test-selection/) 和 [社区讨论](https://news.ycombinator.com/item?id=36574221) 的共同启发：用覆盖率找缺口，关键行为必须有反例，周期抽样检查漏选。具体门槛是本产品建议，不是外部统一标准。
- [Agent Evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)、[τ-bench](https://arxiv.org/abs/2406.12045)、[SWE-bench 审计](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/)、[METR 对照研究](https://metr.org/blog/2025-07-10-early-2025-ai-experienced-os-dev-study/) 区分可运行、可复现和生产收益。公开样例、模型自述、合成 Hook 和独立留出实验不能互相替代。更多原始材料见[差距调研](research/capability-gap-analysis-2026-12-26.md)及[补充来源](research/capability-gap-analysis-2026-12-26-supplement-sources.md)。

## 3. 知识连接与可迁移资产

### 三种意图分别授权

| 意图 | 谁是原始依据 | 合并和失败语义 |
|---|---|---|
| 个人镜像 | 本地已审核条目 | 只发布选定范围的有效知识、长期偏好与经验。远端有改动则冲突，不自动覆盖人工编辑。 |
| 外部知识源 | 已授权的特定文档和修订 | 只读检索，附出处、版本、作用范围和遗漏说明；不能晋升为指令。已撤权或无法核验时停止自动使用。 |
| 多设备恢复 | 经核对的版本化快照和本地撤销记录 | 先预览新增、重复、冲突、删除标记。显式确认后再写；跨项目不自动绑定，旧设备不得复活已遗忘内容。 |

不要将 `CRAFT_DATA_DIR` 或 `CRAFT_CTX_GLOBAL_DIR` 整体放进同步目录。那里还有项目私有数据、信任库、任务回执、日志、锁和设备配置。现有 `craft-ctx backup` 只导出 local 层，`sync-hosts` 读取本机宿主，不等于全局同步。外部来源与个人私有数据保持分开。

优先只读或单向投影。配置在**用户私有目录**，不是目标仓库。来源和目标各有稳定 ID、类型、账户引用、方向、范围和允许的内容类别。全局只表示个人跨项目可用，不代表可公开。外部共享采用白名单和显式计划确认。原始聊天、日志、工具输出、令牌映射、本机环境、未确认候选、权限记录不得自动外发。

### 后端与操作

- [Obsidian](https://obsidian.md/help/data-storage)、同步文件夹、NAS 挂载：用户指定绝对目录。Markdown 可读，机器清单单列。不要让桌面 Sync 和 [Headless](https://obsidian.md/help/sync/headless) 同时管理同一副本。同步会传播删除，不是备份。
- **独立 Git 知识仓**使用已有 Git 工作树中的专用子目录。选定文档写入 Markdown，可用 Git diff 审阅。默认只写文件，0.46 起可显式启用分步提交与推送，详见第 8 节。个人库与团队库分开，删除当前文件不能清除 Git 历史。此仓和安装插件的 Git 市场是两个不同目标。
- [腾讯文档](https://docs.qq.com/open/document/app/oauth2/)：个人 Open API、企业和私有化分别验证。优先[读取指定 Doc 及版本](https://docs.qq.com/open/document/app/openapi/v3/doc/get/get.html)、[核对访问权](https://docs.qq.com/open/document/app/openapi/v2/file/files/access.html)，写入须有明确授权和版本前置条件。不能用频繁全量导出代替增量，不能假设[通知](https://docs.qq.com/open/document/app/openapi/v3/subscription/event.html)覆盖全部正文变动。已授权 MCP 适用于按需读，不自动赋予后台同步权限。
- [WebDAV](https://www.rfc-editor.org/rfc/rfc4918.html) 的属性查询和条件写入与自定义 `index.json` 网关分开。支持变更游标时参考 [RFC 6578](https://www.rfc-editor.org/rfc/rfc6578.html) 和 [Drive Changes](https://developers.google.com/workspace/drive/api/guides/manage-changes)。其他 API 如飞书、Notion、Confluence 通过明确的连接器或兼容网关接入，不把一个 URL 当作已完成厂商集成。

先检查来源、目标和访问权，再生成有内容和目标版本绑定的计划。应用时重新校验，冲突、403、限流、超时、读取异常、分页未完成都不视为空目录。网络只使用明确允许的 HTTPS 目标和外部凭据引用，不跟随凭据重定向。限制文档数量、大小、时长、路径和链接。发生部分失败时提供逐项结果，重试跳过已完成项目，禁止盲删。恢复先处理墓碑、再核验来源与依赖，保留冲突供用户裁决。外部服务不能保证的能力必须报告不支持。

## 4. 六插件建设和验收

| 模块 | 现状与问题 | 改造目标和反例 |
|---|---|---|
| Context | 作用范围、知识来源、可信状态容易混淆；展示不等于采用。历史搜索只做项目加权。 | 区分偏好、知识、历史事件、经验、流程；自动少量召回，历史与跨项目显式读取。来源变化、时间失效、冲突、撤销要可解释。按独立任务及修订衡量采用和验证，重复事件不重复计分。误导先暂停，再重验或收窄。 |
| Super Code | 无映射时多文件 `node --check` 只检查第一个；编译、声明、验收容易混为通过；干净工作树不能证明此前提交范围。 | 逐文件检查；区分 syntax/compile/tests/behavior/review/acceptance，不能把未知当通过。任务绑定基线、当前提交、工作树及修改范围，含重命名。恢复要能分辨已完成操作。验证命令与验收授权分开，声明结束循环不能证明交付通过。 |
| Codebase | 外部 SCIP 文档可与源码不符；LSP 只查询部分定义。 | 验证外部索引正文、来源修订、编码和当前快照；披露未查项、部分错误和可信度。按任务预算返回符号、上下游接口、字段、事件、表、测试与未知消费者。静态候选和运行时观测分开。 |
| Slim | 关键错误过多时返回完整文本，字符预算不是硬限。 | 保真、分层和显式硬预算策略。按错误聚类，保留首个证据、位置和退出码；精确报告遗漏、不可回读状态，不因预算开启原文缓存。追踪重读和重试。 |
| Usage | 相同逻辑请求在不同宿主原始字段含义不同；用量快照不代表真实耗时。 | 保留原始量，另给总输入、非缓存、缓存读写、总输出、推理和可见输出；未知不补零，预算与 OTel 口径一致。任务、阶段、代理、重试、真实持续时间及实际账单独立标识。 |
| DataSec | 能注册 Hook 不代表所有字段已生效，脱敏也可能改变查询语义。 | 仍仅默认手机号与邮箱。按宿主、事件和字段区分可改写、仅提示、未检查、实际改写和未观测，覆盖提示词、失败、附件、脚本和宿主持久副本。主动发布另设内容准入，不把日常 Hook 当作外发凭证。 |

跨插件证据沿用当前任务及修订、Git 基线、来源 ID、执行回执和结果，不新建中央数据库。能测量的状态分别记录：被检索、展示、采用、实际执行、目标断言、独立评审、验收、事后回归。建议不能变成授权；缺少插件、数据或真实执行证据时保留未知。高频使用不是正确性的证明。

### 增量测试策略

保留 `--line-threshold`、`--branch-threshold`、项目策略和 `ci.coverage` 下限。0.46 起工具未指定门槛时默认 90/85。执行前确定并绑定计划，不允许失败后自动调低。极高风险（授权、数据隔离、资金、删除、敏感外发）100/100；高风险（状态机、迁移、核心契约）95/90；常规 90/85；低风险辅助逻辑 85/75。混合改动不能用低风险代码稀释高风险缺口。纯文档等无可执行语义时不适用；小改动仍逐项检查行为。已执行的必需测试必须全过。用行为边界、负例、变异和独立验收补充覆盖率。

报告必须说明基线、可执行分母、缺失文件、陈旧报告、无分支与缺少采集能力的区别。没有完整证据不宣称通过。增量选测优先真实依赖和历史观测，其次文件引用及名称；显示选中依据、漏选风险和扩大范围的条件，保留全量及抽样反查路径。

## 5. Eval 证明什么

`craft-eval` 拥有执行、评测、对照和证据，不拥有发布决定。区分观察到改善、统计支持、独立核验和发布批准。执行器需按声明的指标、方向和最小样本计算；不支持的指标不得用二元通过率冒充。按独立任务或来源聚类，重复试验衡量稳定性，不能当作新题扩大显著性。保留缺测、波动与失败成本，分别报告首次通过、至少一次成功、每次都成功、独立完成率、人工干预、净 Token、耗时、回归、反例和每成功任务消耗。普通文件摘要只能证明内容一致。

1. L0 单元、边界、属性和变异校验；L1 自包含插件、三宿主同一场景下的实际重写、返回结构、顺序和权限一致性；L2 隔离工程任务、受保护隐藏断言、越界修改和来源污染；L3 固定账号授权、宿主版本、模型、任务、预算和执行条件的真实对照；L4 真实交付后的返工、回归、时间与人力。不可用的宿主观察不得伪装成未触发或成功。
2. 记忆评测保持语料、项目过滤和查询一致，分别切换检索、来源验证、撤销、跨端、自动注入；测正确召回、误召、跨项目泄露、应该拒答、过期和误导。真实闭环需要独立任务的采用、验证、反例及后续复验，不以命中次数替代收益。
3. 工程评测按原生、逐个启用、全量及逐个移除插件进行配对，控制顺序、缓存和工作区，失败尝试计入成本，质量下降不得声称节省。策略仅给建议，评估反例和样本不足后再决定是否启用。
4. 120 道独立留出任务的目标配额：业务 20、缺陷 20、重构 15、跨仓 15、数据与并发 10、长任务 10、记忆 10、安全 10、大仓和日志 10。每题需独立来源、冻结基线、目标、允许范围、受保护的验收与反例、可行参考解、预算、版本和来源审核。公开开发集不能冒充盲测。目标为复杂任务独立完成与首次验收各 ≥90%，同质量 Token 和耗时各降 30%，重复错误与不必要确认各降 80%，重复读取降 60%。无独立数据时不判定达标。

## 6. 实施、发布与回退

先修会产生错误结论的验证、计量和权限边界，再接入知识源与独立证据，最后用真实入口复测。将构建、候选树、来源快照、三端清单以及安装后可观测行为分开检查。Git 市场需核对未跟踪资源、干净提交和三端引用，不能靠本地目录或 ZIP 掩盖缺失文件。回退插件不恢复已遗忘的知识；保留原始私有库，先停写、核对差异和恢复清单，再决定是否切换。单仓出现失败不覆盖已有外部文档。

## 7. 0.45.0 实现与验证记录（历史基线）

插件本地候选为 **0.45.0**，Eval 保留包版本 **0.28.0**。日常入口仍是六个独立插件。个人知识可落到独立 Git 工作树或 Obsidian 目录，团队资料可单独只读接入。当前未更改已安装插件、市场仓、内核或 Workbench，也没有发布版本。

### 配置个人资料和项目文档

在 `$CRAFT_DATA_DIR/config/context-sources.json` 配置，默认根目录是 `~/.craft_data`。配置须在项目之外，POSIX 系统使用当前用户的文件并限制为 `0600`，Windows 使用个人账户私有目录。下面各项可以独立选用。目录和文档 ID 是示例值，凭据只引用环境变量名。普通 Hook 不会自动访问这些来源。

```json
{
  "sources": [
    {
      "id": "personal", "provider": "git", "mode": "mirror", "scope": "global",
      "root": "D:/knowledge/personal", "folder": "Craft",
      "include": ["knowledge", "memory", "experience", "notes"]
    },
    {
      "id": "vault", "provider": "local_dir", "mode": "read_only", "scope": "global",
      "root": "D:/Obsidian/Personal", "folder": "Reference", "files": ["engineering.md"]
    },
    {
      "id": "handbook", "provider": "git", "mode": "publish", "scope": "local",
      "projectRoot": "D:/work/orders", "root": "D:/knowledge/team", "folder": "Orders"
    },
    {
      "id": "dav", "provider": "webdav", "mode": "mirror", "scope": "local",
      "projectRoot": "D:/work/orders", "projectKey": "orders",
      "endpoint": "https://dav.example.invalid/Orders/Craft/", "tokenEnv": "CRAFT_DOC_DAV",
      "include": ["experience"]
    },
    {
      "id": "spec", "provider": "tencent_docs", "mode": "read_only", "scope": "local",
      "projectRoot": "D:/work/orders", "files": ["ExampleDocId"],
      "tokenEnv": "CRAFT_DOC_QQ_TOKEN", "clientIdEnv": "CRAFT_DOC_QQ_CLIENT", "openIdEnv": "CRAFT_DOC_QQ_OPEN"
    }
  ]
}
```

- Git 和 Obsidian 都用已有的绝对根目录及专用相对子目录。Git 要求仓库根，Obsidian 用 `local_dir`。把 `personal` 换成 `local_dir` 并指定 Vault 根即可向 Vault 发布个人镜像。不同用途使用不同目录。项目镜像在两台设备上配置同一 `projectKey`，各自绑定当地 `projectRoot`。省略 `projectKey` 时依赖本地项目身份。
- `webdav` 与 `http_object` 支持已知目录或对象路径下的 HTTPS Bearer 访问。新文件带 `If-None-Match: *`，替换清单和删除旧正文要求强 ETag 及 `If-Match`，写后读回。只读远端需 `files` 白名单。不遍历通用 WebDAV 集合，未实现 RFC 6578 变更订阅、实时双向合并或任意厂商直连。
- 腾讯文档只读指定的个人版 Doc，先查访问权，再取版本和正文文本。官方批量更新的 `version` 允许一定版本差，无法保证拒绝所有并发更新，因此没有开放原文覆盖。表格、企业版和私有化协议未接入。真实网络、账号授权、云同步和挂载盘能力仍需目标环境验证。
- 单个文件上限 1 MiB，单次最多 500 篇，读取预算 16 MiB，镜像正文合计上限 8,000,000 字节。路径、硬链接、符号链接和内容须通过检查。文件系统需要支持同目录的安全创建和替换。不支持时停止并返回失败。远端单请求 8 秒，单次操作 45 秒，凭据不随重定向转发。

在项目根目录调用 `craft-ctx`。如果没有配置命令别名，使用 `node <插件目录>/bin/craft-ctx.mjs`。以下命令仅预览、诊断或检索。

```bash
craft-ctx sources list
craft-ctx sources doctor
craft-ctx search 退款 --source vault --limit 3 --json
craft-ctx search 幂等 --source spec --json
craft-ctx sync plan --target personal
craft-ctx sync status --target personal
craft-ctx sync conflicts --target personal
craft-ctx sync plan --target dav --initialize
craft-ctx publish plan --file docs/refund.md --target handbook
craft-ctx restore plan --source personal
```

`doctor` 校验本机配置和目录，`configured_not_probed` 仅表示已配置。检索返回来源、版本、摘要和有界摘录，外部正文放入不可信数据区。镜像仅从指定层、指定类型中选取已核验且仍适用的长期条目，排除设备、任务、隐藏、过期、未生效、尚未审核和敏感内容。`withheld` 只统计进入投放阶段后被拒的条目。项目单篇发布仅接受仓内相对 Markdown 路径，生成带内容摘要的新文件，不替换手写文档。

**写入前须确认具体目标和计划。** 核对 `planId`、`files`、`conflictIds`、`removalFiles` 和恢复的 `impact`。下面每个变量分别代表刚审阅的对应计划摘要，不能互用。新远端缺失清单时需明确 `--initialize`，预览与执行保持相同选项。

```bash
craft-ctx sync apply --target personal --plan "$SYNC_PLAN" --confirm-share
craft-ctx publish apply --file docs/refund.md --target handbook --plan "$PUBLISH_PLAN" --confirm-share
craft-ctx restore apply --source personal --plan "$RESTORE_PLAN" --confirm-import
```

镜像用 `craft-index.json` 记录范围、版本、正文摘要和遗忘标记。正文按内容寻址，最后发布清单。403、429、503、部分响应、人工改动或版本变化都不能作为新建授权。`incomplete` 保留已验证的上传记录，先重新预览再重试。撤回后默认保留旧正文，明确清理时在 `sync plan` 和 `sync apply` 都加 `--prune`，仅清理回执中登记且摘要仍匹配的旧文件。同步盘和 Git 历史仍可能有副本。

恢复只生成 `draft`，不继承原设备的权限和验证。存在遗忘标记时核对会被隐藏的本机条目、修订和宿主副本，再额外加 `--confirm-forget`。影响范围改变会使原计划失效。撤销传播到宿主索引，不能用旧快照重新激活已遗忘内容。远端冲突须单独处理，不自动合并或强制覆盖。

### 六个插件的日常入口

| 插件 | 可执行入口 | 如何解释结果 |
|---|---|---|
| Context | `craft-ctx quality --id ID --revision 1`、`search QUERY --history`、`upsert … --valid-from 2027-01-01` | 默认历史限当前项目，跨项目需 `--all-projects`。按修订和任务去重，展示、采用、手工命中、已验证通过、失败、反例、撤销和未知分别计量。`truncatedLog` 提示历史不全。 |
| Super Code | `craft-classify --gate plan --coverage-risk high --json`、`craft-verify --mode test --sample 2 --anti-gaming --json` | 披露依赖、历史、引用、名称及抽样依据。回退的语法检查逐文件执行。未映射或没有通过证据时标记 `unverified`。工作树、开始提交、分支、提交历史、改名两端和交接摘要可核对，非 Git 工作仅记声明。 |
| Codebase | `craft-cb business-impact --base HEAD --max 50 --json`、`impact charge --lsp --json`、`scip-import index.json --generation-snapshot ID --json` | 业务影响含字段、契约、上下游、表、事件和候选测试。外部索引核验正文、修订、生成快照和位置编码。未观测的动态调用和未查询的位置单列。 |
| Slim | `craft-slim --strategy layered --max-chars 1200 --json`、`--expand PATH --cluster 1`、`--retry` | 默认 `fidelity` 优先保留关键证据。`layered` 按错误归组，`hard` 限制正文预算。展开需有合规保存的原文。敏感输出不留原文，报告遗漏和重读成本。 |
| Usage | `craft-usage task TASK_ID --json`、`craft-usage otel --input records.json` | 保留原始计数，归一化输入已含缓存读写，总输出按宿主协议处理推理。净量为总输入减缓存读再加总输出。`partial` 只给已观察下界，未知成本不补零。仅有快照时使用 INTERNAL span。 |
| DataSec | `node <插件目录>/bin/hook.mjs diagnose codex PreToolUse` | 日常默认仍只改写中国大陆手机号和邮箱。按事件和字段区分可改写、只能提示和未检查。诊断采用合成样本，不授予外发权，不能证明已安装宿主实际执行过。 |

一次经验反馈从 `craft-ctx use --id ID --task TASK --action ACTION --json` 获取 `useId`，同一任务的真实测试用 `craft-verify --task-id TASK --ctx-use-id USE_ID --mode test --anti-gaming --cmd "node --test retry.test.js"` 绑定。仅在授权运行该测试时执行。再用 `craft-ctx feedback --from-verify --task TASK` 与 `quality` 核对。手工反馈不能自证成功，`assertions` 说明检测到断言执行。独立验收仍须另有证据。发现误导用 `feedback --use-id USE_ID --outcome misleading --counter-example TEXT` 暂停，错误反馈可用 `revoke --id ID --event EVENT_ID` 撤销。新修订不沿用旧修订的得分。

项目可显式配置 `.super-code/policy.json`。以下仅为可选策略示例，未写入用户配置。`coverage.paths` 取匹配的更严格档位，`ci.coverage` 分别规定行和分支下限。首次规划即绑定门槛，降低已批准门槛需要重新确认。

```json
{
  "coverage": { "risk": "normal", "paths": { "src/auth/**": "critical", "src/orders/**": "high" } },
  "ci": { "coverage": { "lineThreshold": 90, "branchThreshold": 85 } }
}
```

### 从协议验证到真实交付

在 `craft-capability` 运行 `pnpm run build:plugins --export-antigravity` 和 `pnpm run test:plugins`。设置 `CRAFT_PLUGIN_BUILD` 为生成的 `dist/plugins` 绝对路径，在 `craft-eval` 运行下面的命令。普通回放无需市场目录。单独设置 `CRAFT_PLUGIN_GIT` 为待核验市场 Git 工作树根时，额外比对该仓 `HEAD` 的两份目录、三端清单和插件文件内容。未跟踪的必需资源无法通过。另设 `CRAFT_MARKETPLACE` 才执行既有市场来源和版本比对。

```bash
node scripts/ci/plugin-matrix.mjs
node src/delivery-study.ts plan
node src/delivery-study.ts validate manifest.json
node src/delivery-study.ts schedule manifest.json
node src/delivery-study.ts observe manifest.json runs.jsonl
node src/delivery-study.ts protocol captures.jsonl
```

`plan` 列出完整字段和目标。`pilot` 用于试验设计，`holdout` 要求九层配额、120 道独立任务及开发集排除清单。冻结宿主版本、授权、模型、插件、环境、预算、来源、基线、目标、范围、受保护断言、反例和参考解。每个宿主按调度顺序记录原生、全量、单插件和逐个移除，共 14 组，每题 2 至 10 轮。正式留出实验按最低 2 轮计算需要 10,080 次运行，本轮没有发起这些会话。

`observe` 接收外部采集的原生观测，逐条核对 `controls`、实际加载与调用的插件、独立会话、缓存、工作区和执行摘要。每次尝试都保留失败成本，功能评审和安全评审必须有不同的回执。泄露或约束失败不能靠后续重试抵消。成功后继续记录返工、回归和人力。缺少执行分支会拒绝数据，宿主不可用可显式登记。缺安全、验收或跟踪时不报节省，只有确认实际使用了对应插件才给消融建议。输出 `byCategory`、`byTask`、`reduction`、`targetGap`、`advice`。自报观测保留 `independentlyVerified=false` 和 `targetMet=null`，不自动改策略。

通用 `compare` 按主指标类型、方向和最低独立样本数判定。`outcomes` 保留全部尝试和成本，`paired_outcomes` 使用剔除重复来源和不稳定项后的可比较任务。独立完成退化时保留原始差异，不给同质量节省。`diagnostic_skill_gain` 只作诊断。受控调用方可向 `compareRuns` 传入外部固定的 Ed25519 公钥和签名，核验双方计划与全部结果绑定的摘要。普通目录比较、运行者自附文件和模型自述都不能独立背书，发布仍需单独决定。

### 实际验证与缺口

以下是 Windows、Node 26.15.0 的本机结果。所有合成文档、工作树、Git 作者、宿主记忆和测试回执都使用隔离目录。覆盖率按本轮开始时含既有未提交改动的文件快照计算，起点见首段。不能把这些数字外推到两个仓全部历史代码。

| 检查 | 实际结果 |
|---|---|
| `pnpm run typecheck:local`、`pnpm run build:plugins --export-antigravity`、`pnpm run test:plugins` | 四包类型检查通过，生成六个插件。打包验证 2/2。打包 CLI 向临时 Git 工作树投放 Markdown，预览无文件变化，应用后逐字节一致，二次预览为 `unchanged`，暂存文件 0。 |
| `node --test` 分组回归 | Context 与记忆对照 137/137，Codebase、Usage、Slim、DataSec、共享模块及记忆对照 386/386。Super Code 受影响入口 122/122，补测分组 50/50、20/20、19/19，编排脚本内 85/85。组间有重复，不合计。 |
| `node scripts/eval-context-memory.mjs` | 11 组各 19 道合成题。完整可撤销策略、同约束 BM25、自动注入均 19/19，纯追加 11/19，关闭撤销 16/19，分别关闭更新、跨端均 17/19，分别关闭来源、到期、反馈均 18/19。各组跨项目泄露 0。不能据此宣称检索算法或真实工作效率更优。 |
| `node scripts/ci/plugin-matrix.mjs` | Claude Code、Codex、Antigravity 各 18 组，共 54 组协议回放。含 DataSec 的 27 组均改写，误阻断 0。独立的临时 Git 市场夹具以相同构建摘要核对 2 份目录、6 包、157 个文件。漏提交、来源非本地、链接、额外资源和内容不一致均有拒绝用例。 |
| `claude plugin validate`、`agy plugin validate` 和 `agy plugin validate --strict` | Claude 通用目录 6/6，Antigravity 通用目录 6/6、专用目录严格检查 6/6，均识别 4 个评审代理。当前 `codex plugin --help` 无独立清单校验入口。未安装或登录宿主。 |
| `craft-eval` 的 `npm test` | 主套件 363 项，338 通过、0 失败、25 跳过。23 项要求 POSIX 进程检查，另 2 项为信号退出和监护进程启动失败。构建套件 1/1、Context 审计 13/13、网络研究模块 30/30。交付、计量、协议、Git 目录和配对专项 37/37。 |
| `node src/delivery-study.ts plan/validate/schedule/observe/protocol` | 用合成 120 题清单生成 10,080 个执行位置。将三端登记为不可用时，`complete=false`，收益、达标和一致性均未知。真实留出任务执行 **0**。未使用真实令牌、第三方账户或付费推理。 |

**增量覆盖率**采用全局默认行 100%、分支 100%，没有调低门槛。按 `git diff --no-index --ignore-cr-at-eol -U0` 对照任务起点同名文件，新文件取全部新增行。使用 `node --test --experimental-test-coverage` 导出 LCOV，Eval 用 `tsc --sourceMap --inlineSources` 及 `node --enable-source-maps` 映射回源。每个文件使用所属通过套件的完整分支表，避免在不同进程间累加动态分支编号。排除测试与夹具、Markdown、配置、生成清单和构建副本，保留评测与构建脚本。仅 TypeScript 类型声明及未上报的空白和纯注释可不计入可执行分母，缺少实际语句或分支数据时报告未验证。

| 仓库 | 已计量生产文件 | 行 | 分支 | 缺失报告 |
|---|---:|---:|---:|---:|
| craft-capability | 44/44 | 2,510/2,510 | 2,024/2,024 | 0 |
| craft-eval | 11/11 | 792/792 | 629/629 | 0 |

本机可核对 `dist/verification/candidate-0.45.0.json` 和 `dist/verification/coverage-0.45.0/` 下的 9 份 LCOV 文件。报告记录每个源文件的起点和终点摘要、所用套件及两项分母。Eval 的 `src/index.ts` 只增加了类型导出，两项均为 `0/0`，记为不适用。这些文件是本地验证产物，不随 Git 插件发布。

首次并行验证出现 Git 作者配置覆盖和两项身份核验失败。隔离作者配置并串行重测 Context 后通过。`node --check` 直接读两个 TypeScript 模块时按 JavaScript 解析失败，改用 `stripTypeScriptTypes` 后按模块检查，80 个改动代码文件全部通过，两个模块另经 TypeScript 5.9.3 严格检查和实际导入。两仓 `git diff --check` 通过。未安装独立 lint 工具，本轮未补装依赖。

只读审查发现的撤销影响范围、宿主副本重放、中断上传清理、重复来源成功分母和人工干预退化五项均已修复，有针对性回归和静态复核。仍缺实际腾讯账号及 WebDAV 服务验证、真实宿主运行、独立留出题与交付后跟踪、可信外部评审和真实账单。当前阶段不能推断生产节省比例、真实验收率或远端发布状态。

## 8. 0.46.0 使用和验收

### 固定 Git 文件夹与个人笔记

`root` 是已有仓库的本地工作树绝对路径，`folder` 是仓内相对路径。允许多层目录。下例中的仓库位置换成当前设备的实际路径。配置只放在个人的 `~/.craft_data/config/context-sources.json`，不会自动迁移原有资料。

```json
{
  "sources": [{
    "id": "personal-brain", "provider": "git", "mode": "curate", "scope": "global",
    "root": "D:/knowledge/personal-brain", "folder": "local/craft", "publicFolder": "notes/craft",
    "format": "personal_brain", "directoryTemplate": "{member}/{year}",
    "include": ["knowledge", "memory", "experience", "notes"], "gitMode": "diff"
  }]
}
```

选择公开仓的 `curate` 模式时，只有用户整理的个人判断可以写入。`curate list` 仅列可选条目的 ID、类型、修订和验证通过数。`scope: local` 需要私有配置绑定 `projectRoot`。可以用 `tags`（命中任一）、`ids`、`include`、`requireUserConfirmation` 和 `minVerifiedTasks` 进一步过滤镜像与候选。指定验证任务下限时，计数按独立任务及当前修订去重，失败记录或截断日志不能满足条件。所有筛选都只能收窄已审核、未撤销且有效的条目范围。

本人在 `$CRAFT_DATA_DIR/curation/reading.json` 整理一篇笔记，文件名限英文、数字、短横线和下划线。没有设置 `CRAFT_DATA_DIR` 时使用 `~/.craft_data`。不把日志、项目原文、私有地址、凭据和他人信息放入个人仓。下例是独立撰写的个人草稿。如需关联某条经验，另填 `entryId`、`revision`，应用时会复核该修订依然有效，不复制原文。配置了筛选条件时必须关联符合条件的条目。

```json
{
  "key": "reading-review", "title": "阅读后的复查办法", "member": "experience",
  "tags": ["阅读"], "created": "2026-12-27", "due": "2027-01-27",
  "judgment": "合上书后先写下记住的结论，再回看原文。",
  "source": "个人阅读练习", "counterexample": "术语密集的段落仍需逐项对照定义。",
  "review": "一个月后复述同一章，检查能否说清适用条件。"
}
```

```bash
craft-ctx sources doctor
craft-ctx curate list --target personal-brain
craft-ctx curate plan --target personal-brain --file reading.json
craft-ctx curate apply --target personal-brain --file reading.json --plan "$DRAFT_PLAN" --confirm-personal
```

落点为 `local/craft/experience/2026/reading-review.md`。草稿目录必须被 Git 忽略，默认只预览。笔记仓的 `notes.py search`、`library`、`audit`、`review`、`digest` 仍分别以 `local/` 或 `notes/` 为根，额外扫描各自的 `craft/` 子树，检测重名、路径链接和到期项。复查修改原路径，禁止跨目录同名覆盖。

公开前先在笔记仓用 `python -X utf8 -I notes.py library 关键词` 查重。本人确认来源和公开范围后，回到原项目运行 `curate plan` 并增加 `--public`。仅当本机草稿与已审核内容完全一致时，才可用新摘要、`--public --confirm-personal --confirm-public` 执行 `curate apply`。正式文件落入 `notes/craft/`，仍须根据笔记仓约定更新首页与专题索引、检查引用和运行单测。此操作不会提交或推送。已存在的不同内容报告冲突，需人工审阅。

**命名与格式**。`directoryTemplate` 可按 `{member}`、`{year}` 和 `{project}` 分层，项目名使用显式 `projectKey`，不会直接写出设备路径。`fileTemplate` 支持 `{title}`、`{member}`、`{id}`、`{hash}` 和 `.md` 后缀。普通 `publish` 可用 `{title}.md` 固定文件名，内容变化时保留人工冲突。`mirror` 要求自定义文件名以 `-{hash}.md` 结尾，确保新文件写入并验证后才替换清单。Personal Brain 按 `key.md` 命名，首行是其原生元数据。Obsidian 使用 `provider: local_dir` 和 `format: obsidian`，生成标题和标签 Frontmatter。普通 Markdown 仍为默认格式。

**Git 权限**。`gitMode` 默认 `files`，另有 `diff`、`commit`、`push` 三档。每档只开放对应命令能力，不自动触发。有 `commit` 或 `push` 权限时还必须配置 `branch`，允许推送时再指定 `remote`。`documents-git diff --target ID` 按私有回执列出拟处理文件、摘要、写入或删除动作以及无关文件数量。个人仓仅对已确认的正式文件使用，须加 `--public`。提交使用 `documents-git commit --target ID --plan "$COMMIT_PLAN" --confirm-commit`。只提交已审核且内容未变的路径，遇到已有暂存项拒绝。再次 `diff` 后才能用 `documents-git push --target ID --plan "$PUSH_PLAN" --confirm-push`。只放行上次已验证提交且它是远端跟踪提交的直接子提交，服务端还须原子核对预期父提交。远端回退、分支删除、目标变更和非快进均拒绝。未接管拉取、冲突合并或分支初始化。提交异常时先核对工作树和暂存区，不能盲目重试。

### 远端文档

- 腾讯个人 Doc 保留指定 ID 只读检索。新增 `provider: tencent_docs`、`mode: publish`、`scope: local`，配置 `projectRoot`、`folderId` 和三个凭据引用。`publish plan` 不联网，`apply` 须有对应计划和 `--confirm-share`。仅[创建新 Doc](https://docs.qq.com/open/document/app/openapi/v2/file/files/create.html)，核对本人所有、可读可写及空白段落，按[正文插入协议](https://docs.qq.com/open/document/app/openapi/v3/doc/batchupdate/update.html)写入 Markdown 纯文本并读回。未开放已有文档替换。腾讯版本容差无法提供严格并发保护，应使用个人专用文件夹。创建响应丢失时先核查远端，不自动重建。插入响应丢失时同一请求只读回核验，不重复插入。
- WebDAV `read_only` 默认使用 `files` 白名单。也可省略 `files` 并显式选择 `discovery: propfind` 或 `discovery: sync-collection`。前者只发现直属 Markdown，后者用 RFC 6578 REPORT 游标维护同一集合的文件清单，仍对正文逐次读权限核验。未授权、跨域路径、异常或未完成的多状态响应都会停止。适用 UTF-8 的 DAV 子集，游标保存在私有目录，未开放自动双向合并、后台订阅或覆盖冲突文档。

### 测试策略与成本

没有显式门槛时，常规改动为 90/85。路径规则和风险信号只提级，例如鉴权、支付、租户隔离、删除、外发路径按 100/100 核验。按路径名称识别仍可能漏掉语义风险，规划时应显式指定风险或配置关键路径。项目和 CI 已指定的数值下限继续生效。普通工作区及暂存区校验须绑定真实 HEAD 基线，比较历史提交用 `--scope commit --base REF`。跨基线不能复用行为证据。

```json
{
  "coverage": { "paths": { "src/auth/**": "critical", "src/orders/**": "high", "src/display/**": "low" } },
  "testStrategy": {
    "maxRepairRounds": 2, "maxRepairTokens": null,
    "smallChangeLines": 20, "smallChangeBranches": 5,
    "requireBehaviorAssertions": true, "mutationTesting": "high-risk",
    "detectRedundantTests": true, "protectProductionCode": true
  }
}
```

只有整组低风险改动同时少于 20 行、5 个分支，且有当前计划、同一差异上的真实测试和关联断言、各适用维度均有命中并满足显式下限时，才可走小改动例外。`smallChange.items` 给出逐项理由，`thresholdMet` 保留百分比原判。原生 Node LCOV 通常不计入测试模块，已执行且关联生产改动的脚本在 `executedTests` 单列，撤销或替换证据后重新核验。缺测、过期或错误基线不会变成豁免。

```bash
craft-classify --gate plan --coverage-risk high --files limit.mjs,test-limit.mjs --task-id limit --json
craft-verify --mode test --cmd "node --test test-limit.mjs" --regression limit.mjs --base HEAD --task-id limit --json
craft-verify --mode test --cmd "node --test test-limit.mjs" --mutate limit.mjs --max-mutants 2 --task-id limit --json
craft-verify --mode test --cmd "node --test test-limit.mjs" --coverage coverage.info --task-id limit --json
craft-delivery budget --task-id limit --json
```

内置隔离验证仅执行明确指定的单个 Node 测试和单个 JavaScript 源文件，不复制任意依赖树。回归要求同一测试在旧源码上因目标断言失败，在新源码上通过。变异默认最多 2 个，可设 1 至 5 个，环境错误、超时和编译错误不计为检出。其他语言可传 `--mutation-report` 接入 Stryker JSON 或 PIT XML。`mutationTesting` 可取 `high-risk`、`always`、`off`，高风险默认提示选择目标，不自动批准命令。`test-quality-check.mjs --files … --strict --json` 检查恒真、重复、过度 Mock 和生产测试分支，静态检查有误判可能。`checks.behavior` 区分通过、未验证和明确失败，命令退出 0 不保证行为验证通过。

补测预算对已批准的新计划生效。首轮失败后默认允许两轮自动补测，读取状态不消耗轮次。`maxRepairTokens` 为可选的补测净 Token 上限，设置时由宿主提供本计划累计的 `SC_REPAIR_TOKENS_USED`。未提供可靠计量时暂停，不把未知算成零。`SC_TOKEN_LIMIT` 和 `SC_TOKEN_USED` 继续控制全任务预算。`advance`、`run`、`drive` 超限返回 `pause` 和退出码 3，报告缺口、未覆盖数量及有数据时的下一轮估计，Stop 保留交接状态。人工核验和补证不受自动补测限额代替，验收失败不能自动转绿。

### 五组效果实验

在 `craft-eval` 执行下面命令。`plan` 提供参数、清单和单条合成观测示例，`self-test` 不联网、不调用模型。

```bash
node src/coverage-study.ts plan
node src/coverage-study.ts self-test
node src/coverage-study.ts validate manifest.json
node src/coverage-study.ts schedule manifest.json
node src/coverage-study.ts observe manifest.json runs.jsonl
```

每五道独立任务轮换 A 至 E 的运行顺序。每次观测须有相同初始代码、独立工作区、会话、缓存、执行与验收摘要。总预算按输入加输出，净量再扣缓存读。测试生成、补测属于总量子集，避免重复计费。失败消耗计入每个成功交付任务的分子。缺少行分母不计成功，无分支须显式声明不适用。质量退化、缺少跟踪、样本不足、顺序失衡或合成记录不能给出真实策略节省结论。

### 0.46.0 本地候选实测

验证环境为 Windows、Node 26.15.0 和 Python 3.13.17。使用在上版工作区上另取的本轮起点快照，Capability `5527a95`、Eval `76c1651`、Personal Brain `e0905d2`。这组数据记录的是发布前的本地验证。验证当时三个仓均未提交或发布，全局 Agent 规则尚未调整。宿主若另外传入更严格的数值，工具继续执行该下限。

| 范围 | 实际入口和结果 |
|---|---|
| 类型、构建、独立交付 | `pnpm run typecheck:local` 四包通过，`pnpm run build:plugins --export-antigravity` 生成六包，`pnpm run test:plugins` 2/2。`checkPluginTree` 比对本机合成 Git 提交的两个目录清单和 159 个文件，字节摘要与三端回放相同。 |
| 个人笔记与知识连接 | `python -B -X utf8 -m unittest` 12/12。Context 相关测试 50/50，修正跨年移动和远端分支变化后，连接器专项复测 27/27。用打包 CLI 及笔记仓原生 `search` 和 `library` 在临时目录验证，草稿只在本机出现，单独确认后正式检索才可见。真实配置 `sources doctor` 返回 `ready`，未迁移实际笔记。 |
| 测试质量与门禁 | `node --test --experimental-test-coverage` 行为验证 31/31，最终策略联调 22/22。补测停止与重试专项 8/8、2/2、4/4。早期较大回归组 78/79，旧用例将 skip、todo 期待成成功。更新为退出 2 且行为未通过后，相关用例单独复测通过。另有租约夹具未注册的问题，使用一致的临时工作树任务身份后通过。未将失败运行计入覆盖率。 |
| 正常入口 | 单文件回归在旧提交得到目标 `assertion_failed`，新实现通过。隔离变异检出 1/1。真实 Node LCOV 的低风险例子行 3/4、分支 2/3，阈值未达到，凭当前有效行为证据得到 `verified_low_risk`。删除该证据后恢复未验证。错误基线、引用被撤销及无分母反例均已覆盖。 |
| 跨宿主 | `node scripts/ci/plugin-matrix.mjs` 使用最终构建各回放 18 组，共 54 组。含 DataSec 的 27 组改写，误阻断 0。Claude 原生校验 6/6，Antigravity 普通和严格校验各 6/6。Codex 暂无独立原生清单校验命令。 |
| Eval | `npm test` 主套件 375 项，350 通过、0 失败、25 项 Windows 跳过，附加组 1/1、13/13、30/30。最后调整 Node 覆盖率归类后复测受影响的集成组 23/23。覆盖实验专项 12/12，`self-test` 校验 25 条合成执行和超预算拦截。各分组相互重叠，不相加。 |

本轮变更含授权、数据隔离和交付门禁，单独按行与分支各 100% 核算。对照本轮快照做 `git diff --no-index --ignore-cr-at-eol -U0`，新增文件计全部可执行行。排除说明、测试及夹具、配置和生成清单，实际生产入口 `test-quality-check.mjs` 纳入。JS/TS 使用对应通过套件的 V8 LCOV，Python 使用 `sys.settrace` 统计实际执行行和条件跳转。各文件只取一个对应套件的分支表。源文件、初始摘要和 9 份报告见本地 `dist/verification/candidate-0.46.0.json` 与 `dist/verification/coverage-0.46.0/`。

| 仓库 | 已计量生产文件 | 增量行 | 增量分支 |
|---|---:|---:|---:|
| craft-capability | 22/22 | 1,363/1,363 | 1,160/1,160 |
| craft-eval | 1/1 | 362/362 | 320/320 |
| personal-brain | 1/1 | 26/26 | 24/24 |

38 个改动源码和测试文件通过语法检查，三个仓 `git diff --check` 通过。未安装额外 lint 工具，也未获取真实腾讯账号、WebDAV 服务、付费模型、独立留出集及事后账单。此次接入的腾讯和 DAV 接口用隔离协议测试，Git 提交和推送只在临时仓库和本地临时远端执行。Windows 跳过项涉及 POSIX 进程检查、信号退出和监护进程。尚无真实节省比例或上线结论。
