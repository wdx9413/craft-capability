# 能力建设验收台账

本台账与[批准计划](capability-evolution.md)和[六插件边界](capability-boundaries.md)配套。M0–M12 是需求组，组内细项可按计划原文行号定位。验收以实际入口的结果为准。仓库检查通过只证明本次列出的行为，仍待验证的计划目标列在右栏。

|阶段与归属|本次变化和验收入口|未覆盖的目标与边界|
|---|---|---|
|M0 四仓|隔离工作树、基线、能力边界、自动实施与独立验收|手动确认或自动完成。明确执行 L5 时兼容自动完成与最高检查强度|
|M1 Common|projectIdentity 按设备和 Git 公共目录识别，跨工作树共享，同名克隆隔离。任务组显式关联|换机、重建文件系统或克隆后需重新确认绑定|
|M2 Context|[存储与迁移](../craft-context/README.md)。migrate-project 预览、校验、合并旧库、按墓碑排除条目，冲突停止，中断可重试|保留原始快照和已遗忘正文，限制检索和使用。没有迁移日常库|
|M3 Context|project-learning 测试验证失败恢复草稿经独立任务采用并复验后晋升。反例暂停，recheck 后按修订边界重新取证|自动提取限匹配回执的恢复草稿。除三种内置规则外可本机审核受控通用规则，证明绑定适用范围，仍需两个独立项目，不共享任意正文|
|M4 Super Code|[需求与联合验收](../craft-super-code/references/cli-tools.md)。requirements 对照约束和设计、重排受影响依赖。joint 检查工作区和联调证据|产生建议，不会自动改写需求、替用户作设计决策或远程调度|
|M5 Super Code|runtime 支持有界日志、进程、端口、本机 HTTP、容器状态、OTLP 跨服务追踪与修复前后对比。28 个失败只有 2 个证实时保留 26 个未知|容器使用模拟 Unix 套接字测试。外部平台、真实多环境及无标识的指标关联未验证。已按服务、跨度和纳秒时间窗核对 OTLP 指标样本|
|M6 Codebase|[字段、状态、关系与历史](../craft-codebase/README.md)。四语言结构、跨文件最多八跳传参、重载候选和循环边界、跨仓扁平字段、SQLite 摘要复用|静态候选不能证明多态、复杂序列化及跨语言运行路径|
|M7 Super Code|Node 测试可结合 V8 区间识别未执行断言。Jest 对照排除初始化失败和缺少目标 matcher 的报告。本地健康检查验证不同构建|已补 pytest-json-report、Go JSON 定向断言核验。无证明标记及历史回执仍可能无法判断，报告来源需单独核实|
|M8 Slim|[任务差异与意图](../craft-slim/README.md)，保留关键行，漏报时停用策略。同任务复用、按压力调整和回读计量|本轮按字符对照，不能据此声称实际模型账单下降|
|M9 Usage|[预算与交付分析](../craft-usage/README.md)，显式多目录分组、失败后重验、重复检索和线性预测。缺测不预测|采用记录不能证明策略收益，已支持按月统计和显式子代理采用记录。无记录时保持未知，长期样本仍有限|
|M10 DataSec|[流向检查](../craft-datasec/README.md) 覆盖九个目标和本地文本、JSONL、转义嵌套。实测见下|二进制和多模态附件、失败输出及宿主持久副本未全覆盖|
|M11 Eval|engineering-replay 通过构建入口核对部分失败与源码位置、聚焦压缩、独立回执晋升与第三任务召回、审计脱敏|合成回放不代表真实用户的长期效果。部分链路由测试串联|
|M12 Marketplace|离线切换基线、候选与原基线，逐文件比对。以市场 release.json 和组合矩阵核查最终来源|源码提交后再生成市场记录，未发布、未更改日常安装|

## 公共契约与协作

公共包的 identity.ts 提供项目、任务、证据、观察、认知引用、结果和可用性类型。Git 身份失败时 gitVerified 为 false，Context 在已有 Git 元数据时拒绝共享。目录名和远端 URL 不参与合并。设备标识取自主机名、系统和处理器架构，仓库标识还依赖卷、文件号和创建时间。换机或复制目录后应重新核对归属。

taskSignals 延续按工作目录和任务标识关联的本地观察，增加 expandedChars。跨仓关联需同时指定相同的 CRAFT_TASK_GROUP 与 SC_TASK_ID。统计字段只能作参考。项目身份不会自动使不同工作树的事件流合并。Runtime 到 Codebase、DataSec 的联动由回放测试串联，尚未自动触发。Context 采用与反馈必须关联真实证据。插件缺失时不替代验证或扩展权限。

## 验证与回退

四仓从远端 main 的 64695b0、8ac1318、5e42c4d、8e90ecc 起步，顺序为 Capability、Common、Eval、Marketplace。包仓库离线，复用本机已有工具并将工作区链接指向隔离源码。未修改锁文件。基线 Common 407 通过、3 跳过，Eval 314 通过，市场 35 通过。Capability 的 build、typecheck、test:slim、build:plugins、test:plugins 均通过，其中交接用例需隔离当前宿主会话变量。

从隔离工作树父目录将 CRAFT_PLUGIN_BUILD 指向 craft-capability/dist/plugins，CRAFT_MARKETPLACE 指向 craft-marketplace，均使用绝对路径。先构建 Common 各包，再执行上述 Capability 命令。Eval 运行 npm test 和 node scripts/ci/plugin-matrix.mjs。市场验证直接使用插件目录，运行 node scripts/sync-from-capability.mjs "$CRAFT_PLUGIN_BUILD" --apply 后检查 release.json 的源码快照与各包摘要，再运行 node --test tests/*.test.mjs。只有另需离线压缩包时才打包。

离线对照将基线、候选、原基线依次装入临时目录。对相同成功样本调用 craft-diagnose runtime observe，退出码依次为 2、0、2。每次按源目录逐文件核对。该实验只验证代码包切换。旧版不会读取新私有库，回退前须冻结写入、保存当前库并核对所有迁移后修改及遗忘记录。不能将旧目录直接覆盖新库。可用 CRAFT_CTX_AUTO_PROMOTE=off 或 SC_RUNTIME=off 分别关闭自动晋升与运行观测。未迁移用户真实数据。

## 首轮实测结果

- Common 五包 npm run build、npm run typecheck 和 pnpm test 通过，409 通过、3 跳过。Eval 的 npm test 分组通过 273、1、13、30 项。
- Capability 已运行上列五条 pnpm 命令。Node 领域集 906 通过、1 跳过，另在空工作目录运行租约相关测试 14 通过。增加嵌套样本后，DataSec 与 Usage 定向复测 96 项通过。隔离当前宿主的会话变量，避免污染测试任务身份。
- 以各自基线和未跟踪源码为范围，Node LCOV 配合 c8 覆盖测试文件。Capability 增量行 2964/2964，分支 1289/1289（清空旧测试缓存后复核）。Common 132/132、34/34。Eval 101/101、16/16。市场包由生成器产出，按同源代码、摘要和安装回读验证。ali-eslint 增量无错误，Capability、Common 整文件仍有既有错误。
- 本机临时 HOME 中三个宿主各六包均与构建文件一致。Claude 对照请求到达本机端点，含合成凭据的请求被拦截。Codex 默认安装两类请求均到达，仅在一次性隔离进程允许已检查的 Hook 执行后拦截成功。日常使用请在宿主中检查并确认 Hook 信任。Antigravity 安装通过，未登录，真实会话未验。doctor 报告 Claude 失败输出替换缺口，另两端缺 PostToolUseFailure。请勿据此假定所有失败路径受保护。
- 同机各生成 80 个 TS 文件，4 路并发写入 8 条笔记，两组均全部退出成功。首次调用与随后 5 次独立进程中位数以毫秒计。Context 检索从 58.9 / 57.9 变为 64.6 / 65.6，Codebase flow 从 46.0 / 34.1 变为 69.9 / 60.7。新增结构分析使工作目录累计增长从 84278 到 125990 字节。子进程累计峰值从 61030400 到 61194240 字节。单轮数据受机器负载影响，未声明性能改善。可设 CRAFT_CB_GRAPH=off 关闭结构分析。

## 补充验收

对照首轮开发分支，Capability 从 f9d2592 起，Marketplace 从 4626300 起。用户只需选择是否自动完成。两种模式保留相同的授权限制，明确要求执行 L5 时采用自动模式和严格检查。未定义 L4。普通 CLI 输出检查范围，JSON 兼容原有内部字段。

- 已验证手动默认、显式自动、L5 兼容、仅指定检查强度仍为手动、重复参数拒绝、缺少证据不能通过。离线插件目录直接安装与回退，无需归档。
- 清空构建目录后需先构建 Memory 和 DataSec，再构建 Knowledge 及其消费者。已调整 pnpm build 顺序并从独立源码副本验证。市场覆盖率按[独立构建摘要](../craft-super-code/references/cli-tools.md)核对生成副本，手写代码保留完整覆盖要求。
- Claude 失败脚本对照中，未装插件时合成凭据进入模拟模型请求。加入本地脚本预检后同一样本未进入请求。动态输出、间接调用及脚本检查后的改动仍可能绕过静态判断。敏感环境应按宿主能力选用严格阻断或受控本地保护命令。
- Slim 重复输出遇到显式关注点时按可用预算保留匹配文本。Usage 月度趋势只使用带明确时间的回执，重复失败和子代理采用状态缺少证据时保持未知。
