# Craft DataSec CLI 0.35.0

默认检查手机号、邮箱、凭据字段、提供方密钥、JWT 和私钥。实际拦截和替换取决于宿主事件与模式。源入口 cli.ts，由仓库 scripts/build-cli-plugins.mjs 打包。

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

## Claude 本地脚本预检

Claude 的失败输出可能在 PostToolUseFailure 到达前已对模型可见。PreToolUse 会在执行前只读检查 Bash 和 PowerShell 命令中的本地脚本。例如 `bash fixture.sh`、`./task.sh`、`python3 -u debug.py`、`node check.js`、`pwsh -File check.ps1`。预检不执行脚本，不保存脚本文本，也不代替宿主审批。

- 直接脚本文本命中启用的敏感规则时拒绝执行。扫描覆盖脚本全文，因此注释和测试样本也可能命中。
- 已识别的脚本如不在当前目录内、路径含符号链接、文件有多个硬链接、无法读取 UTF-8 文本、含二进制零字节或超过 256 KiB，会请求人工检查。当前命令已切换目录或需要检查超过 8 个脚本时也会请求检查。
- 普通开发命令和通过预检的脚本继续使用原宿主权限。预检只能识别有限的字面量路径与常见选项。复杂 Shell 表达式、包管理器间接调用、动态拼接、导入文件、运行时环境和预检后文件变化仍可能产生敏感输出。高风险会话可显式设置 `CRAFT_DATASEC_BLOCK_SHELL=1` 禁用命令工具。

## 失败输出与媒体检查范围

Claude 的 PostToolUseFailure 收到错误文本后，也检查同一事件的 stderr、工具响应和其他结构字段。命中后请求停止，不回显原始数据。宿主此前已保存或发送的副本无法撤回。

三端 Hook、flow 和显式保护命令会检查媒体数据 URI、带媒体 MIME 类型的二进制字段及已识别的附件结构。flow 对无法检查的媒体返回 2，包括本地 JSONL 文件中的记录。protect -- 对命令的两个输出流分别检查，发现媒体、敏感内容或无法解析的疑似结构化输出时一并隐藏，并保留已完成子进程的退出码。普通日志中的独立 JSON 对象行也会检查。混排的任意文本片段、无类型的原始编码、OCR 和宿主未提供的附件仍无法可靠判定。
