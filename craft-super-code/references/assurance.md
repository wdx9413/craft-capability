# 长任务恢复与交付核对

在原工作树用 `craft-delivery run --task-id <任务代号> --json` 查看 assurance。自动模式也可以用 drive。先检查当前有效审批、保护状态与下一步动作，再看以下建议。检查点不能续期审批或替代授权。authority.grants 始终为空。范围变化、共享写入、外发、启动代理、迁移、部署、生产操作均须核对用户已给的动作、目标与环境。只读约束触发 check_read_only 时先核对用户原话。

## 恢复与遗漏

- 当前任务目录 `.craft/tmp/tasks/<任务代号>/` 的 assurance.json 保存进度、目标、会话和验收映射摘要。首次返回 start，计划、分支、目标或工作区版本变化返回 revalidate。历史保留最近八个旧目标摘要。crossDay 按 UTC 日界计算，crossSession 比较宿主提供的 SC_SESSION_ID 与 CODEX_THREAD_ID 摘要，均缺失时无法区分会话。恢复时以当前门禁、continuation.steps 和重新核对的缺口为准。遇到 inspect_checkpoint 先检查文件格式、权限与任务归属。
- requirements.items 按批准验收项的零基序号列出缺少的实现、测试、验证与产品验收。orphaned 是未关联的范围内变更序号，outside 是越界数。文件序号均对应 scopeFiles。
- 可在任务目录放置 requirements.json，最多 256 KiB 和 256 项。以下示例须替换为批准计划的 planHash。原始要求逐条登记，尚未定义验收的要求保留空数组。original.gaps 标出缺失验收或越界文件，extra 列出无法追溯到清单的计划验收项。未登记时为 unknown，计划不符为 stale。清单只能核对明确登记的对应关系，未结构化的意图仍需逐项确认。

```json
{"planHash":"替换为当前计划摘要","requirements":[{"acceptance":["保存订单"],"scopeFiles":["orders.js"]}]}
```

## 回归与上线效果

repair 时 regression.selected 以失败定位、直接映射、影响候选、其余映射为序。首次优先一例，连续失败扩展到范围内全部映射。item 和 test 对应验收与文件序号，entry 和 expected 是原映射的摘要。Node 用例给出参数模板。复现前核对任务、文件和权限，仅用批准的测试路径替换 scopeIndex。其他运行器按 external 处理。没有可用映射先添加复现断言并重新 map。正式验证仍走完整的绑定验证和独立 QA。

resume.replay 的 failed_run 记录当前映射下失败的验证。修复后映射不一致提示 remap。映射一致、版本变化且完整验证通过才提示 mapped_suite_passed。该信号不能证明单个断言曾经失败，需保留复现证据。

通过原有 observe 登记 push、merge、configuration、migration、deployment、runtime。rollout 分别展示各阶段报告、目标与依据摘要。缺失、超出 24 小时或未来的时间戳返回 unknown。部署成功后仍须单独检查运行效果。报告不会授予写入权限。

## 多代理扩缩和失败接管

在 joint 计划中提供 workers 和可选 maxParallel（1 至 64）。capacity.active 为当前分配数，add 列出需要扩大并发或补充技能的任务，release 列出可释放的空闲代理。未满足整批分配时不能执行该批映射验证。遇到 blocked 或 findings，takeovers 为每项匹配不同的空闲代理，无人可替时提示 escalate。宿主先排查问题，核对授权与资源释放，保存旧结果，将原代理设为 offline 并移出已处置的旧回报，再运行 joint 获取新绑定。脚本不启动或停止代理。

## 提交后登记

工作树干净且当前任务的起点早于 HEAD 时，observe 与 run 都使用任务起点到 HEAD 的差异。先前工作区的报告不会沿用。确认当前提交、目标环境和实际结果后重新登记，再从 run 的 assurance.rollout 回读。审批失效、没有可识别差异或同时存在已提交和未提交变更时无法登记。map 与 qa 仍使用工作区差异。
