# Craft Usage CLI

summary 按宿主和模型汇总。trace --plugin craft-slim 计算含页脚的净节省，字符换算仅为估计。audit --latest [--host codex|claude|antigravity|all] [--root DIR] 根据会话头尾的事件时间选择文件，没有时间时回退到修改时间。`otel --input records.json` 或 `otel --latest [--days N]` 将 OTel GenAI 的 OTLP/HTTP JSON 写到标准输出。

## 哪件事需要处理

在目标目录运行 `craft-usage trace --focus --host codex --days 7`。可换为 claude 或 antigravity，加 `--json` 查看六个插件的测量数和缺失项。只显示前三个异常提示。按目录名筛选，可能混入同名目录和测试。无记录不能证明插件未启用或保护生效。只有宿主记忆展示时不会提示绑定项目经验。展示、采用、反馈不能用无关联的计数相除。

`trace --focus --json` 的 `plugins[].highlights` 按固定命令名列出次数、累计耗时和 P95。例如 `write_guard_calls`、`write_guard_sum_ms`、`write_guard_p95_ms`。没有计时样本时省略时长。已经熔断、没有真正执行的 verify 只计调用，不拿占位的零毫秒算 P95。区分 `delivery_exit_2`、`delivery_exit_3` 和 `delivery_exit_unknown`，退出码 3 可能是尚未满足交付条件，也可能是异常。DataSec 的 `allowed` 只计正常允许，`error_allow` 表示异常时返回了允许，需核查事件和宿主接线，不能直接认定发生泄漏。各命令可并行，累计耗时不是人的等待时间。

## 先确认能看到哪些会话

```bash
craft-usage summary --days 7 --host all --json
craft-usage review 72 SESSION.jsonl SECOND.jsonl
craft-usage audit SESSION.jsonl --json
```

`summary.sources` 只列所选宿主。`unavailable` 表示日志根均不可读或不存在，`no_samples` 表示读得到目录但没有可计量请求，`partial` 表示有日志无法读取，`observed` 表示读到了请求且未遇到读取错误。缺少可选安装目录不算读取错误。`requests: null` 不是实测零用量。`unreadable` 是读取问题数，不包括每条未识别记录。报告只用 `permission_denied: true` 标记权限问题，不列受限路径。

`review` 是按事件时间回看指定文件，不会自动遍历所有会话。它排除可识别的子任务、工具回执、技能展开和系统续接，保留提醒后的短输入。`users` 是按规则识别的发言条数，不是人数或任务数。`errors` 按事件计，分为 `assistantApiErrors`、`systemApiErrors`、`codexErrorEvents`、`antigravityErrorMessages`。同一次请求可以发生多个错误。`retryInMs` 是 `retryDelayEvents` 条明确记录的计划延迟之和，不是实测等待。最多传 512 个文件，主会话合计不超过 512 MiB。

`audit` 给出单个文件内的重复请求、失败、回读和缓存变化。`topPrompts` 使用已观测的用量，正文只显示长度。Claude 用量按请求合并，工具块分别保留。仅凭主日志无法把下一次请求算给某个子任务，`subagentTypes` 只报调用数，`tokens` 留空。缓存分母缺失时不报命中率。`UNDERUSED`、`OVERUSED` 是复核提示，不是增减派工的指令。详见[如何验证提效](../docs/research/agent-efficiency-2027-01-01.md)。

## 定位长会话

Codex 同时读取活动和归档目录，按响应身份去重。缺少完整输入计量时，`incompleteLargeInputs` 单列已知分量之和达到 15 万的请求，不混入完整计数。

运行 `craft-usage summary --days 7 --json`。优先看 `pressure.hosts` 的分端计量。Codex 输入已含缓存读取，Claude 和 Antigravity 顶层 PLANNER_RESPONSE、CHECKPOINT 分列输入与缓存，Gemini usageMetadata 的 promptTokenCount 已含缓存。缺项时只使用 observed 作为已知下界，value 为 null。原始字段保留用于排查，不可跨端直接求和或换算成订阅额度。

`pressure.hosts.claude.byRole` 按主文件 `main`、`subagents` 子目录 `subagent` 和来源不确定 `unknown` 分组。同一请求出现在主、子两边只计一次，归入 `unknown`。每组的 `requests` 是请求数，`largeInputs / measuredInputs` 是完整输入中长请求的比例；`uncached` 和 `output` 各自缺测时为 `null`。角色只依据日志位置，不从模型名称或提问内容猜测。

`pressure.sessions` 按已观察输入列出前十个会话文件，用匿名标识和首个请求时间定位。`largeInputs` 只统计总输入完整且达到 15 万的请求，分母为 measuredInputs。`longTurns` 只统计有轮次标识且至少 50 次请求的 Codex 轮次。associatedRequests 是可能重叠的插件关联请求数，不代表插件自身的额外费用。排查本机后台任务时对照运行时段和模型，不根据文件名推断任务归属。

# @craft/capability-usage

从 Claude Code、Codex 和 Antigravity 的本地日志读取用量，不写宿主日志，不联网。库入口 `dist/index.js` 由 TypeScript 编译；`dist/cli.js` 使用工作区已有的 esbuild 打包共享模块。独立插件由上层 `scripts/build-cli-plugins.mjs` 从源码生成，不需要手动复制文件。构建不会替换宿主中已经安装的插件。

## 安装

```bash
# Claude Code 2.1.275+
/plugin marketplace add <owner>/<repo>
/plugin install craft-usage --marketplace <owner>/<repo>

# Codex（manifest 已提供）
codex plugin marketplace add <owner>/<repo>
codex plugin add craft-usage@<marketplace>
```

## 用法

```ts
import { readHostLogs, resolveHostLogRoots, buildUsageReport } from "@craft/capability-usage";

const logs = await readHostLogs(resolveHostLogRoots(process.env), { from: "2026-12-01T00:00:00Z" });
const report = buildUsageReport({ logs, tzOffsetMinutes: -480 }); // craft.usage-host.v1
```

## 口径

1. `overview`：总览 + 按模型（input / output / cacheRead / cacheWrite / reasoning），天 + 本地小时。
2. `craft_context`：`by_model`（A 归因响应 token）+ `by_cost`（B 注入 / C 工具结果的字符→token 估算）。
3. `instructions`：指令文件每次注入的字符量与估算 token。

## 正确性约束

- Claude 的请求标识依次取 `requestRef`、消息 ID、`requestId`、`requestID`、`uuid`。同一请求的多个内容块按最早时间戳去重。相同计数只取一次，缺项可由一致的记录补全，冲突字段保留未知。超过或等于 1 MiB 的 Claude 文件按块读取到开始时的文件大小，跨块的单行仍需要完整解析。
- Codex 只累加 `token_usage_record.payload.usage`；`turn_token_usage` / `thread_token_usage` 是累计值，绝不跨轮相加。
- 分桶按本地时区（`tzOffsetMinutes` 使用 JS `getTimezoneOffset()` 约定，UTC+8 为 `-480`）。CLI 内部统一用 `new Date().getTimezoneOffset()` 取值；`report --period` 的周/月分组也按同一本地墙钟偏移换算。`--from/--to` 边界始终是 UTC 时间戳。
- 缺失字段为 `null` 并进入 `unavailable_metrics`，不填 0。
- 指令文件与注入成本是字符估算（`ceil(chars / charsPerToken)`），不是真实 tokenizer 计数。

## 成本估算口径（参考价，非账单）

`estimateCostUsd` 是参考目录价估算，不是权威账单；JSON 报告中的 `pricing_note` 与 `pricing_source` 标明来源（built-in / custom-file）。

- `reasoning_tokens`（含 Claude thinking 和 Codex reasoning）按已观测输出的子集核算。令 `r = min(reasoning, output_tokens)`，输出费用为 `((output_tokens - r) × output 单价 + r × (reasoning 单价 ?? output 单价)) / 1_000_000`。超出输出总量的部分不再加价。
- OpenAI/Codex 的缓存读取已计入输入。估算时，缓存部分最多按实测输入总数扣出，按 `cache_read` 计价。Claude 的输入不含缓存读取和创建，两项单独计费。
- 模型匹配保留完整型号和档位，仅移除 `[1m]` 等标签及 `anthropic/`、`openai/`、`google/` 前缀。精确键优先，版本后缀可用有效日期（如 `-20250929`、`-2026-01`、`-2026-01-15`）、`-v1` 或 `.2`。GPT、Gemini 的小版本须有独立定价。`-high`、`-mini` 等后缀不会回退到基础型号。
- 价格单位为美元/百万 token。内置 Claude 5 系列沿用仓库的本地参考表，`source` 记录参考出处。按输入、输出、缓存读、缓存写的顺序，Opus 5.5/5.6 为 `4 / 20 / 0.20 / 5`，Sonnet 5.5/5.6 为 `2 / 10 / 0.10 / 2.50`，Haiku 5.5 为 `0.10 / 0.50 / 0.01 / 0.125`，Fable 5.2 为 `8 / 40 / 0.20 / 10`。程序不联网核价，也不推断阶梯价、折扣或真实账单。
- `gpt-5.1`、`gpt-5.1-codex-mini`、`gpt-5-codex` 系列、`gemini-3-*`、`gemini-4-carbon` 和 `gemini-4-neon` 缺少可核实的本地定价，默认 `unpriced`（`usd: null`）。
- 通过 `CRAFT_PRICING_FILE` 或 `~/.craft/pricing.json` 提供按型号索引的本地价格。`input`、`output` 必填，所有单价都必须是有限非负数，可附 `effective_from`、`source`。仅被接受的条目会改变 `pricing_source`，该字段说明整张表的来源。`summary` 的 `estimated_usd_total` 只累计可估算部分，`unpriced_models` 列出其余型号。没有可估算记录时总额为 `null`，显式零价仍为 `0`。

## 任务预算

运行 `CRAFT_TASK_TOKEN_LIMIT=50000 craft-usage task TASK --links links.json` 可查看按宿主和请求去重后的模型用量及预算。预算只计算输入和输出，达到上限返回 `reached`，未设置上限时返回 `disabled`。缺测且尚未达到上限时返回 `unknown`。`within` 仅说明已闭合的请求清单未超过上限。协作结果中的 expandedChars 为 Slim 展开内容的字符数，不能直接折算实际账单。

`budget.cache_read_tokens` 单列缓存读取量，缺测为 `null`。`budget.budgetTokens.inputOutput` 是已观测的输入和输出之和。`withCacheRead` 是在该数值上再加缓存读取量的对照值，任一项缺测时为 `null`。Codex 输入已含缓存，不能把这个对照值当作用量或预算依据。`observedInputOutput` 只在闭合清单完整匹配后给值。

默认 `budget.advisory=true`、`budget.enforced=false`，退出码为 0。`--enforce-budget` 或 `CRAFT_TASK_TOKEN_ENFORCE=1` 将两者切换为 `false`、`true`，顶层同名字段保持一致。任务达到上限时退出 1。强制模式下若设置了 `SC_TOKEN_LIMIT`，还会按 `craft-delivery` 的规则单独检查宿主累计值 `SC_TOKEN_USED`，结果见 `budget.delivery`。达到宿主上限、宿主累计值缺失或无效时退出 1，不用部分日志填补。无效上限或清单错误退出 2。该命令只读，调用方可用退出码阻止后续执行。

## OpenTelemetry GenAI 导出

```bash
craft-usage otel --latest --days 2 --host codex
craft-usage otel --input records.json --from 2026-12-01T00:00:00Z --to 2026-12-02T00:00:00Z
```

`--latest` 汇总最近 N 天的宿主日志，默认 7 天。省略数据源时沿用这一行为。`--input` 只读指定的 JSON 普通文件，默认导出文件内全部记录，不能和 `--latest` 同用。两种来源都支持 `--host all|claude|codex|antigravity`、`--days N` 及 `--from`（含）、`--to`（不含）。显式边界覆盖对应的天数边界，日期按 UTC 解析，时间戳须带 `Z` 或偏移量。

文件内容可为下面的数组，或带 `records` 数组的对象。`usage` 中已知 token 字段须为非负安全整数，缺失或 `null` 的指标不导出，实测 0 保留。相同宿主和请求 ID 的重复记录取最早时刻，模型或用量冲突、文件无效返回退出码 2，不回退读取宿主日志。

```json
[{"host":"codex","id":"r1","at":"2026-12-01T08:00:00Z","model":"gpt-5","usage":{"input_tokens":120,"output_tokens":30,"cache_read_tokens":20}}]
```

每条请求导出一个 CLIENT span，使用 `resourceSpans` → `scopeSpans`，scope 为 `craft-usage@0.28.0`。属性包括 `gen_ai.operation.name=chat`、`gen_ai.provider.name`（anthropic/openai/google）、`gen_ai.request.model`、`gen_ai.response.id`、`craft.host`，以及 `gen_ai.usage` 下可用的 `input_tokens`、`output_tokens`、`cache_read.input_tokens`、`cache_creation.input_tokens` 和 `reasoning.output_tokens`。traceId/spanId 由 host 和 id 确定性派生。CLI 按 ProtoJSON 将 `intValue` 和纳秒时间编码为十进制字符串。

默认不导出正文。只有 `--input FILE --include-prompt` 才把记录顶层的 `prompt` 字符串写入 `gen_ai.input.messages`，输出可能含敏感内容，请仅使用可披露的数据。宿主日志不提取提示词，completion 始终不导出。库函数 `buildGenAiOtlpPayload(records, { includePrompt: true })` 可显式开启同一选项，内存对象中的计数沿用 number。

## 测试

独立评测执行器（craft-eval）已为本包建立 regression suite：`craft-eval/{suite,subject,runtime}.json` + `runner.mjs` + 两个 grade script，覆盖 `npm test` 与真实日志 smoke。本机结果（2026-12-07）：`validate valid (2 cases)`、`audit passed`、`run 2/2 passed`。`craft-eval/` 为开发资产，随 plugin 根目录分发；`outputs/` 已 gitignore。

```bash
npm test   # transcripts/aggregate/report 三个核心文件 100% 行/分支/函数覆盖率
node --experimental-strip-types --test tests/cli-upgrade.test.ts tests/otel.test.ts tests/pricing.test.ts tests/task.test.ts tests/antigravity.test.ts tests/latest.test.ts
npm run build
node scripts/smoke-real-logs.mjs --from "2026-12-01T00:00:00Z"  # 只读真实日志 smoke，只打印聚合计数
```

本机真实日志 smoke（2026-12-07）：`schema=craft.usage-host.v1`，Claude 13459 requests / 4 days，Codex 254 requests / 5 days，0 unavailable sources。

### Task totals

Set SC_TASK_ID consistently for Slim, Context and Verify in one repository. `craft-usage trace --json` groups matching events under tasks using a hash of the resolved workspace path and task ID. Untagged events remain in plugin totals. Duration sums instrumented calls and can include overlapping work. Net characters include the Slim footer. Estimated token savings divide net characters by three. Measured tokens, retries and USD cost are null unless every event in the selected group supplies that metric. Trace groups are scoped to the selected plugin and time window.

## 交付结果

使用 `craft-usage outcomes [DIR ...]` 汇总指定工作目录的本地交付历史，未指定时只查当前目录。输出按任务等级和有无采用记录分组，未记录不能证明未采用。首次通过率和返工率以有效计划记录为分母，缺少完整消耗时每次通过的成本为空。分组差异仅供复核，不能证明因果。可在 task 命令中设置 CRAFT_TASK_TOKEN_LIMIT 和 CRAFT_TASK_PROGRESS_PCT（大于 0 且不超过 100）查看按进度线性外推的预警。trace 的净节省扣除展开字符，负值代表回读超过压缩收益。audit 只显示提示长度，重复搜索、读取和失败输出提示人工核对。

### 交付趋势与会话归因

`craft-usage outcomes [DIR ...]` 的 `trend` 按计划最后一次有效验证记录的 UTC 月份升序汇总任务量、通过量、首次通过率、返工率和每次通过消耗的令牌数。同一计划复验后随最新记录移动，不累计旧月份的快照。时间取自 `verifiedAt`，没有标准 UTC 时间戳的计划计入总量和 `undated`，不按文件修改时间归月。

`craft-usage audit FILE --json` 在单次会话中按调用标识关联请求与结果。仅当工具名、输入和失败输出都相同，才把不同调用中后续的失败计入 `repeatedFailures`。失败来自显式错误标记或错误行特征，属于排查线索。无法关联的失败输出计入 `unattributedFailures`。报告不输出用于比对的输入、正文或指纹。

`subagentResults` 按子代理调用计数。只有结果事件中显式的布尔值 `adopted` 才能确认采用或未采用。Codex 用 `call_id` 关联，Claude 用 `id` 和 `tool_use_id`，Antigravity 用 `id` 和 `tool_call_id`。缺少标识、重复标识、缺少布尔值或结论冲突时归入 `unknown`。普通宿主可能没有此字段，不能根据回复、等待或消耗推断采用情况。

### 首次通过、返工与账单

`craft-usage outcomes [DIR ...]` 在总体、月份和执行模式分组中列出首次通过与返工后通过的平均输入输出 Token（firstPassTokens、reworkedPassTokens）。后者统计整次计划消耗，不能直接当作返工增量。缺测时均值为空。仅在每条计划均有完整请求清单及实际金额且有成功计划时，actualUsdPerPass 才显示总账单除以成功数，含失败计划的消耗。billedTasks 记录完整账单数。清单由使用者提供，不能替代供应商核账。

### 跨工作树和计划的账单合并

使用 `craft-delivery measure --usage FILE --host HOST --links FILE` 完整对账后，计划记录的 `usage.charges` 为每个请求保存宿主名与请求 ID 组合的 SHA-256 摘要及微美元金额。摘要可跨工作树关联，同一宿主的请求 ID 应保持唯一。摘要不等于匿名化，仍按本地私有数据保管。部分清单和未归属请求不会作为已核实金额写入。

`craft-usage outcomes` 在总体、每个月份和每个分组内分别对请求取并集，同一摘要只计费一次，清单顺序不影响金额。组间可能共享请求，不能直接相加。相同任务目录名、相同计划键且完整请求证据及整条记录一致的副本只算一次。不同计划的通过次数和 Token 统计仍按各计划计数。汇总仅输出去重请求数 `uniqueRequests` 和汇总金额，不输出请求标识。

只有一份旧账单时仍显示金额，无法核对其唯一请求数。多份账单包含缺少逐项摘要的旧记录、摘要损坏、总额与明细不符或同一请求有不同金额时，相关汇总的 `billedMicros` 和 `actualUsdPerPass` 返回 null，交付计数保留。可用原始清单及宿主记录重新执行 measure 补证。

### 区分重复请求和重复内容

`craft-usage audit SESSION.jsonl --json` 的 readEvidence 汇总 read、read_file、readfile 请求。按调用标识关联响应，仅比较工具名和参数相同的相邻两次成功读取。返回文本摘要相同才将本次 UTF-8 字节计入 unchangedBytes。bytes 是可计量响应字节总数。请求不完整、调用标识重复、报错、空响应、截断或总量为零时，rate 为 null。只输出计数，不输出路径、参数、正文或内容摘要。

这项统计无法识别 Shell 内的隐式读取或不同请求的局部重叠。将结果用于配对评测时，仅在 rate 可用、会话范围与本次尝试一致且未重复计量时填入 read_bytes 和 unchanged_reread_bytes。

### 复盘已选择的会话

运行 `node craft-usage/cli.ts review 10 SESSION.jsonl [...]`。按事件时间读取最近 10 小时，最多 512 文件、合计 512 MiB，限本机获准范围。选取每个会话一个完整日志，避免分片重复，同批提供 Antigravity 主会话便于排除子代理。缺时间、损坏行、排除的子代理分别统计。只输出计数和时间窗，不输出原文与路径。

中文短语匹配是待复核的线索。相同问句只在单个日志内比较，进度消息单列。缺报告不能当成零打断或零漏报。禁止由此自动改偏好或提升经验等级。

## 任务时间线与评测候选

在获准查看本机插件运行统计的环境使用这些命令。它们读取当前用户的共享插件事件和当前工作目录的回退事件，不扫描原始会话。时间窗口为整数小时，范围 1 到 720。导出前切到仓库外的私有目录，使用仅本人可读的文件权限。以下文件名应为新文件。

```sh
umask 077
craft-usage timeline 10 quality
craft-usage timeline 10 > timeline.json
craft-usage timeline 10 cases > cases.json
craft-usage timeline 10 otel > plugin-spans.json
```

- quality 包含事件总数、已关联任务数（按事件计）、有轮次的事件数、按会话区间补充关联的事件数、轮次数、环境一致的轮次数、跨插件轮次数、计量及费用完整的轮次数和完整观察链路数。重复、不可读与损坏按读取文件统计，无法确定时间的坏行不能归入精确时间窗。缺测不能视为零成本或成功。显式归属和区间归属都只用于诊断。
- timeline.json 可在 Workbench 评测面板的「任务时间线」导入。任务哈希与执行轮次组成一组。未区分轮次的旧事件仍可查看，但不进入效果漏斗或完整链路。相同展示摘要、采用摘要与成功反馈用于核对记忆使用。计数单位不同，不能直接当作转化率。相同执行中重复登记计量会使该项显示缺测。
- cases.json 可直接传给 Eval 的 delivery-study improve。候选来源是事件、任务、执行轮次和问题类别的联合摘要。在 timeline.json 的 rows 中按 candidate 回查。需先核对任务和预期再构造正反例与独立样本。缺测、损坏或冲突需先查原因。失败反馈、未关联采用的反馈不生成误导反例。未绑定运行的旧事件不能追溯补造训练样本。
- otel 只向标准输出写本地 OTLP JSON，包含已绑定任务且有跨度标识的插件操作。使用事件记录时间作为结束时间，耗时反推开始时间。已有请求级导出仍用 craft-usage otel。通过 CRAFT_TRACEPARENT 传递标准的 00 格式父上下文，无父上下文时保留独立跨度。插件和模型请求没有共同上下文时不能假定它们有父子关系。

任务开始、关键取舍和结束按 Super Code 的 references/checks.md 登记。环境摘要只反映调用者提供的六项信息。不同工作树通过明确的 CRAFT_TASK_GROUP 和相同 SC_TASK_ID 关联，跨端保留真实宿主、会话及其各自的环境。重试必须更换 CRAFT_RUN_ID。已结束的轮次拒绝后续事件，冲突区间不再推断归属。无运行标识时保留缺测。总事件包括未受管的独立操作，不能直接作为合规率分母。

查看完整链路需要同一轮次和一致的非空环境摘要。验证、验收、部署、运行、原问题复验和后续观察应指向同一份产物，四次观察目标相同、结果为通过且顺序完整。重新验证或重新部署使旧的下游结果失效。链路仅为运行记录，不签发验收凭据。

### 浏览器验收

`craft-usage timeline 10 quality` 的 browser 仅统计登记的有效观测。observed 包含六种互斥结果，分别是工具阻塞 toolBlocked、需要登录 loginRequired、页面未就绪 pageUnavailable、结果未确认 unconfirmed、回读匹配 matched 和回读不符 mismatch。fallback 与 reused 是通道和认证的独立计数，可与结果重叠。未知耗时不按零毫秒计，OTLP 用 craft.timing=observation 表示瞬时记录。

登记方式见 Super Code 的 references/checks.md。无登记不能推断浏览器未使用。仅绑定任务和执行轮次的实际回读不符生成 browser-mismatch 回归候选。无效枚举或矛盾结果计入异常。来源由操作者声明，不能替代原页面证据和独立验收。
