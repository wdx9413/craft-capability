# Super Code Policy

配套 [`super-code-design.md`](../docs/design/super-code-design.md) §8.2。策略文件放在项目根的 `.super-code/policy.json`，由 `scripts/init-policy.mjs` 生成。

**先探测再生成。** `node scripts/detect-stack.mjs --root .` 只读项目清单（package.json / pyproject.toml / requirements*.txt / setup.cfg / tox.ini / pytest.ini / pom.xml / build.gradle[.kts] / go.mod / Cargo.toml），打印语言、框架与项目自己声明的 lint / typecheck / test / coverage / build / docs 命令，不安装、不执行任何东西。`init-policy.mjs --detect` 会用它填充 `checks` 与 `stack`；探测不到的项写成 `# TODO` / `null`，不猜。

## 完整字段

```json
{
  "version": 1,
  "tier": "L1",
  "stack": {
    "languages": ["javascript/typescript"],
    "frameworks": ["react", "vite"],
    "typescript": true,
    "packageManager": "pnpm"
  },
  "docs": {
    "glossary": "CONTEXT.md",
    "contextMap": "CONTEXT-MAP.md",
    "adr": "docs/adr",
    "domain": "docs/domain",
    "data": "docs/data",
    "architecture": "docs/architecture",
    "issues": ".scratch",
    "erGenerator": "pnpm run docs:generate"
  },
  "riskOverrides": {
    "minTier": "L1",
    "paths": ["schema/**", "migrations/**", "infra/**", ".github/workflows/**"],
    "topics": ["auth", "permissions", "tenant-isolation", "public-api", "pii"]
  },
  "gates": {
    "requireModelConfirmation": true,
    "requireSeamConfirmation": true,
    "requireTicketApproval": true,
    "requireReview": true,
    "requireHumanMerge": true
  },
  "protectedPaths": ["infra/**", "schema/**", "migrations/**", ".github/workflows/**"],
  "requiredArtifacts": ["CONSTRAINTS.md"],
  "checks": {
    "fast": ["pnpm lint", "pnpm typecheck"],
    "full": ["pnpm test"],
    "docs": ["pnpm run docs:generate --check"]
  },
  "review": {
    "axes": ["standards", "spec"],
    "optionalAxes": ["model-drift", "security"],
    "maxReviewers": 2
  }
}
```

## 字段说明

| 字段 | 作用 | 默认 |
| --- | --- | --- |
| `version` | 策略 schema 版本 | `1` |
| `tier` | 项目默认档位（单次任务可覆盖） | `L1` |
| `stack` | `--detect` 时的语言、框架、TypeScript 标记与包管理器；只作上下文，不参与 gate | 未探测时省略 |
| `docs.*` | 各产物路径；`erGenerator` 是生成命令 | 见上 |
| `riskOverrides.minTier` | 命中风险项时的最低档位 | `L1` |
| `riskOverrides.paths` | 路径命中即升档 | schema / migrations / infra / workflows |
| `riskOverrides.topics` | 主题命中即升档（需 agent 判断） | auth / permissions / PII 等 |
| `gates.requireModelConfirmation` | 模型语义确认是否为硬门 | L0/L1 `false`，L2+ `true` |
| `gates.requireSeamConfirmation` | 写测试前确认 seam | `true` |
| `gates.requireTicketApproval` | 发布 ticket 前确认拆分 | `true` |
| `gates.requireReview` | 合并前必须 review | `true` |
| `gates.requireHumanMerge` | AI 不得自批自合并 | `true` |
| `protectedPaths` | hook 拒绝写入的路径；policy 存在时 hook 以它为准，不再用内置默认值 | infra / schema / migrations / workflows |
| `requiredArtifacts` | 写保护路径前必须存在的产物 | `CONSTRAINTS.md` |
| `checks.fast` | 每次编辑后跑 | lint + typecheck |
| `checks.full` | 任务结束跑 | test |
| `checks.docs` | 派生件一致性 | `docs:generate --check` |
| `review.axes` | 默认 review 轴 | standards + spec |
| `review.optionalAxes` | 可选轴 | model-drift（仅 L2+）、security（命中风险面时） |
| `review.maxReviewers` | 默认 reviewer 数 | 2（L2+ 放宽到 3） |

## 质量门配置

`checks.fast` / `checks.full` / `checks.docs` 由 `scripts/quality-gates.mjs` 实际执行，报告写入 `super-code.quality.v1`。可选的同目录文件：

- `.super-code/quality-budget.json`：指标 baseline 与 ratchet（coverage、lint warnings、bundle size 等）。
- `.super-code/architecture.json`：分层/禁止依赖规则。
- `.super-code/flaky.json`：flaky quarantine 台账（owner + 到期日）。
- `.super-code/quality/history.jsonl`：quality 报告历史，供趋势查看。

接入 CI 与 git hooks：`node scripts/install-quality-ci.mjs --root .`。详见 [`quality-gates.md`](quality-gates.md)。

## 规则

- **每个 gate 拒绝时必须可解释**：输出哪条 policy、为什么、如何申请例外。
- **例外必须有 owner 和到期日**，默认 90 天。
- **收紧要安静，放松要响亮**：放宽 policy 的改动必须在 PR 描述里单独说明。
- 策略文件本身是受保护路径。修改它需要人 review。
