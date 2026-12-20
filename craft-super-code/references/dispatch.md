# 自动执行本地分析

在目标工作树运行 `node <plugin_root>/bin/craft-delivery.mjs run --task-id ID --json`，自动任务使用 drive。只处理已批准且当前有效的计划。核对 analysis.goal 的意图和约束提示、analysis.performed 的本轮实际操作以及 analysis.health。识别依赖任务摘要与验收项中的关键词，仍须核对原始要求。局部分析不增加权限，不自动修改代码、运行未确认的测试或启动代理。设置 SC_DISPATCH=off 关闭新增调度。

- 读取 [五层知识](knowledge.md)及[隔离实验](experiment.md)。有冲突先查证来源。只有已审核的策略可在正常流程使用。focus 将可用预算数值限制到 2048，balanced 保留原预算。预算告警、返工、保护和失败优先。策略只改变挑选的位置，不改变宿主硬限制。
- 映射、验证、失败和代码评审阶段执行[作用范围内的语义分析](semantic.md)。impact.business.focus.selected 是建议读入的位置。失败时优先定位同一差异验证回执中的文件与行，重复失败扩大至真实改动涉及的依赖。analysis.route 说明排查起点。停止重试、保护阻断或预算暂停时先处理阻塞。
- 已受信任的 UserPromptSubmit 回调按明确 SC_TASK_ID 检查对应任务。自动模式也可使用当前工作树有效活动任务。匹配研发请求时核对知识和最多前八个批准路径的代码关系，不查提交历史。只返回来源、位置和类别。禁用或外部替代的能力不再重复执行。执行测试仍需检查映射及绑定，独立验证和验收规则保持不变。
- `craft-delivery session --json` 仅检查当前工作树同一宿主和会话最近 15 分钟的 Datasec 记录。宿主通过 CRAFT_TRACE_HOST 或环境识别，SC_SESSION_ID 或 CODEX_THREAD_ID 须与原生 session_id 一致。观察到 Hook 调用返回 observed，暂停为 paused，结束为 ended，其他情况为 unknown。只读主追踪目录，单日上限 4 MiB。关闭追踪、无回执、超限或损坏均不能证明已启用。事件仅反映插件返回值，enforcement 保持 unknown，实际拦截仍需隔离探针验证。
- 任务信号见 collaboration.signals；local_analyses 仅记录运行的内置分析项。不能用它证明独立插件已安装、模型采用分析结果或带来增益。跨仓使用 [joint 可选分工](coordination.md)。
