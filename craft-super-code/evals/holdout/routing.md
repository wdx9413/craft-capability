# Held-out routing set

`routing.json` in this directory is a **frozen** confirmation set for the Tier 2 lexical router. It exists because design §10.7 rule 7 requires a description-optimization loop to be confirmed on queries that never entered the loop.

## Rules

1. **Never tune against this file.** If a prompt misses, do not edit a skill description to make it pass. That converts the only uncontaminated signal into more training data.
2. **Never copy a prompt from here into `evals/cases/*.json`.** Those files are the train set.
3. **Measure, then record.** `node scripts/run-holdout.mjs` prints the result; the current result is recorded below and in design §15c.

## Why a miss is not automatically a bug

The router is TF-cosine over a mixed English/CJK tokenizer (`scripts/lib/lexical.mjs`). It matches shared surface forms, not meaning. A prompt that names the *concept* without any of the description's vocabulary will miss — for example "客户说的会员和我们系统里的会员是不是一回事" has no term-alignment vocabulary at all, so `sc-grill` scores ~0. That is a limitation of the proxy, not evidence that the skill description is wrong. The real gate is Tier 2.5 (does a real agent invoke the skill), which is not implemented yet.

## Current result (2026-12-07, shipped descriptions)

```
Holdout rank-1: 9/14 = 64.3%  (floor 60%, reported only)
Holdout top-3: 12/14 = 85.7%
```

Misses:

| Prompt | Expected | Got |
| --- | --- | --- |
| 这活到底算不算需要走完整流程 | sc-classify | rank 3 |
| 客户说的会员和我们系统里的会员是不是一回事，先统一说法 | sc-grill | rank 5 |
| 把已经谈好的东西落成一份文档，列清楚验收条件 | sc-requirements | rank 2 |
| 这段逻辑先写个会失败的测试，再补实现 | sc-tdd | rank 2 |
| 把这次踩的坑记下来，附上出处，别乱写规则 | sc-learn | rank 5 |

For comparison, the train set (`evals/cases/`) scores 70/70 = 100% at the same moment. The gap is the honest measure of how much the train number is inflated by the tuning loop.

## Adding prompts

Add them **once**, before measuring, and only from phrasing you have not already seen a ranking for. If you look at a miss and then rewrite the prompt, you have contaminated it; throw it away and write a new one.
