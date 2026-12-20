# Craft Context

Memory 记录明确的持久偏好，Note 绑定设备、目录或文件，Experience 记录有验证依据的操作和反例，Knowledge 记录有来源的事实与决定。用户指令及实际权限始终优先。Git 项目默认在 `~/.craft-context/projects/<项目标识>` 保存私有数据，同仓工作树共享。个人全局目录为 `~/.craft-context`，团队目录为仓内 `.craft/context/team`。不要提交 .craft/tmp。显式设置 `CRAFT_CTX_PROJECT_BINDING` 为相同的非空标识可将多个仓库绑定到同一私有目录。绑定不会合并原有索引。非 Git 目录沿用仓内存储。

## 迁移已有私有索引

已有 `.craft/context/local` 时继续读取旧目录。在各工作树分别用 `craft-ctx migrate-project` 预览条目和文件数量，再加 `--apply` 复制、逐文件校验并原子切换。目标已存在时合并可兼容的条目和遗忘记录，从合并索引中剔除任一方已遗忘的条目。新笔记先在临时目录校验，再发布到目标路径。索引或同路径内容冲突、源目录含未索引笔记或校验失败时停止。原目录作为只读快照保留。回退前先备份新数据，核对迁移后的新增、修订和遗忘记录，禁止直接恢复旧快照。中途退出后可再次预览，遇到文件冲突时先核对并备份两份正文，处理差异后再迁移。

## 自动晋升范围

任务钩子或 `craft-ctx learn --task TASK` 读取任务验证结果。仅当一条无冲突的失败恢复草稿与同任务的有效验证记录时间一致时，才生成项目内的试用经验，使用固定回归指引并保留候选编号。采用经验后，验证记录带有对应的 `ctxUseId` 时可自动反馈。

本地试用经验在两个独立任务有不同成功证据、后一次明确采用且无失败或反例时自动晋升。可设置 `CRAFT_CTX_AUTO_PROMOTE=off` 关闭自动试用和反馈触发的晋升。个人全局自动路径仅支持 portable-experience.ts 内置的三组结论与边界，要求摘要和结论均精确匹配，两个项目的仓库、任务、证据标识均不同。跨项目只保留摘要值和内置文字。反例会阻止继续自动晋升。其他经验仍走手动确认路径。

对已暂停的内置全局经验，用 `craft-ctx recheck --id ENTRY --expected-revision N` 预览收窄后的适用边界，确认后加 `--apply`。若首个项目出现反例时尚未生成全局条目，使用该项目的本地经验 ID 和当前修订号执行同一命令，只会生成暂停中的内置模板。该操作开启新一轮取证，条目仍暂停。两个独立项目在新边界下重新验证通过后才恢复召回。

## 在第二个任务验证经验

将 ctx 替换为 node 加已安装的 bin/craft-ctx.mjs 的路径。示例中的 ID 用上一步返回值替换。

```sh
ctx distill --task A --json
ctx promote --candidate CANDIDATE --scope local --task A --conclusion "工作区摘要包含新增文件内容" --boundary "工作区验收" --verify "变更同一路径内容后复测通过"
ctx search "新增文件摘要" --task B
ctx use --task B --action digest-test --id ENTRY --revision 1
ctx feedback --use-id USE --task B --outcome hit --evidence-id TEST_RESULT
ctx promote --id ENTRY
ctx history ENTRY
```

任务级并发请传 --task 或设置 SC_TASK_ID。检索支持 --path、--error、--no-synonyms，默认最多三条。Hook 只记录输出的条目。use 只表示采用。若用自动反馈，在专项验证中传 --task-id B --ctx-use-id USE，再用 feedback --from-verify --task B。相同证据不重复累计。失败原因无关时使用 unknown。misleading 配合 --counter-example 暂停错误版本，--narrow-boundary 收窄范围。撤销用 revoke --id ENTRY --event EVENT。

note 和 upsert 支持 --draft。手动跨层晋升需 --confirm-share。check 检查一致性，maintain 先预览，--apply 执行。forget --id ENTRY 预览派生范围，确认后加 --apply。遗忘不负责删除仓库外备份。migrate --from DIR 仅处理已知旧数据格式。先在副本验证后再切换。
迁移前用 craft-ctx migrate --from DIR --dry-run --json 核对候选数量、范围及转换后正文摘要。去掉 --dry-run 才写入。仅接受旧目录内的文件引用，解析失败时整批停止，索引快照保存在目标层的 .snapshots 下。
