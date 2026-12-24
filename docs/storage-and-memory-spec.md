# Craft 统一存储、跨端记忆与增量验证规格书

> 本文档是 [GLOSSARY.md](../GLOSSARY.md) 与 [ADR-0001](./adr/0001-zero-litter-craft-data-storage.md) / [ADR-0002](./adr/0002-cross-cli-memory-hub.md) / [ADR-0003](./adr/0003-incremental-verify-and-machine-env.md) 的工程落地基准，覆盖 7 个改造模块的数据布局、边界判定、CLI 接口与验收标准。

---

## 1. 统一目录布局（`~/.craft_data/`）

环境变量 `CRAFT_DATA_DIR` 可覆写根目录（单测隔离用）；默认 `~/.craft_data/`；若不可写则自动降级至 `os.tmpdir()/craft-data/`，**绝不回退到向代码仓库或 worktree 写入 `.craft/` / `.tmp/craft/`**。

```text
~/.craft_data/
├── global/
│   ├── preferences.md                      # 跨项目偏好（含 Codex memory_summary 热层）
│   ├── knowledge/                          # 跨项目热知识
│   └── index.yaml                          # 全局热索引
├── projects/
│   └── <slug>/                             # <name>-<sha256(anchorPath).slice(0,8)>
│       ├── project.json                    # 项目元信息与合法父 Workspace 关联
│       ├── env.json                        # 本机可执行环境画像（0 Token）
│       ├── knowledge/                      # 该项目热知识（踩坑 + Claude 记忆 + 人工笔记）
│       ├── index.yaml                      # 该项目热索引
│       └── worktrees/
│           └── <wtHash>/                   # sha256(realpath(worktreeRoot)).slice(0,12)
│               ├── code-index.sqlite       # craft-cb 符号索引（按分支隔离）
│               └── tmp/                    # verify-last / coverage-last / strikes / handoff
└── runtime/
    ├── host-memory-sync.json               # Codex/Claude 增量水印 + 冷层 SessionArchive 轻索引
    ├── slim/                               # craft-slim 脱水缓存（7 天 TTL）
    ├── ephemeral/<pathHash>/               # 非项目/临时目录隔离槽（7 天 TTL）
    ├── trace/                              # 轻量耗时统计
    └── vault/                              # craft-datasec 脱敏会话密文
```

### 仓库内零自动写入边界
- **严禁自动创建**：任何插件与 Hook 均不得在目标仓库、worktree、子目录或临时目录下自动 `mkdir` `.craft/`、`.tmp/craft/`、`.craft_data/`。
- **仅只读人工配置**：若仓库内已存在人工创建的 `.super-code/policy.json`、`.craft/config.yaml`、`.craft/security-rules*.md`、`.craft/ddl-rules.yaml`，按只读加载。

---

## 2. 唯一锚点解析规则（`resolveProjectAnchor(cwd)`）

所有插件共享同一公共模块，按严格顺序判定：

1. **黑名单短路（直接归 `ephemeral`）**：
   - `realpath(cwd)` 路径段包含 `.scratch`、`worktree-backup`、`backups`、`node_modules`、`target`、`dist`，或位于 `/tmp`、`/var/folders`、`os.tmpdir()`、`~/Downloads`、`~/Desktop`、`os.homedir()` 本体 → `kind = "ephemeral"`，落 `runtime/ephemeral/<12位hash>/`。
2. **Git 单仓优先（`kind = "repository"`）**：
   - 运行 `git -C <cwd> rev-parse --git-common-dir --show-toplevel`；
   - 成功时，锚点 = `realpath(gitCommonDir)`，项目名 = 主仓库目录名（非 worktree 目录名），`slug = "<repoName>-<8位hash>"`，`wtHash = sha256(realpath(toplevel)).slice(0, 12)`；
   - 检查主仓库直接父目录是否满足第 3 条「合法聚合工作区」，满足则记录 `parentWorkspaceSlug`。
3. **聚合工作区判定（`kind = "workspace"`）**：
   - 若当前在 `.worktrees/<group>` 内，向上回溯到其父目录再判定；
   - 合法条件（须同时满足）：
     1. 目录名**不在**通用容器黑名单：`project`、`projects`、`work`、`works`、`workspace`、`workspaces`、`code`、`repos`、`git`、`src`；
     2. 满足以下任一：**一级子目录含 ≥2 个独立 `.git` 仓**，或目录含工作区锚标文件（`AGENTS.md`、`CLAUDE.md`、`pnpm-workspace.yaml`、`settings.gradle`、`.worktrees/`、`craft-workspace.json`）；
   - 锚点 = `realpath(workspaceRoot)`，`slug = "<dirName>-<8位hash>"`。
4. **其余目录**：归 `kind = "ephemeral"`，绝不在 `projects/` 建槽。

---

## 3. 核心数据结构

### `project.json`
```json
{
  "schema": "craft.project.v1",
  "kind": "repository",
  "slug": "omni-bench-a1b2c3d4",
  "name": "omni-bench",
  "anchorPath": "/abs/path/to/omni-bench/.git",
  "primaryRoot": "/abs/path/to/omni-bench",
  "parentWorkspaceSlug": "eval-all-e5f60718",
  "updatedAt": "2026-12-24T08:00:00Z"
}
```

### `env.json`（本机×单仓可执行环境，0 Token）
```json
{
  "schema": "craft.env.v1",
  "java": {
    "version": "17",
    "javaHome": "/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home",
    "source": "auto-probed"
  },
  "maven": {
    "extraArgs": [
      "-Daether.remoteRepositoryFilter.prefixes=false",
      "-Daether.remoteRepositoryFilter.groupId=false"
    ],
    "offline": false,
    "learnedReason": "remoteRepositoryFilter",
    "verifiedAt": "2026-12-24T08:00:00Z"
  }
}
```

---

## 4. 模块规格与接口

### 模块 1：跨端记忆总线（`craft-ctx`）
- **采集来源（严格只读 + `craft-datasec` 自动脱敏）**：
  - **Codex 热层**：`~/.codex/memories_v2/memory_summary.md` 中 `User Profile`、`User preferences`、`General Tips` 三节，按稳定 ID 原地更新至 `~/.craft_data/global/`，标记 `sourceHost: "codex"`。
  - **Codex 冷层**：`~/.codex/memories_v2/rollout_summaries/*.md` 解析头部 `cwd` / `thread_id` / `updated_at` 与精炼标题/要点，登记为 `SessionArchive`（存入 `runtime/host-memory-sync.json` 轻索引，不写入热 `knowledge/`，绝不进入自动 Hook 注入）。
  - **Claude 热层**：`~/.claude/projects/<encoded-cwd>/memory/*.md`（跳过纯目录链接行），按解码后的 `cwd` 走 `resolveProjectAnchor` 归属至对应 `projects/<slug>/knowledge/` 或 `global/`，标记 `sourceHost: "claude"`。
- **召回策略**：
  - 穿透顺序：`当前 Repository` → `直接合法 Workspace`（如有）→ `global/`；
  - 同源去重：`host === "codex"` 时自动跳过 `sourceHost === "codex"` 的热层条目；`host === "claude"` 时自动跳过 `sourceHost === "claude"` 的条目；Antigravity 全量召回；
  - 冷层检索：仅当显式调用 `craft-ctx search --history <query>` 时检索 `SessionArchive`。
- **触发时机**：
  - `SessionStart` 仅检查 `memory_summary.md` 单个 `mtime` + 10 分钟节流（无变化 <1ms 跳过）；
  - 显式命令：`craft-ctx sync-hosts [--from codex,claude] [--dry-run] [--json]`、`craft-ctx env [--show|--reset]`、`craft-ctx migrate`（一次性无损迁入旧 `~/.craft-context/`）。

### 模块 2：`craft-verify` 本机环境自学习与增量验证
- **增量测试（已实现本地版）**：默认按 `git diff` + 未跟踪文件映射受影响测试；Maven 增量自动附加 `-Djacoco.haltOnFailure=false`；仅 `--full`、`policy.verify.scope=full` 或全局构建清单变动时跑全量；无映射测试时执行快速编译/类型检查并提示。
- **JDK 自动匹配**：读 `pom.xml` 的 `java.version` / `maven.compiler.release` / `maven.compiler.source`，若用户未显式设置 `JAVA_HOME`，校验 `env.json` 中 `javaHome` 存在且版本一致，否则调 `/usr/libexec/java_home -v <ver>` 重探并写回 `env.json`。
- **Maven 过滤/离线自愈**：
  - 首次执行 `mvn` 失败命中 `remoteRepositoryFilter` → 仅附加 `-Daether.remoteRepositoryFilter.prefixes=false -Daether.remoteRepositoryFilter.groupId=false` 重试 1 次；
  - 首次失败命中离线/网络不可达且本地 `~/.m2/repository` 存在 → 追加 `-o` 重试 1 次；
  - 重试通过后写回 `env.json`；新增 `craft-verify --show-env` / `--reset-env`。
- **编码规范内建反馈**：`STRIKE 2 (Attack the Premise)` 要求先反驳隐含前提；通过时附加非阻断增量简洁度提示（空 `catch`、新增抑制注解、新增函数 >60 行）。

### 模块 3：`craft-coverage` 多模块自动合并与防陈旧校验
- `--coverage` 支持三种形态：单文件（兼容）、逗号分隔/多次传参多文件、`--coverage auto`。
- `--coverage auto` 扫描当前仓库内 `**/target/site/jacoco/jacoco.xml`、`**/coverage/lcov.info`、`**/coverage.xml`（跳过 `.git`/`node_modules`/`.worktrees`），按文件合并行命中（求和）与分支命中（按 `line:id` 取最大命中）。
- **防陈旧校验**：比较各覆盖率文件 `mtime` 与 diff 改动源码的最新 `mtime`；若报告早于改动源码，输出 `STALE_COVERAGE` 警告并在结果中列出实际合并的报告清单。

### 模块 4：`craft-worktree` 一步执行与多仓安全边界
- `craft-worktree resolve --apply`：单仓一步完成复用或创建（`git worktree add` + `register`，或 `git.isolation=branch` 时 `git checkout -b`）。
- 聚合工作区（`Workspace`）下：`craft-worktree resolve --group <name> [--repos a,b] --apply` 仅作用于显式 `--repos`，未传时仅作用于有未提交改动或已登记该 `--group` 的子仓，**绝不对无关子仓批量建分支**；同时检查近名分支（如 `feat/<topic>` vs `feat/csc-<topic>`）分叉提交数，存在大跨度分叉时标黄警告。
- `craft-worktree cleanup --apply` 同步回收对应的 `~/.craft_data/projects/<slug>/worktrees/<wtHash>/`。

### 模块 5：核心 CLI 入 `PATH` 与 `craft-clarify` 减法自检
- `scripts/link-local-bins.mjs` 在 `~/.local/bin/` 维护无版本号软链（`craft-verify`、`craft-coverage`、`craft-worktree`、`craft-security`、`craft-review`、`craft-cb`、`craft-ctx`、`craft-handoff`、`craft-ddl-check`、`craft-usage`），升级插件自动刷新指向。
- `craft-clarify` 方案前增加「3 句减法自检」：原链路有无 → 能否删除或复用 → 砍掉顺手附加的防御性过度设计。
- `craft-review.mjs` 收敛为给宿主原生只读子代理服务的 Diff 打包与回执记录工具（已清除静态 `node:sqlite` 导入）。

---

## 5. 分阶段落地与验收清单

- **Phase 1（纯本地实现与单测，不推送不动三端）**：
  - [ ] 共享模块 `project-anchor`（锚点归一化、黑名单、`worktrees/<wtHash>` 隔离、沙箱降级、TTL 清理）+ 回归单测
  - [ ] `craft-slim` / `craft-codebase` / `craft-verify` / `craft-coverage` / `craft-handoff` / `craft-context` 零污染收口
  - [ ] `env.json` 自动探测、JDK 匹配、Maven 过滤自愈与 `craft-ctx env`
  - [ ] `craft-coverage --coverage auto` 多模块合并与 `STALE_COVERAGE` 警告
  - [ ] `craft-ctx sync-hosts`（Codex 热/冷分层 + Claude 热层 + 父子穿透 + 同源去重 + `SessionStart` 节流）
  - [ ] `craft-worktree resolve --apply` + 多仓范围保护与分叉提示 + `craft-clarify` 减法自检 + `scripts/link-local-bins.mjs`
- **Phase 2（用户本地验收并授权后执行）**：
  - [ ] 运行 `craft-ctx migrate` + `craft-ctx sync-hosts` 汇入历史与宿主记忆
  - [ ] 按授权清理历史遗留的仓库内 `.craft/` 目录
  - [ ] 发布 `v0.43.0`、推送远端、更新三端并执行 `link-local-bins.mjs`
