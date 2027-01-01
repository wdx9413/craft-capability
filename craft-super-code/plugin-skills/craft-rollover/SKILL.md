# craft-rollover

只处理研发交接和分支租约。复用已有任务摘要，补齐工作树、差异、验证、租约和接管回执。普通文档或会后事项的接续只需在原任务留下目标、版本、证据和下一步，不创建研发快照或新会话。工作台已安排接力时按原任务接管，不再次派发。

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
自动提醒时只在同任务安全停顿点执行 `craft-handoff rollover --automatic --host auto --data '{"goal":"原目标","done":["已核验的进度"],"constraints":["授权和禁区"],"next":["未完成项"]}' --json`，替换示例并带齐涉及的仓库。完成、改题、等待授权、写入或测试进行中时跳过。未安装命令时用 `node "<plugin_root>/bin/craft-handoff.mjs"`。
- off、suggest、deferred 不启动。confirm 或宿主要求明确授权时展示「换个会话继续」「继续当前会话」「查看交接详情」。手动准备保留当前会话。
- 允许自动启动且宿主具备创建能力时只启动一次。Codex 用原工作区和返回的 title、prompt 调用 create_thread，尊重工具对用户显式请求的要求。Antigravity 支持时在首次命令加 --launch。缺能力时展示手动接续方式，不模拟点击或自动归档。
- 策略票据由原会话拿实际启动回执执行 `craft-handoff rollover --bind TICKET --destination 新会话ID --json`，已返回 awaiting_accept 时免绑。确认模式须用户同意后加 --confirm-user。创建结果未知时查状态，不重复创建。等待期间原会话暂停执行。
- 新会话按提示在原工作区执行 --accept，失败不得写入。成功后核实 activeRoot、分支、差异、授权和 Next。带 readOnlyLease 的子仓只读。同一任务沿用 contextTaskId 和已采用的 useId，换题不继承。
- 原会话用 `craft-handoff rollover --status TICKET --json` 查回执。仅 accepted 才用 openAction 展示「打开新会话」原生按钮或宿主提供的链接，缺能力就显示会话 ID。原会话停止执行。
