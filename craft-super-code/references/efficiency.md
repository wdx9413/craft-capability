# 增量上下文与任务效果

## 按需展开

在当前获批任务有源码焦点时，查看 cache。delta 列出建议本轮查看的行，reuse 列出与上一轮建议位置和内容均一致的行。坐标为批准文件数组下标和从 1 开始的行号。发生失败时重新列出焦点。即使 sameRevision 为真，也要核实任务要求、测试及验收；缓存命中不表示已读、已验证或已获权限。

- 默认只列增量。设置 CRAFT_SLIM_EXPAND=nearby 查看焦点前后各两行，设置为 full 逐文件扩大到前 2048 行，焦点优先。两种展开都重新提供位置，最多选取 128 个焦点、返回 128 行新增位置，遵守现有字节预算。deferred 统计本次展开中超限的位置，原始焦点截断情况另见 impact.business.focus。
- 同一工作树、任务、分支、计划修订和范围内，不同会话或 Agent 可复用任务私有目录 slim-index.json。仅保存摘要与位置，不保存文件名和原文。每次重新读取批准范围，每个文件最多 256 KiB，总计最多 2 MiB。没有可用缓存时按首次读取处理。incomplete 表示材料不可读或缓存未能更新，按需回查源码。
- 使用 CRAFT_SLIM=off 或 SC_USAGE_ADVICE=off 分别关闭本地处理。CRAFT_TASK_PROVIDERS 的 compression 或 usage 已禁用、外部替换时，不运行对应本地处理。

## 任务用量与结果

通过 craft-delivery measure 的 --usage、--host 和 --links 提供转录和闭合请求清单。清单可以在顶层设置 requestedAt（用户提出需求的 Unix 毫秒时间）和 humanInterventions（该任务截至测量时的人为干预总数）。只填有依据的数字。明确由插件单独产生的请求将 stage 设为 plugin。返工阶段使用 rework。阶段归属必须与转录一致。同一条请求内的模型和插件共有成本无法自动细分，不用估价填补实付。

usage 的 ordinaryInput 为 Claude 原始输入或 Codex 输入减缓存读取。cachedInput、cacheWrite、output、reasoning、reworkInput 和 reworkOutput 单独显示，重叠维度不能相加。actualUsdMicros 和 pluginUsdMicros 是完整声明账本中本任务与插件专属请求的微美元金额。pluginInput 和 pluginOutput 只统计插件专属请求。executed 是本次调度的本地分析项数，displayed 与 adopted 是任务召回展示和采用信号。pairedGain 表示隔离配对试验达到保守试用条件，不代表因果收益，也不表示策略已经启用。

usage.indicators 为当前任务计划的观察，metrics 输出的 groups[].indicators 按现有模式、宿主和采用记录分组。每个任务计划计为一个样本。缺记录、记录不完整或分母为零时相应值为 null。

| 指标 | 计算口径 |
|---|---|
| firstAcceptanceRate | 有独立验收的样本中首次通过的比例 |
| usdMicrosPerSuccess | 全组实付微美元总和除以最终验证且验收通过数，包含失败费用，组内账单重复则未知 |
| interventions | 已申报的人工干预总次数 |
| repeatErrorRate | 每个计划内相同验证失败签名从第二次起计重复，重复次数除以全组失败次数；没有失败分母或签名缺失时未知 |
| meanAcceptanceMs | 成功样本从需求提出到最近 QA 通过的平均毫秒数，需每份成功样本都有起止时间 |
