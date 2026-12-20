# 隔离策略试验与撤回

仅比较相同任务、模型和环境的隔离运行。使用可信试验记录，分别保留原生组与允许自由选择插件的候选组。将失败、未采用及人工干预全部纳入，不得以总用量差推断插件收益。工具只校验数据内部一致性，无法鉴定记录的来源。

## 输入

使用 Eval 自由选择对照的 manifest 与 rounds。额外填写 strategy，取 focus 或 balanced，每条已调用插件的候选记录也必须标注实际测试的同一策略。历史无策略记录不能补造策略归属。

- manifest 至少两项。每项含唯一 name、唯一 task_digest 及 model_digest、environment_digest。摘要均为 64 位小写十六进制。名称只使用不含个人信息的代号。
- rounds 包含 3 到 30 轮，每轮一个数组。每个任务按实际顺序提供两条记录，mode 分别为 native 和 plugins。下一轮同任务颠倒组别先后。相同任务的重复测量不得重复提交。
- 每条记录包含清单对应字段、selection 为 free、calls 为命令次数、chosen 为直接成功调用的插件角色数组、executed 表示数组非空。按同一组角色固定工具构建摘要 tool_digest，未调用时为空。原生组不能调用插件。其余字段为耗时 ms、usage.input_tokens、usage.output_tokens、human_interventions、ok、exit、independent_review。exit 必须是安全整数，非零时 ok 必须为 false。独立验收取 passed 或 rejected，分别对应 ok 为 true 或 false。即使进程正常退出也可能验收失败。提供 usage.cached_input_tokens 时须为非负安全整数且不超过输入量，缓存已计入输入，不能重复累加。
- 独立分析时向 craft-usage-advice.mjs 标准输入传入 task、revision 和 paired 对象，paired 内包含上述 strategy、manifest 和 rounds。不要同时传 attempts。standalone 只返回统计，不应用策略。

## 审核流程

1. 在已批准计划中调用 craft-delivery run，取得 analysis.experiment.binding。将 binding 与上述 strategy、manifest、rounds 放在同一 JSON 对象内，保存到任务私有目录 .craft/tmp/tasks/任务代号/experiment.json。大小不超过 1 MiB，不接受软链接。绑定涵盖工作树位置、任务、分支、执行模式、计划摘要与修订及任务基线。
2. 再次运行并查看 summary。adoption 为实际调用占候选运行的比例。byRole 汇总出现该角色的配对所观察到的 Token 差，候选减原生；多个角色可能共同出现，不得相加。tokensPerSuccess 将全部尝试的输入输出除以成功次数，无成功时为 null。replay 为从零开始的轮次和清单序号。候选未通过，或 Token、耗时、人工干预任一增加均须先回放该对照。短期波动也按保守规则处理。
3. 仅在没有退化、全部采用且总 Token 严格下降时显示 review 和 approval。核对输入、适用范围和风险并取得用户明确同意后，由宿主对这次调用设置 SC_EXPERIMENT_APPROVAL 为显示的文件摘要。摘要只绑定证据字节，不证明审核者身份。项目文件不能自行批准。仅 active 返回策略；现有门禁、权限和保护优先。
4. 取消该变量或设为 off 即撤回。修改文件需重审。计划修订、输入异常、同计划出现验证失败、首次或最近 QA 拒绝时均不应用。撤回只让后续决策恢复默认，不执行 Git 回滚、不清除历史证据。
