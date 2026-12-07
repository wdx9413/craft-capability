# Eval fixtures

Placeholder for per-skill fixture projects. Each execution eval runs against a minimal, self-contained repo state under `evals/fixtures/<skill>/` (schema, docs, and code the skill needs to inspect or modify). Keep fixtures small and deterministic.

`generate-docs/` is the one fixture that is wired up today: `scripts/test-generate-docs.mjs` runs the generator against `generate-docs/schema.sql` and byte-compares with `generate-docs/expected/`, plus the rejection fixtures in `unsupported/` and `no-tables/`.
