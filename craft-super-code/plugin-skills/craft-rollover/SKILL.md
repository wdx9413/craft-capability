# craft-rollover

优先识别接管。收到明确的 --accept 和快照路径时，只读核对原任务与最新授权，在会话启动目录执行 node "<plugin_root>/bin/craft-handoff.mjs" rollover --accept TICKET --from-session 当前真实会话ID --host HOST --json。失败停止写入，不再开会话。成功后读指定快照、复查返回目录的 git diff、HEAD、验证和授权，用 brief 在新会话记录核实的目标、约束与进度，再从 Next 继续。不要继承额外权限。

独立新需求开空白会话，不附快照。原任务先读 brief。HOST 为 codex、claude 或 antigravity。ROOT 为当前任务目录，工作区取 SessionStart 记录，缺失时用 --workspace 指定会话原始目录。仅按需用 --repos 指定本任务额外仓库（相对 ROOT 或绝对路径，逗号分隔）。不扫描其他任务。不含秘密。

    node "<plugin_root>/bin/craft-handoff.mjs" rollover --root ROOT --host HOST --from-session ID --json --data '{"goal":"...","done":["..."],"constraints":["..."],"decided":["..."],"verified":["..."],"next":["..."],"watch_out":["..."]}'

在安全停顿点准备，等写入完成。「准备交接」或自动提醒时展示目标、进度、下一步和工作区，用 request_user_input_async 或 AskUserQuestion 等原生选项提供「继续当前会话」「换个会话继续」「查看交接详情」，无交互能力用文字。详情只展示脱敏快照。未明确选择切换就保留当前会话和租约。

「换个会话继续」或明确点选即授权本次切换，不重复询问。始终先生成最新快照，暂停旧会话写入。Codex 在宿主继承目录等于 workspaceRoot 且支持 create_thread 时，用返回的 title 和 prompt 原样创建一次，不 fork。Antigravity 明确切换时可在上述准备命令加 --launch。显示宿主返回的入口，有聚焦能力则打开。仅创建成功不能声称已接管，用同一 CLI 的 rollover --status TICKET --json 回读，accepted 后才报告完成。pending 期间旧会话暂停写入，expired 需重新准备。创建结果不明先核实，禁止重复启动。无法原生启动时才展示返回的 command。永不主动释放租约或归档。
