# Craft Slim CLI

`craft-slim -- COMMAND` 压缩差异和长日志，优先展示严重错误并保留退出码。原文缓存统一隔离保存在 `resolveProjectAnchor(root).worktreeTmpDir/slim`，即 `~/.craft_data/projects/<slug>/worktrees/<wtHash>/tmp/slim`（非项目目录落 `~/.craft_data/runtime/ephemeral/<hash>/tmp/slim`），**不在代码仓库或 worktree 中创建 `.craft/`**，默认最多保留 50 份且不超过 7 天。设置 `CRAFT_SLIM=off` 关闭 Hook 改写。

保存开关：Hook 包装的命令默认带 `--no-save`（除非宿主环境设置 `CRAFT_SLIM_SAVE_RAW=1`）；敏感命令（密钥、token、密码、secrets/configmaps、无白名单 `--format` 的 `docker inspect` 等）无论如何都会带 `--no-save`，原始日志不落盘。直接 CLI 调用默认保存（未发现敏感内容时），`--no-save` 禁用保存，`--save` 显式开启保存。

## Hook 行为与边界

- Hook 只包装白名单内的单条只读/检查命令（`git diff|log|status`、`rg/grep/ag`、`ls/tree`、`find`、`pytest/eslint/tsc`、测试构建类、`kubectl get|describe|logs`、`docker ps|logs|inspect`、`gh pr|issue|run`、安全 `jq`），以及安全的 `cd <safe-dir> && <单条只读命令>`。
- 管道、重定向、子 shell、命令链、写命令一律不改写。MCP 工具输出、编辑器读文件、子代理输出不经过 Hook，不会被脱水。
- 只有 Codex 的 PreToolUse 实际改写参数时，才将 `updatedInput` 与 `permissionDecision: "allow"` 一起返回。Claude 使用 `updatedInput`，Antigravity 使用 `overwrite`。未改写时不返回授权决定。 保留宿主原始命令字段和其他参数。

## 任务内差异

设置 SC_TASK_ID 后，同一命令重复执行会比较错误行集合。added、persistent 和 absent 表示新增、持续出现和本次未见，未见不能证明恢复。设置 CRAFT_SLIM_FOCUS 为路径或关键词时优先补充最多五个匹配行。相同任务的工具可复用内容完全一致且不含关键失败的缓存。

`--expand PATH` 会检查日志文件名中的任务哈希前缀。读取带任务标识的日志时，`SC_TASK_ID` 必须匹配。缺少该变量或需要跨任务读取时，须显式传 `--cross-task` 或设置 `CRAFT_SLIM_CROSS_TASK=1`。无任务标识的旧日志仍可读取。符号链接与硬链接日志一律拒绝回读。

CRAFT_SLIM_INTENT 可设为 review、diagnose、search，分别优先处理差异、日志和检索结果。显式 --hint 优先。CRAFT_SLIM_CONTEXT_PCT 达到 70 时收紧输出预算，关键失败无法保留时返回完整的已清洗文本。可用相同 SC_TASK_ID 在 Usage trace 核对重复输出和回读。

同一任务重复读取普通日志时，显式给出的 CRAFT_SLIM_FOCUS 优先于相同内容提示。压缩时先为错误、堆栈和页脚留出空间，过长的普通行放不下时，仍会从末尾找能保留的短行，例如失败位置 `parser.test.ts:37`。选中的行按原顺序输出。关键错误无法放下时，宁可超过预算也不静默删掉失败证据。

错误提取、压缩校验和重复读取共用失败识别规则：覆盖中文（失败/错误/异常/超时/崩溃/拒绝/权限不足/段错误/内存不足）、日文（エラー/失敗）、韩文（오류/실패）、常见异常类名（AssertionError、RuntimeError、NullPointerException、TypeError 等）、`FATAL/SEVERE/CRITICAL/CRIT/EMERG/PANIC`、`✗/✘/❌` 标记和非零退出码。`✔/✓/√/PASS` 开头的通过行即使测试名含 "Error" 也不会被误判为失败。高压缩时若无法保留关键行，返回清洗后的完整输出。规则可能保留“无错误”等否定描述。字符估算不用于核账。

## JSON 与 grep 保留规则

- JSON 数组优先保留检测到的全部失败项，包括嵌套数组中的错误和非零退出码。再按预算选取开头两条、末条及最多 8 个统计或结构离群项。错误项的 `error/message/msg/stack/reason/detail/cause/code/status/exitCode` 等字段在 600 字符内完整保留，超长字段用省略号标明。嵌套诊断内容递归到深度 5 后保留子树。
- 错误字段仍装不下时返回完整的已清洗文本。含错误的 JSON 和 NDJSON 会保留诊断内容，重复读取、差异摘要和聚焦行都不会替换它。
- 当非空行中至少 80% 为独立 JSON 对象或数组时，Slim 按 NDJSON 处理。压缩摘要统计 `records/errors/non2xx/omitted/unparsed/long_omitted/truncated`。超过 4096 字符且未完整展示的长行只计一次。疑似截断或格式损坏的结构化记录会标为 `[REDACTED] [truncated or invalid JSON]`，该次输出不缓存。只有结果给出 `raw` 路径时才可用 `--expand` 回读。
- grep 命中行 ≤160 字符完整保留；更长行在已知匹配词时（`--pattern`、`CRAFT_SLIM_GREP_PATTERN` 或从命令参数推断）围绕匹配位置取约 120 字符窗口并加 `...`，未知时保留前 60 + `...` + 后 60 字符（错误/标识符常在行尾）。

## 根据实际回读调整保留量

该试用策略默认关闭，独立评测通过前仅在显式设置 `CRAFT_SLIM_FEEDBACK=on` 和 `SC_TASK_ID` 后生效。默认预算不足时，Slim 查询当前任务近 24 小时的本地回读记录。至少两次成功且非空的 `--expand` 才会调整后续输出。按事件 ID 去重，累计每回读 75 个字符增加 1 行和 75 个字符的预算，最多增加 40 行和 3000 个字符。回读次数不能证明摘要有误。若增加预算仍装不下全文，首次摘要保持原大小。仅对已核验相同的重复日志补充中段样本，优先保留关键错误和警告。相同内容复用已核验的缓存，预算允许时随重复提示返回更完整的摘要。

例如，先运行 `craft-slim -- npm test`，再针对结果给出的路径运行 `craft-slim --expand PATH --lines 100:120` 和 `craft-slim --expand PATH --contains ModuleA`。后续压缩可在 Usage trace 中核对 `expanded_chars`、`retention_bonus_lines` 和实际节省字符数。反馈不另存命令、搜索词或展开文本。其他任务的日志和无任务归属的日志不计入当前任务的反馈。

设置 `CRAFT_SLIM_FEEDBACK=off` 可单独关闭调整。禁用追踪、配置外部压缩证据、记录不完整或过期时沿用原策略。使用 `--no-save`、显式传入行数或字符上限、检测到敏感内容或上下文压力达到 70% 时也不会放宽预算。

## 结构化输出与缓存

Slim 的独立安装包内置 独立的手机号、邮箱、凭据及结构化附件检查。压缩前先检查 JSON、逐行 JSON 和带日志前缀的对象，识别嵌套编码的敏感字段、带媒体类型的数据及媒体数据 URI。检测到风险或疑似对象无法安全解析时，用 [REDACTED] 替换该条记录，其他日志行继续参与压缩，整次输出不写入原文缓存。回读与差异比较前重新检查已有日志，发现风险时拒绝回读，不主动删除旧文件。

检查基于可见文本和已识别的结构，不扫描图片内容，无法保证识别无标记的编码、任意拆分或截断的数据。独立包不读取 DataSec 的私有映射与自定义配置。处理敏感数据时仍建议使用 --no-save。
