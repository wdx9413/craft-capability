# 能力建设验收台账

本台账与[批准计划](capability-evolution.md)和[六插件边界](capability-boundaries.md)配套。M0–M12 是需求组，组内细项可按计划原文行号定位。验收以实际入口的结果为准。仓库检查通过只证明本次列出的行为，仍待验证的计划目标列在右栏。

|阶段与归属|本次变化和验收入口|未覆盖的目标与边界|
|---|---|---|
|M0 四仓|统一为手动确认和自动完成，清理数字参数及旧路由|两个模式共用检查，自动完成须由用户明确选择|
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

两种执行模式均按实际改动补充检查，同一范围的质量要求相同。历史审批保留原记录，计划指纹改变后须重新核对。

- 验证默认手动、显式自动、旧参数和重复参数拒绝、缺少证据无法交付。目录安装与回退无需归档。
- 清空构建目录后需先构建 Memory 和 DataSec，再构建 Knowledge 及其消费者。已调整 pnpm build 顺序并从独立源码副本验证。市场覆盖率按[独立构建摘要](../craft-super-code/references/cli-tools.md)核对生成副本，手写代码保留完整覆盖要求。
- Claude 失败脚本对照中，未装插件时合成凭据进入模拟模型请求。加入本地脚本预检后同一样本未进入请求。动态输出、间接调用及脚本检查后的改动仍可能绕过静态判断。敏感环境应按宿主能力选用严格阻断或受控本地保护命令。
- Slim 重复输出遇到显式关注点时按可用预算保留匹配文本。Usage 月度趋势只使用带明确时间的回执，重复失败和子代理采用状态缺少证据时保持未知。

## 任务分类与风险检查

- 相对 e40a0af，修复中文风险漏识别和英文片段误报。classify 的 25 项测试通过，含同一任务两种模式的检查清单、下划线标识符、自定义主题和摘要不回显。c8 按 Git 增量统计，分类器行 17/17、分支 15/15，测试行 31/31、分支 4/4。Markdown 不计入可执行行。
- 源码技能的词法评测中，sc-classify 从 4/7 到 7/7，两套留出样例为 14/14 和 26/26。调试期间查看过样例，不能据此估计新任务的准确率。市场包使用统一技能入口，应另行验证打包的 craft-classify。关键词与摘要提供检查建议，无法可靠判断否定、引用及实际代码行为。
- 后续优先用未参与调试的任务核对实际宿主选路和误报，再补充真实多环境运行观测、附件与失败输出保护以及长期效果对照。保持各插件独立可用。

## 多环境诊断、经验纠错和成本对照

|入口|本轮变化|仍需核对|
|---|---|---|
|Runtime compare 和 OTLP|环境、服务、请求标识与构建匹配才有条件报告 verifiedRecovery。跨环境、非法编码和仅空白不同的构建不能据此判恢复|样本真实性、线上全量和因果关系|
|Context feedback|中性反馈后仍可用同一证据提交反例。索引修复按修订隔离|日常库未迁移，任意经验不会自动跨项目共享|
|Codebase contracts|四种语言的扁平连字符 JSON 别名参与跨仓分析|嵌套转换、动态派发仍需运行证据|
|DataSec flow、protect 与失败 Hook|合成媒体及失败事件嵌套字段受检，命令失败仍保留退出码|宿主已保存的内容无法撤回，未验证 OCR 或真实宿主全路径|
|Slim|保留中文错误与非零退出信息，识别 Node 通过测试名中的错误词|格式判断依赖日志形态，大量真实错误仍会返回全文|
|Delivery measure 和 Usage outcomes|闭合清单与会话归属一致才提供实付均费。手工和账单读数互斥，缺请求时保留未知|清单真实性及跨计划请求是否重复须由数据来源保证|
|Eval paired-host|按同名任务报告改善和退步，仅对双方都通过的任务累计耗时和用量，人工介入缺测时保留未知|历史 8 对中双方各 7 通过，delivery 均未通过，不能推断本轮模型收益|

对五份固定的本地测试和构建日志运行打包的 craft-slim --no-save --hint log --max-chars 2000，用 tiktoken 的 o200k_base 编码计数（含输出页脚）。原文合计 24030，修复通过用例名误报前 22687，修复后 19964。分别为 1401→345、851→359、2885→367、264→264、18629→18629。另在各输入中部插入同一条中文超时和非零退出码，五份输出都保留该行。此对照仅反映日志文本，不计提示缓存、回读或模型账单。

基线为 Capability dd91530 和 Eval 0e12adf。按 c8 和 Git 修改行核对，含测试，排除说明文档和市场构建产物。Capability 各组行与分支分别为 DataSec 82/82、40/40，Runtime 136/136、65/65，Delivery 126/126、40/40，Context 和 Codebase 72/72、18/18，Slim 和 Usage 125/125、48/48。Eval 188/188、94/94。市场包通过独立构建和文件比对核对。

## 跨仓联调、知识有效性与真实消耗

本轮相对 Capability dede6ab 和评测仓 6bb100e，把原来依赖引用和同名匹配的部分改为核对具体证据。所有测试使用本地项目、合成数据或已有脱敏记录，不修改日常安装和个人库。

|任务|可以复核的结果|使用条件与限制|
|---|---|---|
|[联调验收](../craft-super-code/references/cli-tools.md)|在两个临时 Git 仓及实际 Go 测试 JSON 上，声明目标、核验报告、独立 QA 引用后通过。去掉断言标记被拒绝，修改上游后报告过期。补测 Jest 与 pytest 矛盾证据|新计划应在 contract.tests 声明测试并要求 verified。旧计划的 attested 仅表示人工确认。工具无法证明报告来源和生产状态|
|[契约分析](../craft-codebase/README.md) 与 [知识复核](../craft-context/README.md)|Order.billing.status 定位至两层类型定义，排除 shipping.status。将核验过的文件绑定为来源后，无关文件改变仍可使用派生结论，来源改变后拒绝使用|仅支持可唯一解析的简单 TypeScript 声明。来源需显式绑定，按文件摘要核对。重新核对来源后仍需逐层确认派生结论|
|[敏感日志](../craft-slim/README.md)|内置 DataSec 结构化检查。混合日志的合成媒体被隐藏，中文失败保留，原文未缓存。旧五份日志输出仍为 19964 个 o200k_base Token|不识别任意编码或图片内容，不清除旧文件|
|[账单去重](../craft-usage/README.md)|临时两目录四条请求含一条重叠，核对后按三条计 375000 微美元。冲突或多份旧单缺明细时金额未知|同一宿主内请求 ID 需唯一，分组不可直接相加。不同计划的 Token 仍按计划统计|
|同任务评测|paired-host 可用显式清单核对任务、模型和环境，错模型拒绝。allTotals 包含未通过验收的任务，totals 仅比较共同通过的任务|旧样例身份未核实，双方各 7/8 通过。全量输入 96104→98851，耗时 98100→120879 毫秒。只说明该历史样本，不能推断当前收益|

本轮 pnpm typecheck、pnpm build、pnpm build:plugins、pnpm test:plugins 通过。五个插件领域集 342 项，Super Code 的 delivery、runtime、signal-evidence、observation 共 42 项，评测仓 npm test 共 321 项。c8 对 Git 增量含测试计数，Capability 行 825/825、分支 408/408，评测仓行 107/107、分支 63/63。Markdown 不计，市场生成文件单独核对来源和文件一致性。增量 lint 无错误，整文件仍有存量问题。

## 从任务推进到真实调用复核

|入口|已验证行为|边界|
|---|---|---|
|craft-delivery advance|按计划、范围、测试映射和证据返回下一步。打包入口复验失败后修复、修改后旧绑定失效、独立 QA 阻塞与最终门禁|仅显式指定当前绑定才运行已审阅的范围内 Node 测试。代码修复由宿主代理执行，其他技术栈使用项目命令。不能代替独立验收|
|craft-ctx learn|同入口恢复形成试用记录，独立任务采用并验证后生效。两次不同任务同类复发后变为 stale|必须绑定采用 ID 和验证回执。同一任务重试只计一次|
|craft-diagnose runtime trace 与 craft-cb runtime-path|本机 Node 请求 Python 返回 200。将请求转成 OTLP 样本后，关联两个跨度、两条日志、两个指标样本，定位 charge 和 lookup 及跨服务调用|日志、指标和跨度由本地脚本整理，未连接外部采集器。映射依赖提交、文件及行号，无法推断没有记录的动态调用|
|DataSec flow memory --ocr|本地 Tesseract 对三张合成 PNG 分别返回 detected、no-match、unavailable，均建议阻止，不回传识别文字|显式启用，限英文 PNG。调用方负责执行阻止，未覆盖任意图片或音视频|
|paired-host|四项合成工程任务在隔离 Codex 中执行，两侧均通过。评测仓 docs/paired-observations 记录输入身份、工具摘要和实测用量|仅比较命令输出对答题的影响。未验证长期返工、跨宿主或团队提效|

复核命令包括 pnpm build、pnpm typecheck、pnpm build:plugins、pnpm test:plugins 和 node --test。五个插件领域集 345 项，Super Code 相关集 89 项，打包后另复验 advance 两个场景。评测仓 npm test 共 322 项。按相对 9a753b7 和 0c73d78 的 Git 增量与 c8 交集统计，含测试的行分别为 821/821 和 140/140，分支分别为 351/351 和 90/90。配置和 Markdown 不计，市场产物独立核对。增量 lint 无错误，整文件仍有存量错误。

## 本次批准计划的实施台账

本节更新先前结论。完整范围见[实施计划](capability-evolution.md)。

|领域|已实现及验证|边界|
|---|---|---|
|Common|补充节点、认知、成本与安全契约。新事件标识去重，内容冲突标记不完整|旧记录继续按行统计|
|Super Code|requirements 按依赖和文件所有权输出 dispatch。run 检查范围、租约、回执和进展，保存检查点。切换分支和执行中失去租约会阻止验证回执写入|宿主负责编码、修复、再次调用和多仓调度，写入没有跨进程事务保证|
|预算|SC_TOKEN_LIMIT 和 SC_TOKEN_USED 控制 run，达到八成提醒，超限或缺读数暂停，已批准任务保存检查点|宿主须更新累计读数，无法拦截独立命令|
|Context|craft-ctx effect ID 按当前修订核算展示、采用及有凭据结果，同任务失败优先|还需扩展经验来源和自动淘汰，未迁移日常库|
|Codebase|craft-cb domain 输出字段、规则和转换候选。impact --json 增加间接测试链|静态匹配，动态调用和复杂别名需复核|
|Runtime|craft-diagnose runtime environments --before FILE --log FILE 对照不同环境同服务同输入的耗时和配置等差异|不能判定部署生效，未全面验证外部适配与自动复现|
|Slim 与 Usage|craft-slim --failures --json 提取同行模块、退出码和行号。craft-usage billing 合并重叠请求。diagnose 识别重复委派和展开|多行日志关联有限，冲突账单金额未知，尚未自动应用策略|
|DataSec|flow 新增外发、缓存、上下文、子代理、评测和交接。无法检查时建议阻止，明确 enforced 为假|调用方负责执行，多模态解析和宿主副本未全覆盖|

按计划表四仓起点核算。Common 执行 pnpm -r run build、pnpm -r run typecheck、pnpm test，410 通过、3 跳过。Capability 执行 pnpm build、typecheck、test:slim、build:plugins、test:plugins 全部通过。领域 node --test 561 通过、1 跳过，含修改文件的 c8 回归 117 通过，存在重叠。评测仓 npm test 分组通过 279、1、13、30 项。c8 与 craft-coverage 按 Git 差异含测试统计，Common 行 83/83、分支 12/12，Capability 行 654/654、分支 303/303，评测配对功能行 73/73、分支 29/29。ali-eslint 以上差异无新增错误，整文件仍有历史问题。文档、题面和观察数据不计代码，生成包另验。

历史四题复算双方各 4/4，命令共 4 和 10。新日志和账单各三轮，Codex 只读会话双方各 6/6，输入加输出 287746 和 183033，耗时 112437 和 96366 毫秒。命令入口由题目指定，日志耗时上升，不能外推总体效果。评测仓 docs/paired-observations 保留明细。examples/engineering 有 120 个题面及判据，按行号分为 80 和 40，尚欠独立夹具和盲测。

协作按计划编号。1 和 7 已有共享任务观察、压缩与展开计量，run 自动读取。2、3、4 仍需显式调用复核、影响和运行路径。5、6 仅覆盖已有恢复草稿和绑定回执的反馈。8 给出观察建议。9 仅部分入口实际拦截。未通过九条完整自动触发验收。三宿主真实会话、长期复发率、独立交付率、无泄露及性能门槛均未证实。回退设置 SC_DELIVERY_RUN=off，保留任务库和遗忘记录，隔离恢复原市场提交后核对来源。没有合入、发布或替换日常安装。

### 集成复核与回退

- 共享事件回放发现 Usage 汇总重复计数。Common 7597da5 修复后，向临时目录重复追加同一事件，craft-usage trace 仍统计一次，craft-delivery run 仍统计 10192 个节省字符。禁用该提供方显示 disabled。缺少标识的历史行无法安全去重。
- 评测仓 ce97b99 新增六种缺装组合，c8 另计 1/1 行和 2/2 分支。node scripts/ci/plugin-matrix.mjs 在三种宿主协议下各跑 18 组。市场仓执行 sync-from-capability、token-budget-check --all、check-self-evolution-runtime、node --test tests/*.test.mjs 和 pre-push-check。首次同步 9cc51e8 的 54 组回放及 38 项市场测试通过，默认加载估算 987/2000 Token。最终来源按市场仓 release.json 的 build_inputs 与 cli_plugins 核对，历史 component_releases 不表示本次构建。干净克隆复用已装依赖，Common 先编译 store-local、base，再编译其余包。比对两个 dist/plugins 和市场 plugins。
- 首次隔离安装 Codex、Claude Code、Antigravity 各六包，18 份文件均匹配。DataSec 三端均降级，Claude 缺失败输出替换，另外两端缺 PostToolUseFailure。隔离 Codex 和 Claude 未登录，Antigravity 会话超时。真实配对测的是开发期间的命令入口，未重测最终全部包。
- 首次离线回退按市场 636f9b1、候选、636f9b1 顺序切换，在同一隔离库读取同一经验成功。macOS 经 /var 别名运行旧 Context 脚本可能无输出，复核使用解析后的物理路径。未验证所有旧格式和迁移中断。每侧预热一次后交替启动 20 次 doctor codex，Slim、Context、Super Code 旧包与候选 P95 分别为 32.68/30.11、47.80/39.05、28.29/30.02 毫秒。只测进程启动到退出，不代表完整 Hook。
- Super Code 全目录在空工作目录和隔离 HOME 下 390/393 通过。review、verify、quality-check 三个测试文件从仓库目录复跑共 13 项通过。该次整套隔离结果仍有三项失败，不能当作全部通过。独立评审发现租约和反馈去重缺陷，修正后补测切换分支、测试中注销和无凭据后补证据。独立产品检查覆盖日志缺失、复制账单、空任务和关闭执行。

## 跨插件自动处理与异常回放

本节接续 Common 7597da5、Capability 4bb7ecf、评测仓 ce97b99、市场 0216a41。下表按批准计划的九条链路记录新增行为。插件继续独立打包，Super Code 内置所需的 Codebase 解析与 Usage 建议函数。仅使用当前任务提供的范围和已有本地证据。

|链路|已复核的入口|限制与关闭方式|
|---|---|---|
|1 任务关联|同一 SC_TASK_ID 下，打包后的分类、推进、压缩、展开与用量汇总关联到同一任务|仍需宿主传播任务标识。没有观察不等于未安装|
|2 来源复核|召回按需核对来源，采用后来源失效的知识不再记为命中。craft-ctx reconcile --task ID --json 返回直接和派生失效数|全库复核为显式操作，无文件监听器|
|3 验证计划|craft-delivery run 到 map 时，自动给出已批准范围内的测试及一层间接调用候选。超限和文件不可读标记 partial|按文件声明和名称推断。最多 100 个路径、单文件 256 KiB、总计 2 MiB，不自动执行候选。SC_TEST_IMPACT=off|
|4 运行关联|craft-diagnose runtime trace 对失败跨度自动核对当前仓提交，用 Git 对象定位声明区间。脏工作区不覆盖运行证据|只返回路径摘要和位置，旧提交或缺证据明确降级。跨仓需提供授权根目录。SC_RUNTIME_SOURCE=off|
|5 修复学习|Context 在下一次召回按任务检查输入变化，匹配真实恢复回执后生成试用记录。重复输入复用游标|不处理无凭据的任意结论。CRAFT_CTX_AUTO_LEARN=off|
|6 采用反馈|独立任务采用后由召回处理对应回执，重复召回不重复记分。无关账本超限时只核验有界回执|需真实采用标识。关闭自动晋升仍可记录普通反馈。恢复晋升由 CRAFT_CTX_AUTO_PROMOTE 控制|
|7 展开计量|打包后的 Slim 两次展开，Usage 和 Delivery 计数一致。展开字符缺失、非法或溢出时保留次数，字符量未知|字符节省不代表账单节省|
|8 效率反馈|同任务累计两次展开后 Usage 和 run 给出保留更多上下文的观察建议。验证状态不变|SC_USAGE_ADVICE=off 关闭 run 提示。未向 Context 自动写入长期策略|
|9 数据保护|Codex 与 Antigravity 增加工作目录内显式脚本预检，Claude 和 Codex 检查响应旁的错误字段|CRAFT_DATASEC_SCRIPT_PREFLIGHT 支持 off 和 strict。脚本为静态启发式检查，无法撤回宿主副本或补齐缺失失败事件|

工程检查采用 pnpm build、pnpm typecheck、pnpm test:slim、pnpm build:plugins、pnpm test:plugins。Common 运行 pnpm -r run build、pnpm -r run typecheck、pnpm test，411 通过、3 跳过。Capability 的领域测试与指定 Runtime 和协作测试共 579 通过、1 跳过，另有 observation 10 项、runtime-links 1 项通过。评测仓打包入口 engineering-replay 5 项通过。按本节起点用 c8、LCOV 与 craft-coverage 交集计入测试，Common 行 33/33、分支 11/11，Capability 行 550/550、分支 208/208，评测仓行 90/90、分支 12/12。ali-eslint 增量无错误，整文件仍有历史项。文档、类型检查配置与生成包单独核对。上述结果不证明全部链路在缺装、第三方替换、超时、重复及过期场景均已通过，也不证明真实三宿主和长期成本指标达标。

## 近期成本反馈、附件抽查与配对重试

本节从 Common a604f99、Capability 2a1de9a、评测仓 62aa17d 和市场 ff8f21d 继续。当前实现保留上一节的开关与审批边界。

- Context 的 reconcile 和召回可读取同任务近 24 小时内成功、有唯一标识且有正整数展开量的 Slim 记录。达到两次后，返回扩大首次读取范围的试用建议。普通串行召回按展示记录去重，并发召回仍可能同时展示。缺证据、外部替换、异常记录和超限时不自动采信。CRAFT_CTX_USAGE_ADVICE=off 或 CRAFT_CTX_AUTO_LEARN=off 可关闭。不会执行命令或晋升长期规则。
- DataSec 的[附件入口](../craft-datasec/README.md)新增 JPEG、可选中文识别、PDF 首页、首张嵌图、压缩文本、视频首帧和字幕。合成 JPEG、嵌图、字幕、视频首帧、嵌套压缩文本实测命中。本机缺 chi_sim 和 pdftoppm，中文与 PDF 只验证了真实降级和模拟成功。未覆盖整段转写、所有页帧与完整 Office 格式。检查只建议阻止，三端的失败输出缺口仍在。
- 评测仓的 collaboration-replay 从临时目录运行真实插件。覆盖缺装与外部替代文件、重复展开和展示、旧快照、运行提交不符、标准输入超时，以及失败后修复形成试用、第二任务采用和复验。Codebase 与 Context 由测试依次调用，DataSec 的检查建议由调用方读取。尚无九条链路全部异常组合自动通过的证据。
- 配对记录可计入非零退出与编号重试，缺失计量时拒绝比较。120 道工程题各补一条公开小样本和严格 JSON 判题，日常 80 题用四批独立 Codex 只读会话作答，76 道匹配。未向模型提供预留 40 题。仅验证局部判断，不能代替完整项目实作、首次独立验收或盲测。
- Common 全包构建、类型检查、pnpm test 通过，412 通过、3 跳过。Capability 的 pnpm build、pnpm typecheck、pnpm test:slim、pnpm build:plugins、pnpm test:plugins 通过。Context 91 项、DataSec 96 项通过。c8 与 Git 增量交集含测试，Common 行 57/57、分支 29/29，Capability 行 365/365、分支 178/178。真实对照见评测仓 docs/paired-observations。

## 当前 DataSec 默认范围与全量复测

本节按用户最新范围更新此前的默认策略。DataSec 仅默认限制文本中的中国大陆手机号和邮箱，不默认检查或阻止图片、PDF、Office、压缩包及音视频附件。附带文本仍检查。CRAFT_DATASEC_ATTACHMENTS=on 开启未验证附件阻止，实际解析仍需手动指定文件检查参数。扩展文本规则由 CRAFT_DATASEC_RULES、严格配置或项目自定义规则显式启用。详见 [DataSec 说明](../craft-datasec/README.md)。Context、Slim 和 Super Code 自身的落盘、报告和日志保护仍显式保留。

按 4ba1b3a 和评测仓 dd38758 取增量，c8、LCOV 与 Git 交集含测试和构建脚本，Capability 行 160/160、分支 115/115，评测仓行 68/68、分支 13/13。ali-eslint 增量无误。pnpm build、pnpm typecheck、pnpm test:slim、pnpm build:plugins、pnpm test:plugins 通过。领域与选定脚本共 629 通过、1 跳过。评测仓 npm test 分组 291、1、13、30 通过。Common 未修改，类型检查及 412 项测试通过，3 项跳过。

评测仓三端打包 Hook 验证手机号和邮箱命中、默认放行扩展类别与附件，以及显式开启后的行为。120 道公开小样本实际作答 113 道匹配，其中日常 76/80、预留 37/40。预留题已经使用，不能继续当作未暴露盲测。本轮未改变日常插件或信任配置，协议验证不代表实际加载。

## 多仓推进、真实回读与独立验收

本节接续 Common f0170ad、Capability 4234531、评测仓 6ae60de、市场 e84d4f6。本轮仅验收 Claude Code 和 Codex。保留其他宿主适配，未验收其实际会话。DataSec 继续仅默认检查手机号与邮箱。

- [多仓联调](../craft-super-code/references/cli-tools.md)按依赖给出可并行批次和当前可执行待办，联调仓放在末端。上游失效或重验后需要重新验证受影响的下游，无关分支保留。使用全仓差异保守判断，未区分契约与普通代码改动。旧计划重新绑定验收，外部推送、合入、部署、运行均与本地验收分开。命令本身不写外部系统。
- [Slim](../craft-slim/README.md) 的 CRAFT_SLIM_FEEDBACK=on 试用策略在同任务出现两次有效展开后适当保留更多内容，默认关闭。打包后同一 400 行合成日志重复提示由 107 字符变为 2624 字符，包含所需中段。该样本只证明保留量变化，尚未证明节省总成本。
- [Usage](../craft-usage/README.md) 的 audit 提供 readEvidence。打包命令在 3 次各 3 字节的成功读取中识别出 3 字节重复内容。缺测保留未知。
- doctor 在当前目录显示近一天同宿主 Hook 记录和未观察事件。任务有标识时匹配任务哈希，无标识时可能匹配同名目录。直接运行 Hook 可以产生记录，不能证明已信任或拦截。没有自动修改权限。
- 评测仓新增 followUp，计量首次实际独立验收、验收后返工、无人介入且独立验收通过、适用范围内复发及重复读取比例。历史数据未提供时不回填。重复轮次输入单列，不能用作独立样本。

Common 类型检查和 pnpm test 通过，413 通过、3 跳过。Capability 的 pnpm build、pnpm typecheck、pnpm test:slim、pnpm build:plugins、pnpm test:plugins 通过。Usage 测试 120 通过、Slim 和任务跟踪 28 通过、四仓联合及外部阶段定向 3 通过。按上述基线 c8 与 Git 增量交集含测试，Common 行 172/172、分支 85/85，Capability 行 311/311、分支 118/118，评测仓行 110/110、分支 63/63。包验证与真实用户收益单独判断。

## 多仓执行与回读成本复验

[联合执行](../craft-super-code/references/cli-tools.md)默认只读。显式指定 joint --run-mapped 和逐仓绑定后，按最早待办批次整批预检，串行执行映射验证。测试失败、预算暂停或工作区漂移即停止。不会自动批准计划、越过复核或执行推送。上游变更引起的重验须在对应仓重新执行。

Slim 反馈仅在额外预算能容纳全文或重复内容已核实的情况下扩大返回。打包 CLI 三轮交替回放，每组取全 12 项证据。关闭时输出 36951 字符，调整前开启为 45066，调整后开启为 37422，展开次数从关闭时的 12 次降至 9 次。字符口径包含摘要和按需展开，不等同于模型计费。保留默认关闭。

市场仓的 scripts/probe-datasec.mjs 使用隔离本地端点验证实际提示拦截。Claude Code 通过，Codex 默认安装后两种联系方式仍到达本地模拟端点，原因未确定。未调整信任或日常配置。协议回放不代替此项验收。
