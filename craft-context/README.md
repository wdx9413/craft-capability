# Craft Context

跨端统一记忆总线（`craft-ctx`），围绕 **热知识（`Knowledge`）**、**冷档案（`SessionArchive`）** 与 **本机环境画像（`EnvProfile`）** 管理个人跨会话资产，统一收口于 `~/.craft_data/{global,projects/<name>-<8位hash>,runtime}`，**不在代码仓库或 worktree 内自动建 `.craft/`**（详见 [GLOSSARY.md](../GLOSSARY.md) 与 [storage-and-memory-spec.md](../docs/storage-and-memory-spec.md)）。

## 只想接着做一件事

直接说「用 craft-goal 接着整理两份同名的讲义，保留原件，核对两份内容。只整理本地文件，不发给别人」。助手从原任务找目标和约定，核对实物后说明完成了什么、还有什么没核实。不需要 Git、工作台或研发插件。

`craft-goal` 随本插件分发，只使用当前任务材料。按需将[示例](../shared/goal.md)通过标准输入交给 `node <插件目录>/bin/craft-context-advice.mjs`，命令只返回判断建议。若希望将可复用的方法留到以后，另按[单装流程](standalone.md)预览和复核。进度与临时授权留在原任务。

## 常用命令

- `craft-ctx search "<query>" [--history] [--host codex|claude|antigravity] [--semantic] [--json]` 查热知识。宿主记忆按正文去重，排除同源宿主。项目内可读取合法父工作区的记忆，缺少工作目录或使用临时目录时只能召回全局宿主知识。`--history` 另查 Codex 冷层历史摘要。
- `craft-ctx sync-hosts [--from codex,claude] [--dry-run]` 只读采集 Codex（`~/.codex/memories_v2/`）和 Claude（`~/.claude/projects/*/memory/`）。单独选一个来源只刷新该来源。删除和改名会清理对应的缓存和副本。同步后保存的是经过规则脱敏的本地明文。
- `craft-ctx review-unattributed [--limit N] [--json]` 查看无法归属正式项目的 Claude 记忆预览。它们只保存在数据目录的 `runtime/unattributed-claude/` 下，最多保留 200 条，不自动注入。
- `craft-ctx env [--show|--reset]`：查看或重置当前仓库的 `env.json`（本机 JDK/Maven 参数）。
- 若本机存在旧版 `~/.craft-context/`，仍保持只读兼容，可用 `craft-ctx migrate --from ~/.craft-context` 迁入统一目录。

## 召回、撤销和评测

Hook 只展示完整的 `<untrusted-data>` 区块，最多 3 条。提示语、宿主前缀和外壳合计不超过 1,200 个字符。宿主匹配按有效查询词的命中比例评分，低于 0.25 时跳过。会话按实际展示的笔记修订和宿主正文哈希去重。`forget --apply` 和 `maintain --apply` 将受影响的摘要和正文哈希写入数据目录的 `global/tombstones.json`，阻止宿主副本再次召回。维护降级的本地记录仍可复核，原宿主文件不会改动。

默认只走词法检索。`--semantic` 对经过作用域、有效性和来源检查的最多 24 条候选做混合检索。将本地词向量字典放在 `<CRAFT_DATA_DIR>/config/context-embeddings.json`，默认数据目录是 `~/.craft_data`。字典从词映射到等长有限数值数组，最多 8 MB、每个向量最多 8,192 维。下面是可用于验证的最小样例。

```json
{"bird":[1,0],"flamingo":[1,0],"reptile":[0,1],"crocodile":[0,1]}
```

`craft-ctx search bird --semantic --json` 可匹配带有 `flamingo` 的笔记。本地实现对已知词向量求和归一化，将余弦相似度至少为 0.25 的结果与词法分数合并。它不加载仓库脚本，不联网。程序接口 `searchAsync` 也接受 `craft-common-base/retrieval-port` 的 `retrievalPort`。JSON 的 `retrieval_mode` 为 `semantic` 或 `lexical`。未配置字典或读取失败会退回 BM25，并给出 `semantic_fallback_reason`，分别为 `provider_unconfigured` 或 `provider_unavailable`。

在能力仓库根目录用 `node --experimental-strip-types scripts/eval-context-memory.mjs` 跑隔离评测。无记忆组总返回空集，纯 BM25 组检索全部原始记录，只追加组限制项目，带撤销组调用实际存储与宿主同步接口。19 个合成查询包括正例、负例、撤销后重放和跨项目探针。准确率按返回集合与预期一致的查询数计算，误召回率和泄露率分别按包含任一错误条目和任一外项目条目的查询数计算，分母均为全部查询。带撤销组必须全对且零泄露。这组数据仅用于本地回归。

自动提示优先检查置顶项、恢复经验和摘要或标签命中项，扫描预算为 1.5 秒，单条文件超过 16 KiB 时跳过。截断会记录 `scan_truncated`，回放评测把对应序号列入 `incomplete` 和 `failed`，不计入命中率和误触发率。显式词法检索会检查所有合格正文。仅重复搜索或未采纳提示不会使有效记录过期。

在能力仓库根目录用 `node --test scripts/test-context-cycle.mjs` 构建临时插件并跑跨宿主接续测试。它使用独立的 Git 仓库和本机临时目录，实际执行 CLI、测试命令和 Hook，宿主事件由测试构造。

已授权记录时，`search 关键词 --task TASK` 和任务内自动展示都可以关联后续 `use`。`pipeline` 的 `events.adoptionRate` 按任务、条目和修订去重，计算其中有明确采用的比例。只读检索和没有任务编号的展示不进入分母。没有可计算的样本时返回 null。`linkedSearchUses` 统计关联主动检索的动作数。采用后尚未验证的结果保持未知。

## 档案与复核

用 `craft-ctx profile [--path src/billing] [--json]` 查看项目资料和记录，用 `craft-ctx review` 查看待复核项。两者默认输出 Markdown。用 `show ID`、`history ID` 和 `explain ID` 核实正文、修订和阻断原因。路径筛选匹配文件或子树。项目视图不列个人全局记录和临时任务偏好。

```sh
craft-ctx note --subject issue --summary '支付失败后偶发重复回调'
craft-ctx note --subject domain --path docs/domain/order.md --summary '退款请求必须幂等' --conclusion '退款请求必须幂等' --boundary '已支付订单' --verify '核对订单规则原文' --verified
```

对象可选 project、module、domain、service、directory、file、device、issue、decision、note。未指定时保存普通笔记。未核实的内容保留为私有草稿。未获明确用户确认时，知识、经验和已验证笔记默认要求摘要与结论相同，且是项目来源中的原文。派生知识可引用同结论的活动来源。证据核验后的内部经验晋升沿用独立流程。文件摘要只证明来源未变。派生关系用 `--derives-from ID`，来源修订后逐级复核。相似内容优先用 `--action update --target ID --expected-revision N`。用户明确确认持久偏好或设备信息后才可传 `--confirm-user`，用户同意团队共享后才可传 `--confirm-share`。这些参数记录调用方声明，不能证明身份。不要对临时要求使用持久偏好确认。

## 迁移已有私有索引

从旧库导入、缺少仓库身份的知识，可用 `craft-ctx review-legacy --read-only` 按原目录筛选。路径匹配只用于定位，须核对现有项目来源后逐条确认。详见[复核旧知识](standalone.md#复核旧知识)。

已有 `.craft/context/local` 时继续读取旧目录。在各工作树分别用 `craft-ctx migrate-project` 预览条目和文件数量，再加 `--apply` 复制、逐文件校验并原子切换。目标已存在时合并可兼容的条目和遗忘记录，从合并索引中剔除任一方已遗忘的条目。新笔记先在临时目录校验，再发布到目标路径。索引或同路径内容冲突、源目录含未索引笔记或校验失败时停止。原目录作为只读快照保留。回退前先备份新数据，核对迁移后的新增、修订和遗忘记录，禁止直接恢复旧快照。中途退出后可再次预览，遇到文件冲突时先核对并备份两份正文，处理差异后再迁移。

## 自动晋升范围

任务钩子或 `craft-ctx learn --task TASK` 读取任务验证结果。仅当一条无冲突的失败恢复草稿与同任务的有效验证记录时间一致时，才生成项目内的试用经验，使用固定回归指引并保留候选编号。采用经验后，验证记录带有对应的 `ctxUseId` 时可自动反馈。

### 从草稿到跨项目经验

1. 先运行 `craft-ctx collect < batch.json` 检查。只提炼可复用的结论、来源、适用边界、验证方法和已知反例。获准后加 `--apply` 存本地草稿。
2. 用 `review`、`show ID` 对照原始证据。用户确认后执行 `craft-ctx promote --id ID --expected-revision N --confirm-user --task TASK --evidence-id PROOF`。经验先试用。来源漂移、反例或冲突需要重新核实。
3. 另一任务实际采用且有不同成功证据、无失败和反例时才可自动转为本地有效。手工反馈仅支持本地。设置 `CRAFT_CTX_AUTO_PROMOTE=off` 可关闭自动试用和反馈触发的晋升。
4. 个人全局只自动接纳三条内置模板和本人审核的通用规则。两个独立项目各自需要与实际采用绑定的验证回执，仓库、任务和证据均须不同，结论和边界须与模板精确匹配。仅保留证据哈希及通用文字。反例或撤销验证会暂停传播。个人全局不代表发布或团队共享。

### 回合结束时自动回填

三个宿主注册 Stop。仅处理明确绑定的当前任务，要求有对应的验证回执及采用编号或失败恢复标记。沿用原有来源、行为断言和重复验证检查。缺少任务、凭据不符或禁用自动学习时保持静默，不读取当前对话内容，不要求用户再聊一轮。没有触发 Stop 时下次提示仍可补处理。设置 `CRAFT_CTX_AUTO_LEARN=off` 关闭自动学习。

受 Super Code 管理的任务还会在验收通过、释放或切换工作树时补处理已有回执。重复处理不会增加验证次数。采用时记录计划和分支的摘要，只有当前任务、采用动作和验证回执一致时才记分。任务编号沿用但计划已换时，旧动作保留在历史中。

同一任务连续跑验证时，`craft-verify` 将已绑定采用或确认从失败恢复的回执摘要放入任务目录的 `ctx-verifications.json`。只保留最近 24 小时内至多 20 条、合计至多 256 KiB，不复制测试命令、路径或失败原文。处理完成后移除。已撤销证据不会因旧回执重放而恢复。超过容量或时间后可能缺证，请重新核实，勿自动补报成功。

### 怎么判断有没有用

`craft-ctx pipeline --json` 汇总当前可见索引和当前工作树日志。区分项目范围的全局存档、跨项目规则、缺来源、无绑定展示、实际采用和验证。无有效验证时通过率为空。splitIndexes 表示新旧默认索引并存，先核对目录再决定是否迁移，不自动混读。

`localMembers` 按四类统计本机项目索引，含草稿和已被替代的记录。`unboundProjectRecords` 仅汇总全局索引中缺少仓库标识的旧项目记录，不自动认领。加 `--task TASK` 时，`pending` 只列该任务尚未结算的采用，其他指标仍是工作树汇总。`events.adopted`、`verified` 和 `verifiedPass` 按条目、修订和任务去重，重复运行只算一次。后来核实的误导反例会抵消原先的通过，撤销反例后重新计算。人工报告的成功不能充当测试回执。

`craft-ctx recall-check < cases.json` 回放自动检索及展示预算，不写展示或采用记录。每批最多 100 条，正例写期望编号，负例用 null，pressure 模拟高占用。返回首位命中率、展示命中率、负例误触发率和失败序号（从 1 开始）。未模拟宿主记忆、历史已读或真实业务效果。建议保留改写问法、近似但不适用的条件和跨仓同名反例。

```json
[{"query":"缓存失效先检查什么","expected":"替换为已核实的条目编号","pressure":true},{"query":"调整按钮颜色","expected":null}]
```

对已暂停的全局经验，用 `craft-ctx recheck --id ENTRY --expected-revision N` 预览收窄后的适用边界，确认后加 `--apply`。若首个项目出现反例时尚未生成全局条目，使用该项目的本地经验 ID 和当前修订号执行同一命令，只会生成暂停中的通用模板。该操作开启新一轮取证，条目仍暂停。两个独立项目在新边界下重新验证通过后才恢复召回。

## 在本机审核通用规则

在 Git 项目里自行填写通用结论、适用范围和出现反例后可收窄的范围。首次调用返回预览，不产生证据。逐项核对后，把预览中的 `id` 填到第二条命令中。确认只对当前个人目录和这三段文字生效，不能覆盖同名审核记录。

```sh
craft-ctx review-rule --summary 接口测试应检查异常分支 --boundary 隔离接口测试 --narrow-boundary 隔离接口测试且输入条件一致
craft-ctx review-rule --summary 接口测试应检查异常分支 --boundary 隔离接口测试 --narrow-boundary 隔离接口测试且输入条件一致 --confirm-share --id ID --apply
```

规则只接受 `portable-experience.ts` 中的通用中文词组组合。例如结论由测试或分析场景、应、核验动作和核验对象组成。适用范围由执行环境和场景组成，收窄时须原样保留范围并追加一条限制。任意自由文本、命令、路径、业务标识和日志不能登记。审核记录按当前用户私有权限保存，读取时重新校验。验证证据绑定完整审核编号，原始范围或收窄范围任一变化都需重新取证。已暂停的全局条目只能按其原审核编号重验。不要将个人目录指向受版本控制或共享的路径。

登记后仍须两个独立项目分别提供符合该范围的正式经验证据。系统不会从来源项目复制正文、标签、任务名或验证细节，也不会写入团队库。反例后按上面的 `recheck` 流程复核，原范围内的成功记录不计入新一轮。

## 在第二个任务验证经验

下面假设首个任务已生成试用经验。将 ctx 替换为 node 加已安装的 bin/craft-ctx.mjs 路径，按真实场景替换编号、修订和原专项测试命令。

```sh
ctx search "新增文件摘要" --task B
ctx use --task B --action digest-test --id ENTRY --revision 1
craft-verify --mode test --anti-gaming --task-id B --ctx-use-id USE --cmd "node --test digest.test.js"
ctx learn --task B
ctx pipeline --task B --read-only
ctx quality --id ENTRY --revision 1 --read-only
ctx history ENTRY
```

任务回执和事件日志写入数据目录下当前工作树的 `tmp/` 或 `runtime/ephemeral/<hash>/tmp/`。按任务优先读 `tasks/<id>/`，旧版 `.craft/tmp` 仅作为只读兼容来源。交接按活动 `handoff-index.json` 定位，默认读 `handoff/handoff.md`，兼容旧版 `.tmp/craft/super-code-handoff/handoff.md`。`team` 兼容层位于个人存储的 `shared-team/<repoId>/`，不会写入仓库。运行时日志按 4 MiB 轮转。

任务级并发请传 --task 或设置 SC_TASK_ID。检索支持 --path、--error、--no-synonyms，默认最多三条。Hook 只记录输出的条目。use 只表示采用。若用自动反馈，在专项验证中传 --task-id B --ctx-use-id USE，再用 feedback --from-verify --task B。相同证据不重复累计。失败原因无关时使用 unknown。misleading 配合 --counter-example 暂停错误版本，--narrow-boundary 收窄范围。撤销用 revoke --id ENTRY --event EVENT。

note 和 upsert 支持 --draft。手动跨层晋升需 --confirm-share。check 检查一致性，maintain 先预览，--apply 执行。forget --id ENTRY 预览派生范围，确认后加 --apply。遗忘不负责删除仓库外备份。migrate --from DIR 仅处理已知旧数据格式。先在副本验证后再切换。
迁移前用 craft-ctx migrate --from DIR --dry-run --json 核对候选数量、范围及转换后正文摘要。去掉 --dry-run 才写入。仅接受旧目录内的文件引用，解析失败时整批停止，索引快照保存在目标层的 .snapshots 下。

### 只纠正出错的那一条

同一次显示 A 和 B，只有 A 误导了判断时，用 `craft-ctx feedback --from-session --task TASK --id A --outcome misleading --counter-example "反例"`。确实涉及多条时改用 `--ids A,B`，不要同时传两种选择器。多条记录的负反馈不能省略范围；重试也不会转到 B。自动验证反馈按 `--from-verify` 取原始回执，不手填结果。显示过、采用过、行为验证通过是三件不同的事。

跨宿主检索把 Codex 的 General Tips 拆成单独的列表项或段落。遗忘时兼顾旧的整节记录。来源里仍有原文不代表可以再次召回；Context 也不会替用户删除其他宿主的原始笔记。同名复盘若适用范围、验证方法或失效条件不同，分别审查，不能互借证据。

### 纠正已记录的反馈

当同一任务的同一证据先记录为未知、成功或失败，之后确认存在反例，可用相同的条目、修订、任务与证据标识再次反馈。非空的 `--counter-example` 优先于普通结果，按 `misleading` 记入反馈日志并暂停当前修订的经验，重复提交同一反例不重复计数。旧修订的反馈仅记录在日志中。历史反馈不会被覆盖。

## 从代码来源复核知识

将 Codebase 已核实的仓内文件用 `upsert --member knowledge --path src/rule.ts` 绑定到知识。在派生结论上使用 `--derives-from ID`，可重复指定。新建或更新后，派生关系记录来源修订。仅作佐证的 `--supports` 不会触发级联失效。绑定按文件内容摘要校验，限仓内不超过 2 MB 的普通文件。未取得摘要时不能证明内容未变。单个文件内的改动仍按整份文件判断。

1. `search`、`use`、`resolve-use` 检查派生链。来源内容变化、来源修订不再匹配、依赖缺失或循环时停止正常使用。未绑定的无关文件变化不会触发该检查。
2. 用 `explain --id ID 查询词` 查看 `blockedBy` 指向的阻塞条目，再以 `show --id ID --json` 查看来源路径、摘要和 `relations` 中记录的修订。旧关系若没有修订号，更新前只检查当前来源及可用性。
3. `maintain --json` 预览本地待复核项。逐项检查全部候选后，`maintain --apply` 将包括其他维护候选在内的条目标为过期。共享私有库的工作树应在写入时用 `--worktree` 限定只适用于当前检出的结论。
4. 重新核对代码和验证结果，按来源到派生结论的顺序执行 `upsert --action update --target ID --expected-revision N`，同时提供完整的摘要、结论、边界和验证依据。更新来源不会自动确认旧派生结论。用 `history --id ID` 检查修订和历史采用记录。

## 用真实测试回执复验和淘汰经验

在同一 Git 项目内，`craft-verify` 的失败恢复草稿与当前任务通过回执的时间及单条测试命令一致，且开启了防作弊检查、验证期间工作区未变化时，`craft-ctx learn --task TASK` 可生成本地试用经验。已识别的断言、类型和引用错误会得到相应的固定复验建议。其他错误只给通用建议。新增的经验条目用摘要绑定测试入口与故障特征，不复制命令、文件和报错原文。原始回执、草稿和蒸馏候选仍保存在本地工作区，勿对外分享。

在另一项任务里确实采用了这条经验时，执行以下操作。由宿主传入当前任务标识、经验标识和采用回执，测试命令应来自本项目已经核实的测试入口。

```bash
craft-ctx use --task "$SC_TASK_ID" --id "$ENTRY" --action regression --json
# 将返回的 useId 赋给 USE_ID。这里用本地的测试文件举例。
craft-verify --mode test --anti-gaming --cmd 'node --test test-app.mjs' --ctx-use-id "$USE_ID"
# 即使验证失败，也应处理当前回执。
craft-ctx learn --task "$SC_TASK_ID"
craft-ctx history --id "$ENTRY" --json
```

- 通过同一测试入口的独立验证才能为新试用条目加分。仅召回、测试命令变化或证据不足不计入。既有无绑定的经验不会追溯推断故障归属。
- 仅对上述自动提取的本地经验，若采用后同一测试入口出现相同文件、错误类型和标题摘要的失败，记录一次负反馈。同任务重复运行只计一次，独立任务连续复发达到项目阈值（默认两次）后标为过期，不再正常召回。熔断、运行中工作区变化、来源不明和其他错误均不作为复发依据。复发是复核信号，不能证明经验导致故障。
- `CRAFT_CTX_AUTO_PROMOTE=off` 关闭这条自动评分路径。手动反馈与原有反例复核仍可用。不会从回执执行命令，不会因评分自动写入团队库。

## 一次工作可以留下哪些记录

读书、研发、会议和个人试验都可以使用同一个入口。由当前助手从允许使用的材料中提炼结论，CLI 不上传对话、不调用模型。只选有依据并值得复用的内容。记忆记录偏好或约束，知识记录事实，经验说明方法和反例，档案记录决定或某个对象的状态。

在任务目录用以下输入运行 `craft-ctx collect` 校验。保存前核对归属和授权，再把同一份内容交给 `craft-ctx collect --apply`。源码入口为 `node craft-context/cli.ts`，以实际任务目录作为工作目录。

```json
{"task":"reading","items":[
  {"member":"memory","summary":"讨论前先给出问题清单","source":"读书会约定","boundary":"本组","verify":"下次听取反馈"},
  {"member":"knowledge","summary":"每份借阅记录都有独立编号","source":"借阅说明","boundary":"馆内","verify":"核对样例"},
  {"member":"experience","summary":"重试前查旧回执","source":"练习记录","boundary":"重复申请","verify":"模拟超时","counterexample":"首次申请没有回执"},
  {"member":"notes","subject":"decision","summary":"按日期整理讲义","source":"会议纪要","boundary":"本学期","verify":"检查归档目录"}
]}
```

每批最多 12 项、64 KiB。预检只检查结构和内容风险。写入沿用现有的相似检查，逐条返回编号。遇阻停止，保留前面成功的记录。先用 `show ID` 确认，再决定是否重提剩余项。草稿用 `search 关键词 --include-drafts` 核对，正常召回排除草稿。长期偏好、共享、公开和 Git 操作分别确认。会话历史和设备信息沿用各自的专用入口。

## 写入和召回质量

collect 在第一条写入前检查整批候选。结论、来源、边界、验证方法和可选反例要分别提供信息，空话、复制粘贴或批内重复结论会被拒绝。通过只是进入本机草稿。可选字段 `derivesFrom` 引用有效本地来源的编号，来源修订后需重新核实。`counterexample` 描述已知例外，实际误导另用 `feedback` 报告。

自动召回优先放完整条目。首项连单独展示都超过预算时，只展示合格的摘要、编号和修订提示。先用 craft-ctx show 核对适用条件和反例。pipeline 的 pointers 单独统计线索，recall-check 不把线索算作完整命中。自动展示不代表用户采用或任务验收通过。

## 个人和工作来源

在实际项目目录运行 `craft-ctx sources list --json`、`craft-ctx sources boundary-check --json` 和 `craft-ctx sources doctor --source brain --json`。个人 Brain 的只读源使用 tier=personal、id=brain，指向 notes。只查根目录和 craft 子树的合法笔记，排除到期、待验证和无效头部。候选仍需回查证据。草稿使用独立的 curate 目标。

迁移旧私有配置时，逐项确认归属。普通来源省略 tier 按 work 处理，工作和公司源都需在私有配置中设置 projectRoot，精确匹配获准的项目目录。global 不免除绑定，工作镜像还必须是 local。多项目分别授权和命名。project_binding_required 表示未绑定，wrong_project 表示当前目录不匹配。个人与受限目录重叠时检索和恢复也会拒绝。不得为绕过检查将公司来源标成 personal。

单独使用 Context 时，参见[档案检索、只读咨询、文件核对和决定去重](standalone.md)。采集接受 archive 作为 notes 的别名。沿用原记录和修订编号。pipeline 的 fileChecks 和 fileChanges 按采用编号取最近一次有效检查，单独列出，不计入专项测试通过率。
