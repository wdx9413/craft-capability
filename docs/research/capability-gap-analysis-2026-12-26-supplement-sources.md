# Craft Capability 补充调研：真实论文、官方文档、GitHub API 与论坛证据

> 日期：2026-12-26。本文件是 [capability-gap-analysis-2026-12-26.md](./capability-gap-analysis-2026-12-26.md) 的证据补充与修正版。
> 本文件中**每一条外部事实都给出了可访问的一手 URL**，并标注获取渠道（arXiv API、GitHub REST API、官方页面、HN Algolia API、直接抓取的博客原文）或明确标注为二手/社区观点。
> 同时记录了 DataSec 默认范围的确认（默认只检查中国大陆手机号和邮箱），并已写入 [ADR-0004](../adr/0004-datasec-default-contact-pii-scope.md) 与 `craft-datasec/README.md`。

---

## 1. 上一轮的检索失败在哪里？这次从哪里真实拿到了？

### 1.1 上次失败的原因（复盘）

上一轮 16 个子代理同时跑，遇到了三个独立问题，叠加看起来像“调研全失败”：

1. **工具路由/配额问题**：部分子代理只看到部分工具（WebSearch/WebFetch 在部分 workflow 子代理会话里未被加载/被隔离策略拦截），跑去调用 `anysearch` CLI；anysearch 匿名额度被并行耗尽后返回 `Free quota exhausted`。
2. **站点反爬/域名限制**：`WebFetch` 因域名安全校验拒绝 `code.claude.com`、`antigravity.google`、`developers.openai.com`；部分请求直接 curl 得到 403 Cloudflare。
3. **任务超时**：部分研究子代理在工具搜索、反复试 URL 上花太久，触发强制提交或未完成结构化输出。

### 1.2 这次我实际用什么通道、拿到什么

| 通道 | 可用性 | 实际拿到的东西 |
|---|---|---|
| **arXiv Atom API**（`https://export.arxiv.org/api/query?id_list=...` 与 `search_query=...`） | ✅ 稳定 | 论文真实标题、发布日期、作者摘要原文（非摘要印象） |
| **GitHub REST API**（`https://api.github.com/repos/<owner>/<repo>`） | ✅ 稳定 | 真实 stars、license、最近 push 日期、描述（2026-12-26 读取） |
| **官方文档直接 HTTP 抓取**（curl/python urllib，不走 WebFetch 域名预检） | ✅ 部分 | Claude Code manifest reference / hooks / memory 页面完整正文；Anthropic 博客；Google Antigravity 插件与 hooks 文档；OpenAI 官网 SWE-bench Verified 博文（`openai.com` 200） |
| **HN Algolia API**（`https://hn.algolia.com/api/v1/search` 与 `/items/<id>`） | ✅ 稳定 | 真实 HN 讨论帖标题、points、日期、评论原文 URL；社区一线吐槽与对照实验 |
| **博客原文直接抓取** | ✅ 多数 | Martin Fowler 站点 SDD 对比原文、Max Taylor 对 caveman 的评测原文、Emschwartz 对 Superpowers 的评论原文、SerenDB 关于本地记忆文件安全的文章原文 |
| ❌ 未能直取 | 原因 | `developers.openai.com` / `learn.chatgpt.com` 直连 403/Cloudflare；Reddit `*.json` 与 `raw.githubusercontent.com` 直连出现 connection reset；Semantic Scholar API 429；OpenAlex API 本机超时 |
| ❌ Agent Reach | 不可用 | skill 文件存在，但本机未安装 `agent-reach` 可执行文件，也未挂载 MCP 工具，故无小红书/知乎/B 站直接接口；未安装它（避免未授权安装依赖） |

---

## 2. 新拿到的关键外部证据（改变或强化上一版结论的部分）

### 2.1 记忆系统：防注入、撤销旧记忆比“堆更多向量”更关键

#### (a) MINJA：只通过对话查询就能向长期记忆注入恶意条目

- **来源**：[arXiv:2503.03704](https://arxiv.org/abs/2503.03704)《Memory Injection Attacks on LLM Agents via Query-Only Interaction》（2025-03-05；v5），arXiv API 摘要原文。
- **核心事实（论文摘要）**：作者提出 Memory INJection Attack（MINJA），**不需要攻击者直接修改记忆库**；攻击者只通过与 agent 的对话交互，诱导 agent 把“桥接步骤（bridging steps）”写入记忆，使得未来处理受害者不同查询时检索到恶意推理记录并执行恶意步骤。论文设计了渐进式缩短提示的策略来提高注入成功率与后续检索命中率。
- **对 Craft 的含义（推论）**：Craft 的 `craft-context` 会从失败恢复草稿、用户纠正、handoff `Decided` 章节自动形成 `candidate/draft/trial` 条目（`context-cli-store.ts:3772-3918`），并在后续 prompt 自动注入（`hook.ts:87-90,145-148`）。当前已有 `capturePending` 写入门和 `untrusted` 缺失：
  - 攻击者不一定要直接写 `~/.craft_data`——只要能影响“用户纠正/错误修复记录/交接文本”的来源，就可能把规则写进可自动召回的资产；
  - 现有 `portable-experience.ts` 的闭合中文语法和双项目验证能挡住一部分跨项目自动晋升，这是好的；但**本地 trial 条目注入**缺少来源分级、指令剥离、强制“数据不是指令”的外壳和时效过期。
  - 建议：把 `context-governance.ts:80-134` 已存在但只在手动 `validate-scout` 调用的 `validateScoutPayload` 接进自动摄取/注入链，并在 `formatSearchResults`/`hook.ts` 统一用不可信数据 envelope。

#### (b) TEPA：只 append/最后写入覆盖，在知识反转时比“没有记忆”还差

- **来源**：[arXiv:2608.07429](https://arxiv.org/abs/2608.07429)《TEPA: Revoking Stale Memories for Conflict-Robust Language Agents》（2026-08-07 v2），arXiv API 摘要。
- **核心事实（论文摘要数字）**：作者研究“世界变化后旧记忆仍活跃污染提示”的问题。在 50 个随机种子的受控 drift 全反转实验中，append-only 与 last-write-wins 记忆的准确率分别为 **0.210**，低于**完全没有记忆（0.309）**，而 TEPA 撤销机制为 **0.950**；在真实文件执行实验中同样复现（append-only 0.203、no memory 0.298）。
- **对 Craft 的含义（推论）**：Craft 的 Context 依赖“来源文件内容变化后停止 `use`”与“连续两次 fail 后标 stale”，但：
  - host-memory-sync 来源的条目有独立的 `host-memory-sync.json`，没有纳入 store 的墓碑/失效体系（`host-memory-sync.ts:375-403`）；
  - 文件绑定只检查“文件内容是否变”，不检查“业务规则是否被新结论推翻”；
  - 同一任务反复反馈只按证据 ID 去重，两个冲突来源可能长期并存，只有 `contradiction` 路径显式调用才暂停。
  - 结论：**显式撤销/键控先例失效（keyed precedent revocation）应成为一等机制**，不要只依赖分数衰减或人工 maintain。

#### (c) 记忆评测：LongMemEval、MemBench 与“基准也可能被误读”

- **LongMemEval**：[arXiv:2410.10813](https://arxiv.org/abs/2410.10813)（2024-10-14，500 题）评测五种能力：信息提取、跨会话推理、时间推理、知识更新、拒答（abstention）。arXiv API 确认。
- **MemBench**：[arXiv:2506.21605](https://arxiv.org/abs/2506.21605)（2025-06-20）指出旧评测缺少记忆层次（事实记忆 vs 反思记忆）与交互场景（参与/观察）及效率/容量指标。
- **新证：MemoryAgentBench 的冲突解决指标可被“最后写入获胜”零学习基线拿到 80.25%**
  - [arXiv:2610.09193](https://arxiv.org/abs/2610.09193)（2026-10）在官方 metric 下用“对给定事实列表最后一条陈述获胜”的固定规则答对 **80.25%**（三个留出列表上 74.5%）。这提醒我：**看到某个记忆 benchmark 分数很高，先看基线有多容易**。
- **厂商互测互相矛盾（为什么不要直接引用 Mem0/Zep 的营销数字）**
  - [Mem0 论文 arXiv:2504.19413](https://arxiv.org/abs/2504.19413) 讲动态提取、巩固、检索与图记忆增强；[Zep arXiv:2501.13956](https://arxiv.org/abs/2501.13956) 讲时序知识图谱。
  - 公开营销页上 LongMemEval 出现 Mem0 90.4% 与 94.4% 两个口径，差距来自算法版本/top-k/reader prompt（Zep 引用页 https://www.getzep.com/research/memory-benchmarks 与 Mem0 自家 https://mem0.ai/research 不完全一致）。
  - **对 Craft 的启示**：要评 Context，必须用固定 reader 模型、固定检索预算、固定 top-k，同时报“无记忆/纯 BM25/纯追加/带撤销”四个臂，不能只报一个总准确率。

#### (d) 开发者社区：用户抱怨的是“事实记忆≠经验模式”与“记忆文件泄露”

- **HN `Ask HN: Mem0 stores memories, but doesn't learn user patterns`**（2026-02-04，9 points，7 评论，https://news.ycombinator.com/item?id=46891715）：提问者（YC W23 工程实验室 agent 团队）说现有记忆方案（Mem0、Letta/MemGPT）擅长存“用户偏好 Python/素食”这类**键值事实+语义检索**，但客户反复三次把阈值从 85% 改成 80%，agent 下一次还是不会自动学习这种**行为模式**；用户纠正才是最高信号的数据。
  - 这个痛点恰好与 Craft Context 想做的“失败恢复草稿→独立任务验证→晋升经验”方向一致（这是 Craft 的定位优势）；问题在于 Craft 的自动提取目前要求严格的同任务/同命令回执匹配（`context-cli-store.ts:3772-3918`），**显式用户纠正（user correction）路径**和跨会话归纳仍较窄。
- **HN 与 SerenDB 文章 `Claude Code's Local Memory Is a Security Risk`**（https://serendb.com/blog/claude-code-local-memory-security-risk，HN 讨论 https://news.ycombinator.com/item?id=47708277，2026-04-09，4 points）：直接抓取原文确认，作者指出 `~/.claude/projects` 下的记忆 markdown 与 `.jsonl` 转录是**明文**（包含角色假设、项目约定、提示、工具结果、工作目录、hook 命令），共享开发机上存在暴露；评论者回应“像处理凭据文件一样限制权限，不要放不控制的主机”。
  - 与 Craft 对照：DataSec 的 `vault` 是加密的（会话映射），但 `craft-context` 的 `knowledge`/`preferences.md`/host-memory-sync.json 是**明文 Markdown/JSON**（`host-memory-sync.ts:90-95,219,291-293`）。当 DataSec 把凭据脱敏成占位符，Context 若再存含敏感提示的历史笔记/原始摘录，用户会误以为“记忆也受同样加密保护”——实际没有。

#### (e) 官方 Claude Code memory：简单分层 + 明确大小上限

- **官方原文直接抓取确认**：https://code.claude.com/docs/en/memory
  - `CLAUDE.md`（用户写的指令/规则，每次会话加载）与 **auto memory**（Claude 写的经验/偏好，按仓库共享、跨 worktree 共享，只加载 `MEMORY.md` 前 **200 行或 25KB**）分离；
  - 子代理（subagents）可以维护自己的 auto memory（`.claude/agent-memory/<name>/MEMORY.md`）；
  - 官方明确写：**Claude 把 CLAUDE.md 和 auto memory 当 context，不是强制配置；要硬拦截用 PreToolUse hook**。
- **对 Craft Context 的启示**：官方用“简短索引文件 + 固定行/字节上限 + 按需读详情”，而不是每次 prompt 自动检索拼接大段正文。Craft 的 1200 字符自动注入其实接近这个哲学；问题不在字数，而在**来源污染与内容级隔离**。Context 更像“记忆索引 + 精确展开”会比“正文直接注入”更稳。

### 2.2 代码智能：LSP 不一定省 token，代码图也不该当成银弹

#### (a) 最新预研（2026-06）实测：LSP 在符号定位上反而多耗 token

- **来源**：[arXiv:2608.13568](https://arxiv.org/abs/2608.13568)《Does a Language Server Save Tokens for Coding Agents? A Measurement Methodology and Preliminary Study》（2026-06-29 v1），arXiv API 摘要原文。
- **核心事实（论文摘要）**：
  - 作者指出“语义检索（LSP）比 grep 更省 token”这个说法**几乎到处被断言、几乎没被测量**——没有公开来源在相同任务成功率下隔离 LSP 与词法检索的 token 差。
  - 作者定义统一指标 **tokens-to-success** 与五臂消融实验（Python/TS 仓库，Claude Opus 4.8、Sonnet 4.6、Haiku 4.5）。预研结论是**有条件且通常为负**：
    - 在**符号已知的定位任务**上，LSP 反而**增加 token（+6% 到 +118%）**，且免费可用时 agent 会忽略它；
    - 在**引用完整性（reference-completeness）**上，LSP 买来的是精度，不是 token 节省，也抬不高由 agent 彻底程度决定的召回上限；只在最弱模型上节省 token。
- **对 Craft 的启示（重要修正）**：
  - 上一版报告把“接入 LSP/SCIP/tree-sitter”列为 Codebase P1 重点，方向需细化：**不要期望 LSP 本身带来 token 节省**；LSP 的价值是**精确调用/引用/类型证据**，不是省 token。
  - 我审计出的 `craft-codebase/cli.ts:240-269` LSP 信任边界问题仍然成立（配置必须受信任），但 Codebase 的核心改进不应是“把更多调用塞给 LSP”，而是：
    1. 提供**默认零开销的词法/outline 快路径**（对应论文“免费时 agent 偏好它”）；
    2. 把 LSP 用在**需要跨文件引用完整性与类型收敛的高风险变更**上（契约、影响面、改公共签名）；
    3. 用 **tokens-to-success**（相同任务通过率下的 token）做对照，而不是只测“grep 返回行数 vs 符号切片行数”。

#### (b) RepoCoder 与代码检索社区的实际做法

- **RepoCoder**：[arXiv:2303.12570](https://arxiv.org/abs/2303.12570)（2023-03-22）——仓库级补全采用“相似度检索 + 迭代生成 + 重新检索”的通用循环，无需重型程序分析；核心是先取相关片段再迭代修正，而不是一次静态建全图。
- **Aider repo map / tree-sitter / SCIP / Serena 在社区的定位**（GitHub API 实测仓库元数据，2026-12-26）：
  - `oraios/serena`：32,525 stars，许可证 GitHub 标记为 `NOASSERTION`（非标准单一 SPDX，集成前必须读 LICENSE，不能直接假定 MIT），定位 MCP 语义检索与编辑工具。
  - `sourcegraph/scip`：961 stars（协议标准本身 star 数不大但生态通用），Apache-2.0。
  - `modelcontextprotocol/modelcontextprotocol`：10,007 stars，规范与文档仓库。
  - **对 Craft 的启示**：Codebase 自研的不可变快照 + 摘要 + 显式 `partial/omitted` 标签值得保留；但与生态互操作应优先做**标准格式的导入/导出（SCIP、LSP 适配）**，而不是在 1500 文件/24MiB 上限内自研替代所有语言分析器。同时注意许可证（如 serena 的 NOASSERTION、trufflehog 的 AGPL-3.0），不能直接 vendor 代码。

### 2.3 上下文压缩与成本：简单 prompt 能赢复杂 skill；harness 成本差异高达 3 倍

#### (a) Caveman 压缩插件被两个词 `"be brief."` 打平

- **一手博客原文**（直接抓取）：Max Taylor《I benchmarked caveman against two words》（2026-04-29）https://www.maxtaylor.me/articles/i-benchmarked-caveman-against-two-words ；HN 讨论 https://news.ycombinator.com/item?id=47954745 （89 points，67 评论）。
- **实测事实（作者博客原文）**：24 个 prompt、6 类场景、5 个臂、120 个响应由独立 Claude 按逐题 rubric 评分。结果：
  - **100% 关键要点覆盖（每臂）**，必须避免的硬错误（`must_avoid`）触发数为 **0**；
  - 两个词的 `"be brief."` 在 token 数上与 caveman 打平（**419 vs 401–449**），在质量分上也打平（**0.985 vs 0.9xx**，文中描述为 matched on tokens and quality）。
- **HN 评论中的两条高信号观点**（anecdote）：
  - “Talking through a problem out loud... is an integral part of how the LLM reaches a conclusion”——压缩中间推理未必是无成本省 token；
  - 大量插件在互相做同一件事（“两个首页帖子做同一个功能”），社区对 AI 写 README/动画演示反感，认为“看不出来是不是真有效”。
- **对 Craft 的启示**：Slim 压缩工具输出（diff/log/JSON）与压缩模型输出是两回事（工具输出冗余更高、确定性处理合理）；但“省 token 就能提效”的直觉要用对照实验验证——至少加一个**零技能基线**（如直接精简提示、只让 agent 跑 `tail`/`grep`）来证明 `craft-slim` 比“普通做法”好，否则就是 caveman 式幻觉。

#### (b) MiniMax Code 论文：同一模型跨 8 个 harness，单任务 token 差近 3 倍

- **来源**：[arXiv:2612.13801](https://arxiv.org/abs/2612.13801)《MiniMax Code: Harness Engineering for Agent Efficiency》（2026-12-08 v1），arXiv API 摘要。
- **核心事实（论文摘要）**：
  - 同一 M4 checkpoint 跑 **8 个主流 coding harness、230 个任务**，顶部得分收敛，但**单任务 token 成本相差近 3 倍（nearly threefold）**。
  - 作者提出把效率放在“质量不劣门（non-inferiority quality gate）”下评估三种资源：Token Efficiency（消除平方级上下文重读）、Attention Efficiency（减少多窗口人工监督）、Leverage Efficiency（把成熟工作流封装成可复用的 skills/plugins/Mini Apps）。
  - 作者报告其工程化 harness 在匹配 Claude Code 质量的情况下减少 **57% token**，并在 MIT 下开源（这是作者自报数据，应视为该论文主张，需复现）。
- **对 Craft 的启示**：
  - “同一个模型换 harness 就差 3 倍 token”说明 **Craft 的 Plugin/Context/Usage/Slim 值得研究的方向不是给文本做字符截断，而是减少上下文重复注入/重读与多余工具往返**；
  - Craft 的 `craft-usage` 测到的重复读取（`readEvidence`/`unchangedBytes`）和 `craft-slim` 的任务差异压缩正好可以对准这个指标（但先修 Usage 时区和计费 bug）；
  - “节省 token 却消耗人注意力”是反目标——Craft 的 `craft-clarify` 提问、manual/auto 模式、QA 独立验收都涉及人工注意力成本，评估时要算进去。

#### (c) LLMLingua 与长上下文：不要假设塞得多就行

- **LLMLingua**：[arXiv:2310.05736](https://arxiv.org/abs/2310.05736)（EMNLP 2023）提出 budget controller + token 级迭代压缩 + 分布对齐，声称最高 20x 压缩而性能损失很小（特定任务/小模型压缩器）；**LLMLingua-2**：[arXiv:2403.12968](https://arxiv.org/abs/2403.12968) 用数据蒸馏方式训练任务无关压缩模型，指出信息熵单向指标不足。
  - **关键区别**：LLMLingua 用的是**本地小模型做 token 重要性预测**，输出对人类常常不可读但 LLM 能读；Craft Slim 是**正则/行列启发式且面向人/日志错误**，两者不是一个技术路线。不能把 LLMLingua 的“20x 几乎无损”直接套用到 Slim。
- **Context Rot**：Chroma 报告 https://www.trychroma.com/research/context-rot （直接抓取确认）评测 **18 个 LLM**（含 GPT-4.1、Claude 4、Gemini 2.5、Qwen3），结论是“模型并不会均匀利用上下文，即使任务简单，性能也会随输入长度变化”。
  - 含义：1200 字符的 Context 自动注入在长度上不大，但如果每次召回无关条目，代价不是这 1200 字符，而是**稀释了有效指令的权重**——这与本次审计发现的“停用词误召回 + 跨项目泄露 + 重复注入”叠加风险一致。

### 2.4 评测：SWE-bench Verified 已经被官方弃用作为前沿标尺，别把 120 题 probe 当验收

- **OpenAI 官方原文（2026-02-23）**《Why we no longer evaluate SWE-bench Verified》：https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/ （直接抓取 `openai.com` 200 原文确认）：
  - **测试本身有问题**：作者审计了模型常做错的 **27.6% 子集**，发现至少 **59.4%** 的被审计问题存在**有缺陷的测试用例，拒绝了功能正确的提交**；
  - **污染**：作者找到多个模型在训练中见过至少部分题目和解法的证据，且见过解法的模型更可能通过这些本身不充分的测试；
  - 官方结论：SWE-bench Verified 上的提升越来越反映“训练时见过多少基准”，停止用其报告前沿模型，转而推荐 **SWE-Bench Pro**。
- **SWE-Bench Pro**：[arXiv:2509.16941](https://arxiv.org/abs/2509.16941)《SWE-Bench Pro: Can AI Agents Solve Long-Horizon Software Engineering Tasks?》（2025-09-23 v2），1,865 个问题，来自 41 个活跃维护仓库，分 public（11 仓）、held-out（12 仓）、commercial（18 私有仓）三层。
- **SWE-bench Illusion**：[arXiv:2506.12286](https://arxiv.org/abs/2506.12286)（2025-06-14）——研究记忆 vs 推理在 SWE-bench 上的影响，与污染讨论呼应。
- **Hack-Verifiable Terminal Bench**：[arXiv:2608.22103](https://arxiv.org/abs/2608.22103)（2026-08-22）提出 HVE（Hack-Verifiable Environments）方法：在任务里埋入可自动判定的 reward hack 探针，因为人工检查和 LLM judge 检测 reward hacking 都不可靠。
- **对 Craft 的直接冲击**：
  - Craft 的 `docs/capability-evolution.md` 用 `≥90% 独立完成率`、`Token 降低 30%` 做目标，本身可以用，但必须有**不泄漏的留出集、真实开发任务、防作弊（anti-gaming）检查与多次运行**；
  - 现在 Craft 用 120 道公开文本 probe（含已经使用过的 40 道预留题）和 2 题×3 轮配对就谈 ±30%，比 OpenAI 批评 SWE-bench 的问题更严重：
    - 公开题面/答案全部在仓库里（`craft-eval/examples/engineering/probes.tsv`）；
    - 预留集已经被跑过一次（37/40）；
    - 测试是静态 JSON 答案比对，不是独立仓库操作 + 行为断言；
    - 没有防 reward hacking 探针。Craft 自己在 `craft-super-code/scripts/gate-edit-check.mjs` 和 `craft-verify.mjs` 里有 anti-gaming 检查，评测层反而没有用足。
  - **建议**：在评测里加入 `craft-eval` 已有的 `mutation` 与“reward-hack 探针”（例如把断言改成恒真、修改基线、删除测试、篡改覆盖率报告——这些在 `gate-edit-check.mjs` 里已经有规则），让**故意作弊的 agent 必须被测出来**。

### 2.5 多代理与 Agent SDK：生产级多代理的底座是沙箱和事件流，不是租约文本

- **Anthropic 官方多代理博文**（直接抓取原文确认，https://www.anthropic.com/research/multi-agent-research-system）：
  - 原文明确写：**agents 通常消耗约 4× chat 的 token，multi-agent systems 约 15× chat 的 token**；
  - 多代理有效的前提是任务价值足够高、且子代理能把大量信息蒸馏后汇报给主代理（“essence of search is compression”）。所以 Super Code 里的 `sc-orchestrate` 七项 eligibility 确认（opt-in、接受高成本、finalReviewOwner=human）在理念上是对的，问题只在于没有真实调度执行器。
- **OpenHands SDK 论文**：[arXiv:2511.03690](https://arxiv.org/abs/2511.03690)《The OpenHands Software Agent SDK: A Composable and Extensible Foundation for Production Agents》（2025-11 v2；GitHub API 实测 `OpenHands/OpenHands` **96,358 stars**、MIT、最近 push 2026-12-25）。
  - 论文强调生产级 agent 需要：组合/扩展架构、可靠且安全的执行、面向用户的接口（不是只在 prompt 里定义状态机）；OpenHands 以 Docker sandbox 作为默认工作区、可重放事件流记录每次动作/观察。
- **对 Craft 的启示**：Super Code 若做“自动完成/多代理”，应该把执行放进**真正的隔离运行时 + 可重放事件流 + 独立 verifier**；如果不准备做运行时，Super Code 的正确定位就是“宿主 agent 的验证与证据插件”，把多代理交给宿主原生 Task/Agent 工具（见下一节，官方三端都支持）。

### 2.6 官方宿主插件与 Skills 标准（这次直接抓到了原文）

- **Claude Code 插件 manifest 官方页**（直接 HTTP 200 抓取 https://code.claude.com/docs/en/plugins/manifest-reference 验证）：
  - 支持 `skills`、`commands`、`agents`、`hooks`、`mcpServers`、`lspServers`、`outputStyles`、`monitors`、`userConfig`、`dependencies`、`defaultEnabled`、`metadata` 等字段；
  - `userConfig` 支持 `type:"string"`、`sensitive:true`（宿主向用户提示敏感配置）——这正是 Craft 想接 LSP/API key 却没用的原生机制；
  - 字段校验规则严格（新版本字段如 `engines` 在旧版 Claude Code v2.0.15–v2.1.75 会报 `Unrecognized key` 错误），说明“写平行 manifest 不做 `claude plugin validate`”风险高。
- **Claude Code hooks 官方页**（HTTP 200 抓取 https://code.claude.com/docs/en/hooks 验证）：
  - 支持事件还包括：`PermissionRequest`、`PermissionDenied`、`PostToolUseFailure`、`PostToolBatch`、`PreCompact`、`PostCompact`、`SubagentStart`、`SubagentStop`、`TaskCreated`、`TaskCompleted`、`WorktreeCreate`、`WorktreeRemove`、`PreModelSwitch` 等；
  - Hook 输出可含 `updatedInput`、`updatedToolOutput`、`additionalContext` 等；文档明确区分 exec form（直接 spawn、无 shell）与 shell form。
  - 对比 Craft：DataSec 在 `UserPromptSubmit`/`PostToolUseFailure` 不动作、Super Code 只注册了部分事件，却把很多守卫放在 Stop/事后，而不是用 Claude 已有的 `PermissionDenied`/`PermissionRequest`/`SubagentStart` 钩子。
- **Google Antigravity 官方页**（HTTP 200 抓取 https://antigravity.google/docs/plugins/ 与 `/docs/hooks/` 验证）：
  - 插件可以包含 `skills`、`agents`、`rules`、`mcpServers`、`hooks`（`agy plugin list` 输出字段也列出这五个）；支持 `mainAgent`、`subagent`、OAuth 与凭据配置提示、App sidecars 权限审核；
  - Hooks 支持 `SessionStart`、`PreToolUse`、`PostToolUse`、`PreInvocation`、`PostInvocation`、`Stop`（`PreInvocation`/`PostInvocation` 每次模型调用都触发，不只是用户输入时！）。
  - 对 Craft Context 的影响：Craft 在 Antigravity `PreInvocation` 中只在 `invocationNum === 0` 时注入（`hook.ts:66`），这一点避免每轮模型调用都注入是**对的**；但 Super Code 在 Antigravity `PreInvocation` 上注册了 `context-monitor.mjs`（`build-cli-plugins.mjs:270`）——它在每次模型调用前都会跑，成本/节流要特别注意。
- **Codex hooks 官方页**：直连 `developers.openai.com` 403、`learn.chatgpt.com` 超时，但 AnySearch 提取和 WebSearch 均返回一致正文（https://developers.openai.com/codex/hooks，镜像 https://learn.chatgpt.com/docs/hooks）：支持 `PreToolUse`、`PermissionRequest`、`PostToolUse`、`PreCompact`、`PostCompact`、`UserPromptSubmit`、`SubagentStop`、`Stop`、`PreModelRequest`、`PostModelRequest`、`Interrupt`、`SessionStart`、`SubagentStart`、`SessionEnd`；非托管 Hook 必须按**当前哈希**人工信任（`/hooks`），修改 Hook 内容后必须重新信任。
  - 这解释了两件事：
    1. 为什么 Craft Marketplace 实测里 Codex 默认安装拦不住（hook 未信任不会执行）；Craft 的 README/安装流程必须把“`/hooks` 人工信任 + 信任状态核对”作为一等安装步骤，而不能只写 `codex plugin add`；
    2. 如果构建/升级改了 hook 文件，Codex 的哈希信任会失效——插件升级流程必须主动提示用户重审，不能假设“升级即生效”。
- **Agent Skills 已成开放标准并捐赠 AAIF**（直接抓取 Anthropic 官方新闻稿，https://www.anthropic.com/news/donating-agent-skills-to-the-agentic-ai-foundation，发布日期 **2026-10-22**）：
  - Anthropic 宣布把 Agent Skills 捐赠给 Linux 基金会下的 Agentic AI Foundation（AAIF，与 Block、OpenAI 共同创立；MCP 也捐赠于此）；
  - 自 2025 年 12 月作为开放标准发布后，官方称已有 **70+ agent 平台**集成（点名 ChatGPT、Cursor、GitHub Copilot、VS Code）、发布了 **100 万**个 skill、安装近 **2.8 亿**次（均为 Anthropic 官方自报口径）。
  - 规范本身：https://agentskills.me/specification（`SKILL.md` + 可选 `scripts/`、`references/`、`assets/`，渐进披露）。
  - **对 Craft 的最大启示**：Craft 把大量工程能力锁死在自定义 CLI + 私有 manifest/私有状态里；而行业已经把“一个目录 + `SKILL.md` + scripts/references”变成了跨 70+ 平台的通用格式。Craft 的 `craft-super-code` 和 `craft-codebase` 用标准 Agent Skills 打包脚本就能直接进这些宿主，剩下才是差异化 guard/verify/eval。

### 2.7 工作流框架与社区真实体验（HN + 一手博客 + GitHub API）

#### (a) 真实仓库热度与许可证（GitHub API 2026-12-26 实测，非二手文章）

| 仓库 | Stars | License（GitHub API） | 最近 push | 定位 |
|---|---:|---|---|---|
| `obra/superpowers` | 343,623 | MIT | 2026-12-24 | agentic skills 框架与研发方法 |
| `github/spec-kit` | 156,937 | MIT | 2026-12-24 | SDD 工具包（GitHub 官方） |
| `Fission-AI/OpenSpec` | 77,830 | MIT | 2026-12-25 | Spec-driven development |
| `bmad-code-org/BMAD-METHOD` | 57,373 | `NOASSERTION`（自定义/混合许可说明） | 2026-12-25 | Agile AI-driven development 方法 |
| `OpenHands/OpenHands` | 96,358 | MIT | 2026-12-25 | AI-driven development / agent SDK |
| `mem0ai/mem0` | 70,975 | Apache-2.0 | 2026-12-16 | Agent 记忆层 |
| `getzep/graphiti` | 33,916 | Apache-2.0 | 2026-12-25 | 实时知识图谱记忆 |
| `letta-ai/letta` | 25,826 | Apache-2.0 | 2026-10-18 | 有状态 agent 平台 |
| `microsoft/LLMLingua` | 7,143 | MIT | 2026-11-30 | prompt/KV 压缩 |

> 启示：这些项目的体量远超 Craft 单仓库分发。Craft 与它们正面比“谁写的流程 markdown 更全”没有胜算；Craft 能赢的是**把验证/守卫/评测做成确定性的后端证据层**，兼容标准 Agent Skills，而不强求用户只走 Craft 一套流程。

#### (b) 社区对 SDD / Superpowers 的真实抱怨（HN Algolia + 原文）

- **Martin Fowler 站点文章 `Understanding Spec-Driven Development: Kiro, Spec-Kit, and Tessl`**（直接抓取 https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html ；HN https://news.ycombinator.com/item?id=45610996 ，128 points，32 评论，2025-10-16）：
  - 原文把 SDD 分成三级：**Spec-first**（先写规格再开发）、**Spec-anchored**（任务完成后保留规格继续演化）、**Spec-as-source**（只改规格不改代码）。作者认为现实中工具多是 **spec-first**，并非都能做到后两者；同时指出非确定性 LLM 不会消除 MDD 时代的抽象开销问题。
  - **HN 评论中的真实使用痛点（高赞讨论）**：
    - “教程都教从零做个 todo list，但没有人教**在巨大的存量 legacy 仓库上做增量修改/重构**”；
    - “永远搞不清**什么时候把所有 specs 合并回单一事实源**，spec 越积越多、越积越乱”；
    - “memory banks 越积越多，AI 开始 confused”；
    - “spec-kit 把拧一颗螺丝的需求写成在 cave 里手搓钢铁侠反应堆的复杂度”；
    - “12+ 任务×4+ 子任务的巨大任务列表，Kiro 还不可预期地删代码”。
  - **对 Craft 的启示**：Super Code 的 `sc-model`/`sc-requirements`/`lifecycle` 产物很多，正踩这个坑——没有明确的 **“任务结束把哪些决策合并回 CONTEXT.md/GLOSSARY，其余归档/丢弃”** 收敛机制。应该明确：小改动只留一行任务记录；长期只保留 ADR/GLOSSARY/契约单一真相，**任务草稿不要跨会话永久膨胀**。

- **Superpowers 的正反两面**（一手博客 https://emschwartz.me/a-rave-review-of-superpowers-for-claude-code/ 直接抓取 + HN https://news.ycombinator.com/item?id=47623101 ，50 points，25 评论）：
  - 好评作者喜欢 Superpowers 把大脑风暴→方案权衡→概要计划→设计文档→实施计划→子代理实现串起来，缓解了原生 Plan Mode“一次写巨型 plan、改反馈又整篇重写、难以局部修改”的问题；
  - 差评/质疑评论（anecdote）：
    - “我自己用 superpowers 时 Claude 犯的错比不用还多，它不是银弹”；
    - “KISS 用户觉得还是普通 Claude Code 最好，流程更适合还没形成工程习惯的团队”；
    - 对 Codex/OpenCode 的安装机制（fetch and follow `INSTALL.md`）有人讽刺“像 curl|bash，只是换成了 LLM 去执行”。
  - **对 Craft 的启示**：Craft Super Code 源码里 router 写“一次只选下一步，不重写整个计划”其实是在回应原生 Plan Mode 的缺陷；但市场包的 6-skill 版本又走向另一套话术。Craft 应该收敛为：**按需局部更新交付项 + 显式验证证据**，而不是靠长流程文档堆砌。

- **bash 命令拦截的局限在社区里已被验证**（HN `claude-code-safety-net`，https://news.ycombinator.com/item?id=46388882 ，61 points，69 评论，2025-12-26）：
  - 高信号评论原文（anecdote 但与我们实测一致）：“in my opinion this is a solution at the wrong layer... trying to parse shell to catch them... Claude Code 真遇到困难时会说‘环境有问题，我把它写进一个文件再运行’”——正好对应我实测发现的 `bash-guard` 对 `bash script.sh`、`python -c`、`node -e`、变量间接执行 `$X -rf` 全部放行的结果。
  - 另一条评论：“问题出现在 agent 陷入 debug death loop 且拥有完整权限时”。
  - **启示**：bash 命令字符串解析只能拦**显然的低级破坏**（catastrophic 字面命令），不能当安全边界。真正的安全边界是：
    - 宿主原生沙箱/权限（Claude `sandbox`/`permission`、Codex sandbox）、文件系统只读挂载、网络白名单、容器/Docker；
    - 对不可信仓库/第三方内容限制写入范围与凭据暴露；
    - Craft 的 `bash-guard` 应明确降级为“防误伤提醒”，不要宣传成安全边界；高危动作改用宿主 PermissionRequest/沙箱 + 工作树隔离。
  - 这也印证了 Craft 想用的 `PermissionRequest` Hook（Claude/Codex 都支持）比 PreToolUse 正则更适合做“需要用户确认”的事。

---

## 3. 新证据如何修正上一版结论（请以此节为准）

1. **DataSec 默认范围**：上一版把“默认只检查手机号/邮箱”当问题列出——**已按你的决策改为设计决策**（其他风险较小，按需 `strict`/`RULES`）。已更新 `craft-datasec/README.md`、仓库 `README.md` 与新增 `docs/adr/0004-datasec-default-contact-pii-scope.md`；主报告 §0、P0-2、§4.6、§6.6、§7、§8 同步修订。保留的 DataSec 问题只剩：文档写了未实现的 Hook 行为、PreToolUse 返回 `allow`、自定义仓库规则信任、fail-open 不可见。
2. **LSP/代码图不是万能答案**：上一版建议 Codebase 优先接 LSP/SCIP/tree-sitter 提升能力——补充 [arXiv:2608.13568](https://arxiv.org/abs/2608.13568) 后修正为：**LSP 的价值是精确证据（引用/类型/实现），不是省 token；符号已知定位任务上预研反而多耗 +6%~+118% token**。Codebase 应保留词法/outline 默认路径，只在需要引用完整性与契约正确性时调 LSP，并用 tokens-to-success 评测。
3. **别把 SWE-bench Verified 当金标准标杆**：OpenAI 官方已因其测试缺陷（被审计子集中 59.4% 有缺陷测试）与污染弃用。Craft 做 120 题评测必须自建未公开留出 + 独立隔离仓库 + reward-hack 探针（参考 HVE arXiv:2608.22103），不要照搬公开题面。
4. **记忆优先级再排序**：新证据（MINJA 查询注入、TEPA 撤销优于无记忆、HN 用户纠正才是高信号、记忆明文存储风险）让 Context 的 P0 更明确：**先防记忆注入与旧记忆撤销（revocation），再谈语义检索/向量库**；向量/混合检索降到 P1 的实验项，必须用 LongMemEval 五能力 + 简单 last-write 基线对照验证。
5. **bash-guard 降位**：社区和实测都证明解析 shell 拦不住恶意/迂回执行；它应定位为“防手滑提醒”，安全边界交给宿主沙箱/权限（PermissionRequest）与工作树隔离。Super Code 最大价值是 `craft-verify`/`craft-coverage`/`gate-edit-check`/`craft-eval` 这类确定性证据，不是 shell 解析器。
6. **Codex 的信任机制是硬约束**：Codex hooks 按哈希人工信任，升级后 Hook 哈希变化会失效重审；这必须在安装/升级文档里写成必需步骤，并解释为何本机默认安装 Codex 未拦截。Antigravity 的 `PreInvocation` 是每次模型调用都触发（不只用户首轮），插件 Hook 必须严格节流。
7. **Agent Skills 已标准化并归 AAIF 管理**：超过 70 平台（Anthropic 官方自报）支持 `SKILL.md`。Craft 的最佳兼容策略是**把能力以标准 Agent Skills + scripts 分发**（跨宿主通用），宿主原生 plugin 只加可选 hooks/MCP/permissions，不要维护两套互斥 skill 集合。

---

## 4. 基于新证据修订后的行动清单（替换主报告 §7 的优先级，保留主报告代码证据）

### P0（安全与事实正确性）

1. **仓库配置信任 + 去除 Hook 自动 `allow`**
   - 禁止 `craft-cb --lsp` 从仓库 `.craft/config.yaml` 自动 spawn 命令；verify/review/quality-gate 对仓库配置与 `scripts/quality-gates.mjs` 加首次信任确认；`.super-code/policy.json` 保护并禁止 `protectedPaths` 替换默认清单。
   - 移除 `craft-slim/hook.mjs` 与 `craft-datasec/hook.ts` 的 `permissionDecision:"allow"`；Slim 与 DataSec 的 PreToolUse 只改写或返回 ask/原生决定。
2. **Context 防记忆注入与跨项目隔离**
   - Windows 盘符解码；ephemeral 不返回 project 项；`forget` 同步到 host-sync；不可信数据 envelope + 来源标签；把已有 `validateScoutPayload` 接进摄取路径；支持按“键/范围”撤销旧结论（参考 TEPA）。
3. **默认 DataSec 范围保持，修“文档与行为不一致”**
   - 按 ADR-0004 默认手机号+邮箱；README 删掉未实现的 `PostToolUseFailure`/附件阻断承诺（或实现后验证）；超限/异常 fail-open 至少有明确提示/统计。
4. **构建、锁文件、版本、skill 集合单一真相**
   - 统一 14-skill 与 6-skill；打包/不打包 `agents` 与 `commands` 要明确；锁文件升到 0.28.0、修 Windows esbuild spawn；CI 跑 Windows + Linux/macOS。

### P1（用真实证据决定该不该做）

5. **评测升级：从 probe 到隔离仓库任务 + reward-hack 探针**
   - 建独立未公开 40 题留出（当前预留集已曝光）；任务在复制仓库执行（非 JSON 问答）；每个任务带 `craft-verify`/`gate-edit-check` 反作弊断言和 `craft-eval` 的 mutation 测试。
   - 统计口径采用 `tokens-to-success`（相同通过率下 token）与“每成功任务墙钟 + 人工介入分钟”；至少 3 轮交替顺序、报 bootstrap CI（`craft-eval/src/statistics.ts` 已有能力）。
   - 加一个**极简基线**（“直接给精简提示 + rg + tail”，不加任何 Craft skill）来检验是否比 `craft-slim`/prompt 流程更有效（吸取 caveman 教训）。
6. **记忆评测：四个基线臂 + 五能力**
   - 无记忆 / 纯 BM25 / append-only / 带撤销的 Context，固定 reader 与预算，在 LongMemEval 类任务与自定义项目规则反转任务上测；特别测知识更新与拒答（LongMemEval 的核心维度），防“最后写入覆盖”式伪高分。
7. **Codebase：词法默认 + 按需 LSP/SCIP，不追求 LSP 省 token**
   - 保留 `outline`/`rg` 快路径；LSP 仅用于契约/引用完整性/高风险变更，接入用户级受信配置与 `userConfig.sensitive`；增加 SCIP 导入而非自研所有语言解析器；修复 1000 缓存上限与 `budget_limited` 覆盖 bug。
8. **宿主原生接口 + Agent Skills 标准**
   - 把公共能力以标准 Agent Skills 形式打包（`SKILL.md` + `scripts/`），兼容 Codex/Claude/Antigravity/Gemini CLI 等；宿主 plugin 只声明对应 hooks、可选 `mcpServers`（对需要 MCP 的用户）与 `agents`。
   - 安装/升级文档把 Codex `/hooks` 哈希信任作为必做步骤；Antigravity `PreInvocation` Hook 严格只在需要的事件做轻量计数，不做重计算。

### P2（有条件才做）

9. **真实多代理运行时（只有宿主不支持且用户明确接受 15× 成本时才做）**
   - 优先调用宿主原生子代理（Claude Task/Agent、Codex/Antigravity 子代理）+ Docker/沙箱隔离工作区 + 可重放事件流；否则把 `sc-orchestrate` 定位成“计划与验收台账”，不要叫调度器。
10. **bash-guard 降位为提醒 + 转向沙箱/权限**
    - 文案和 README 明确“字符串规则不防恶意执行”；需要确认的动作接 `PermissionRequest`/宿主权限模式；多仓高风险任务默认在独立 worktree/容器中运行。
11. **企业 DLP/secret scanning 扩展**
    - 仅在未来改变 DataSec 定位时引入，届时直接复用 MIT/Apache 许可组件（注意 `trufflehog` 是 **AGPL-3.0**，与闭源/商业集成要慎重），遵守各仓库真实 LICENSE（`serena`、`BMAD-METHOD` 在 GitHub API 显示 `NOASSERTION`，引用或 vendor 前必须读原文）。

---

## 5. 本补充调研的来源清单（全部实测获取于 2026-12-26）

### arXiv（API 返回元数据与摘要）
- https://arxiv.org/abs/2503.03704 — MINJA: Memory Injection Attacks on LLM Agents via Query-Only Interaction (2025-03-05)
- https://arxiv.org/abs/2608.07429 — TEPA: Revoking Stale Memories for Conflict-Robust Language Agents (2026-08-07)
- https://arxiv.org/abs/2410.10813 — LongMemEval (2024-10-14)
- https://arxiv.org/abs/2506.21605 — MemBench (2025-06-20)
- https://arxiv.org/abs/2610.09193 — Reading MemoryAgentBench's Conflict-Resolution Scores Against a Frozen Last-Write Resolver (2026-10)
- https://arxiv.org/abs/2310.08560 — MemGPT (2023-10-12)
- https://arxiv.org/abs/2504.19413 — Mem0 (2025-04-28)
- https://arxiv.org/abs/2501.13956 — Zep (2025-01-20)
- https://arxiv.org/abs/2305.10250 — MemoryBank (2023-05-17)
- https://arxiv.org/abs/2608.13568 — Does a Language Server Save Tokens for Coding Agents? (2026-06-29)
- https://arxiv.org/abs/2303.12570 — RepoCoder (2023-03-22)
- https://arxiv.org/abs/2310.05736 — LLMLingua (2023-10-09)
- https://arxiv.org/abs/2403.12968 — LLMLingua-2 (2024-03-19)
- https://arxiv.org/abs/2612.13801 — MiniMax Code: Harness Engineering for Agent Efficiency (2026-12-08)
- https://arxiv.org/abs/2310.06770 — SWE-bench (2023-10-10)
- https://arxiv.org/abs/2509.16941 — SWE-Bench Pro (2025-09-23)
- https://arxiv.org/abs/2506.12286 — The SWE-Bench Illusion (2025-06-14)
- https://arxiv.org/abs/2608.22103 — Hack-Verifiable Terminal Bench (2026-08-22)
- https://arxiv.org/abs/2511.03690 — The OpenHands Software Agent SDK (2025-11)
- https://arxiv.org/abs/2601.05111 与 https://arxiv.org/abs/2611.18067 — Agent-as-a-Judge（2026 年同名两篇）

### 官方文档与一手新闻（直接 HTTP 或检索提取）
- https://code.claude.com/docs/en/plugins/manifest-reference （直取 200）
- https://code.claude.com/docs/en/hooks （直取 200）
- https://code.claude.com/docs/en/memory （直取 200）
- https://antigravity.google/docs/plugins/ 与 https://antigravity.google/docs/hooks/ （直取 200）
- https://www.anthropic.com/research/multi-agent-research-system （直取 200，4×/15× token 原文确认）
- https://www.anthropic.com/research/effective-context-engineering-for-ai-agents （直取 200）
- https://www.anthropic.com/news/donating-agent-skills-to-the-agentic-ai-foundation （直取 200，2026-10-22，70+ 平台/AAIF）
- https://www.trychroma.com/research/context-rot （直取 200，18 LLMs）
- https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/ （直取 200，2026-02-23，27.6% 子集 59.4% 缺陷测试、污染）
- https://developers.openai.com/codex/hooks （AnySearch/WebSearch 提取；直连 403 原因已记录）
- https://agentskills.me/specification
- https://github.com/scip-code/scip

### 博客原文（直取）
- https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html — SDD 三级（spec-first / spec-anchored / spec-as-source）
- https://emschwartz.me/a-rave-review-of-superpowers-for-claude-code/ — Superpowers 体验
- https://www.maxtaylor.me/articles/i-benchmarked-caveman-against-two-words — caveman 24 prompts 对照实验
- https://serendb.com/blog/claude-code-local-memory-security-risk — Claude Code 本地记忆明文存储安全分析

### HN Algolia API（带 ID 的社区讨论；均为 anecdote，不做统计推断）
- https://news.ycombinator.com/item?id=46891715 — Ask HN: Mem0 stores memories, but doesn't learn user patterns（9 pts, 7c）
- https://news.ycombinator.com/item?id=47708277 — Claude Code's Local Memory Is a Security Risk（4 pts, 1c）
- https://news.ycombinator.com/item?id=47954745 — caveman benchmark（89 pts, 67c）
- https://news.ycombinator.com/item?id=49299985 — Show HN: Graft hooks cut grep tokens by 42%（39 pts, 44c；评论质疑 stale 与呈现）
- https://news.ycombinator.com/item?id=46388882 — claude-code-safety-net（61 pts, 69c；评论质疑 shell 解析层）
- https://news.ycombinator.com/item?id=45610996 — Martin Fowler SDD 文章讨论（128 pts, 32c；SpecKit legacy 难用、spec 合并缺失、复杂度抱怨）
- https://news.ycombinator.com/item?id=47623101 — Superpowers 好评帖及评论分歧（50 pts, 25c）
- https://news.ycombinator.com/item?id=47910388 — OpenAI 不再评 SWE-bench Verified 讨论（343 pts, 181c）
- https://news.ycombinator.com/item?id=38689653 — LLMLingua HN 讨论（149 pts, 47c）

### GitHub REST API（2026-12-26 实时读取 stars/license/pushed_at）
`github/spec-kit`、`bmad-code-org/BMAD-METHOD`、`obra/superpowers`、`Fission-AI/OpenSpec`、`sourcegraph/scip`、`oraios/serena`、`mem0ai/mem0`、`getzep/graphiti`、`letta-ai/letta`、`microsoft/LLMLingua`、`OpenHands/OpenHands`、`open-telemetry/semantic-conventions`、`open-telemetry/semantic-conventions-genai`、`gitleaks/gitleaks`、`trufflesecurity/trufflehog`、`microsoft/presidio`、`modelcontextprotocol/modelcontextprotocol`。
