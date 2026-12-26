# Craft DataSec CLI

采用「能自动脱敏即原位脱敏、无法脱敏则继续执行、不做任何拦截或阻断」策略。默认只检查文本中的中国大陆手机号和邮箱（自动识别并放行 `git@host:group/repo.git`、`ssh://` / `git+ssh://` 等 Git SSH 仓库地址，同时保留真实邮箱检测）。支持原位改写的 `PreToolUse`（Claude/Codex `updatedInput`、Antigravity `overwrite`）与 `PostToolUse` 自动脱敏；无法原位改写的事件（如 `UserPromptSubmit`、`PreInvocation`、`PostToolUseFailure`、Antigravity `PostToolUse`）及附件/脚本/异常场景一律放行不阻塞。

- 用 CRAFT_DATASEC_RULES 逐项追加内置规则。CRAFT_DATASEC_PROFILE=strict 额外启用凭据、身份证、银行卡及高风险命令检查。显式配置的项目自定义规则仍生效。
- CRAFT_DATASEC_ATTACHMENTS=on 单独开启未检查附件的拦截。这个开关不会自动执行 OCR 或文档解析。只有显式调用下面的文件检查命令才启动对应解析器。
- 用 node bin/hook.mjs rules 核对实际规则。未配置其他规则时，不会因密码、密钥或身份证等类别命中而脱敏。请勿依赖默认设置保护此类信息。其他插件自身的日志、存储保护独立生效。

实际拦截和替换取决于宿主事件与模式。源入口 cli.ts，由仓库 scripts/build-cli-plugins.mjs 打包。

```sh
npm run build
npm run typecheck
npm run coverage
```

不会安装 `sanitize`，不会自动注册 hook，也不会修改已有插件或公司 PII 配置。


映射由 Datasec 独立持有，不依赖 Craft 主库。每个会话一个目录，进程内映射按批次追加到加密 JSONL：每条记录用 AES-256-GCM 加密，认证标签绑定占位符，一次 `flush` 只追加一次并 `fsync`。规则仍为 JSON 文件。POSIX 下密钥和映射日志权限为 0600，宿主与会话目录为 0700；拒绝符号链接和不安全权限。Windows 不执行 POSIX mode 检查，因此不承诺 0600/0700。正常 SessionEnd 删除该宿主的会话映射及密钥，启动时另做 7 天 TTL 清理；进程退出仅清除内存。

旧版无宿主归属的目录只允许通过未指定 host 的兼容读取入口隔离读取。新 Hook 始终显式传入宿主。首次启动时，旧库的 token/name/value 行会迁移到加密日志，随后删除明文 `mappings.sqlite` 及其 `-wal`/`-shm`；迁移失败则保留只读兼容，下次启动重试。

## 数据流向检查

向 `node bin/hook.mjs flow TARGET` 的标准输入传入文本。目标支持 input、arguments、success、failure、timeout、attachment、temporary、memory、report。返回类别、次数和建议决定，退出码 0 表示规则未命中，1 表示需阻断或脱敏，2 表示无法检查。此命令不执行传输，不能证明宿主已拦截数据。二进制附件需先在本机安全提取文本。

检查同时覆盖原文和 JSON 解码后的字段，count 取两次命中数的较大值。嵌套编码过深或疑似 JSON 无法解析时返回退出码 2。规则检查不能代替授权或宿主实测。

使用 `node bin/hook.mjs flow memory --file relative/path.jsonl` 在本地复查留存文件。单文件限制 4 MiB。无法解码、多层嵌套超限及不支持的二进制内容需另行检查。先在隔离样本上验证宿主是否真的拦截，再决定可用范围。

## 本地脚本预检

Claude 的失败输出可能在 PostToolUseFailure 到达前已对模型可见。PreToolUse 会在执行前只读检查 Bash 和 PowerShell 命令中的本地脚本。例如 `bash fixture.sh`、`./task.sh`、`python3 -u debug.py`、`node check.js`、`pwsh -File check.ps1`。预检不执行脚本，不保存脚本文本，也不代替宿主审批。

- 直接脚本文本命中启用的敏感规则时拒绝执行。扫描覆盖脚本全文，因此注释和测试样本也可能命中。
- Claude 仅在 CRAFT_DATASEC_PROFILE=strict 时对无法核验的脚本请求人工检查。已识别的脚本如不在当前目录内、路径含符号链接、文件有多个硬链接、无法读取 UTF-8 文本、含二进制零字节或超过 256 KiB，将视为无法核验。当前命令已切换目录或需要检查超过 8 个脚本时同样处理。
- 普通开发命令和通过预检的脚本继续使用原宿主权限。预检只能识别有限的字面量路径与常见选项。复杂 Shell 表达式、包管理器间接调用、动态拼接、导入文件、运行时环境和预检后文件变化仍可能产生敏感输出。高风险会话可显式设置 `CRAFT_DATASEC_BLOCK_SHELL=1` 禁用命令工具。

Codex 和 Antigravity 没有单独的失败事件时，PreToolUse 也会预检 exec_command、shell_command、shell 和 run_command 给出的命令字符串或三元素的 -c、-lc 调用。严格配置下命令直接打印完整环境、显式输出常见凭据变量，或本地脚本命中当前启用的规则时，插件向宿主返回拒绝。默认仅处理已识别风险，普通命令、未识别的语法或无法读取的文件保留原宿主权限。设置 CRAFT_DATASEC_SCRIPT_PREFLIGHT=strict 可进一步拒绝已识别但无法检查的脚本，设为 off 关闭这两端的新增预检。只有命令工作目录与宿主提供的工作目录一致时才读脚本，插件不跟随工作目录覆盖到其他位置。

## 失败输出与媒体检查范围

Claude 的 PostToolUseFailure 收到错误文本后，也检查同一事件的 stderr、工具响应和其他结构字段。命中后请求停止，不回显原始数据。宿主此前已保存或发送的副本无法撤回。Claude 和 Codex 若在 PostToolUse 的 tool_response 旁附带 error、stderr、stdout、error_message 或 errorMessage，命中敏感规则也请求停止，响应中不包含这些原文。宿主未发送的结果不可检查，返回停止请求不能证明宿主已经阻断或替换。

设置 CRAFT_DATASEC_ATTACHMENTS=on 后，三端 Hook、flow 和显式保护命令会检查媒体数据 URI、带媒体 MIME 类型的二进制字段及已识别的附件结构。flow 对无法检查的媒体返回 2，包括本地 JSONL 文件中的记录。protect -- 对命令的两个输出流分别检查，发现媒体、敏感内容或无法解析的疑似结构化输出时一并隐藏，并保留已完成子进程的退出码。普通日志中的独立 JSON 对象行也会检查。混排的任意文本片段、无类型的原始编码、OCR 和宿主未提供的附件仍无法可靠判定。

## 显式图片文字检查

在当前工作目录中执行 `node bin/hook.mjs flow attachment --ocr screenshot.png`。也可把 attachment 替换为其他 flow 目标。此操作只做本地检查，不发送图片，不给工具授权。三端 Hook 仅在显式启用附件拦截后阻断未验证的媒体，不自动启动 OCR。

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
