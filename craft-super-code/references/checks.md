# Checks for both modes

1. Establish a baseline, run pre-plan `craft-clarify` checks (auto-pass when clear, pause on material ambiguity), and state acceptance criteria. Auto is default within authorized scope; explicit manual mode waits for plan and acceptance approval.
2. For changed contracts inspect callers, compatibility and tests. For shared state, schema or concurrency include rollback, failure and race scenarios. Review protected paths and sensitive data boundaries.
3. Reproduce, implement, run project checks and `craft-verify --anti-gaming`, measure executable diff line and branch coverage. Check DDL when applicable.
4. Confirm the review endpoint is authorized for the diff. Select a model with `--model ID` when multiple local models exist. Default diff covers unstaged tracked edits only. Use `--staged` for staged changes and `--base REF` for commits. Account separately for untracked files. Never count empty, truncated or unavailable reviews as complete.
5. Follow the approved plan and applicable smart review policy. When independent review is required, use `craft-code-review` or an authorized isolated `node "<plugin_root>/bin/craft-review.mjs" --req "<3-5 sentence requirement>"`. Fix verified findings within scope and recheck the new diff. An unavailable reviewer blocks any mandatory review.

## 选能发现错误的检查

`craft-classify --files … --plan-summary … --acceptance … --json` 返回 `verificationHints`。这是建议，不会执行命令、改变授权、降低风险档或生成回执。先确认用户从哪个入口做什么、应看到什么、什么绝对不能发生。常规小改先跑项目静态检查和相关单测。改契约要从调用方验证；改界面要在允许的宿主看实际渲染；改解析器可测往返性质；改状态机要覆盖重复、乱序和中断。有限枚举只覆盖给定状态和步数，不等于形式化证明。缺少真实环境就列明未验证范围。

已批准的工程任务用 `craft-review --task-id ID --dry-run` 核对脱敏后的目标、约束和每条验收项。`--req` 只能补充，不能改写已批准的要求。默认只生成本地审查包，缺失或过期的要求不能当作已评审。仅在获准把计划和差异交给指定后端后，才显式传 `--task-id ID --backend api|codex|claude --send-spec`。外发前核对两个版本的文件路径，任务外改动和额外的上下文文件不随包外发。本机专用安全指引和领域说明仅供本地审查。只评审部分文件不能签整份差异。旧任务缺审批时的内容摘要，需要先重新核实并批准计划，不能自行补签。自动化检查不替代独立验收。

普通验证和隔离回归分别留证。先用 `craft-verify --mode test --anti-gaming` 核对所有相关测试，再对同一版本执行 `--regression FILE --anti-gaming --cmd "…"`。专项只证明那个断言在旧实现失败、当前实现通过，不得把它扩算为其他测试也执行过。计划、文件或断言不匹配时须重新验证。

## 验证记录与项目经验

- 命令名是简称。没有加入 PATH 时，在目标项目运行 `node "<Super Code 插件目录>/bin/craft-verify.mjs"` 或 `node "<Context 插件目录>/bin/craft-ctx.mjs"`，后接对应参数。不同插件根目录不能混用。
- 同一个真实任务保持 `SC_TASK_ID` 不变。保留能失败的用例，修复后以同一入口和用例执行 `--mode test --anti-gaming --cmd "…"`。同名测试替换输入、通过别的测试都不算恢复。原专项文件保持不变，新增边界另跑。测试条数、行为证据、回执和知识晋升分别核实。Python `-m unittest` 的非空、未跳过结果可作为测试执行证据，不等于行为断言已绑定。
- 只有实际采用某条经验且允许记录时，按 Context 单装流程取得本任务的 `useId`。在对应专项复验传 `--task-id TASK --ctx-use-id USE`，由 Context 核对修订和计分。缺少 Context 时保留原验证证据，不推断经验有效。复盘见 [经验移交](learning.md)。

## 3-Strike Circuit Breaker
For partial task usage after verification, run `node "<plugin_root>/bin/craft-delivery.mjs" measure --task-id ID --host HOST --usage FILE` on a local transcript containing explicit task IDs.

If `craft-verify.mjs` exits with code 3 (same error hash 3 times), STOP editing and output:
1. Summary of the 3 attempted fixes
2. Root-cause hypothesis
3. Decision branch for human approval

## 核对命令和跟进实际结果

使用独立批准的原始清单，不能用生成后的命令反推清单。命令保存为原文，清单可以是 {"template":"run --targets {{ids}}","ids":["7","12"],"count":2}。只允许一个十进制 ID 列表占位符。其他命令用只有 template 的独立参考原文逐字比较，含末尾换行。

运行 node "<plugin_root>/bin/craft-delivery.mjs" check-artifact --before reference.json --file actual.txt --json。两个输入须在仓内，无软链，各不超过 1 MiB。非零时停止交付可执行内容。成功只表示匹配，仍需核实授权、预估影响和实际作用范围。工具不执行命令。Stop 在能收到最后回复时补查围栏代码与提示冲突，宿主无法控制重试时仅提示。

用 observe 分别登记 deployment、runtime、reproduction、followUp，target 应统一为环境和实例标识。一次部署使旧运行结果失效，重跑原问题后再记录后续观察。用户要求不再跟进时记 paused。status --json 的 reported 仅代表已报告，不能作为发布许可。原有 push、merge、configuration、migration 独立展示。

在已有批准任务上用 snapshot --task-id TASK --actor SESSION --file conditions.json --json 生成本机摘要。条件文件按需列出实际宿主、模型、协议和依赖摘要。复验时加 --before 先前的快照，基线改变或上次已过期时返回 3。必须重新检查后再建立新基线。快照和对照文件放在工作树内的 .super-code 私有目录，避免改变代码差异。跨会话只交换无正文快照。

## 受管任务追踪

沿用当前任务身份。任务首次执行和每次重试各用独立的 CRAFT_RUN_ID。CLI 子进程传递 SC_TASK_ID、SC_SESSION_ID、CRAFT_RUN_ID、CRAFT_ENV_DIGEST，跨端同轮接续只替换自己的宿主和真实会话标识。不同工作树默认隔离，仅允许明确共用 CRAFT_TASK_GROUP 的同一任务跨目录关联。缺失身份保持缺测。关闭追踪时尊重 CRAFT_TRACE=off。

已有可信环境信息时，用 craft-delivery trace-start --host HOST --task-id TASK --actor SESSION --data JSON --json 登记一次。JSON 六个字段 model、hostBuild、plugins、rules、baseline、strategy 填实际模型、宿主构建、插件构建摘要、规则摘要、基线和策略，不能用猜测补齐。返回 runId 和 environment 分别供后续命令设置 CRAFT_RUN_ID 与 CRAFT_ENV_DIGEST。只提取值，不把输出当作脚本执行。无法传环境变量的宿主 Hook 在相同工作树、宿主、会话的两小时区间内仅做报表关联。任务结束用同一运行标识执行 craft-delivery trace-end --host HOST --task-id TASK --actor SESSION --json。已关闭的轮次不得重用。发生冲突时停止关联，核对真实会话后另开轮次。

涉及复用、范围变化、人工确认或用户纠正时，使用 craft-delivery decision --task-id TASK --data JSON 记录备选动作、选择、理由类别和依据摘要。只记可核实信息，不写推理正文。selected 和 alternatives 从 reuse、extend、create、simplify、guard、ask、defer 选，reason 从 existing、missing、scope、risk、authorization、regression、cost、correction 选，evidence 为原始证据的 SHA-256。一次选择至少有两种不同的实际备选。其余步骤继续使用 map、verify、qa、observe 和 measure，验收人身份与宿主会话分别核查。追踪记录不授予权限。

### 浏览器观测

受管任务沿用同一 CRAFT_RUN_ID，按实际情况填五个枚举。命令只登记事实，不启动浏览器或授予验收。退出码 0 表示记录已写入，业务结果看 readback。未获记录授权的只读任务不调用。

```sh
craft-delivery browser --task-id "$SC_TASK_ID" --data '{"route":"ego-cli","reason":"default","login":"reused","action":"reload","readback":"matched"}' --json
```

- route 和 reason 配对。ego-cli 配 default，ego-mcp 配 launch、connection、sandbox、script-input 或 cli-missing，指定其他入口用 specified 配 user 或 project，项目隔离测试用 project-e2e 配 project。
- action 为 open、reload、interact 或 write。login 为 reused、verified、not-needed、required 或 unknown。只有观察到认证页面和预期对象时才记录复用登录态。
- 连接失败用 unknown 和 tool-blocked。确实需要登录才用 required 和 login-required。页面未就绪用 page-unavailable，无法回读用 unconfirmed。核实对象且登录状态明确后才能填 matched 或 mismatch。只有实际不符会产生待复核的回归候选。
- 切换通道先看当前页面。重载前排除未保存输入和重复提交风险。不得记录原始地址、凭据、账号、页面正文和报错。未执行不能填通过。
