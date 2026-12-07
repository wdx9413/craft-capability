# Craft Datasec 子能力

独立的 TypeScript 脱敏核心、私有映射和宿主 hook 适配。没有 Context、Craft Store 或 MCP 依赖。

安装包配置和使用边界见 [插件说明](../../plugins/craft-datasec/README.md)。

- `rules.ts`：本地规则、重叠匹配选择、全角折叠及文本/JSON 脱敏；含扫描上限与邮箱正则限长。
- `vault.ts`：宿主与会话隔离的 HMAC 占位符、AES-256-GCM 追加日志、旧库迁移、SessionEnd 与 TTL 清理。
- `hook.ts`：Claude/Codex 契约、三种模式（silent/notify/ask）及本地编辑还原；ask 的逐值摘要由 `craft datasec review` 复核。
- `../../bin/craft-datasec-hook.ts`：标准输入 JSON 到标准输出 JSON 的独立进程入口。
- 插件 bundle 由 Craft 源码仓库的 `scripts/release/build-datasec-plugin.ts` 构建；该构建入口不属于此 npm 子能力包。

```sh
npm run build
npm run typecheck
npm run coverage
```

不会安装 `sanitize`，不会自动注册 hook，也不会修改已有插件或公司 PII 配置。


映射由 Datasec 独立持有，不依赖 Craft 主库。每个会话一个目录，进程内映射按批次追加到加密 JSONL：每条记录用 AES-256-GCM 加密，认证标签绑定占位符，一次 `flush` 只追加一次并 `fsync`。规则仍为 JSON 文件。POSIX 下密钥和映射日志权限为 0600，宿主与会话目录为 0700；拒绝符号链接和不安全权限。Windows 不执行 POSIX mode 检查，因此不承诺 0600/0700。正常 SessionEnd 删除该宿主的会话映射及密钥，启动时另做 7 天 TTL 清理；进程退出仅清除内存。

旧版无宿主归属的目录只允许通过未指定 host 的兼容读取入口隔离读取。新 Hook 始终显式传入宿主。首次启动时，旧库的 token/name/value 行会迁移到加密日志，随后删除明文 `mappings.sqlite` 及其 `-wal`/`-shm`；迁移失败则保留只读兼容，下次启动重试。
