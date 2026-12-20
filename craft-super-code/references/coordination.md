# 多代理分工与结果复核

在 `craft-delivery joint` 的计划中加入 workers，可只读规划当前分工。以下示例假定父目录中已有三个仓库，且其中的任务和验收范围已获批准。只提供不含个人信息的代号和摘要。

```json
{
  "repositories": [
    {"name":"api","task":"orders","needs":[],"skills":["go"],"resources":["ordersdb"]},
    {"name":"app","task":"screen","needs":[],"skills":["ui"]},
    {"name":"suite","task":"contract","needs":["api","app"],"skills":["qa"]}
  ],
  "contract":{"repository":"suite","item":"联调"},
  "workers":[
    {"id":"general","state":"idle","skills":["go","ui"]},
    {"id":"frontend","state":"idle","skills":["ui"]},
    {"id":"tester","state":"busy","skills":["qa"],"held":["preview"]}
  ],
  "sharedFacts":[
    {"key":"schema","digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
  ]
}
```

- 每组列表最多 64 项，仓库仍限 2 至 32 个。技能、代理和事实代号以小写英文字母开头，仅含小写字母、数字、下划线、短横线，最长 40 字符。技能名精确匹配。事实键、代理名不可重复。冲突材料先核实再提交。
- coordination 仅对当前 execution 的首个待办批次做最大匹配。各代理每批最多分配一仓，须处于 idle 且包含所有要求的技能。busy 和 offline 不参与匹配，可用 held 声明尚未释放的资源，资源按小写匹配。共享资源仍按原 waves 分批。deferred 区分后续批次、范围待查、资源占用、无人可用。声明不是锁。宿主仍须检查分工权限、租约和现场资源。
- assignments 给出仓名、任务、动作、代理、技能、批准文件数 files 与路径列表摘要 scopeHash。宿主从本仓已批准计划读取实际范围。facts 只包含共享材料代号及其 SHA-256 摘要，传递材料前需另行核对授权。脚本不启动代理。
- 汇总时保留发出时的 workers 快照，向同一计划添加 agentResults 数组。每项提供对应 assignment 的 worker、name、binding，以及 status 和 evidenceHash。status 可为 complete、blocked 或 findings。evidenceHash 是独立结果材料的 SHA-256 小写十六进制摘要，脚本不打开或认证材料。
- results 按输入下标返回处置建议。complete 仍须 verify_locally，其他结果要求 investigate。一次指派出现多份回报需 resolve_conflict。范围、工作区、分工、共享事实或依赖变化会使旧结果 stale，包括代理实际改动过源码的情况。须按新工作区重新规划和验证，不能直接替换旧结果的 binding。指派绑定不能用来执行测试，也不会修改原始联调绑定、审核或验收状态。
- 启用 workers 时，`--run-mapped` 在启动第一项本地验证前检查整个当前批次。资源占用、分工不全、结果过期、冲突、阻塞或发现问题都须先处理。仅后续批次暂缓不阻断当前批次。未回填结果时仍可由本地独立验证。批内验证后若剩余指派或回报失效，返回 `stop: coordination`，保留已执行记录并要求重新规划。未配置分工时沿用原有流程。
- 联调遵循本地分析开关。设置 `SC_TEST_IMPACT=off` 或在 `CRAFT_TASK_PROVIDERS` 中指定 impact 时关闭本地业务影响分析。设置 `CRAFT_SLIM=off` 或指定 compression 时跳过本地压缩。指定项包括显式禁用和外部替代，联调不读取外部快照。提供方配置无法解析为对象时暂停本地业务分析。
