# AI 原生研发验证札记：按需取记忆，用反例验收（2026-12-31）

**建议先试三件事：常驻必要约束，遇到具体问题再取经验；用短规格说明（Spec）写清行为边界；按出错后果加强验证，不按文档长度加流程。** 本次只复核公开原文，未做本地实验。截图只作讨论线索，不作归因或效果证据。

## 什么时候取记忆

[Evaluating AGENTS.md v3，§4.1–4.2、表 2–3](https://arxiv.org/html/2602.11988v3) 在两个 Python 基准上比较仓库上下文文件。相对无文件，模型生成的文件未显著提高解题率，平均推理成本在 SWE-bench Lite 和 CTXbench 上分别增加 20% 和 23%。CTXbench 上开发者提供的文件优于模型生成的文件，但与无文件相比差异不显著。

[VibeMemBench v1，表 1–2](https://arxiv.org/html/2609.23570v1) 特意选取了参考设置下经验有益的 111 个任务。即便如此，12 种模型与记忆系统组合中仍有 11 种解题率不高于关闭记忆时。它测的是任务开始前注入一条检索结果，没测执行中按需查找。

**可试做法：** 借鉴 [OpenAI 的仓库知识索引（We made repository knowledge the system of record）](https://openai.com/index/harness-engineering/) 和 [Anthropic 的混合检索（Context retrieval and agentic search）](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)。入口保留硬约束和索引；不清楚某个行为为何如此时，再查对应决策，核对来源与适用版本。临时查找也会耗时，这两篇是工程经验，不是提效对照实验。

## Spec 可以短，测试要能识别错误

[Addy Osmani，Minimalism for simple tasks](https://addyosmani.com/blog/good-spec/) 建议按复杂度展开规格；[Simon Willison，How to prove it works](https://simonwillison.net/2025/Dec/18/code-proven-to-work/) 建议展示实际运行结果，并确认撤掉实现后自动化测试会失败。[Anthropic 评测指南，步骤 3、5](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) 建议同时覆盖应触发与不应触发的场景，检查实际结果。

**示例：** “同号重试只写一次，异号分别写入，不改返回格式。”从正常入口向空测试库依次提交 A、A、B，逐次回读应有 1、1、2 条。去掉去重逻辑，第二步应失败；若错误地吞掉所有后续请求，第三步应失败。环境没启动不算抓到缺陷。若重复写入会引发扣款，还要在隔离环境检验并发重试和实际账务变化。

- [SWE-bench 补丁研究 v2，§4.2–4.4、表 2 和 8](https://arxiv.org/html/2503.15223v2)：三种工具在 Verified 上通过原评测的 877 个补丁中，260 个与参考补丁有行为差异。人工复核其中 77 个，22 个错误、4 个正确、51 个无法判定。**差异是复核线索，不是错误率。**
- [ExecCritic v1，§3.2、表 2、附录 A.3](https://arxiv.org/html/2609.09133v1)：固定基础修复模型，Verified 解题率从无测试反馈的 61.2% 变为 57.3%（Base-35B 生成测试）或 65.3%（GPT-5.6-sol 生成测试）。生成和修订增加了计算量，不是等算力比较。值得借鉴的是固定反馈用例，另用独立测试验收。

## 如何做同条件消融（未执行）

[poteto 在 Cursor 插件仓库提交的变更，PR #1422](https://github.com/cursor/plugins/pull/1422) 把两件事分开：先把能强制执行的规则放进代码和检查，再对剩下的指令做盲测，逐条去掉，看结果是否变差。这里引用的是公开账号和具体做法，无法确认中文昵称，也没有依据把截图里的观点归给该账号。

1. 选同一批历史任务，包含经验相关、无关、已过期的情形。冻结任务当时的仓库与可用历史，隔离答案和验收用例。固定模型、工具、权限、预算和种子组，每轮重置环境，随机顺序配对重复运行。
2. 每次只改一项：关闭记忆／同库预载／按需查找；等义原始描述／短 Spec；现有必检／必检加已在缺陷版上验证会失败的反例。各组都用同一套隐藏用例判定。
3. 按任务风险分组，报告独立验收通过数与总数、已知坏实现漏检数、正确实现误拒数，以及含检索和重试的耗时与 token 差值。若只是多跑了步骤，或节省成本却漏掉关键错误，不推广；样本不足则保留为假设。
