# Checks for both modes

1. Establish a baseline, run pre-plan `craft-clarify` checks (auto-pass when clear, pause on material ambiguity), and state acceptance criteria. Auto is default within authorized scope; explicit manual mode waits for plan and acceptance approval.
2. For changed contracts inspect callers, compatibility and tests. For shared state, schema or concurrency include rollback, failure and race scenarios. Review protected paths and sensitive data boundaries.
3. Reproduce, implement, run project checks and `craft-verify --anti-gaming`, measure executable diff line and branch coverage. Check DDL when applicable.
4. Confirm the review endpoint is authorized for the diff. Select a model with `--model ID` when multiple local models exist. Default diff covers unstaged tracked edits only. Use `--staged` for staged changes and `--base REF` for commits. Account separately for untracked files. Never count empty, truncated or unavailable reviews as complete.
5. Follow the approved plan and applicable smart review policy. When independent review is required, use `craft-code-review` or an authorized isolated `node "<plugin_root>/bin/craft-review.mjs" --req "<3-5 sentence requirement>"`. Fix verified findings within scope and recheck the new diff. An unavailable reviewer blocks any mandatory review.

## 验证记录与项目经验

- 命令名是简称。没有加入 PATH 时，在目标项目运行 `node "<Super Code 插件目录>/bin/craft-verify.mjs"` 或 `node "<Context 插件目录>/bin/craft-ctx.mjs"`，后接对应参数。不同插件根目录不能混用。
- 同一个真实任务保持 `SC_TASK_ID` 不变。保留能失败的用例，修复后以同一入口和用例执行 `--mode test --anti-gaming --cmd "…"`。同名测试替换输入、通过别的测试都不算恢复。原专项文件保持不变，新增边界另跑。测试条数、行为证据、回执和知识晋升分别核实。Python `-m unittest` 的非空、未跳过结果可作为测试执行证据，不等于行为断言已绑定。
- 在另一项真实工作中，核对经验修订和边界后才用 `craft-ctx use --id ID --action ACTION`；专项复验增加 `--ctx-use-id USE_ID`，再用 `craft-ctx feedback --from-verify --json` 和 `craft-ctx history --id ID --json` 检查 `skipped`、修订与计分。重跑同一改动不是独立证据，实际效果留给独立样本验证。

## 3-Strike Circuit Breaker
For partial task usage after verification, run `node "<plugin_root>/bin/craft-delivery.mjs" measure --task-id ID --host HOST --usage FILE` on a local transcript containing explicit task IDs.

If `craft-verify.mjs` exits with code 3 (same error hash 3 times), STOP editing and output:
1. Summary of the 3 attempted fixes
2. Root-cause hypothesis
3. Decision branch for human approval
