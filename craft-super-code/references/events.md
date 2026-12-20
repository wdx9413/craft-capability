# 事件协作

已批准的任务通过 craft-delivery run 查看 analysis.event。每种能力只选一个实现。预算预警或聚焦策略优先 quick，跳过 Git 历史查询。修复优先 deep。能力禁用、外部接管、任务过期或保护阻断时不自动补装，不执行外部命令。SC_DISPATCH=off 关闭本轮建议，SC_DISCOVERY=off 关闭事件提示。

会话提示只针对 SC_TASK_ID 指定的当前任务或已绑定的自动任务。提交时查询知识和有限调用关系，重复的详细提示省略，压缩后重置。编辑及失败触发有限的调用关联检查，下次 run 按真实差异分析。分支切换提示重新核对权限。Claude 另监听 PostToolUseFailure，其他宿主只使用实际提供的事件和退出码。未安装或未信任 Hook 时可直接运行 CLI。

使用“纠正：预发分支已变化”标记最新待核对类别。任务目录 correction.json 只留计划摘要与分类，不留原文。learning 给出当前变更文件序号、类别、待核对项及是否刷新。复核仓库事实，按 knowledge.md 更新来源后可移除对应标记。主干、测试、预发、发布分支由项目角色配置给出，不根据常见名称赋予权限。

- intelligence.md 说明类型、状态、跨服务和测试缺口。run --file 的任务及修订必须一致，可附 runtime.edges。
- efficiency.md 说明增量上下文和账单口径。
- assurance.md 说明需求、恢复、回归和上线证据。建议只用于决策，测试和验收仍需实际执行。
