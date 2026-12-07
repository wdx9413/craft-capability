# 可执行质量门

配套 [`gates.md`](gates.md) 与设计 §8。本文件把“声明了但没人执行”的门变成脚本。所有脚本零依赖、只读或只写 `.super-code/`，命令来自项目自己的 policy，不打包 linter。

## 脚本一览

| 脚本 | 作用 | 默认失败条件 |
| --- | --- | --- |
| `quality-gates.mjs` | 执行 `policy.checks.fast/full/docs`，输出 `super-code.quality.v1` 报告 | 任一命令非 0 |
| `quality-budget.mjs` | coverage / lint warning / bundle size 等指标的 baseline ratchet | 指标低于/高于 baseline 且无有效例外 |
| `coverage-gate.mjs` | 解析 lcov / Cobertura / JaCoCo，按 git diff 计算 changed-line 覆盖率 | 低于 `--threshold` |
| `flaky-quarantine.mjs` | 同 commit 复跑 N 次，登记 flaky 的 owner 与到期日 | 检测到 flaky（未 record）或 quarantine 过期 |
| `test-quality-check.mjs` | 扫描新增测试里的 `.skip`、空断言、sleep、snapshot-only | `--strict` 时任一发现 |
| `mutation-gate.mjs` | 读 Stryker JSON / PIT XML，按阈值与 baseline 卡 mutation score | 低于阈值或 baseline |
| `architecture-check.mjs` | 按 `architecture.json` 检查 TS/JS、Python、Java 的禁止依赖 | 任一违规 |
| `docs-drift.mjs` | 断链、`Last verified` 过期、缺 Status/Owner | 断链；`--strict` 时含过期 |
| `review-report.mjs` | 校验 review finding 三要素、去重、按 severity 汇总 | 字段非法或 `--fail-on` 命中 |
| `reviewer-calibration.mjs` | 用 gold set 计算 reviewer 的 recall/precision | 低于阈值 |
| `quality-trend.mjs` | 把 quality 报告追加到 JSONL 并看趋势 | 报告/历史非法 |
| `learnings-aggregate.mjs` | 跨项目聚合 learning record、重复 fingerprint、过期候选 | `--strict` 时重复或过期 |
| `affected-packages.mjs` | monorepo 变更文件 → 包 → 传递依赖方 | 无 workspaces 时 exit 2 |
| `install-quality-ci.mjs` | 把上述脚本 vendored 到 `.super-code/ci/`，写 GitHub Actions 与 git hooks | 写入失败 |

## 1. 质量门

```bash
node scripts/quality-gates.mjs --mode all --check --report .super-code/quality-report.json
```

- `fast`：每次编辑后；`full`：任务结束；`docs`：派生件一致性。
- `# TODO` 与空命令记为 `skipped`，不执行。
- 报告 schema `super-code.quality.v1`：`summary`、每条命令的 `exit_code`/`duration_ms`/截断输出。
- 只有 `--check` 与不带 `--check` 的退出语义相同；`--check` 是给 CI 的显式意图。

## 2. 指标 ratchet

`.super-code/quality-budget.json`：

```json
{
  "schema": "super-code.quality-budget.v1",
  "metrics": [
    {
      "id": "coverage-lines",
      "command": "pnpm test -- --coverage",
      "extract": { "kind": "regex", "pattern": "Lines\\s*:\\s*([0-9.]+)" },
      "direction": "higher_is_better",
      "baseline": 85,
      "tolerance": 0,
      "owner": null,
      "expires_at": null
    }
  ]
}
```

- `extract.kind`：`regex`（第一个捕获组）、`json`（点路径）、`number`（第一个数字）。
- 首次用 `--update` 记录 baseline；之后默认检查。
- 回归时只有 `owner` + 未来 `expires_at` 的有效例外才放行；过期例外失败。
- **收紧要安静，放松要响亮**：改 baseline 必须在 PR 里单独说明。

## 3. Changed-line 覆盖率

```bash
node scripts/coverage-gate.mjs --coverage coverage/lcov.info --base origin/main --threshold 100
```

- 支持 lcov、Cobertura XML、JaCoCo XML。
- 只统计 diff 新增行；没有覆盖记录的行按未覆盖处理。
- 这是“增量门”，不是全仓覆盖率目标；全仓趋势用 quality-budget。
- **CI 前提**：默认 `--base HEAD~1`，浅克隆（`fetch-depth: 1`）会失败。workflow 里用 `actions/checkout@v4` 的 `fetch-depth: 0`，或显式传 `--base origin/<base-ref>`。

## 4. Flaky 隔离

```bash
node scripts/flaky-quarantine.mjs --command "pnpm test" --runs 10 --record --owner @desean
node scripts/flaky-quarantine.mjs --check
```

- 同一 commit 复跑，既有通过又有失败即 flaky。
- 记录写到 `.super-code/flaky.json`，含 `owner`、`created_at`、`expires_at`（默认 14 天）。
- `--check` 对未过期条目放行、对过期条目失败；不删除、不静默重跑。

## 5. 测试有效性

```bash
node scripts/test-quality-check.mjs --base origin/main --strict
node scripts/mutation-gate.mjs --report reports/stryker.json --threshold 80
```

- `test-quality-check` 是启发式提示，不是证明；`--strict` 才作为门。
- mutation gate 只读报告，不内置 mutation 引擎；按影响在 CI 中启用。

## 6. 架构适应度

`.super-code/architecture.json`：

```json
{
  "schema": "super-code.architecture.v1",
  "rules": [
    { "id": "ui-must-not-import-db", "from": ["src/ui/**"], "to": ["src/db/**"], "allow": false }
  ]
}
```

- `from` 匹配源文件；`to` 匹配解析后的相对路径或包名。
- 支持 TS/JS `import`/`require`、Python `import`/`from`、Java `import`。
- 违规输出 file:line 与 import，默认 exit 1。

## 7. 文档漂移

```bash
node scripts/docs-drift.mjs --strict
```

- 检查 `docs/**`、`CONTEXT.md`、`CONSTRAINTS.md`、`DOD.md` 的相对链接。
- `Last verified` 超过 90 天记为 stale；`--strict` 时 stale 也失败。
- 与 `check-artifacts.mjs` 分工：后者查 §7.2 登记表，本脚本查全仓链接与新鲜度。

## 8. Review 证据

```bash
node scripts/review-report.mjs --input findings.json --fail-on blocker --output review.json
node scripts/reviewer-calibration.mjs --gold gold.json --reviewer reviewer.json
```

Finding 必填：`file`、`severity`（blocker/major/minor）、`trigger`、`consequence`；建议 `line`、`axis`、`attribution`。

- 同一 `file:line:trigger` 只保留最高 severity。
- reviewer 未通过 gold set 校准前，不能把它的“通过”当硬门。
- `review-report` 只证明发现格式与去重，不证明 review 正确。

## 9. 趋势与学习

```bash
node scripts/quality-trend.mjs --report .super-code/quality-report.json
node scripts/learnings-aggregate.mjs --roots ../proj-a,../proj-b --strict
```

- `quality-trend` 追加到 `.super-code/quality/history.jsonl`，看通过率变化与失败命令。
- `learnings-aggregate` 按 fingerprint 聚合跨项目记录；重复、过期、跨项目候选都显式列出。

## 10. 接入 CI 与 git hooks

```bash
node scripts/install-quality-ci.mjs --root . --dry-run
node scripts/install-quality-ci.mjs --root .
```

- 把脚本复制到 `.super-code/ci/`（含 `lib/quality.mjs`）。
- 写 `.github/workflows/super-code.yml`：quality-gates、quality-budget、architecture-check、docs-drift。
- 写 `.git/hooks/pre-commit`（fast）与 `pre-push`（full）；已存在的 hook 不覆盖，除非 `--force`（会备份）。
- 不想用 hook 时删掉对应文件即可；`--no-verify` 仍是逃生口，但应在 review 中解释。

## 11. 边界

- 这些脚本**不保证代码质量**；它们只执行项目自己声明的检查并记录证据。
- 不打包 linter、不做 OS 沙箱、不替代人工 review。
- 阈值、baseline、规则文件都是项目配置，必须由人 review 后修改。
- 机械检查优先用脚本；LLM judge 只用于“建议是否有证据”这类语义判断。
