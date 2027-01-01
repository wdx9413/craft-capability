# 任务建议

按需将单个 JSON 对象通过标准输入送给本插件的 bin/craft-插件名-advice.mjs。只使用已授权的本地材料。上限 1 MiB、每个数组 256 项、读取 5 秒。task 与 revision 必填，均为不含个人信息的代号，和其他标识一样只能含英文字母、数字、下划线和短横线，最长 80 字符。不可传入凭据或用户原文。输出仅供决策，不能代替验收、修改权限或自动执行外部命令。

## 核对当前目标

`craft-context-advice.mjs` 和 `craft-super-code-advice.mjs` 接受 `kind` 为 `goal` 的独立输入。示例见 Context 包的 `craft-goal` 或 Super Code 主技能的 `references/goal.md`。默认只报告缺项和不符项。需要多轮决策时还要给出已用轮次、上限和下一步性质。该输入只能单独交给建议命令。研发计划的顶层和 `sources` 下都不能放 `kind: "goal"`，即使节点标为已完成或另有可用的来源也会拒绝。

## 在交付中使用

从 Super Code 插件根目录运行 `node bin/craft-delivery.mjs run --root 项目目录 --task-id demo --json`，取得当前 revision。它绑定提交、工作区差异和计划。把下例中的 revision 替换为返回值，在项目内 .craft 下保存，使用同一命令加 `--file .craft/plan.json`。不能同时传 --run-mapped。工作区变更后须重新核对材料。单独使用时，从对应包根目录执行 `node bin/craft-super-code-advice.mjs < plan.json`。

```json
{
  "task":"demo","revision":"head",
  "claims":[
    {"id":"f","kind":"fact","revision":"head","source":"trace"},
    {"id":"d","kind":"decision","needs":["f"]},
    {"id":"x","kind":"counterexample","ref":"f","revision":"head","source":"replay"}
  ],
  "nodes":[
    {"id":"api","claims":["d"],"needs":[],"roles":[],"resources":["db"],"done":true},
    {"id":"client","claims":[],"needs":["api"],"roles":[],"resources":["db"],"done":true},
    {"id":"docs","claims":[],"needs":[],"roles":[],"resources":["files"],"done":false}
  ]
}
```

反例推翻事实，决策需重新核实。api 等待重排，client 等待上游，docs 可独立推进。hypothesis 始终作为假设。引用为调用方提供的证据代号，工具不鉴定出处。使用 next 的首批工作，实际完成、修复或取得新证据后更新节点重新运行。steps 给出原因。failures 和 failureKind 可区分 environment、implementation、test、design。累计三次应更换假设。resources 可放文件、环境、端口和契约的统一代号，缺少资源信息时单独安排。多仓 joint 可在 repositories 中声明 resources，冲突会拆批并更新联调绑定，不提供跨进程锁。

将下方各插件的输入对象放进 sources 对应键，保留一致的 task、revision，claims 统一取顶层值。Super Code 会调用包内分析函数，结果位于 analysis。节点的 repo 关联代码影响，id 关联失败任务。明确需要 datasec 的步骤保留人工核对当前会话的要求，隔离结果无法证明当前宿主已保护。核实后由宿主处理该步骤并更新剩余任务范围。仅对需要的角色设置 roles。第三方可在 providers 中声明 { "role":"slim","source":"external","task":"demo","revision":"head","status":"ok","durationMs":30 }。显式第三方优先，超过五秒、禁用、任务或修订不一致时转人工调查。输入仅描述可用性，插件不启动外部服务。可选来源错误会列入 unavailable。不要把建议作为审批、验证或产品验收回执。

## 每个包的独立输入

下列各行可分别通过管道送给本插件命令。输入中的业务材料应先脱敏。工具不保存输入。使用跨会话材料时，由宿主在允许留存的范围内保留证据代号和原始位置，重新核实来源。

**craft-context-advice.mjs** 根据已核实的事实、决策和历史回执挑选经验。同一任务只计一次，当前任务和一次性指令跳过。scope 为 preference 时，仅本项目 confirmed 为 true 的记录作为明确偏好。跨项目必须显式 portable，两个独立项目有成功证据后才建议审核迁移。反例暂停使用，失效时刷新，冲突交给用户。建议不写入偏好库。

```json
{"task":"demo","revision":"head","project":"p","claims":[{"id":"f","kind":"fact","revision":"head","source":"review"}],"lessons":[{"task":"earlier","project":"p","rule":"lookup","value":"trace","needs":["f"],"verified":true,"ok":true}]}
```

**craft-codebase-advice.mjs** 接收 craft-cb domain 返回的 events、transitions、tests 以及截断等元数据。可选 before 为此前的报告。比较规则及转换，将变化加入 changed，沿显式字段、API、消息或存储关联推导重验仓库。缺少当次契约复核、关联、影响起点或存在解析缺口时保留全部输入仓库。仅供决定先测什么，不能减少 joint 已要求的验证。规则位置对应输入事件，状态编号限于各自报告。

```json
{"task":"demo","revision":"head","contractReview":{"revision":"head","complete":true},"entities":[{"id":"a","repo":"service","field":"status","domain":{"events":[{"line":4,"rules":["approval"]}],"transitions":[],"tests":["test"]}},{"id":"b","repo":"consumer","field":"state","domain":{"events":[{"line":6}],"transitions":[],"tests":[]}}],"links":[{"from":"a","to":"b","kind":"api","evidence":"schema"}],"changed":["a"]}
```

**craft-slim-advice.mjs** 按时间顺序提供同一任务内不同工具的文本片段。file 是同一来源的稳定代号，start 从 1 起。budget 为不含换行符的 UTF-8 字节数。keep 为读取序号（从 0 起）和原始行号。相同位置的重复内容只保留一次，错误行优先且可超预算，再按关注词和变更排序。输出不含原文，原文仍由调用方在授权范围内读取。

```json
{"task":"demo","revision":"head","budget":80,"focus":["test"],"reads":[{"file":"log","start":1,"lines":["ok","error"]}]}
```

**craft-usage-advice.mjs** strategy 表示模型、工具或调度方案代号，workload 表示统一难度口径。按时间提交每次尝试的独立消耗，失败时提供 reason。相同任务重复失败建议换假设。budget 为整组 Token 预算。比较至少两种策略且任务集合相同、每组至少两个任务，先比较成功数，再比较计入失败的每成功任务消耗和耗时。trial 仅供预算内试用。

```json
{"task":"demo","revision":"head","workload":"fix","budget":5000,"attempts":[{"id":"run","task":"api","workload":"fix","strategy":"serial","tokens":500,"ms":400,"ok":false,"reason":"timeout"}]}
```

**craft-datasec-advice.mjs** doctor 取本插件 craft-doctor 输出的对应 reports 元素，probe 取市场 scripts/probe-datasec.mjs 实测的对应 reports 元素。now 和 expires 使用 Unix 毫秒。只解释同一宿主近一天内的隔离结果，日常拦截和信任状态保留未知。copies 可列 log、cache、lesson、usage、handoff，给出检查和清理建议，不删除数据。

```json
{"task":"demo","revision":"head","host":"codex","now":10000,"copies":[{"store":"log","expires":9000}]}
```

Codex 的 reviewedPrompt 仅表示同宿主、24 小时内、scope 为 isolated-reviewed 且 trust 为 trusted 的隔离探针结果。调用方须先核对真实信任流程与探针来源。默认隔离、托管入口和人工确认信任的隔离结果分别展示，均不能证明日常会话已启用保护。
