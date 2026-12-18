# Local delivery tools

Invoke with node <plugin_root>/bin/<tool>.mjs. Use --root DIR and --json for automation.

- craft-git worktree SLUG [--type feat|fix] [--base REF] creates an isolated branch. Inspect the patch from stage --files a,b --preview. Supply the reviewed hash with stage --files a,b --expected-digest HASH. For mixed ownership or partial staging stop for review. Never force a checkout. history FILE[:START-END] reads commit subjects. merge-preview TARGET [--local] tests Git conflicts only. Recheck target, test the merged result and obtain permission before any target push. evidence --task-id ID [--out PATH] validates recorded results.
- craft-contract --base TARGET [--strict] checks SQL, docs and exported names. Review repository command declarations before authorizing --allow-commands. Exit 0 checks passed, 1 findings, 2 usage, 3 incomplete.
- craft-diagnose env checks local readiness. analyze --log FILE or stdin groups errors. hypothesis add --text TEXT --task-id TASK, list, confirm/reject --id ID --evidence REF. Use craft-ctx distill --task TASK to review confirmed causes. Keep private data out of hypotheses and logs.
