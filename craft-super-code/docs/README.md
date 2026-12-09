# Super Code 文档

本目录放**给人读**的文档。给 agent 按需加载的指令在 `../references/`。

| 文档 | 内容 |
| --- | --- |
| [设计文档](design/super-code-design.md) | 目标、流程、产物登记表、强约束、知识沉淀、封装、评测、落地路线；§15b 对抗 review 处置，§15c 实现记录，§15d 本轮吸收与拒绝 |
| [文档规范](../references/documentation.md) | 中文/英文分工、文档放哪里、推荐目录树 |
| [工程检查基线](../references/engineering-checks.md) | 按触发面加载的安全/稳定性/性能/可观测性/契约/迁移/测试检查 |
| [产物模板](../references/artifact-templates.md) | 21 类产物的模板 |
| [证据阶梯提示词](../references/agent-prompts.md) | 六章理念 + 独立提示词的英文原文/改写 + 中文注释，按阶段可选注入 |

## 给使用者的三个入口

1. **第一次**：`node scripts/init-docs.mjs --root .` 建文档骨架。
2. **每次开始**：`/super-code`，不知道怎么做也行，会先问一类。
3. **看状态**：根目录 `README.md` 的「验证」一节。
