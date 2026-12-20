# Craft Slim CLI 0.31.0

craft-slim -- COMMAND 压缩差异和长日志，优先展示严重错误并保留退出码。敏感数据请使用 --no-save。原文保留在 .craft/tmp/slim，默认最多 50 份且不超过 7 天。设置 CRAFT_SLIM=off 关闭 Hook 改写。

## 任务内差异

设置 SC_TASK_ID 后，同一命令重复执行会比较错误行集合。added、persistent 和 absent 表示新增、持续出现和本次未见，未见不能证明恢复。设置 CRAFT_SLIM_FOCUS 为路径或关键词时优先补充最多五个匹配行。相同任务的工具可复用内容完全一致且不含关键失败的缓存。禁用保存可用 --no-save。

CRAFT_SLIM_INTENT 可设为 review、diagnose、search，分别优先处理差异、日志和检索结果。显式 --hint 优先。CRAFT_SLIM_CONTEXT_PCT 达到 70 时收紧输出预算，关键失败无法保留时返回完整的已清洗文本。可用相同 SC_TASK_ID 在 Usage trace 核对重复输出和回读。

同一任务重复读取相同文本时，显式给出的 CRAFT_SLIM_FOCUS 优先于相同内容提示。压缩预算紧张时，优先为命中行保留位置，随后再次检查关键错误是否齐全。

错误提取、压缩校验和重复读取共用失败识别规则，覆盖中文失败、异常、超时、权限不足、拒绝、错误和非零退出码，以及 exit status。高压缩时若无法保留关键行，返回清洗后的完整输出。规则可能保留“无错误”等否定描述。字符估算不用于核账。
