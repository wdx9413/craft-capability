# Craft DataSec CLI 0.31.0

默认仅启用手机号和邮箱。密钥、密码、JWT、私钥等内置规则默认关闭。实际拦截和替换取决于宿主事件与模式。源入口 cli.ts，由仓库 scripts/build-cli-plugins.mjs 打包。

```sh
npm run build
npm run typecheck
npm run coverage
```

不会安装 `sanitize`，不会自动注册 hook，也不会修改已有插件或公司 PII 配置。


映射由 Datasec 独立持有，不依赖 Craft 主库。每个会话一个目录，进程内映射按批次追加到加密 JSONL：每条记录用 AES-256-GCM 加密，认证标签绑定占位符，一次 `flush` 只追加一次并 `fsync`。规则仍为 JSON 文件。POSIX 下密钥和映射日志权限为 0600，宿主与会话目录为 0700；拒绝符号链接和不安全权限。Windows 不执行 POSIX mode 检查，因此不承诺 0600/0700。正常 SessionEnd 删除该宿主的会话映射及密钥，启动时另做 7 天 TTL 清理；进程退出仅清除内存。

旧版无宿主归属的目录只允许通过未指定 host 的兼容读取入口隔离读取。新 Hook 始终显式传入宿主。首次启动时，旧库的 token/name/value 行会迁移到加密日志，随后删除明文 `mappings.sqlite` 及其 `-wal`/`-shm`；迁移失败则保留只读兼容，下次启动重试。
