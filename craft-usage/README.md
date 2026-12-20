# Craft Usage CLI 0.31.0

summary 按宿主和模型汇总。trace --plugin craft-slim 计算含页脚的净节省，字符换算仅为估计。audit --latest [--host codex|claude|antigravity|all] [--root DIR] 根据会话头尾的事件时间选择文件，没有时间时回退到修改时间。

# @craft/capability-usage

只读的宿主 token 用量统计能力包：从 Claude Code 与 Codex 的本地日志计算三类口径。

- 作为 npm 库：`@craft/capability-usage`，零运行时依赖（仅 `node:` 内建模块），可被 Craft 内核通过 npm 依赖。
- 作为宿主 plugin：仓库内提供 `.claude-plugin/plugin.json` 与 `.codex-plugin/plugin.json`，metadata-only（无 commands/skills/hooks），核心价值仍是通过 npm 导出 API。
- 纯函数 + 可注入 `env` / `tzOffsetMinutes` / `charsPerToken`，便于单测。
- 不打开 Craft store、不写宿主日志、无网络。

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

- Claude 同一 `requestRef` 的多 block 重复 usage 按最早时间戳去重，未去重会虚高约一倍。
- Codex 只累加 `token_usage_record.payload.usage`；`turn_token_usage` / `thread_token_usage` 是累计值，绝不跨轮相加。
- 分桶按本地时区（`tzOffsetMinutes` 使用 JS `getTimezoneOffset()` 约定，UTC+8 为 `-480`）。
- 缺失字段为 `null` 并进入 `unavailable_metrics`，不填 0。
- 指令文件与注入成本是字符估算（`ceil(chars / charsPerToken)`），不是真实 tokenizer 计数。

## 测试

独立评测执行器（craft-eval）已为本包建立 regression suite：`craft-eval/{suite,subject,runtime}.json` + `runner.mjs` + 两个 grade script，覆盖 `npm test` 与真实日志 smoke。本机结果（2026-12-07）：`validate valid (2 cases)`、`audit passed`、`run 2/2 passed`。`craft-eval/` 为开发资产，随 plugin 根目录分发；`outputs/` 已 gitignore。

```bash
npm test   # 67 tests；三个核心文件 100% 行/分支/函数覆盖率
npm run build
node scripts/smoke-real-logs.mjs --from "2026-12-01T00:00:00Z"  # 只读真实日志 smoke，只打印聚合计数
```

本机真实日志 smoke（2026-12-07）：`schema=craft.usage-host.v1`，Claude 13459 requests / 4 days，Codex 254 requests / 5 days，0 unavailable sources。

### Task totals

Set SC_TASK_ID consistently for Slim, Context and Verify in one repository. `craft-usage trace --json` groups matching events under tasks using a hash of the resolved workspace path and task ID. Untagged events remain in plugin totals. Duration sums instrumented calls and can include overlapping work. Net characters include the Slim footer. Estimated token savings divide net characters by three. Measured tokens, retries and USD cost are null unless every event in the selected group supplies that metric. Trace groups are scoped to the selected plugin and time window.

## 任务预算

运行 `CRAFT_TASK_TOKEN_LIMIT=50000 craft-usage task TASK --links links.json` 可查看按宿主和请求去重后的模型用量及预算。预算只计算输入和输出，达到上限返回 reached，仅作提示。缺测且尚未达到上限时返回 unknown。within 仅说明已闭合的请求清单未超过上限。协作结果中的 expandedChars 为 Slim 展开内容的字符数，不能直接折算实际账单。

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
