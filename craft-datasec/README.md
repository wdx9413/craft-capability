# Craft DataSec CLI

> **默认保护范围（设计决策）**：DataSec 默认只检查中国大陆手机号和邮箱；凭据、API Key、私钥、JWT、密码、身份证、银行卡等类别不默认开启，风险按产品定位由用户按需启用（`CRAFT_DATASEC_PROFILE=strict`、`CRAFT_DATASEC_RULES` 或项目规则）。整体定位是本地轻量接触信息脱敏，不是企业 DLP/全量 secret scanner。详见 [ADR-0004](../docs/adr/0004-datasec-default-contact-pii-scope.md)。

采用「能自动脱敏即原位脱敏、无法脱敏则继续执行、不做任何拦截或阻断」策略。默认只检查文本中的中国大陆手机号和邮箱（自动识别并放行 `git@host:group/repo.git`、`ssh://` / `git+ssh://` 等 Git SSH 仓库地址，同时保留真实邮箱检测）。支持原位改写的 `PreToolUse`（Claude/Codex `updatedInput`、Antigravity `overwrite`）与 `PostToolUse`（Claude `updatedToolOutput`、Codex `reason`）自动脱敏；无法原位改写的事件一律放行不阻塞。脱敏失败时返回可见的非阻塞提示 `FAILURE`（不回显原文、不改写参数、不含任何权限决定），工具仍照常执行。

- 用 CRAFT_DATASEC_RULES 逐项追加内置规则。CRAFT_DATASEC_PROFILE=strict 额外启用凭据、身份证、银行卡。项目自定义规则需先通过信任校验（见下）。
- CRAFT_DATASEC_ATTACHMENTS=on 只影响显式入口：`flow` 与 `protect --`（`cli.ts` 的 `protectMedia`）。**注册 Hook 路径不读取该变量，也不会因附件而拦截或阻断**；Hook 事件仍只做原位脱敏。该开关不执行 OCR 或文档解析，只有显式调用文件检查命令才启动对应解析器。
- 用 node bin/hook.mjs rules 核对实际规则（含 `customRules` 状态）。未配置其他规则时，不会因密码、密钥或身份证等类别命中而脱敏。请勿依赖默认设置保护此类信息。其他插件自身的日志、存储保护独立生效。

## Hook 事件覆盖范围（与代码一致）

打包器 `scripts/build-cli-plugins.mjs` 为 DataSec 注册的事件只有：

| 宿主 | 已注册事件 | 行为 |
| --- | --- | --- |
| Claude | `UserPromptSubmit`、`PostToolUseFailure`（仅可选提示）、`PreToolUse`（matcher `*`）、`PostToolUse`（matcher `*`）、`SessionEnd` | 原位脱敏（`updatedInput` / `updatedToolOutput`）；`SessionEnd` 删除该宿主会话映射 |
| Codex | `UserPromptSubmit`（仅可选提示）、`PreToolUse`（matcher `*`）、`PostToolUse`（matcher `*`）、`SessionEnd` | 原位脱敏（`updatedInput`；PostToolUse 用 `decision:"block"` + `reason` 承载**替换后的内容**，不是拦截工具执行）；`SessionEnd` 同上 |
| Antigravity | 仅 `PreToolUse` | 原位脱敏 `overwrite`（仅差异字段）；其余事件直接返回 `{}` |

未接线的 Antigravity `PreInvocation`、`PostToolUse` 与 `Stop` 一律放行。Claude 和 Codex 的 `PostToolUse` 只改写 `tool_response`，同级的 `error` / `stderr` / `stdout` / `error_message` / `errorMessage` 字段默认不扫描，可按下文开启提示。宿主未随事件发送的结果不可检查。需要阻断时请使用宿主权限或手工 `protect --`。

可选失败事件扫描：设置 `CRAFT_DATASEC_SCAN_FAILURES=on` 后，`hook.mjs` 在 Claude 与 Codex 的 `UserPromptSubmit`、Claude 的 `PostToolUseFailure` 上扫描 `prompt` / `content` / 整个失败载荷，命中时返回 `{ systemMessage: ... }`，只报数量与规则名，**不回显任何原值、不返回 `decision`、不返回 `permissionDecision`**，并在 `notify-log.jsonl` 记录一条计数（含 `silent` 模式）。默认关闭时这两个事件在 `silent` 模式下完全不扫描，直接返回 `{}`。该开关只对**已接线或手工调用** `hook.mjs` 的事件生效；Antigravity 与 `PreInvocation` 路径不经过这段逻辑。

只有 Codex 的 PreToolUse 实际改写参数时，才将 `updatedInput` 与 `permissionDecision: "allow"` 一起返回。Claude 使用 `updatedInput`，Antigravity 使用 `overwrite`。未改写时不返回授权决定。 本地还原遇到未知占位符时不返回改写或授权。

实际拦截和替换取决于宿主事件与模式。源入口 cli.ts，由仓库 scripts/build-cli-plugins.mjs 打包。

```sh
npm run build
npm run typecheck
npm test          # rules.ts 100% 行/分支/函数覆盖门槛
npm run test:all  # 全部 tests/*.test.ts
```

不会安装 `sanitize`，不会自动注册 hook，也不会修改已有插件或公司 PII 配置。

## 模式与提示

`CRAFT_DATASEC_MODE` 取 `silent`（默认）/ `notify` / `ask`：

- `silent` 默认原位脱敏，正常替换不提示、不写诊断日志。非预期检查失败会返回 `systemMessage`，同一宿主和会话只提示一次。各 Hook 进程共用会话目录中的空标记，不记录原文，也不会为提示创建映射密钥。`SessionEnd` 随会话清理标记。缺少会话 ID 或无法写入标记时仍会提示，无法保证节流。暂停、未接线事件、无可检查字段等预期跳过不提示。显式启用的失败事件扫描按上文规则提示命中。
- `notify` 在 Claude 和 Codex 上脱敏并附带一句只含数量与规则类别的 `systemMessage`。`notify` 与 `ask` 每次遇到非预期的检查失败都会提示。
- `ask`：在 `notify` 基础上把每个被映射的值以 HMAC 摘要写入 `notify-log.jsonl`，供 `craft datasec review` 逐值决定“放行原文”；例外只作用于当前会话与本任务已授权的本地编辑目标。邮箱只做部分掩码、永不映射，因此没有放行路径。

## 私有映射与会话目录

映射由 Datasec 独立持有，不依赖 Craft 主库。每个会话一个目录，进程内映射按批次追加到加密 JSONL：每条记录用 AES-256-GCM 加密，认证标签绑定占位符，一次 `flush` 只追加一次并 `fsync`。规则仍为 JSON 文件。POSIX 下密钥和映射日志权限为 0600，宿主与会话目录为 0700；拒绝符号链接和不安全权限。Windows 不执行 POSIX mode 检查（`isPrivateDirectory` / `isPrivateFile` 在 `win32` 直接跳过 mode/uid 判断），因此不承诺 0600/0700，这是已确认的平台边界。`sessionDirectory`、构造器与 `removeSession` 都会校验宿主名（仅 `claude`/`codex`/`antigravity`）和 64 位十六进制会话哈希，非法值直接抛错，避免路径穿越。正常 SessionEnd 删除该宿主的会话映射及密钥，启动时另做 7 天 TTL 清理；进程退出仅清除内存。

`notify-log.jsonl` 上限为 1 MiB。追加前会预留新条目的字节数，必要时只保留尾部至多 512 KiB 的完整行。单条诊断超过 1 MiB 时跳过该条，脱敏照常执行。诊断文件以 `0o600` 创建（POSIX）。

旧版无宿主归属的目录只允许通过未指定 host 的兼容读取入口隔离读取。新 Hook 始终显式传入宿主。首次启动时，旧库的 token/name/value 行会迁移到加密日志，随后删除明文 `mappings.sqlite` 及其 `-wal`/`-shm`；迁移失败则保留只读兼容，下次启动重试。

## 项目自定义规则（需信任）

`.craft/datasec-rules.local.md`、`.craft/datasec-rules.md`、`.craft/datasec-rules/*.md` 是**仓库作者提供的输入**，按 [ADR-0005](../docs/adr/0005-repository-configuration-trust.md) 处理：

1. **信任门**：加载前对参与解析的文件集合算 `digestFiles()` 摘要，检查 `datasec-custom-rules` 信任键 `(kind, realpath(root), sha256)`。未信任时**不加载任何自定义规则**（返回空列表、不抛错、不阻断 Hook），并把状态记入诊断。放行方式（由用户本人执行）：

   ```sh
   node "<插件目录>/bin/craft-trust.mjs" digest --kind datasec-custom-rules --root "REPO"
   node "<插件目录>/bin/craft-trust.mjs" trust --kind datasec-custom-rules --digest "sha256:..." --root "REPO"
   ```

   源码环境使用 `shared/trust-cli.mjs`。文件改动一个字节即摘要失效，规则自动停用。测试同样需要对当前摘要授权。
2. **预算与语法限制**。跳过符号链接、单文件超过 64 KiB 的文件和第 32 个文件之后的文件。入选文件合计超过 64 KiB 或读取不完整时，整组规则停用，诊断为 `total_size_exceeded` 或 `rule_read_failed`。摘要校验和解析使用同一份文件快照。有效规则最多 50 条，超出时标 `truncated`。规则名不得占用内置名称。`pattern` 长度上限 1024，正则须能编译。`flags` 只接受 `i` / `u` 的无重复组合，`g` / `d` 由 Sanitizer 自行添加。
3. **ReDoS 静态检查**：`isSafeCustomPattern()` 拒绝把“可变长度量词组”再套一层可重复量词的模式（`(a+)+`、`(a*)*`、`(a+)*`、`(.*)*`、`(a?)+`、`(a{1,3})+`、`(a+){2,}`），允许 `EMP-[0-9]{6}`、`sk-live-[A-Za-z0-9]{16,}`、`(?:[0-9]{4}-){3}[0-9]{4}` 等线性写法。
4. **可观测**：`rules` / `doctor` / `status` 输出 `customRules` 字段：`state`（`none` / `active` / `untrusted` / `rejected` / `empty`）、`trusted`、`count`、`digest`、`reason`、`files`、`skippedFiles`、`rejectedRules`、`truncated`，未信任时另有 `hint` 给出上面那条 craft-trust 命令。

内置 `private_key` 规则仅在 `strict` 或显式启用该规则时生效。BEGIN 头之后最多扫描 131072 个字符，遇到下一个 `-----BEGIN ` 立即停止。`tests/rules.test.ts` 用 1k、2k、4k、8k、16k 个缺少 END 的 BEGIN 标记分别测量 5 次，每组中位耗时需小于 50 ms。

## 数据流向检查

向 `node bin/hook.mjs flow TARGET` 的标准输入传入文本。目标支持 input、arguments、success、failure、timeout、attachment、temporary、memory、report、external、cache、subagent、context、evaluation、handoff。返回类别、次数和建议决定，退出码 0 表示规则未命中，1 表示需阻断或脱敏，2 表示无法检查。此命令不执行传输，不能证明宿主已拦截数据。二进制附件需先在本机安全提取文本。

检查同时覆盖原文和 JSON 解码后的字段，count 取两次命中数的较大值。嵌套编码过深或疑似 JSON 无法解析时返回退出码 2。规则检查不能代替授权或宿主实测。

使用 `node bin/hook.mjs flow memory --file relative/path.jsonl` 在本地复查留存文件。单文件限制 4 MiB。无法解码、多层嵌套超限及不支持的二进制内容需另行检查。先在隔离样本上验证宿主是否真的拦截，再决定可用范围。

## 本地脚本预检

注册的 `PreToolUse` 检查工具参数，未调用 `script-preflight.ts` 中的本地脚本检查函数。直接执行 `bash fixture.sh` 时，Hook 不会自动读取脚本正文。`CRAFT_DATASEC_BLOCK_SHELL=1` 会体现在诊断字段 `shellBlockConfigured`，DataSec 自身不据此阻断工具。脚本执行权限仍由宿主控制。需要在输出交给宿主前检查两个输出流时，可显式使用 `protect --`。

## 失败输出与媒体检查范围

Claude 的 `PostToolUseFailure` 和两端的 `UserPromptSubmit` 默认静默放行，`notify` / `ask` 可记录命中计数。设置 `CRAFT_DATASEC_SCAN_FAILURES=on` 后，除上述事件外，还会扫描 Claude 和 Codex `PostToolUse` 的 `error`、`stderr`、`stdout`、`error_message`、`errorMessage` 旁路字段。只读字段命中只附加提示，不能替换其原文，也无法撤回宿主此前保存或发送的副本。需要显式检查输出时可用 `flow failure` 或 `protect --`。

媒体与不透明内容（`data:` URI、带媒体 MIME 的二进制字段、`attachments`/`images`/`files` 等结构）在 Hook 路径上**永不阻断**：`opaqueAttachments()` 只在 `flow` 与 `protect --` 中参与判定，命中时返回 `uninspectable` / 扣留输出。`protect --` 对命令的两个输出流分别检查，发现媒体、敏感内容或无法解析的疑似结构化输出时一并隐藏，并保留已完成子进程的退出码；POSIX 下信号终止的子进程 `status` 为 `null`，按未完成处理返回退出码 2 并提示 withheld，Windows 自杀进程报告 `status 1 / signal null`，此时保留该退出码与空输出。普通日志中的独立 JSON 对象行也会检查。混排的任意文本片段、无类型的原始编码、OCR 和宿主未提供的附件仍无法可靠判定。

## 显式图片文字检查

在当前工作目录中执行 `node bin/hook.mjs flow attachment --ocr screenshot.png`。也可把 attachment 替换为其他 flow 目标。此操作只做本地检查，不发送图片，不给工具授权。Hook 不自动启动 OCR，也不会因媒体内容阻断。

- 仅接受工作目录内的普通单硬链接文件。支持静态 PNG 和经本地 FFmpeg 解码为 PNG 的 JPEG。上限 4 MiB、每边 8192 像素、总计 800 万像素，最多处理 4096 个后续数据块。程序拒绝符号链接、动画和越界图片，移除附属元数据后经管道传递图像。
- 可选依赖为本机已有的 Tesseract 和英文语言包。仅在 `/usr/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 依次查找固定程序，不搜索 PATH 或工作区，不接受自定义启动参数。单次限时 5 秒，输出缓冲上限 64 KiB。检查进程不保存图片副本或识别文本，结果不回显原文、文件名及引擎错误详情。
- 命中规则返回 `ocr=detected`、命中总数和类别，退出码 1。识别到文本但没有命中返回 `no-match`，缺依赖、超时、空白或无法处理返回 `unavailable`，两者退出码均为 2。各状态均建议 block，`enforced=false` 表示传输方仍需主动停止传播。英文 OCR 可能误读或遗漏，无法可靠覆盖中文、手写字、图形和被遮挡内容。

## 本地字幕、首帧与压缩附件

在工作目录中显式执行以下命令。每次只传一种模式和一个普通文件。Hook 不自动运行解码器。

```sh
node bin/hook.mjs flow external --subtitles sample.mkv
node bin/hook.mjs flow external --frame sample.mp4
node bin/hook.mjs flow attachment --archive sample.zip
```

- MP4/MOV 文件需含 ftyp 标识，Matroska/WebM 需含 EBML 标识。FFmpeg 只从固定系统路径选择，通过管道读取不超过 4 MiB 的本地文件，限制为 5 秒。字幕检查只取第一条能映射为文本的首字幕流，最多 64 KiB。首帧只取第一视频流首帧，输出 PNG 最多 4 MiB，并复用上面的英文 OCR 限制。没有音频转写，也不检查其余帧。
- 压缩包仅抽查 GZIP 和 ZIP 的本地记录。支持存储或 Deflate 的普通条目，递归深度至多 3，累计解压至多 4 MiB，共享 64 次条目与递归检查预算。--archive 仅扫描可读取的 UTF-8 文本，文件名不会用于创建文件。未核验 ZIP 目录和完整性，不支持加密、数据描述符、完整 Office 结构或压缩包内全部图片识别。
- inspection 为 detected 时退出 1。no-match 或 unavailable 时退出 2。命令仅报告抽查结果，三者均建议 block 且 enforced=false。不得把无命中当作通过检查或证明宿主已停止外发。

## 其他显式抽查

- 将 --ocr 替换为 --ocr-zh 可使用本地 Tesseract 简体中文语言包 chi_sim 检查 PNG 或 JPEG。缺少语言包时报告 unavailable，不会自动下载语言包或改用英文。
- 用 --pdf FILE 检查扫描件。仅在上述固定程序目录中已有 pdftoppm 时，才用标准输入、输出渲染首页，最长边 1600 像素，输出限 4 MiB，限时 5 秒。随后检查 PNG 并执行英文 OCR。未检查其他页、完整文本层及嵌入附件。
- 用 --embedded FILE 在 ZIP 或 Office Open XML 中按本地记录顺序抽查首张 PNG 或 JPEG。使用相同解压限制，不按条目名称在磁盘创建文件，仅对一张图片做英文 OCR。文本需单独用 --archive 抽查。
- 上述抽查仍返回 decision=block 和 enforced=false。压缩包、PDF 或媒体解析需要可信且已更新的本机解码器，超时与输出限制不能替代进程隔离。

### Git 仓库模板

SCP 形式的 Git 地址允许在仓库名处使用简单变量，例如 `git@host:team/{repo}.git`。也支持同类的美元符号花括号和带引号的变量拼接。仅当用户名为 git、命名空间明确并以 .git 结束时，才使用这条例外。单独邮箱、缺少仓库名的前缀和任意表达式仍按原规则检查。
