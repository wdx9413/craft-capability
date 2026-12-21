# Spec review protocol（Goldfish 精简版）

来源：Google `elephant-goldfish-model` 的核心理念。这里只吸收可验证的部分，不复制七视角 brainstorm、十评审流水线或宿主绑定。

## 三个角色

| 角色 | 上下文 | 职责 |
|---|---|---|
| Elephant（起草者） | 深上下文：`sc-grill` / `sc-model` / `sc-spec` 的产物与对话 | 探索问题、起草 spec |
| Goldfish（评审者） | 只拿 spec + 被引用的产物；**不看起草对话** | 找未声明假设、含糊需求、实现风险 |
| Human | 目标、约束、取舍 | 解决 findings，批准 spec 后才允许编码 |

**fresh-context 是宿主纪律**：脚本只能检查报告是否存在、是否有 go/no-go，不能证明评审者真的没有看过起草对话。宿主应显式启动新会话/新 agent；做不到就明确写 `unavailable`，不要伪造 Goldfish 评审。

## 触发条件

- 默认：局部改动 跳过。
- 跨模块变更：建议执行；用户要求「EGM / Goldfish / 先审方案 / spec review / 评审设计文档」时强制启用，即使任务较小。
- spec 未批准前禁止进入 `sc-tdd` / 生产代码编辑；spec review 阶段只写 `.tmp/craft` 下的评审报告。

## 三段式评审

| 阶段 | 报告 | 要求 |
|---|---|---|
| 1. Comprehension check | `spec-comprehension.md` | 用自己的话复述目标、范围、架构意图与验收；复述不出来说明文档含糊 |
| 2. Adversarial gap review | `spec-gaps.md` | 列出未声明假设、边界条件、隐藏依赖、与已有模型/CI 不一致；逐条给位置与证据 |
| 3. Implementation readiness | `spec-readiness.md` | 逐项核对 seam、文件边界、测试/proof、单向门、模型盘点、依赖；结论 `Decision: go` 或 `no-go` |

每段在独立上下文运行；读同一份 spec 与引用产物。**人解决 findings 后，spec.md 写 `Spec approval: approved`**；未写则不算批准。

## 机械校验

```bash
node scripts/spec-review-check.mjs --spec .tmp/craft/<effort>/spec.md \
  --reviews .tmp/craft/<effort>/reviews/spec-review --json
```

exit 0 = 三份报告齐全、结构合规、readiness 为 go、spec 已批准；exit 1 = 缺项/no-go/未批准；exit 2 = usage/IO。

这份校验只证明工件形状与批准状态，不证明评审质量，也不证明 fresh-context。报告质量与取舍仍由人负责。
