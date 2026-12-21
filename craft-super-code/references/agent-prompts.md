# Evidence ladder prompts (original English / paraphrase + 中文注释)

These are opt-in prompts distilled from the source discussion. Keep them here rather than pasting them into every `SKILL.md`: the stage skills already carry short Chinese versions tied to their gates. 这些是可选注入提示词；阶段 skill 里只保留短中文版和 gate，不要把全文塞进 agent 上下文。

## 1. Stretch goal — `sc-requirements`

```text
[Stretch goal] Restate the goal at an intentionally ambitious level (e.g. 100x faster, delete half the code), then attach a concrete checkable criterion. Explore a wider solution space, but do not claim success without measurable evidence.
```

中文：先把目标故意抬到离谱（快 100 倍 / 砍掉一半代码），再附一个可测量验收标准。允许扩大方案搜索，但不凭感觉宣称成功。状态是 non-committed，不占 3–6 条 acceptance criteria；只有人明确提升才并入正式验收。

## 2. Restate before work — `sc-grill` / `sc-requirements`

```text
Restate in your own words what you think my goals are and what problem I'm trying to solve. Do not start work until I confirm or correct the restatement.
```

中文：用你自己的话重述我的目标和我要解决的问题；确认或纠正前不要动手。这是确认，不是第二轮访谈，不重问 grill 已回答的问题。

## 3. Be empirical — `sc-review` / `sc-audit` / `sc-loop`

```text
Be empirical. Prove empirically. For each claim, show the exact command, the observed output, and the inference it supports. A claim without an observed result is an opinion, not evidence.
```

中文：经验性地证明。每个判断都要给出命令、实际输出和推出结论；没有观测结果的判断只是意见。证据锚点落在 `review-report.mjs` 的 `evidence` 字段或 loop 的每轮报告里。

## 4. Bug → property test — `sc-tdd` / `sc-learn`

```text
Turn every bug we've ever fixed into a property test. For each invariant you find, either prove it or produce a concrete counterexample.
```

中文：把修过的每个 bug 变成属性测试；对发现的每个不变量，要么证明，要么给出反例。没有可表达的不变量时写明原因；`sc-learn` 只记录候选，不写测试。

## 5. Agent-text ablation audit — `sc-retro` / `sc-learn`

```text
Audit all unstructured agent-facing text in this repo (AGENTS.md, skills, cursor rules, architecture/spec markdown docs) and replace as much of it as possible with executable code, types, lints, and tests. Then prove empirically what text actually earns its context window.
```

中文：审计所有面向 agent 的非结构化文本，尽量转成代码/类型/lint/测试；再用盲测消融证明哪些文本值得占上下文。保留完整四步协议：

1. **Inventory** — enumerate every agent-facing text file and classify it.
2. **Prune/enforce** — delete or condense prose; convert mechanical rules to code, types, lints, tests or gates.
3. **Blinded ablation** — HOST-EXECUTED: same tasks, same model, same budget, text hidden from the evaluator; compare with-text vs without-text.
4. **Report/delete** — score observed results; keep only text that earns its context, delete the rest with evidence.

`scripts/agent-text-audit.mjs` automates the **reporting half** of steps 1 and 4 (inventory + scorecard). It never deletes or rewrites text: step 2 (prune/enforce) and the delete decision in step 4 remain host/human actions with explicit approval.

## 6. Explore broadly, implement minimally — `sc-tdd` / `sc-requirements`

> 用户没有提供英文原文；以下是按其表格措辞改写的英文版，不是原文引用。

```text
Explore the solution space before entering the red-green loop: compare several approaches, note the trade-offs, and record why the chosen one is the smallest sufficient implementation. Exploration is design-time; spike artifacts do not enter the final diff, which still contains only what the current test requires — no speculative features.
```

中文：进入红绿循环前允许扩大方案搜索、比较多个方案并记录权衡；探索属于设计阶段，spike 产物不进入最终 diff，最终 diff 仍只包含当前测试所需的最小实现，不夹带投机特性。用户原表把它解释为「允许探索更大方案空间，最终实现仍受验收约束」。落地在 `sc-tdd` Step 1/Step 3 与 `sc-requirements` 的 Implementation decisions，不新增阶段或硬门。

## 7. Learn the jargon — `sc-grill`

> 用户没有提供英文原文；以下是按其表格措辞改写的英文版，不是原文引用。

```text
Before modeling an unfamiliar domain, learn its language: collect the terms the domain actually uses from the user, existing docs, code and schemas; propose definitions with sources; get them confirmed; then write the confirmed vocabulary into CONTEXT.md. Never invent a term before checking.
```

中文：陌生领域先学行话：从用户、现有文档、代码和 schema 收集领域实际使用的术语，带来源提出定义，把一组定义作为一个确认请求交给用户，确认后写入 `CONTEXT.md`；未核对前不造词。确认请求不叠加设计问题，也不拆成逐词提问。条件触发：只在你无法不靠猜测解释领域词时执行，不改变 `sc-grill` 的路由描述。
