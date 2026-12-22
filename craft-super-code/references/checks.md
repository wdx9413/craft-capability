# Checks for both modes

1. Establish a baseline, run pre-plan `craft-clarify` checks (auto-pass when clear, pause on material ambiguity), and state acceptance criteria. Auto is default within authorized scope; explicit manual mode waits for plan and acceptance approval.
2. For changed contracts inspect callers, compatibility and tests. For shared state, schema or concurrency include rollback, failure and race scenarios. Review protected paths and sensitive data boundaries.
3. Reproduce, implement, run project checks and `craft-verify --anti-gaming`, measure executable diff line and branch coverage. Check DDL when applicable.
4. Confirm the review endpoint is authorized for the diff. Select a model with `--model ID` when multiple local models exist. Default diff covers unstaged tracked edits only. Use `--staged` for staged changes and `--base REF` for commits. Account separately for untracked files. Never count empty, truncated or unavailable reviews as complete.
5. Mandatory isolated diff review: `node "<plugin_root>/bin/craft-review.mjs" --req "<3-5 sentence requirement>"`. Fix any of the 8 high-risk defect categories (including Security & Database/RDS/DBProxy) until LGTM.

## 3-Strike Circuit Breaker
For partial task usage after verification, run `node "<plugin_root>/bin/craft-delivery.mjs" measure --task-id ID --host HOST --usage FILE` on a local transcript containing explicit task IDs.

If `craft-verify.mjs` exits with code 3 (same error hash 3 times), STOP editing and output:
1. Summary of the 3 attempted fixes
2. Root-cause hypothesis
3. Decision branch for human approval
