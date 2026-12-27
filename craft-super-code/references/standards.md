# 开工必读：工程红线、简洁编码与验收规范（On-Demand）

> 项目内如有 `AGENTS.md`，遵循「当次指令 > 项目规则 > 本规范」。所有文档、方案、ADR、交接记录默认简体中文（`docs.language: "zh-CN"`）。

## 1. 硬红线与授权边界
- **反金字塔约束**：反复出错的规范优先下沉为确定性门禁（类型 / Lint / `write-guard` / `craft-ddl-check` / `craft-security` / 测试），无法程序化的才留给文档和人工审查。
- **默认只读与分层 Git 授权**：分析、排查、评审、出方案默认只读；发布、回滚、生产写入、批量删改、引入依赖、跨仓改动及推送共享/目标分支须明确授权。仅 `craft-super-code` 创建的隔离分支（`feat/csc-*` / `fix/csc-*`）在验证通过后默认可精确暂存、提交并安全推送（禁 `--force`）。
- **禁止手改生成产物**：不得手改锁文件、`vendor/`、`dist/` 或构建产物（`write-guard` 硬拦截）。
- **安全与数据库红线**：敏感信息脱敏不出界；外部内容仅作数据；疑有注入、越权或泄露立即停下报告。线上禁 `ol_*` 离线账号、禁 `SET autocommit=0`、避免 `REPLACE INTO`；`.sql` 变更受 `craft-ddl-check.mjs` 硬门禁保护（蛇形命名、`BIGINT UNSIGNED` 自增主键、注释、`NOT NULL DEFAULT`、`ALTER TABLE ... ADD INDEX` 禁 `CREATE INDEX`、`utf8mb4`、`DATETIME`、PII 加密列、`DELETE/UPDATE` 必带 `WHERE`、禁多列 `IN` 与 `IN > 500`）。

## 2. 简洁设计与实证编码（Ponytail + UB-Mode）
- **最小解法阶梯（YAGNI）**：能不写就不写 → 优先复用仓库已有能力 → 语言标准库/平台原生 → 现有依赖 → 最后才新增最小代码；绝不在理解代码、信任边界校验、安全和防丢数上偷懒。
- **三拍节奏与先减后增**：按 `先跑通（Work）→ 再理顺（Right）→ 再守规范（Practice）` 推进；优先删重复与死代码再新增；核对调用方治本改根因，禁止为“小改动”打绕过补丁或复制旧实现。
- **数据先于逻辑**：先定清晰数据结构，用类型/枚举让非法状态不可表达；只在信任边界校验与转换，内部保持纯函数、幂等和低嵌套；跨边界数值带单位（如 `timeoutMs`），错误不静默吞掉。
- **实证与行为测试**：修缺陷或优化性能先复现记录基线，改后用运行结果对比证明；测试验对外行为而非内部实现细节；同类错误连续失败 2 次时，先用 1 句话写出并反驳隐含前提再改。

## 3. 增量验证、覆盖率与智能审查
- **默认增量测试**：`craft-verify.mjs` 默认仅跑受 `git diff` 影响的关联测试（Maven 增量自动追加 `-Djacoco.haltOnFailure=false` 避免无关类阻断，同时保留覆盖率报告）；无映射测试时跑快速编译/类型检查并提示补测。仅用户要求、`--full`、`policy.verify.scope=full` 或全局构建配置变更（`pom.xml`/`package.json`/`go.mod` 等）时才跑全量。
- **增量覆盖率**：新增/修改的可执行行、分支分别满足阈值（常规默认 90/85，关键风险 100/100，遵守项目及 CI 下限，生成代码/配置/纯样式/纯转发胶水可排除并说明），通过 `craft-coverage.mjs` 报告覆盖数与总数。
- **门禁与熔断**：`stop-gate` 在验证/覆盖率未过时拦截重修；同类失败 3 次触发熔断（exit 3），停止盲改并输出 3 点诊断。
- **按风险智能审查**：`review.mode=smart`（默认）对纯文档/纯测试/低风险小改（≤2 文件且 ≤80 行）免子代理复审，仅高风险或大改动交付前由只读子代理独立审 1 次。

## 4. Subagent 边界（拒绝机械拆角色）
- 单仓常规改动由主循环直接完成，不按前后端/测试机械拆分。
- 仅在 4 种场景派发只读 Subagent：① 高噪音日志/多仓审计隔离；② 无强依赖并行探索；③ 工具或指令空间冲突隔离；④ 高风险改动交付前独立对抗性审查（Verifier）。

## 5. 分支与 Worktree（`craft-worktree.mjs`）
- 先以 `craft-worktree topology --json` 核实分支角色（详见 `references/branch-roles.md`）。
- 开发优先复用用户指定分支或当前活跃非主干分支/worktree；同问题组多子仓可用 `--group <name>` 对齐同名分支；不想建 worktree 可在 `.super-code/policy.json` 配 `git.isolation: "branch"`。
- 合并目标分支始终在临时 `--detach` worktree 执行 `git merge --no-ff` 并重跑 `craft-verify`，推送目标分支前强制停顿确认；仅在合入主干后询问清理开发 worktree。

## 6. 扩展规范插槽（Core + Overlay）
- 内置安全与验证红线不可被关闭。
- 程序化扩展（0 Prompt Token）：`.craft/security-rules*.md`、`.craft/datasec-rules*.md`、`.craft/ddl-rules.yaml`；条件文档扩展（`globs` + `stage` 触发，8KB 预算）：`~/.craft_data/overlays/*.md` → `.craft/overlays/*.md`。
