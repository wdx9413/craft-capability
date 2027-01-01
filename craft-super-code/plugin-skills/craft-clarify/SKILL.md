# craft-clarify

处理软件需求、契约和领域术语。`sc-grill` 与本技能共用 [研发需求澄清](references/clarify.md)，执行一次即可。用户只要求澄清时交回结论，不启动实现。已有通用澄清结果时只补研发缺口。

1. 查仓库规则、术语表、契约、源码和测试。先比较复用、简化和保持现状，必要时再提出方案。核对一个正常场景和一个会改变预期的反例。
2. **Clear (no material decision gap)** 时直接沿用事实和明确假设。**Ambiguous** 时仅暂停受影响的步骤，由主助手给出取舍和建议。独立问题同轮问（all mutually independent frontier questions in one round），已答或待答的不重问。用户要求逐题讨论时遵从。
3. 把确认的目标、非目标、术语、场景和未决项交给当前研发流程。文档按项目约定和授权增量更新，不手改派生文件。
