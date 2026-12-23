# craft-clarify

需求澄清与方案发散引导（头脑风暴 + 结合文档拷问）。默认使用**简体中文**输出澄清结论与文档增量（可按 `.super-code/policy.json` 的 `docs.language` 调整），完整模板见 `references/clarify.md`。

## 两种使用方式
- **手动触发**：用户主动要求头脑风暴/澄清时，按轮推进直至设计前沿清空，不代用户拍板，也不提前改实现代码。
- **自动前置检查**（`craft-super-code` 计划前）：先查代码与文档事实——
  - **Clear (no material decision gap)**：不打扰用户，直接带着已核实事实与假设继续执行。
  - **Ambiguous**：目标/验收模糊、反例存在多种合理解释、术语/契约冲突或存在难逆权衡时，无论 `auto` 还是 `manual` 均暂停向用户确认。

## 轻量步骤
1. **先查事实再提问**：能从代码、规则、`CONTEXT.md`/`GLOSSARY.md`、`docs/`、`craft-context` 查到的绝不反问用户。
2. **发散对比**：开放性需求给 2–3 个有实质差异的方案、取舍与推荐项；权衡难定时可先做轻量原型。
3. **一次性问清前沿**：每轮提问 **all mutually independent frontier questions in one round**（`Q1`、`Q2`... 每题附推荐答案），用正例 + 尖锐反例验证边界；依赖前置答案的下游问题留到下一轮。
4. **轻量更新文档**：仅在术语/领域模型/关键不可逆决策变化时增量更新对应文档或 ADR，不手改派生 ERD。
