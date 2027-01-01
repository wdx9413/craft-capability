# 会话变长以后，怎样少花钱又不丢证据

2027-01-01 · 公开资料与本地合成反例。本文不收录个人会话。论文中的费用、解题率和 token 变化只适用于各自的实验。

先查两件事：同一个请求有没有被重复统计，同一个动作有没有在没有新证据时反复执行。前者让报表虚高，后者才可能真的多花钱。两者要用不同的实验验证。

## 先把用量算对

[OpenAI 对 Codex 循环的说明](https://openai.com/index/unrolling-the-codex-agent-loop/)解释了缓存为什么依赖相同前缀，连工具顺序也会影响复用。缓存命中后，历史仍占上下文。查一次长会话，至少要把完整输入、未缓存输入、缓存读取和输出分开。不同宿主对缓存的计数方式不同，先归一化再比较。

[Claude Code 子任务文档](https://code.claude.com/docs/en/sub-agents)说明子任务有独立上下文，但消耗同一用量额度。主会话紧随委派之后的一次请求，不是子任务的账单。按日志位置统计主、子请求，只能说明消耗分布；要判断值不值得，还得看结果有没有被采用、能否独立验收。[Antigravity CLI 会话文档](https://antigravity.google/docs/cli/conversations/)说明历史列表与当前工作目录有关，当前目录查不到不能推断没有使用过。

[Usage](../../craft-usage/README.md) 的 `summary` 区分来源可读性和计量完整性。`review` 分开统计用户发言、错误事件和计划重试延迟。`trace` 按命令统计：同一插件可能既有毫秒级检查，也有几分钟的测试，只看插件总体 P95 容易漏掉慢命令。并行调用的累计耗时不能当成人等了多久。

## 先留住决定下一步的证据，再缩短正文

[The Complexity Trap，表 1、4](https://arxiv.org/html/2508.21433v3) 在 500 个任务上比较了几种历史压缩策略。Qwen3-Coder 480B 使用旧观察遮蔽后，每题平均成本降了 52.7%，解题率从 53.4% 变为 54.8%，差异不显著。Gemini 思考模式下，成本也下降，解题率却从 40.4% 降到 36.4%。因此不能把某个固定轮数当成所有模型的最佳保留量。

[SWE-Pruner，表 1](https://arxiv.org/html/2601.16746v4) 用当前阅读目标筛选代码，在 GLM-4.6 的 SWE-bench Verified 实验中，报告的 token 数从 0.791M 变为 0.488M，解决数从 277/500 变为 283/500。未给阅读目标时直接返回原内容。[Anthropic 的上下文实践](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)也强调要保留决定和未解决的问题。两者都支持把“需要保留什么”放在压缩比例之前。

- 模型一次声明两次工具调用，下一次请求应有两条匹配回复。正文放不下时，明确标记哪条被省略，已知失败不能伪装成成功。声明本身也放不下时，整组移出，不留半组，不因此重发写操作。
- [Slim](../../craft-slim/README.md) 在长行后仍查找末尾可容纳的文件位置，关键错误装不下就返回清洗后的正文。[OpenCode 的截断实现](https://github.com/anomalyco/opencode/blob/v1.2.10/packages/opencode/src/tool/truncation.ts)展示了预览和按需回读的做法，但有回读能力不等于用户同意保存原文。`--no-save` 不应依赖二次读取才能找到失败位置。
- 工具很多才需要考虑延迟加载。[Anthropic 工具搜索](https://www.anthropic.com/research/advanced-tool-use)和 [OpenAI MCP Atlas 测试](https://openai.com/index/introducing-gpt-5-4/)都针对较大的工具集合。固定的小型只读工具集没有同等收益证据，不引入额外查找请求。

## 区分重试、复测和重复动作

[OpenHands 的停滞检测](https://github.com/OpenHands/OpenHands/blob/0.54.0/openhands/controller/stuck.py)比较动作和观测；[mini-swe-agent 的循环](https://github.com/SWE-agent/mini-swe-agent/blob/v1.17.0/src/minisweagent/agents/default.py)把超时结果反馈给下一步判断。对象键序变化不是新意图，数组换序则可能改变操作。只读请求结果更新时可以继续；写入仍按审批和幂等规则处理，不能让模型靠一个参数自行声明只读。

[RFC 9110 §9.2.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2) 说明非幂等请求不应在结果未知时盲目重放。[§10.2.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3) 定义 `Retry-After` 的秒数和 HTTP 日期两种格式。服务端要求的最短等待超过本地上限时，应把失败交给调用方，而不是提前重发。这个取舍可能减少自动恢复机会。客户端停止等待也不代表服务端没执行或没计费。

Super Code 的独立复测记录用于核对同一失败有没有修复，不是受管计划的批准。即使两边有相同任务号、计划版本和摘要，读取中途换了工作目录也不能沿用原回执。Context 对没有匹配会话租约的情况提前结束，仍需对可能匹配的租约核对工作树、分支、宿主和有效期。

## 怎样证明改动有效

| 合成输入 | 要核对的结果 | 不能据此推断 |
| --- | --- | --- |
| 一次响应按三个内容块写入；第二个块才有缓存字段 | 只算一次，工具观察保留；冲突字段未知 | 宿主只发了一次 HTTP 请求 |
| 一次委派后主会话收到大回复 | 子任务调用数为一，子任务 token 未知 | 委派昂贵或无效 |
| 两条工具结果一长一短，或第一条失败 | 保留配对编号、失败信号和用户目标；检查消息预算 | 模型一定能完成原业务 |
| 同一失败交替使用两种对象键序 | 第二次后停；换参数、改数组顺序或只读结果变化另测 | 所有重试都该禁止 |
| 服务端收完请求后断连；另测短暂限流 | 前者只收一次，后者按允许的时限恢复 | 上游供应商的实际账单 |
| 更换工作树、计划过期，或把回执换成链接 | 不得把旧证据用于新任务 | 其他安全控制已经全部生效 |

[Analyzing and Mitigating Cost-Inefficient Behaviors，表 3 及正文](https://arxiv.org/html/2609.30725v4) 中，一组 DevSkills 实验报告成本下降 41.11%，Pass@1 变化为 +0.17 个百分点，95% 置信区间为 −2.17 到 +2.50 个百分点。这不能证明正确率提高。[Are “Solved Issues” Really Solved Correctly?](https://arxiv.org/html/2503.15223v2) 还发现，877 份原判通过的补丁中有 68 份未通过完整开发者测试。

本地性能比较要固定输入和截止时间，交替运行旧版与候选，分别记录峰值内存、耗时和输出差异。模型收益另做[同条件对照](ai-native-verification-2026-12-31.md)：固定宿主、模型、权限和预算，独立核验最终成果，统计所有失败、重试和返工。人工投入不完整时只能给已知小计，不能报告节省比例。
