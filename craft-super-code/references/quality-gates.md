# 可执行质量门

示例中的 TRUNK 取本仓已核对的主干短名，见[仓库分支角色](branch-roles.md)。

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
| `agent-text-audit.mjs` | 盘点 agent-facing 文本、输出盲测协议、给消融结果打分 | scorecard 出现 `delete` 建议时为 1；加 `--advisory` 只诊断不阻断 |
| `usage-report.mjs` | 消费 `craft.usage-host.v1`，汇总 token、按模型/桶、指令注入成本；可选预算 | 预算超限时为 1；加 `--advisory` 只诊断不阻断 |
| `spec-review-check.mjs` | 校验 Goldfish spec review 三份报告、readiness 决定与 spec 批准状态 | 缺报告/结构不全/no-go/未批准 |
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
node scripts/coverage-gate.mjs --coverage coverage/lcov.info --base "origin/${TRUNK:?先核对仓库主干}" --threshold 100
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
node scripts/test-quality-check.mjs --base "origin/${TRUNK:?先核对仓库主干}" --strict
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

Finding 必填：`file`、`severity`（blocker/major/minor）、`trigger`、`consequence`、`evidence`（命令 + 观察结果，或 digest）；`disposition: fixed` 时另需 `recurrence_guard`；建议 `line`、`axis`、`attribution`（introduced/triggered/legacy）。`sc-review` 里的 block/should/note 是人类优先级标签，写进 `review-report.mjs` 时分别映射为 blocker/major/minor；pre-existing 映射为 legacy。

- 同一 `file:line:trigger` 只保留最高 severity。
- `disposition: fixed` 必须带 `recurrence_guard`：一个具体检查（测试/lint/类型/CI）或 `N/A: <原因>`；只修代码不加防复发检查的不能标 `fixed`。
- `summary.recurrence_guards` 统计 `present / explained_na / missing`，便于看「修复有没有变成检查」。
- reviewer 未通过 gold set 校准前，不能把它的“通过”当硬门。
- `review-report` 只证明发现格式与去重，不证明 review 正确。

## 8.1 面向 agent 的文本消融

```bash
node scripts/agent-text-audit.mjs --mode inventory --root . --json
node scripts/agent-text-audit.mjs --mode scorecard --input ablation-scores.json --advisory --json
```

- inventory 扫 `AGENTS.md` / `CLAUDE.md` / `SKILL.md` / commands / references / docs，输出分类、token 估算与 `keep / condense / convert-to-code / delete / ablate` 建议。
- **盲测消融由宿主执行**：脚本只给四步协议，不跑 A/B，不替用户删文本。协议要求同题、同模型、同预算、隐藏对照，且不让被评 agent 自评。
- scorecard 输入为成对的 `with_text` / `without_text` 成功率与 token 数；`gain >= --min-gain` 且样本数达标才建议 `keep`，否则 `delete`，样本不足为 `ablate`。
- 这是 retro/learn 的诊断输入，不是默认合并门；文本晋升仍要人批准。

## 8.2 Token 用量（消费 craft-usage）

```bash
# 先由 craft-usage 的 craft_usage_host_report 取得 craft.usage-host.v1，保存为 JSON
node scripts/usage-report.mjs --input usage-host.json --json
node scripts/usage-report.mjs --input usage-host.json --metric total_tokens
```

- super-code **不解析宿主日志**：去重、缓存口径、字符估算都留在 craft-usage，本脚本只消费它的报告。
- 输出 `super-code.usage.v1`：总 token、按模型/桶、指令注入成本，以及 `super_code` 子集（按 `craft-super-code` / `skills/sc-*` / `commands/sc-*` 路径过滤）。
- 可选 `--max-total-tokens` / `--max-output-tokens` / `--max-instruction-tokens` / `--max-super-code-instruction-tokens`；默认只诊断，`--advisory` 时不阻断。
- `--metric` 输出单个数字，可直接配 `quality-budget.mjs` 的 `extract: {"kind":"number"}`。
- **口径**：token 数 ≠ 成本（cacheRead 约 0.1x）；指令注入是 `ceil(chars/chars_per_token)` 估算；super-code 的 skill 调用没有独立 plugin 归因，不能给出每个 skill 的精确 token。

## 8.3 确定性规则转换

重复出现的提示词规则应按顺序寻找执行点，而不是继续往 AGENTS.md / skill 里加字：

1. 能否用类型/编译期约束表达？→ `type`
2. 能否用 lint / 静态检查表达？→ `lint`
3. 能否用测试 / 属性测试表达？→ `test`
4. 能否用 CI / 脚本门表达？→ `ci`
5. 能否用 hook 拦截？→ `hook`
6. 都不行 → `manual_gate`，并记录为什么必须由人判断

`agent-text-audit.mjs --mode inventory` 会给出 `deterministic_rule_candidates`（含 `file:line`、规则摘要、建议 `check_kind`），但这只是候选：转换后要做盲测消融，确认移除原提示词不会造成行为回归，才删文本。判定「抽象好不好、命名对不对、关系是否合理」仍属于人。

## 8.4 Goldfish spec review

```bash
node scripts/spec-review-check.mjs --spec .tmp/craft/<effort>/spec.md \
  --reviews .tmp/craft/<effort>/reviews/spec-review --json
```

- 协议见 `references/spec-review-protocol.md`：comprehension → gaps → readiness 三段式，fresh-context 由宿主保证。
- 脚本只验证报告形状、`Decision: go/no-go` 与 `Spec approval: approved`，不证明评审质量或 fresh context。
- 跨模块变更 / 用户要求 EGM、Goldfish、先审方案时启用；批准前不进入 `sc-tdd`。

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
