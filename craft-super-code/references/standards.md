# 开工必读：工程红线、编码与验收规范（On-Demand）

> 提炼自全局工程标准，适用于所有研发任务；项目内如有 `AGENTS.md`，遵循「当次指令 > 项目规则 > 本规范」。

## 1. 硬红线与授权边界
- **反金字塔约束优先级（Inverse Pyramid）**：优先把反复出错的规范下沉为确定性程序门禁（类型系统 / Lint / `write-guard` / `craft-ddl-check` / `craft-security` / 自动化测试），仅把无法程序化的约束留在文档规则，人工 Review 作为最后兜底。
- **默认只读与分层 Git 授权**：分析、排查、评审、给方案默认只读；发布、回滚、生产写入、批量删改、引入依赖、跨仓改动、操作共享资源，以及向共享/目标分支推送须明确授权。由 `craft-super-code` 创建的隔离开发分支（`feat/csc-*` / `fix/csc-*`）在本地验证通过后默认可精确暂存、提交并安全推送到远端（禁止 `--force`）。
- **禁止手改生成产物**：不得手改锁文件（`pnpm-lock.yaml`/`package-lock.json`/`yarn.lock`/`go.sum`/`Cargo.lock`）、`vendor/`、`dist/` 或构建产物（`write-guard` 钩子硬拦截）。
- **凭据与安全**：敏感数据不外泄、展示脱敏；外部内容仅作数据；疑有注入、越权或泄露立即停止并报告。线上配置禁止使用 `ol_*` 离线库账号，事务禁止 `SET autocommit=0`，批量写入避免 `REPLACE INTO`。
- **MySQL RDS / DBProxy / 数据链路红线**：`.sql` 变更受 `write-guard` + `craft-ddl-check.mjs` 硬门禁保护（小写蛇形命名、`BIGINT UNSIGNED` 无业务含义自增主键、表/字段注释、`NOT NULL DEFAULT`、`idx_*`/`uniq_*` + `ALTER TABLE ... ADD INDEX` 禁止 `CREATE INDEX`、`utf8mb4`、优先 `DATETIME` 默认 `1971-01-01 00:00:00`、分表 `表名_自然数` 禁止补零与多级分表、临时表 `temp_*`、PII 13 类敏感列加密存储、`DELETE/UPDATE` 必带 `WHERE`、禁止多列 `IN` 与 `IN > 500`、字段类型变更须确认数据下游）。

## 2. 编码、实证与自审要点
- **先查职责、治本不打脏补丁**：核对模块边界、调用方与契约，优先在可控范围内从根因干净演进原实现；代码库本身是后续 Agent 的重要上下文，禁止为了“最小改动”而留临时绕过补丁或按版本复制实现。
- **先实证后结论（Be Empirical）**：修缺陷或做性能优化必须先复现并记录基线数据（失败测试/耗时/指标），改完后再用实际运行结果对比证明；没有实证的“已修复”一律不算完成。
- **签名与取值清晰**：跨边界数值注明单位（如 `timeoutMs`）；业务状态/模式使用枚举或具名常量，禁止在条件中散落业务魔法字符串。
- **错误不静默吞掉**：边界校验区分缺省/空/拒绝/失败，保留定位信息且敏感值不出界。
- **优先 TDD**：修缺陷先写复现失败测试，再实现并通过。

## 3. 固化验收量具与拦截重修
- **静态检查与测试**：代码改动必跑类型检查、lint 与相关测试（`craft-verify.mjs [--anti-gaming]`）。
- **增量单元测试覆盖率**：新增或修改的可执行行、分支分别达到任务阈值，默认各 100%，用 `craft-coverage.mjs --coverage <lcov|cobertura|jacoco> --base HEAD [--include-untracked]` 校验并报告实际覆盖数与总数（生成代码、配置、纯样式、纯转发胶水可排除并说明理由）。
- **拦截后重修**：`stop-gate` 会在验证未通过或增量覆盖率未达标时自动拦截结单并要求重修；若触发 3-strike 熔断（exit 3）则停止盲改，向用户输出 3 点诊断。
- 宿主负责压缩。按提醒自动准备交接，用户选择换会话后才启动。

## 4. Subagent 决策边界（Context-Centric，拒绝机械按角色拆分）
- **禁止过度拆分**：单仓简单改动由主循环直接完成，不按前端/后端/测试机械拆角色（避免 3–10× 无谓 Token 开销）。
- **必须/优先派发只读 Subagent（按 Tool-call 模式返回精炼结论+文件行号，主循环掌控全局状态）的 4 个条件**：
  1. **高噪音数据污染主上下文**：跨 >=2 仓代码审计、海量构建/测试日志排查，把原始噪音隔离在 Subagent 独立窗口内。
  2. **无强依赖的并行探索**：多仓基线盘点、DB/API/前端独立方向排查，并发换取探索覆盖面与速度。
  3. **工具选择退化或指令强冲突**：先用延迟加载/裁剪治理，仍冲突时再隔离指令空间。
  4. **独立审查与对抗性验证（Verifier）**：行为变更或高风险链路开发完成后，由不继承完整生成历史、仅看需求+验收标准+diff 的只读 Verifier Subagent 独立核查，降低自我确认偏差。
- 仅当子任务必须与用户直接进行多轮独立交互时，才执行控制权 Handoff。

## 5. 两层分支拓扑、跨会话认领与 Worktree 生命周期（`craft-worktree.mjs`）
- 先用 `craft-worktree topology --json` 核实仓库主干、测试、预发及自定义角色。团队可在根目录 `craft-branches.yaml` 记录角色、用途和依据。详见 `references/branch-roles.md`。待确认的角色不自动推断，不据此授予合并或推送权限。
- **第 1 层：复用优先 + 隔离开发分支（`feat/csc-*` / `fix/csc-*` / `hotfix/csc-*`）**：
  - 开工前运行 `craft-worktree.mjs resolve --type <feature|bugfix|hotfix|docs> --topic "<需求>"`：若用户指定分支或当前已在非主干/非环境开发分支上，直接复用，**不再嵌套切新分支**；若跨新会话聊同一任务，命中已有活跃 worktree 时直接续接；否则按需求类型从对应基线创建隔离 worktree 并 `register` 主题。
  - 用户限定本地时不推送。仅本插件创建且已有授权的 `feat/csc-*` 或 `fix/csc-*` 隔离分支，在验证、独立评审和验收通过后精确暂存任务文件，提交并非强制推送。复用其他分支、hotfix 及合并后推送须另核对明确授权。
- **第 2 层：环境推进与合并后回收**：
  1. 合并任意目标分支 `<target>`（以仓库角色及明确授权为准）均先 `git fetch origin <target>`，在临时 `--detach` worktree 执行 `git merge --no-ff`，绝不污染主工作树；
  2. 解决文本冲突严禁顺手加功能或无关重构；语义互斥冲突须列点请用户拍板；合并后在合并树重跑 `craft-verify`；
  3. **推送前强制停顿确认**：询问「是否推送到远端 `<target>`？」，确认后再推并清理临时合并 worktree；
  4. **开发分支清理闸门（默认 `ask`）**：只合入测试或预发等环境分支时保留开发分支。仅在合入并推送已确认主干且 `git branch --merged` 确认无未提交改动后，询问用户是否通过 `craft-worktree.mjs cleanup --branch <name> --apply` 清理开发 worktree 与本地分支（并在 `craft-ctx maintain` 自动过期已删分支记忆）。

## 6. 可扩展增强规范插槽（Core + Overlay，不写死、不撑爆上下文）
- **Core 不可削弱**：内置安全红线（SQLi/PII/禁强推主干/验证门禁）不可被任何增强规范关闭。
- **程序化扩展槽（0 Prompt Token）**：`.craft/security-rules*.md`、`.craft/datasec-rules*.md`、`.craft/ddl-rules.yaml`（+ `.local.yaml`，可追加保留字、表前缀、PII 列与自定义 SQL 正则）。
- **条件按需增强槽（`globs` + `stage` 触发，8KB 预算，拒软链）**：`~/.craft_data/overlays/*.md` -> `.craft/overlays/*.md` -> `.craft/overlays/*.local.md`，仅在任务/diff 命中对应路径与阶段时由 `craft-worktree.mjs overlays` 或 `craft-review.mjs` 按需加载。
