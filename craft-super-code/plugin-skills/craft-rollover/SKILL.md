# craft-rollover

高保真跨会话交接引导（融合自由 Markdown 交接与本地自动脱敏，产物统一落在 `~/.craft_data/.../handoff/`，不污染代码仓库）。

## 1. 准备交接（优先写完整 Markdown，勿被短 JSON 截断）
按需针对用户指定的下一轮目标（`--focus`）整理精炼 Markdown 交接正文（**引用 commit / 文档 / `文件:行号`，不重复抄大段代码**），包含 6 个高信号要点：
1. **下轮目标与授权边界**（明确已授权/未授权动作，如仅本地改、禁推送/部署）
2. **已完成与实证**（区分「已实测通过」与「仅改完未测」）
3. **踩坑与已排除死胡同（Dead Ends）**（避免新会话重复试错）
4. **关键决策与未决问题**
5. **核心文件与多仓状态**（多子仓传 `--repos a,b` 由脚本自动采集分支/HEAD/验证状态）
6. **下一步第一步动作与建议技能**（通过 `--skills` 标注如 `craft-verify,craft-code-review`）

```bash
craft-handoff rollover --root ROOT --host HOST --from-session ID \
  --focus "下轮聚焦目标" --skills "craft-verify,craft-code-review" --markdown "$HANDOFF_MD" --json
```
（快速兜底也可传 `--data '{"goal":"...","done":[...],"dead_ends":[...],"constraints":[...],"next":[...]}'`；自动原位脱敏真实手机号/邮箱/密钥，保留技术路径、URL、`token` 等业务词；脚本自动追加时间戳、漂移声明与多仓客观状态。）

准备和接管使用同一安装来源。若宿主 PATH 不一致，记录已核对的命令路径，接管前确认可用。

`--host` 取 `codex | claude | antigravity` 之一，或：

- `auto`（默认）：按当前宿主推断目标端。
- `human`：由用户本人接手。用于 agent 不应或不能完成的步骤，例如使用凭据、以某个身份行事、需要新授权的推送或发布。脚本只生成带「人工接管」步骤的清单（返回 `manualSteps`），不生成任何 agent 启动命令，也不接受 `--launch` 和 `--model`。清单正文写明已授权与未授权的动作，由本人核对后执行。

宿主去向在**事前**由用户确定（计划里任务的 `host`，或用户点名的 `--host`）。不要因为某个宿主拒绝了某项操作，就自行把同一件事交给另一个宿主重做：换一个执行端不会改变这件事该不该做。写入门因疑似凭据拦截时，告诉用户由其本人执行 `craft-trust approve-credential --root .`（默认 1 小时，`--minutes` 最长 240），在原宿主继续即可，无需换会话。agent 不得代为执行该命令。

## 2. 交互与切换
- 准备完成或自动提醒时，展示目标、进度、下一步和交接路径，用原生交互选项提供「继续当前会话」「换个会话继续」「查看交接详情」；独立新需求直接开空白会话。
- 用户选择「换个会话继续」后，Codex 支持 `create_thread` 时直接用返回的 `title` 与 `prompt` 启动一次，Antigravity 可加 `--launch`，否则展示返回的启动命令。
- **接管新会话**：读交接快照并先核对磁盘 `git status` / `git diff` / 分支与授权边界后直接从 Next 推进；**仅当交接提示中显式要求移交受管 worktree 租约（含 `--accept TICKET`）时**，才先执行 `craft-handoff rollover --accept TICKET --from-session 当前真实会话ID --host HOST --json`。未安装命令时用同一插件的 `node "<plugin_root>/bin/craft-handoff.mjs"` 替换命令名。带 readOnlyLease 的子仓只核对，不移交。
