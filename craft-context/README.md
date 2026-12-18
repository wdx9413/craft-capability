# Craft Context

Memory 记录明确的持久偏好，Note 绑定设备、目录或文件，Experience 记录有验证依据的操作和反例，Knowledge 记录有来源的事实与决定。用户指令及实际权限始终优先。默认按项目隔离，仓内 .craft/context/local 与 team 和个人 ~/.craft-context 分别存放 Markdown 与索引。不要提交 .craft/tmp。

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

note 和 upsert 支持 --draft。跨层晋升需 --confirm-share。check 检查一致性，maintain 先预览，--apply 执行。forget --id ENTRY 预览派生范围，确认后加 --apply。遗忘不负责删除仓库外备份。migrate --from DIR 仅处理已知旧数据格式。先在副本验证后再切换。
迁移前用 craft-ctx migrate --from DIR --dry-run --json 核对候选数量、范围及转换后正文摘要。去掉 --dry-run 才写入。仅接受旧目录内的文件引用，解析失败时整批停止，索引快照保存在目标层的 .snapshots 下。
