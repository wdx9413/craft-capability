# 单装时怎样复盘和验证经验

读写沿用用户已授权的身份、目录和来源。只读回合用 `search 关键词 --read-only`。在宿主启动前设置 `CRAFT_CTX_READ_ONLY=1`，Context 的提示与结束 Hook 会跳过采集、展示记录和自动同步。已有本地历史仍可查询。用环境变量 `CRAFT_CTX_PRIVATE_DIRS` 指定暂停采集的工作目录及其子目录，多个绝对路径用系统路径分隔符分开。配置期间停用会话启动时的全局同步。目录缺失时按只读处理。此设置按命令工作目录判断，不能识别从其他目录粘贴的正文。切换开关不删除历史，也不能控制其他插件。

## 复盘与经验候选

收到研发复盘或一条具体教训时，先核对原入口、实际结果和不适用的反例。缺陷的复现和修复留在原任务。只对可复用的方法做一次处理，不回调研发入口。允许采集且已有 `retro` 候选时用 `distill --task TASK --json` 查来源和复验条件，不再重复收集。新候选可将下例经标准输入交给 `craft-ctx collect` 预览。示例中的编号和材料要换成当前任务的真实依据。

```json
{"task":"handouts","items":[{"member":"experience","summary":"归档同名讲义前逐份比对内容","source":"两份讲义的核对记录","boundary":"同名文件归档","verify":"在另一次归档中检查每份原件仍可打开且内容一致","counterexample":"固定名称的导出物需先查覆盖约定"}]}
```

预览只校验格式。获准保存后才用 `collect --apply`，回读草稿。只读、暂停采集或证据不足时只在当前回复里说明候选和缺口。晋升须按来源复核并取得确认，进入试用后还要用另一个真实任务验证。没有实际采用就不记反馈。

## 接续一次采用及其验证

在仓库或工作树内启动时，Hook 和项目命令会从子目录找到当前工作树根目录。从非 Git 父目录启动时，可先把 `CRAFT_CTX_HOOK_ROOT` 设为一个直接子仓库的真实绝对路径，该子仓库须有独立的 `.git` 目录。在关联工作树内，这个变量只能指向该工作树自身。选错项目时 Hook 保持静默，项目命令会提示检查目录。命令行显式指定的 `--root 仓库目录` 优先，`collect` 和 `recall-check` 也支持它。

1. 只读时查 `search 关键词 --read-only`。已获准记录且有任务编号时用 `search 关键词 --task TASK`，按 `show ID` 核实依据、范围、修订和反例。看到建议不等于采用。
2. 确实照着做才执行 `craft-ctx use --task TASK --id ID --revision N --action ACTION --json`。保留返回的 `useId`。同一项目换客户端后，沿用原任务编号，用 `craft-ctx pipeline --task TASK --read-only` 的 `pending` 找回还没有验证结果的采用编号。
3. 有 Super Code 时，在对应验证上执行 `craft-verify --mode test --anti-gaming --task-id TASK --ctx-use-id USE --cmd "node --test example.test.js"`，将示例替换成真实专项测试。任务结束或下次提示时自动回填。宿主未接入时可以用 `craft-ctx learn --task TASK` 补处理。只查原修订的效果用 `craft-ctx quality --id ID --revision N --read-only`。
4. 核实建议导致误判后，用 `craft-ctx feedback --use-id USE --outcome misleading --counter-example 具体场景`。回查 `history ID` 和 `review`，核对派生内容。确认修正方法和证据后，可用 `upsert --member experience --kind procedure --action supersede --target ID --expected-revision N --trust-state trial`，同时提供结论、边界、验证方法、来源、任务和证据。仅在用户确认且完成核验后传 `--confirm-user --verified`。旧记录保留反例，新方法需另一个任务实际采用并验证。

工作结束时，只将有复用价值的偏好、事实、做法或决定提炼成 `collect` 输入。`items` 中每项填写 `member`（memory、knowledge、experience、notes）、`summary`、`source`、`boundary` 和 `verify`。决定加 `subject` 为 decision。可通过 `derivesFrom` 引用已生效的本地记录。`counterexample` 写已知不适用情形。先预览，获准后 `collect --apply` 存本机草稿，逐条复核后再按授权晋升。

切换客户端时，用原 `useId` 接续。原动作缺少展示关联时，可按原任务、条目、修订和动作重试 `use`，补上实际展示的 `--host HOST --session SESSION`。只关联采用前的记录，已有身份不能替换。计划或分支变更后，重新核对是否适用，实际采用后再取新编号。

## 复核旧知识

在原仓库目录运行 `craft-ctx review-legacy --read-only`。只列出路径匹配的旧知识编号、修订和状态，不输出正文。跳过 inactive，已处理的 reviewed 先看已有记录。对 needs_source 逐条核实当前依据。

在获准查阅的原资料和当前项目文件中找到相同结论后，用 `craft-ctx review-legacy --id ID --path docs/guide.md --summary '与两份资料一致的短引文'` 预览。引文至少含 8 个有效字符，最长 120 字符。用户确认后沿用原参数并加 `--apply --plan DIGEST --confirm-user`，其中 DIGEST 取自预览结果。它只创建一份本机草稿，保留历史原件。按草稿流程另行复核和晋升。没有可靠原文时保持待核实。

## 追溯决定

用 `archive 关键词 --subject decision --json` 查有效项目档案，再按编号用 `history ID` 查当时的决定、依据和后续更正。会议、需求、学习和会话分别用 meeting、requirement、learning、session。需要核查草稿时加 `--include-drafts`。会话历史另查 `search 关键词 --history`。来源缺失时保留未知。对话中的一次要求只用于本次。

## 先确认适用，再绑定实际动作

文件整理中，只有确实采用了同名先核对内容的方法，才在操作前记录基线。把下列参数替换为实际值。无研发任务编号时可用 `--host HOST --session SESSION` 代替 `--task TASK`，HOST 取 codex、claude 或 antigravity。未绑定任务的展示只在宿主和会话都匹配时关联。接续时沿用输出中的 taskId 和 useId。不要让用户手填编号。

```sh
craft-ctx use --task TASK --id ID --revision 1 --action sort --preserve a/回执.txt --preserve b/回执.txt --json
craft-ctx check-files --task TASK --use-id USE out/回执.txt out/回执副本.txt
```

只核对项目内 2 到 32 个不同普通文件，每个最多 2 MB。比较所有文件的内容和份数，允许改名。仅保存与采用编号绑定的汇总摘要，不记录文件名或正文。preserved 表示本次核对一致，changed 表示内容或份数发生变化，unavailable 表示无法判断。不能据此晋升经验。固定名称导出应先查更新约定与覆盖权限，不能套用归档规则。明确误导时按原采用记录给出反例，普通执行失败不算误导。

## 同一决定只问一次

只有当前主助手面向用户。工作台已有待答项时沿用原问题，其他执行者只交回阻塞原因。只读时核对原会话，不登记事件。无工作台且允许记录时，可用下列命令对每个必要决定去重，同轮合并尚未提出的独立问题。任务、决定或影响变化时换对应标识，标识中不得包含敏感内容。

```sh
craft-ctx attention blocked --task TASK --id DECISION --action IMPACT
```

ask 会预留一分钟，避免两个客户端同时提问。超时后先核对原对话，确认尚未提问再重试。ask 时说明影响和建议，实际提问后才用 asked 替换 blocked。waiting 时不重复询问。本人回答后用 resolved 标记，check-source 要求回查原决定和当前授权。关键风险用 critical、asked-critical、resolved-critical 单独处理。去重记录随本地事件轮转，缺失时核对原会话。任何返回值都不授予权限。记录不可用时仍须阻止危险动作和报告关键风险。
