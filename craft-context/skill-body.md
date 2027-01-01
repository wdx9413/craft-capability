# craft-context

在目标仓库使用 `craft-ctx` 或 `node <plugin_root>/bin/craft-ctx.mjs`。默认中文，数据保存在本机。日常学习保持静默，只有主助手向用户提出必要决定，风险和验证缺口要说明。

记忆（memory）保存明确的约定，知识（knowledge）保存有出处的事实，经验（experience）保存可复验的方法和反例，档案（notes）保存项目、问题和决策经过。只需澄清目标、接着做、核对结果或按轮次推进时，使用同包的 `craft-goal`，完成后直接交回。进度、待答问题和临时授权留在原任务。

单装可直接从本地项目材料查证和维护记录。工作台、研发插件和个人知识库都是可选来源。同一个目标换工具、轮换会话或重复回放，不能据此认定为多次独立采用。没有可验证的来源时保留未验证状态，不要求用户为普通召回逐条评分。

- 开工与排障先 `search 关键词`，只读咨询带 `--read-only`。已授权记录时加 `--task TASK` 关联后续采用。查决定用 `archive --subject decision`，查会话历史加 `--history`。父工作区须先明确目标项目，勿自动扩大到所有项目。只读回合仅查本地项目，`--read-only` 与 `CRAFT_CTX_READ_ONLY=1` 都会禁止外部来源命令。获准使用外部知识时先 `sources list`、`sources boundary-check`，再 `search 关键词 --source ID`。
- 只有实际采用建议才用 `use --task TASK --id ID --revision N --action ACTION`。单装可用 `check-files` 核对归档前后的文件。有 Super Code 时才将 `useId` 交给对应的 `craft-verify --ctx-use-id USE` 专项测试。用 `pipeline --task TASK` 查未结算采用，`quality --id ID --revision N` 查验证结果。缺证据保持未知，确认误导才用 `feedback --use-id USE --outcome misleading --counter-example 反例`。
- 研发、工作、阅读、个人试验和复盘结束时，按价值提炼记忆、知识、经验和档案。用 `collect` 预览，获准后用 `collect --apply` 存本机草稿。`review` 核对依据、适用范围和反例。用户明确确认后才用 `promote --id ID --expected-revision N --confirm-user`，经验另带任务和证据，先试用再复验。接续、文件核对和纠错见 [单装流程](references/standalone.md)。
- 禁止记录聊天原文和明文凭据。公司知识不得进入个人公开库。旧项目索引用 `migrate-project` 预览，缺归属的历史知识用 `review-legacy --read-only` 查线索，只在核对当前原文并获准后存本机草稿。整理先 `curate plan --target ID`。同步、发布、恢复和文档 Git 操作先看计划或差异，应用、提交、推送分别核对授权。
- 外部来源异常时用 `sources doctor --source ID` 排查。获准修订已有条目时用 `upsert --action update --target ID --expected-revision N`，同时提供结论、边界和验证依据。
- `sync-hosts` 脱敏采集宿主记忆，`env` 管本机环境，`audit-docs`、`maintain`、`forget` 维护质量。

可将下列示例改成真实的脱敏结论，先经标准输入交给 `collect` 校验。

```json
{"task":"reading","items":[{"member":"knowledge","summary":"每笔借阅记录有独立编号","source":"练习笔记","boundary":"本馆","verify":"核对借阅样例"}]}
```
