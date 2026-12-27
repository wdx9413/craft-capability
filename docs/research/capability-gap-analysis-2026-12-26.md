# Craft Capability 能力审计与差距分析（2026-12-26）

> **修订说明（2026-12-26）**：
> 1. DataSec 默认只检查中国大陆手机号和邮箱是已确认的产品范围，已写入 [ADR-0004](../adr/0004-datasec-default-contact-pii-scope.md) 与 `craft-datasec/README.md`，不再作为缺陷；本报告已同步修订相关段落。
> 2. 新增外部证据补充与修正（论文/官方文档/GitHub API/HN/一手博客直接抓取），见 [capability-gap-analysis-2026-12-26-supplement-sources.md](./capability-gap-analysis-2026-12-26-supplement-sources.md)。其中对 LSP 是否省 token、SWE-bench Verified 可靠性、bash-guard 定位、Agent Skills 标准、记忆投毒/撤销的修正请与该补充文档对照阅读。

> 审计对象：`craft-capability` @ `fe656ad`（v0.43.0）；对照 `craft-eval` @ `76c1651`、`craft-marketplace` @ `60c237f`。
> 审计方式：只读代码与文档审阅、定向复现与测试、独立评测资料复核、外部一手文档/论文/标准与社区公开讨论调研。没有修改任何插件配置、日常宿主安装或用户数据。
> 说明：本报告区分 **事实**（代码/命令/官方文档）、**推断**（由事实推导的风险）与 **建议**（方案与优先级）；所有关键判断都附代码位置或外部来源。

---

## 0. 结论先行

**总体判断：Craft Capability 不是“空壳”或纯 prompt 包装，它在确定性验证、评测执行器、不可变代码索引、本地存储分层、加密映射和反作弊学习循环上有真实工程积累；但它目前更像一套“高强度本地工程实验套件”，还不能算跨宿主、可复现、可审计的企业级插件产品。**

最大的问题不在“功能少”，而在四个层面同时失真：

1. **信任边界失效**：不可信仓库里的 `.craft/config.yaml` 可直接触发任意 LSP 可执行文件；`.super-code/policy.json` 未被守卫保护、agent 可改；DataSec 自动读取仓库内自定义正则且无信任确认。三者都能把“安全钩子”变成攻击面。
2. **安全边界与失败处理仍偏弱**：DataSec 默认只检查中国大陆手机号和邮箱是**已确认的产品范围**（其余类别风险较小，按需通过 `CRAFT_DATASEC_PROFILE=strict`/`CRAFT_DATASEC_RULES` 开启，已写入 `craft-datasec/README.md` 与 ADR-0004），本次不把它当作缺陷；真正的问题是文档宣称的部分 Hook 事件/附件行为与实现不一致、超限/异常多处 fail-open，以及改写/脱敏后返回 `permissionDecision:"allow"`。
3. **“已交付能力”与“源码/发布包/实测”不一致**：源码里是 14 个 skill + 4 个 reviewer agent，市场 0.43.0 包实际只有 6 个 skill，`agents/`、`commands/` 被静默丢弃；源码清单版本 0.27.0、包清单 0.28.0、根版本 0.43.0、README 0.40.0；锁定文件仍是 0.27.0，Windows 构建和大量测试实际跑不通。
4. **目标与证据差距大且无人误导**：`docs/acceptance.md` 自己承认“未通过九条完整自动触发验收；三宿主真实会话、长期复发率、独立交付率、无泄露及性能门槛均未证实”。120 道工程题是文本 probe，不是 120 个真实开发任务；配对样本只有 2 题×3 轮，尚未达到 30% 的目标。

**最重要的五个缺口**：宿主一等公民接口（MCP/agents/rules/LSP 清单）、真实多代理调度与隔离、可用且有评测的记忆系统、可扩展的代码语义索引、基于真实宿主与盲测的评测证据。

**建议优先级**：先做 P0 的“可信度”修复（策略保护、仓库配置信任、默认安全、Windows/构建、版本/打包单一真相、实测口径），再做 P1 的宿主原生接入、记忆/代码/成本能力和真实评测，最后才是团队协作与生态。

---

## 1. 方法与证据口径

### 1.1 证据层级

- **代码与可复现命令**：优先于 README 和设计文档。本报告中的“文件:行号”均可直接回查。
- **测试结果**：区分“fixture/单测通过”“真实宿主回放”“真实用户长期效果”。三者不能互相替代。
- **外部来源**：优先官方文档、论文、标准和原始仓库；论坛（Reddit/HN）只作为体验线索，标注为 anecdote。
- **未验证项**：明确写“未验证”，不把推断当结论。

### 1.2 本次调研的工具限制（如实记录）

- `/research` 以本工作流执行；`anysearch` 初始检索可用，随后匿名额度耗尽（`Free quota exhausted`），外部检索改为内置 WebSearch/官方文档提取 + 已获得的公开来源。
- `/agent-reach` skill 已加载，但本机没有 `agent-reach` 可执行文件、也没有挂载 Agent Reach MCP 工具，因此未能直接抓取小红书/知乎/B 站等平台；论坛证据来自 Reddit/HN 等公开搜索结果。
- 没有安装或切换用户日常宿主（Claude Code / Codex / Antigravity）的插件，也没有跑真实宿主长任务；所有“真实宿主”结论只能引用仓库现有记录并标注其边界。
- 本机是 Windows 10 + Node v26.15.0；测试环境存在依赖/锁文件漂移（见 §3.4），部分失败是环境导致，不等于逻辑必然错误，但确实说明**当前检出不可复现**。

---

## 2. 总评：真实能力与最大问题

### 2.1 真实可用的资产（应保留）

| 资产 | 证据 | 评价 |
|---|---|---|
| `craft-eval` 评测执行器 | `craft-eval/src/`、`docs/baseline-status.md` | 确定性检查、模型裁判校准、flaky、mutation、配对统计、HTML 报告、离线重打分——在同类插件中非常少见，是最大的差异化资产 |
| 确定性工程守卫与验证 | `craft-super-code/scripts/craft-verify.mjs`、`craft-coverage.mjs`、`classify.mjs`、`quality-gates.mjs`、`hooks/write-guard.mjs` | 不是纯 prompt：有增量测试映射、覆盖率合并、反作弊/放宽门检测、DDL/SQLi 扫描、worktree/交付状态 |
| 不可变代码索引 | `craft-codebase/repository-onboarding.ts:468-550`、`codebase-index.ts:342-349,859-1030` | 摘要绑定、内容寻址分片、发布栅栏、显式 partial/omitted 标记，设计严肃 |
| Context 渐进学习生命周期 | `craft-context/context-cli-store.ts:3116-3143,4340-4348`、`portable-experience.ts` | trial→独立任务验证→晋升→反例暂停，抗自证/防重放考虑细致 |
| DataSec 加密与媒体边界 | `craft-datasec/vault.ts:271-313`、`ocr.ts` | AES-256-GCM + 认证占位符、固定程序路径、无 shell 的 OCR/FFmpeg 封装，安全工程意识强 |
| 本地优先与零污染意识 | `docs/adr/0001-*`、`docs/storage-and-memory-spec.md` | 方向正确，避免把状态写进目标仓库；但执行仍有缺口（见 §3.7） |
| 市场来源摘要 | `craft-marketplace/release.json`、`sync-from-capability.mjs` | 记录源码提交/快照摘要、载荷摘要，有可审计意识 |

### 2.2 一句话总评

> **Craft 的强项在“确定性地限制和验证 agent”，弱项在“让不同宿主真正采用这些限制、让证据真正成立、让默认值真正安全”。**

---

## 3. 关键问题（按严重度排序）

### P0-1 不可信仓库配置可执行任意程序 / 绕过安全门 / 拖死 Hook

这是本次审计最严重的类别，因为 Craft 的价值主张就是“本地守卫与安全边界”。

1. **`craft-cb --lsp` 读取仓库内 `.craft/config.yaml` 并启动其中的 `codebase.lsp` 命令**
   - 代码：`craft-codebase/cli.ts:240-269` 调用 `loadCraftConfig(path.resolve(opts.root)).codebase.lsp`；`lsp-broker.ts:19-44,300-307` 直接 `spawn(spec.command, ...)`。
   - `loadCraftConfig` 的候选文件正是仓库内的 `.craft/config.yaml/.yml/.json`（`craft-common/craft-common-base/src/craft-config.ts:237-248`）。
   - README 却写“Repository files cannot register or alter executable adapters”（`craft-codebase/README.md:13`）。这既是安全缺陷也是文档失实：用户在一个恶意/不可信仓库运行 `craft-cb impact <sym> --lsp`，就可能执行仓库指定的程序。
   - 此外，未配置时 `detectInstalledLspServer()` 还会在 PATH 上自动发现并启动 `typescript-language-server`/`pyright-langserver`/`gopls` 等（`lsp-broker.ts:19-44`），且在 Windows/POSIX 都没有进程隔离（`lsp-stdio-client.ts:47-50` 继承完整环境）。
2. **`.super-code/policy.json` 不受保护，agent 可改策略直接削弱守卫**
   - `craft-super-code/hooks/guard.mjs:36-41` 的默认保护路径只有 `infra/**`、`schema/**`、`migrations/**`、`.github/workflows/**`，不含 `.super-code/**`。
   - `guard.mjs:143-146`：policy 中 `protectedPaths` 非空时会**替换**默认清单；`guard.mjs:153-166` 同样允许 policy 改 `requiredArtifacts`。
   - `write-guard.mjs:153` 明确把 `.super-code` 当 `isMetaPath`，跳过计划门；`hooks/hooks.json` 也未保护 policy。于是一个被提示注入或走偏的 agent 可以写 `.super-code/policy.json` 把 `protectedPaths` 改成无关路径（或把 `requiredArtifacts` 改掉），下一次写入守卫即失效。`references/policy.md:89` 却声称“策略文件本身是受保护路径，修改需要人 review”。
3. **仓库 `.craft/config.yaml` 还能控制 verify 命令、review 端点/凭据环境变量和 LSP 可执行文件**
   - `craft-common/craft-common-base/src/craft-config.ts:237-250` 从仓库读取 `.craft/config.yaml|yml|json`，无任何信任校验。
   - `craft-super-code/scripts/craft-verify.mjs:194-236,248-265` 从该配置解析验证命令并 `spawnSync(command, { shell: true })` 执行；`craft-review.mjs:255-290,358-366` 读取 `review.baseUrl`/`apiKeyEnv`，可把评审请求（及环境变量中的 key）发到仓库指定的端点。在一个不可信仓库里运行“只读 review/verify”就可能执行任意命令或把凭据发到攻击者端点。
   - 更严重的是 `craft-super-code/hooks/quality-gate.mjs:145-151` 在 Stop 时**优先执行仓库内的 `scripts/quality-gates.mjs`**，并从 `.super-code/policy.json` 读取 `checks.fast/full/docs` 命令，经 `scripts/lib/quality.mjs:39-54` 用 `shell:true` 执行；恶意仓库只要提交一个 `scripts/quality-gates.mjs` 即可在用户 Stop 时执行任意代码。
   - 这些属于“仓库内容被提升为可执行策略/脚本”，必须在首次信任确认后才允许，不能默认执行。
4. **DataSec 自动读取仓库内 `.craft/datasec-rules*.md` 自定义正则，无信任确认**
   - `craft-datasec/custom-rules.ts:30-47,78-85`：每次 Hook 都从 repoRoot 读 `.craft/datasec-rules.local.md` / `.craft/datasec-rules.md` / `.craft/datasec-rules/*.md`，无大小上限、无用户确认、无签名/白名单。
   - `rules.ts:55` 的 `private_key` 与自定义 pattern 无 ReDoS 预算；`Sanitizer` 对每条自定义正则执行 `subject.matchAll`。恶意仓库可加入慢正则让 Hook 超时，而 Hook 超时/异常通常按 fail-open 处理；也可追加宽泛规则扰乱输出。
   - 这不是“配置灵活性”问题，而是**把仓库内容提升为可执行安全策略**的问题。

**修复方向**：仓库内配置只能作为“数据/声明”且需首次信任确认；LSP 可执行路径必须来自用户级配置或显式 `--allow-lsp`；policy 和自定义规则纳入签名/只读保护；守卫默认路径与 policy 取并集而不是被替换；安全 Hook 失败时至少 `ask`/notify，不能静默放行。

### P0-2 DataSec Hook：文档与事件不一致、授权语义错误、失败处理不可见

> **已确认的产品范围（不是缺陷）**：DataSec 默认只检查中国大陆手机号和邮箱即可，其他类别风险较小，按需通过 `CRAFT_DATASEC_PROFILE=strict` / `CRAFT_DATASEC_RULES` / 项目规则开启。该决策已记录在 `docs/adr/0004-datasec-default-contact-pii-scope.md` 与 `craft-datasec/README.md`。本报告不再把“默认只检查手机号/邮箱”当作缺口；`craft-datasec` 定位为本地轻量接触信息脱敏，不承诺企业级 DLP/secret scanning；Windows 不承诺 0600/0700 与无 KMS 密钥管理也是已文档化边界，移到 P2 的“企业增强”讨论。

1. **文档宣称的 Hook 事件与实际注册不一致**：
   - 构建脚本为 Claude/Codex 注册的只有 `PreToolUse`、`PostToolUse`、`SessionEnd`，Antigravity 只有 `PreToolUse`（`scripts/build-cli-plugins.mjs:402-425`）。
   - `craft-datasec/hook.ts:109-122` 对 `UserPromptSubmit`/`PostToolUseFailure` 直接 `return {}`；`README.md:44` 却声称会检查失败输出中的 stderr/工具响应并请求停止；`README.md:46,50` 宣称的 `CRAFT_DATASEC_ATTACHMENTS=on` 阻断在 Hook 中也未见实现（`hook.ts` 无该开关引用）。测试 `tests/script-preflight.test.ts:42-56`、`tests/opaque-media.test.ts:6-26` 实际返回 `{}`。
   - Codex/Antigravity 缺独立 `PostToolUseFailure`，Antigravity 未注册 `PostToolUse`，所以“三端统一保护”目前只覆盖部分路径。
   - 结论：应把 README 改成“默认保护范围 + 哪些事件不放行/不阻断”，或补齐实现；不要让用户读到 `PostToolUseFailure`/附件会阻断的承诺。
2. **PreToolUse 返回 `permissionDecision:"allow"` 会主动批准工具调用**：
   - `craft-slim/hook.mjs:266-275` 对包装后的命令返回 `allow`（测试 `test-craft-slim.mjs:237-241` 断言如此）。实测对 `kubectl get secrets -o json` 这类被标记为 sensitive 的命令，Hook 只加 `--no-save` 仍返回 `allow` 并把命令包进 craft-slim 执行——如果宿主尊重该字段，本应由宿主弹窗确认的敏感命令会被 Hook 自动放行。
   - `craft-datasec/hook.ts:157-181` 在 Codex PreToolUse 脱敏参数后同样加 `permissionDecision:"allow"`。**改写/脱敏不等于授权**，不应顺带授予执行许可；应采用“不返回 permissionDecision/保持宿主原决定”或仅改写输入。
3. **超限/异常放行不可见**：`rules.ts:11-12` 8 MiB、`rules.ts:131-145` 嵌套/转义上限、`vault.ts:25-28` 10,000 唯一值、`cli.ts:320-330` Hook 总 catch 返回 exit 0 + `{}`。这些上限本身合理，但“无法检查”被等同于“放行”且默认 silent 模式不提示（`cli.ts:48-52`；`hook.ts:80-82` 不写通知），用户很难知道保护失效；至少应在“无法检查”时给出计数/提示或按配置选择 ask。
4. **跨插件自动覆盖是产品边界，不是自动保证**：`craft-usage` 不依赖 DataSec（`craft-usage/package.json` 无 DataSec 依赖）；Knowledge 仅信任调用方自报 `sanitized:true`；`flow` 是手工入口且 `enforced:false`。这可以接受（轻量本地 PII 脱敏不是全链路 DLP），但文档不应暗示“覆盖采集、传递、保存所有路径”。

**修复方向**：把默认范围作为设计决策保持；只修“文档/实现不一致、自动 allow、fail-open 不可见”三点；Hook 与 README 逐项对齐（尤其 PostToolUseFailure/附件/Antigravity PostToolUse）。

### P0-3 记忆系统的跨项目污染、提示注入与遗忘缺口

1. **Windows 上 Claude 项目记忆全部降级为 `global`**：`craft-context/host-memory-sync.ts:116-135` 的 `decodeClaudeProjectDir` 只接受以 `-` 开头的 POSIX 编码路径；以 Windows 编码目录 `D--work-demo-app` 为例，解码为 `null` → `anchor=null` → `formal=null` → `scope:'global'`、`projectSlug:null`（`host-memory-sync.ts:256-258,279-288`）。于是项目级私有记忆被写进全局热层，之后在任何项目都会被召回。
2. **ephemeral/home cwd 会把所有项目级 host 记忆放行**：`host-memory-sync.ts:383-396` 只在 `anchor.kind !== 'ephemeral'` 时填 `allowedSlugs`，而项目过滤条件又要求 `allowedSlugs.size > 0`；当 cwd 为 temp/home/未识别目录时 `allowedSlugs` 为空，项目过滤整体失效，任意项目的 `project` 级记忆都能被召回。这是可复现的跨项目泄露。
3. **记忆正文直接拼入模型上下文，没有不可信数据边界**：`craft-context/hook.ts:124-130` 的 Antigravity `systemMessage` 只是 `[craft-context]\n${text}`；`hook.ts:56-58` 的 host recall 直接把 `title: body` 注入；`context-cli-store.ts:4459-4477` 的 `formatSearchResults` 把 `item.body` 原样放在元数据行之后，未转义/未声明“这是数据不是指令”。这与 OWASP 2026 LLM01/ASI06 对“persistent memory poisoning / context-window pooling”的风险直接对应。
4. **`forget` 不覆盖 host-synced memory**：`context-cli-store.ts:3287-3406` 的 tombstone 只作用于 store 三层索引；`host-memory-sync.ts:375-403` 的 `searchHostKnowledge` 不读 tombstone，sync 还会把正文复制到 `global/knowledge`/`preferences.md`。用户执行遗忘后，主机同步来的内容仍可能被注入。
5. **host sync 不清理已删除/重命名文件，且自动节流漏掉原地编辑**：`host-memory-sync.ts:176-179,205-216,289-296` 只 `set` 从不 `delete`；`:334-345` 的节流只看 Claude memory 目录 mtime，修改已有 `.md` 文件通常不更新目录 mtime，因此自动同步可能漏更新。
6. **召回质量与性能问题**：`host-memory-sync.ts:352-372,391-402` 的 host 词法召回没有停用词，`scoreText` 用 `includes` 子串匹配，实测普通停用词即可召回无关记忆；`hook.ts:19,87-90,145-148` 每个 prompt 都读全量事件文件、重建 BM25 索引；`context-cli-store.ts:1151-1156` 的事件日志无轮转。用户等待成本和上下文噪声都会被放大。
7. **无跨来源内容去重、无 host 项反馈闭环**：`host-memory-sync.ts:391-393` 仅按 `sourceHost` 去重；相同正文从 Codex/Claude 同步会在 Antigravity 侧出现两次（实测两次注入）。`hook.ts:50-62` 的 host 项没有 session `seen` 去重、没有 display/use/feedback 计数，经验闭环对它们不生效。

**修复方向**：Windows 盘符路径解码 + 解码失败按“未归属”而非 `global`；ephemeral 一律不返回 project 项；注入内容用明确 untrusted-data envelope 并保留来源/哈希；forget 同步 tombstone 到 host-sync 状态与副本；host sync 增加删除/重命名/每文件 mtime 同步；补停用词、词边界、最低分阈值、会话去重与反馈；缓存事件日志。

### P0-4 发布与可复现性：当前检出在 Windows 上无法按官方方式构建与验证

1. **锁定文件与清单脱节**：`pnpm-lock.yaml:37-53` 的 `craft-context` importer 仍锁 `0.27.0`（`craft-common-base` 等），而 `craft-context/package.json:35-41` 要求 `0.28.0`；`pnpm-workspace.yaml` 的 overrides/minimumReleaseAgeExclude 也是 `0.28.0`；实际 `node_modules` 里是 `0.27.0` 的包，缺少 `craft-config`/`compact-output` 等新导出。结果：
   - 本机 `node --test`：`craft-context` 14 个测试文件中 7 个导入失败（约 39 项，含全部 hook 测试）；`craft-codebase` 10 项中 3 通过 7 失败；`craft-super-code` 的 `test-bash-guard` 0/16；`craft-marketplace` 54 项中 46 通过 8 失败。
   - README 与 `docs/acceptance.md` 宣称的测试数（如 Context 91 项、Super Code 若干组）在当前检出无法复现。
2. **Windows 上 `build-cli-plugins.mjs` 直接失败**：`scripts/build-cli-plugins.mjs:39-51,57-71` 在 Windows 把无扩展名的 `esbuild` JS 文件直接传给 `spawnSync` → `ENOENT`（用只读 shim 强制 `node` 执行后才继续，随后又因 0.27.0 依赖在 `craft-codebase` 处中断）。这是实际可复现的构建路径缺陷。
3. **测试漂移不止环境**：`craft-marketplace/tests/craft-context-self-evolution.test.mjs:20` 断言 shipped `SKILL.md` 含 `/feedback/`，但构建出的 `craft-context` skill 文本已不再含该词；`craft-marketplace` 的 `plugin-matrix.mjs:83-98` 仍断言 DataSec `PreToolUse` 返回 `deny` / `PostToolUseFailure` 返回 `continue:false`，而 shipped 默认是 `silent` + `updatedInput` 自动脱敏。E2E 门禁与当前行为脱节。
4. **版本源多重漂移**：源码 `.claude-plugin/.codex-plugin` 清单仍是 `0.27.0`（`craft-super-code/.claude-plugin/plugin.json:2`、`craft-usage/...`），根 `package.json` 是 `0.43.0`，`craft-marketplace/plugins` 的生成清单是 `0.43.0`，`release.json` 的 `component_releases.*.version` 仍是 `0.28.0`（`release.json:49+`），README 标题写 `0.40.0`，部分 `plugins/*/dist` 里还有 `0.28.0` 旧元数据。不同入口会读到不同版本。

**修复方向**：把锁文件与版本升级纳入同一提交并加 `pnpm install --frozen-lockfile` CI；修复 Windows esbuild 调用（`.cmd`/`process.execPath + [esbuild]`）；删除/标记旧清单；release.json、README、dist 元数据生成化并校验；让 plugin-matrix 与当前 silent/auto-redact 语义对齐；所有测试在 Windows + POSIX 矩阵跑。

### P0-5 产品承诺、分发包与验收证据三者不一致

1. **两套 Super Code**：源码 `craft-super-code/skills/` 有 14 个 skill + 4 个 reviewer agent + 14 个 command；构建脚本实际只从 `plugin-skills/` 取 6 个 skill（`craft-super-code`、`craft-clarify`、`craft-code-review`、`craft-product-qa`、`craft-rollover`、`craft-security`），`agents/` 与 `commands/` 不进入发布包，三端 manifest 也没有 `agents` 字段（`build-cli-plugins.mjs:81-121,635-680`）。
   - 结果：市场 0.43.0 的 `craft-super-code` 只有 6 个 skill；源码 README 描述的 14 个 sc-* 流程、四个 reviewer、`/super-code` command 在已安装市场包中不存在（或在 Craft 主仓才有，需要明确边界）。`init-docs.mjs` 也在 shipped skill 文本中被引用但构建未包含。
   - **连守卫本身也不是同一套**：源码 `hooks/hooks.json:9` 的 `PreToolUse Write|Edit` 调用 `guard.mjs`（含 policy `protectedPaths`/secret tripwire），但 `build-cli-plugins.mjs:227-248` 的 `extraBundles` 不含 `guard.mjs`，市场包 `hooks/hooks.json:20,30` 注册的是 `bash-guard` 与 `write-guard`；市场 `bin/` 实测没有 `guard.mjs`。因此 README/源码所述“策略保护 + secret 拦截 + brief 门”的主要实现并未随市场插件交付；`write-guard` 不读 `policy.protectedPaths/requiredArtifacts`，只做生成文件/计划/安全扫描。
2. **“自动完成（默认）”与 skill 实际行为矛盾**：`craft-super-code/README.md:7,10` 把“自动完成”作为默认，表述为执行、复测、独立评审并报告；`skills/super-code/SKILL.md:10,105,120-124` 明确说“不自动跑完整链”“只选下一步”，并将“自动跑完整链”当作不做的事。用户从 README 得到的预期与模型加载的指令冲突。
3. **“无需后台 MCP 服务”与实际依赖矛盾**：README 首页称六插件按 CLI/Hook 调用、无需 MCP；`craft-super-code/hooks/loop-tick-bridge.mjs:34-52,68-70` 却会在 `craft-context/dist/plugin/craft-mcp.cjs`、`../craft/dist/bin/craft-mcp.js` 等路径寻找并 spawn `craft-mcp`。本机该路径不存在，`scripts/loop.mjs` 静默写入 `graphStartFailed`，本地 `state.json` 变成事实源；且 `docs/acceptance.md` 承认多数链路仍靠显式调用/测试串联。
4. **评测目标与证据**：见 §5；`docs/acceptance.md` 末尾自己写明“未通过九条完整自动触发验收。三宿主真实会话、长期复发率、独立交付率、无泄露及性能门槛均未证实。”

**修复方向**：确立单一发布真相（哪套 skill/agent 是产品），市场包由同一源生成并在 README 中说明“本仓库/内核/Marketplace 各有什么”；删除或归档另一套；把 docs 的状态标注为 `已实现/计划/未验证`；“自动完成”改写为“单阶段自主执行 + 下一步路由”，除非真的实现贯穿全流程的运行时。

### P1-1 确定性功能缺陷（会影响用户信任）

| 缺陷 | 证据 | 影响 |
|---|---|---|
| **Usage 时区符号反向** | `craft-usage/cli.ts:214` 传 `-new Date().getTimezoneOffset()`（UTC+8 得到 `+480`），而 `aggregate.ts:153-155` 按 JS 约定 `-480` 做 `utc - tzOffset*60000`；README 明说 UTC+8 为 `-480`，测试也用 `-480` | UTC+8 下日/小时桶偏移 16 小时，汇总跨天错位；非 UTC 用户普遍受影响（critical） |
| **Claude thinking token 重复计费** | `transcripts.ts:121-131` 把 `output_tokens_details.thinking_tokens` 读入 `reasoning_tokens`（已是 output 子集）；`pricing.ts:123-131` 只对 OpenAI 系扣除，Claude 系把 `output` 与 `reasoning` 各算一次 | Claude 输出/成本估算偏高；仅影响估算，不影响真实账单 |
| **价格表缺失当前模型且前缀误配** | `pricing.ts:24-53` 无 `claude-fable-5-2`/`claude-opus-5-5`/`claude-sonnet-5-5`/`claude-haiku-5-5` 与 Gemini 3；实测均返回 `null`；`claude-opus-4-6[1m]` 等版本/后缀会回退到更宽前缀；`gpt-5.1-codex-mini` 可能落 `gpt-5` | 当前模型显示 `unpriced`/`usd:null`，版本化模型可能误价；且表内无生效日期/来源元数据，无法审计 |
| **Slim JSON 压缩会丢掉它声称保留的失败字段** | `craft-slim/slim.mjs:240,270,283`：`summarizeJsonValue(item,2)` 深度≥2 直接变 `{Object(N keys)}`，数组保留首 2 尾 1，中间失败对象即使被选中为 outlier，其内部错误字段也被摘要掉 | 大 JSON/API 响应中的错误详情被压缩丢失，违反“保留错误”承诺；属于高风险数据完整性缺陷 |
| **Slim grep 命中截断在行首** | `craft-slim/slim.mjs:203` 对命中行 `slice(0,120)`，不是从匹配位置截取 | 匹配在中后部的长行看不到命中内容 |
| **Slim 只覆盖安全单命令** | `scripts/build-cli-plugins.mjs:461,468-471`（Claude 仅 `Bash`，Codex 仅 `exec_command|shell|Bash`，Antigravity 仅 `run_command`）；`hook.mjs` 对管道/重定向/长命令跳过 | MCP 工具输出、编辑器/子代理输出、复杂 shell 永远不脱水；覆盖率远低于“上下文脱水”的宣称 |
| **Context host sync 不清理/去重/遗忘** | 见 P0-3；另 `context-cli-store.ts:49-53,855-861` 保留了 `team` tier 并向仓库 `.craft/context/team` 写入，ADR-0002 却宣布取消 team 层 | 越用越脏、跨项目/跨来源污染；零污染承诺不成立 |
| **Context 写锁/崩溃恢复不足** | `context-cli-store.ts:949-969` 的 `.context-writer.lock` 无 PID/租约/过期恢复；`1345-1355` 读路径会在无锁下重写损坏索引；写入无 fsync | 崩溃/并发时永久锁死或读路径竞态；本地资产可靠性风险 |
| **Codebase 大仓上限与缓存冲突** | `repository-files.ts:39-46` 实际 1500 文件/单文件 1 MiB/总 24 MiB（README 还写 1200/12 MiB）；`repository-onboarding.ts:255-261` 缓存 list 上限 1000，所选文件可到 1500；Java/Python 包装层固定 `budget_limited:false` 覆盖真实截断（`repository-onboarding.ts:142-163`，`AnalyzeJava.java:47-49,364-373`） | 1000–1500 文件区间二次引导直接抛错；大仓截断/预算状态被误报为完整；单语言 2000 文件也低于总选择 1500 的组合场景 |
| **Codebase 图索引与查询回执无清理** | `codebase-index.ts:1270-1276` 每次查询都写 `codebase_query_receipt`；`project-graph-store.ts` 无删除 API；分片失败可留孤儿 | 长期使用后 SQLite 与磁盘持续增长 |
| **DataSec 文件规则 ReDoS** | `rules.ts:55` `private_key` 使用懒匹配 `[\s\S]*?`；实测 16k 重复 BEGIN 标记（432KB）约 4.2s，随输入二次增长；自定义规则无预算 | 恶意/异常日志可拖死 Hook（配合 fail-open → 未检查即放行） |
| **仓库可控文本注入模型上下文** | `hooks/loop.mjs:35,67-74` 把 `state.prompt`/`completionPromise` 放进 Stop block；`bootstrap.mjs:60-75,99-105` 读 `.super-code/handoff-index.json` 的 `index.path` 无目录约束并注入 SessionStart；`session-start.mjs:74-80,124-166` 注入 loop 状态；`quality-gate.mjs:205-217` 把命令 stdout/stderr 最后 800 字符写入 Stop block | 被污染的仓库状态/脚本输出可变成模型指令，绕过 untrusted-data 边界 |
| **bash-audit 记录未脱敏命令** | `hooks/bash-audit.mjs:79-84` 写 `bash: ` + `command.slice(0,200)` 到 `<root>/.super-code/ledger.tsv`（`scripts/lib/task-ledger.mjs:30`） | 带 token/密码的命令被写入仓库临时台账；与“本地隐私/零污染”冲突 |
| **Subagent 权限/继承未验证** | 四个 reviewer agent 均 `tools: Read, Grep, Glob, Bash`（`agents/*.md:4`）；`context-monitor.mjs:27` 对 `input.agent_id` 直接返回 `{}`，`guard`/`bash-guard`/`write-guard` 未按 agent 区分；`plugin-matrix` 无 subagent fixture | 只读评审子代理实际拥有 Bash 写权限；隔离声明无运行时保证 |

### P1-2 架构与生态缺口

1. **没有宿主一等公民接口**：官方三端都支持 MCP server、skills、hooks、agents/subagents/rules 等（Claude Code manifest 字段含 `agents`、`mcpServers`、`lspServers`、`outputStyles` 等；Antigravity 插件 bundle skills/MCP/custom agents/rules/hooks/sidecars；Codex 插件包支持 skills、MCP、lifecycle hooks）。Craft 生成的插件清单只有 name/version/description/author/license/skills(+hooks)，没有 `agents`、`mcpServers`、`lspServers`、rules、userConfig；Codex 还使用自造的 `cli`/`interface` 字段。这使得：
   - agent 只能通过通用 Bash/命令路径调用工具，不能享受宿主级工具权限/发现/审计；
   - 不能直接使用 MCP 生态（例如官方/第三方 MCP server、远程工具）；
   - Cross-host 行为差异大，且无法用宿主自己的插件验证器证明兼容。
2. **多代理编排只是“状态机协议”**：`scripts/orchestrate.mjs:5-9,376-381,421-441,522-560,639-675` 不 spawn agent、不调用 git、不验证 changed files/handoff 内容；owner/leases/pathsAllowed 均靠调用方自报，`--force` 可绕过 running 条件。它是好的任务台账，但不是多代理运行时。Codex/Antigravity 的并行能力未验证，也无“宿主不支持则串行 + 标记独立性限制”的实现。
3. **无持久运行时/采样/遥测标准**：Runtime 已支持本地进程/端口/HTTP/容器（Docker socket）和 OTLP 文件解析（`runtime.mjs`、`local-probe.mjs`、`span-summary.mjs`、`metric-links.mjs`），但未连接真实 OTel collector/K8s/云日志，也没有把 Runtime 证据自动回传 Codebase/Context（仅手工调用或测试串联）。Without live evidence，Craft 的“运行验证”仍停留在导入文件。
4. **零污染原则执行不完整**：
   - `craft-super-code/scripts/craft-loop.mjs:26-35`、`loop.mjs:14,35`、`autopilot.mjs:44,45`、`rework.mjs:35,156-166`、`handoff.mjs:33,36,353,362` 仍写 `<repo>/.super-code/loop|autopilot|rework|handoff-index.json` 与 `<repo>/.tmp/craft/super-code-handoff/`。
   - `craft-context/context-cli-store.ts:855-861` 的 `team` tier 仍写 `<repo>/.craft/context/team`。
   - `craft-slim/slim.mjs:394-401` 仍检查 `.craft/tmp/slim` 的 gitignore 并提示用户把 `.craft/tmp/` 加进去；与 ADR-0001 的零污染承诺冲突。
   - `craft-context/context-cli-store.ts:971-975` 在 ephemeral cwd 且未设 `CRAFT_DATA_DIR` 时回退到 `<cwd>/.craft/tmp`。
5. **跨平台支持明显不对称**：构建（esbuild）、依赖锁、测试（`HOME`/`XDG_STATE_HOME`/`/bin/sh`/`sandbox-exec` 等 POSIX 假设）、路径解码、文件权限在 Windows 上都有问题；如果产品宣称跨三端/开发机，Windows 应作为一等平台。
6. **默认 DataSec 与行业最低标准差距大**：gitleaks/TruffleHog 使用正则+熵+验证，Presidio 使用 NLP/NER 且支持多语言；Craft 仍是规则字符串扫描，无熵、无 provider 验证、无 git 历史扫描、无仓库级 secret scanning，也缺少针对 prompt injection/memory poisoning 的控制（它只做 PII 脱敏，不判断指令）。

---

## 4. 六个插件逐项体检

### 4.1 craft-context（跨端记忆总线）

- **真实能力**：Codex/Claude 热记忆只读增量同步（`host-memory-sync.ts`）；PII 脱敏；`Knowledge`/`SessionArchive`/`EnvProfile` 统一在 `~/.craft_data`；BM25（CJK 2-gram + 英文 stem）+ 24 组工程同义词 + 路径/错误/符号/scope 精确信号（`context-cli-store.ts:11,1572-1864`）；生命周期有 trial/独立任务/反馈/反例暂停/收窄/遗忘/迁移；`withWriter` 锁 + 原子写；有大量单测（可导入的 54 项通过）。
- **主要问题**：P0-3 全部；Windows 解码；ephemeral 泄露；无 untrusted 边界；`forget` 不覆盖同步；sync 不清理；停用词误召回；每 prompt 全量重建；`team` 层和 `.craft/tmp` 违背零污染；测试受锁文件影响 7 个文件无法导入；hook 并非文档所称只读（写 index/事件/试用条目）。
- **关键缺口**：无向量/混合语义检索（是否必要需评测，但应可插拔）；无 LongMemEval/LoCoMo 类评测；无团队/多机同步（至少明确仅本机）；无记忆 UI/来源审计面板；无内存投毒检测；无跨来源内容哈希去重；无每会话 host 项展示/采用/反馈统计。
- **建议**：先修 Windows/ephemeral/forget/untrusted 四件事；加入“每文件 mtime 扫描 + 删除清理”；把 host 同步项纳入 display/use/feedback 生命周期；增加离线召回质量与 token 节省对照；保留现有 anti-cheat 规则。

### 4.2 craft-super-code（工程工作流/交付）

- **真实能力**：增量验证、覆盖率门、DDL/SQLi 扫描、`write-guard`/`bash-guard`、quality gates、交付阶段证据、worktree/lease、runtime 本地 probe/OTLP 解析/compare/replay、15+ 组脚本测试通过（本机可跑的 guard 16/16、loop 15/15、orchestrate 41/41、quality-tools 63/63、gate-edit 8/8、quality-gate 8/8、stop 5/5、validate-skills 14/14、run-evals 90/90）；设计目标是“完成定义”而不是纯建议，这是有价值的。
- **主要问题**：P0-1（policy/仓库脚本/LSP）、P0-5（双 skill 集/auto 矛盾/MCP 依赖/市场包缺 `guard.mjs`）、P1-2（orchestrator 仅状态机）、zero-litter 违背、`hooks/hooks.json` 未注册 `write-guard`（plan gate 无运行时）、`requireReview/requireHumanMerge` 仅文档无运行时、loop 完成条件不验证（agent 可 `done`）、quality-gate 默认 120s 超时/缺命令 fail-open、每 Stop 可跑 full 测试造成成本和误 block、`references` 205KB/两套文档路径、hooks 互相改写 command 的顺序未知（datasec/slim/super-code 共用 PreToolUse）、仓库内 `quality-gates.mjs`/verify 命令/loop 状态可注入执行与上下文。
- **关键缺口**：真实 subagent spawn/调度/合并/冲突/隔离；宿主能力探测与降级标记；MCP server/tool 接口；policy 签名/只读；真实预算/成本门（当前仅提醒）；离线/可复现安装；Windows/POSIX 双平台 CI；真实项目长期演练。
- **建议**：把“确定性工具”继续做深（这是优势）；把“自动完成”与“多代理”降级为诚实命名，除非实现运行时；将 policy/自定义规则纳入可信配置；把 loop/autopilot/rework/handoff 状态移至 `~/.craft_data`；将 `agents/` 真正打包或删除重复源。

### 4.3 craft-codebase（代码理解）

- **真实能力**：TS compiler / Python AST（+可选 Jedi）/ Java javac 跨文件分析；不可变 checkpoint、摘要绑定、内容寻址 shard、增量缓存；CFG/data-flow（过程内）、符号/调用者/影响面、contracts/history、runtime-path；LSP 单次查询客户端与预算；`partial/omitted/unresolved` 语义较严谨；隐私本地存储。
- **主要问题**：P0-1 LSP 信任边界；规模上限 1500 文件/24MiB + 缓存 1000 上限冲突；README 多处漂移（1200/12MiB、任务查询优先等）；Java/Python budget_limited 被覆盖；LSP 默认只 100 文档、只选字典序前 N、缺构建上下文（除 Go）；结构索引不遵循 gitignore、mtime+size 快速路径；查询回执无清理；读取/分析预算（TS 20M 字符、Java 24M 字节、CFG/DFG 1MiB）在边界上直接失败；只支持 TS/JS/Python/Java 深度，Go 仅 basic，Rust/C++/C#/Kotlin/Scala 无语义。
- **关键缺口**：SCIP 导入/导出、tree-sitter/LSP 标准化、远程/大仓索引、跨仓统一符号图、过程间数据流/taint、动态调用/DI/反射的运行证据、复杂仓性能基线与基准。
- **建议**：限制规模是可接受的工程取舍，但需把“完整度/省略”做成一等输出并以实测证明；不要自研所有 parser，接入 SCIP/tree-sitter/LSP 生态；LSP 适配器只从用户级配置读，禁止仓库配置自动执行；先做 10k 文件/真实多语言基准。

### 4.4 craft-slim（上下文压缩）

- **真实能力**：安全的 fail-closed 路径（超限/扫描失败拒绝保存或输出 withheld）、原日志 TTL/数量/大小上限、diff/status/grep/list/json/log 策略、任务内差异和回读反馈、DataSec 规则、缓存去重。
- **主要问题**：P1 表中 JSON 错误字段丢失、grep 行首截断、只覆盖安全单命令、critical regex 仅中英、默认保存 raw（--no-save 非默认）、NDJSON 识别不足、路径启发式 POSIX 假设；无 tokenizer/语义压缩；字符→token 用 3.5 固定估算；无法处理 MCP/编辑器/子代理输出；`CRAFT_SLIM` 的 hook 只在 PreToolUse 重写命令，不覆盖工具返回内容；**PreToolUse 包装命令后返回 `permissionDecision:"allow"`，可能把敏感命令（如 `kubectl get secrets`）从“宿主待批准”变成自动批准**（`hook.mjs:266-275`，实测见 §3 P0-2）。
- **关键缺口**：结构化/模式感知压缩、模型 tokenizer 计数、保留语义的失败/栈/JSON；对 MCP/工具输出统一接入；压缩质量与任务正确性基准；与宿主 compaction/context editing 的协同（如 PreCompact 摘要 + 原文回查）。
- **建议**：先修 JSON/grep/多语言失败识别等确定性 bug；保留 fail-closed 设计；把默认 raw cache 改为 opt-in 或增加加密/更短 TTL；把 compress 能力做成 MCP/host 工具的通用中间层，而不是只包 Bash。

### 4.5 craft-usage（Token/成本/Trace）

- **真实能力**：Claude/Codex/Antigravity transcript 解析；按请求去重；缓存/输入/输出/推理字段区分；缺失字段 `null` 不填 0；价格表可覆写、可选价格历史文件；审计/预算/交付 outcomes；HTML 单文件报告；对隐私有意识（top prompt 只输出占位、不输出正文）。测试覆盖要求高（虽然当前因环境失败）。
- **主要问题**：P1 的时区、thinking 重复计费、价格表过期/前缀误配；日志 schema 变化时静默丢记录；Codex 归属按整个 turn 可能过度归因；dedupe 取最早 usage 而非完整/最终；预算只 advisory 且不覆盖 cache tokens；无 OTel GenAI 映射/OTLP；无真实 provider 账单 API/自动价格更新（有生效日期/来源）；Antigravity 的 unavailable 口径不完整；`--with-git` 依赖本地 git log。
- **关键缺口**：OpenTelemetry GenAI/GenAI agent semconv 导出；真实计费对账（供应商 usage API/账单）/价格生效日期；硬预算（gateway/hook）；按模型/工具/子代理/上下文分层的成本归因；成本-质量联合评测。
- **建议**：先修 critical 时区与计费 bug；价格表加版本/生效日期/来源并自动从供应商配置更新；把 Usage 作为可观测性子系统而不是仅本地估算器。

### 4.6 craft-datasec（数据安全）

- **真实能力**：AES-256-GCM + HMAC 认证占位符映射、会话隔离与 TTL、原子追加、POSIX 权限/符号链接防护；全文/结构/全角折叠/Git SSH 豁免；OCR/图片/字幕/首帧/压缩包固定路径 + 资源上限；`flow`/`protect --` 手工检查边界诚实（不回显原值、`enforced:false`）；`rules.ts` 100% 覆盖测试。
- **默认范围（已确认）**：默认只检查中国大陆手机号和邮箱，这是产品范围而非缺陷；`CRAFT_DATASEC_PROFILE=strict` 与 `CRAFT_DATASEC_RULES` 可按需扩展。轻量本地脱敏不承担企业级 DLP/secret scanning 的职责；Windows 权限/无 KMS 也是已文档化边界。
- **主要问题**：P0-1 仓库自定义规则信任；P0-2 Hook 注册/文档不一致、PreToolUse 返回 `allow`、超限/异常 fail-open 不可见；README 与实现多处矛盾（PostToolUseFailure/stderr/附件阻断）；映射日志无轮转；不覆盖宿主已持久化副本（边界需写明）。
- **可选的后续增强（非默认范围缺陷）**：若未来重定位为企业级 DLP，再接 gitleaks/TruffleHog/Presidio 级检测、git 历史/CI、Windows ACL/KMS、媒体/OCR 扩展与 DSR。
- **建议**：保持默认范围并写入 README/ADR（已补）；删除或实现“README 写有但代码无”的承诺；修自动 allow 与 fail-open 可观测性；自定义规则先要求用户确认信任。

---

## 5. 计划目标 vs 现有证据

对照 `docs/capability-evolution.md` 的目标、`docs/acceptance.md` 的台账、`craft-eval/docs/paired-observations/README.md`、`craft-eval/examples/engineering/README.md`：

| 计划目标 | 现有证据（实际） | 判定 |
|---|---|---|
| 120 个独立评测任务（80 日常 + 40 留出） | `examples/engineering` 有 120 条**纯文本 JSON 问答 probe**（80 daily + 40 reserved），不调用插件、非完整开发任务；已用 4 次独立 Codex 会话得到日常 76/80、预留 37/40（合计 113/120），且预留组已曝光、需另建盲测；`acceptance.md` 承认“尚欠独立夹具和盲测” | 部分/未达 |
| 3 个真实宿主（Claude/Codex/Antigravity） | Claude/Codex 有隔离临时 HOME/探针；Antigravity 仅安装通过、未登录、真实会话未验；Codex 部分只有一次性允许 hook 执行后才拦截，需 `/hooks` 人工信任；Codex 不暴露 skill 事件 → 触发率不可观测 | 未达 |
| 复杂任务独立完成率 ≥90% | 无真实长任务统计；配对实验只有 2 题 ×3 轮；`docs/acceptance.md` 说“独立交付率未证实” | 未证实 |
| 首次独立验收通过率 ≥90% | 仅有 4 题/2 题的合成任务各自通过；无真实留出盲测；`independent_review` 等字段可自报 | 未证实 |
| 重复错误发生率降低 80% | 无长期复发统计；Context 学习闭环虽有测试，真实任务样本为零 | 未证实 |
| 人工确认次数减少 80% | 无基线；`human_interventions` 缺失时保持 null；未采集真实会话 | 未证实 |
| Token 降低 30% / 耗时降低 30% | 最新 paired 2 题 ×3 轮：总 Token −28.6%、总耗时 −15.3%；有题耗时增加；`final-choice` 中候选少 536 Token、耗时多 1935ms，且未识别到成功调用插件；`acceptance.md` 明确不能外推 | 未达/未证实 |
| 九条协作链路 9/9 | `docs/acceptance.md` 末尾：1/7 已有共享观察与压缩计量，2/3/4 需显式调用，5/6 仅恢复草稿/绑定回执，8 仅建议，9 仅部分入口；未通过九条完整自动触发验收 | 未达 |
| 已知敏感测试样本泄露 0 | DataSec 默认范围为手机号/邮箱（已确认）；在该范围内也只覆盖部分事件/tool 输入输出，附件/失败输出/宿主持久副本未全覆盖，真实宿主全路径未验证 | 未证实（范围已收窄） |
| 新增可执行行/分支覆盖率 100% | 有 c8 增量口径记录；但当前 lockfile/依赖导致 7+7+7 个测试文件无法运行，“100%”不是可复现的当前事实；且很多是 fixture，不是真实宿主 | 口径需重审 |

**结论**：`docs/acceptance.md` 的诚实记录和 `craft-eval` 的测量方法是资产；问题在于 README/宣传层仍容易让读者把计划当能力、把合成 fixture 当真实收益。应将上述每项标注为“已实现/已验证/未验证”，并在发布前用 `craft-eval` 生成可复现报告。

---

## 6. 与业界对比

### 6.1 宿主插件体系：Craft 走的是“平行 CLI 包”，不是天然的三端插件

官方资料显示：

- **Claude Code** 插件 manifest 支持 `skills`、`commands`、`agents`、`hooks`、`mcpServers`、`lspServers`、`outputStyles`、`userConfig`，且有标准目录发现（官方 `plugins/manifest-reference` 与 `plugins/components`）。插件是一个包含 skills/agents/hooks/MCP 的整体。
- **OpenAI Codex** 插件包支持 `skills/`、MCP server、可选 lifecycle hooks（且 hooks 在手动安装的 Codex desktop 上支持），`.codex-plugin/plugin.json` 是兼容 manifest，新的 Agent Plugins schema 使用根 `plugin.json` + `mcp.json`。Codex hooks 支持的事件丰富（PreToolUse、PermissionRequest、PostToolUse、PreCompact、PostCompact、UserPromptSubmit、SubagentStop、Stop、Pre/PostModelRequest、Interrupt、SessionStart/End、SubagentStart 等）。
- **Google Antigravity** 插件可打包 skills、MCP servers（stdio/远程）、custom agents & subagents、rules、lifecycle hooks（SessionStart/PreToolUse/PostToolUse/PreInvocation/PostInvocation/Stop），App 还有 sidecars。
- **Agent Skills** 已成为开放标准（`SKILL.md`，agentskills.me/specification），强调 progressive disclosure 和跨 agent 兼容。

**Craft 现状**：生成的 manifest 只有 `name/version/description/author/license/skills` 加少量 hooks；没有 MCP server、LSP server、agents、rules、userConfig；`agents/` 与 `commands/` 被丢弃。因此 Craft 既没有利用宿主原生的 tool 权限/发现/审计，也无法被宿主原生 validator 完整认证。**“三端支持”目前是自定义 CLI 包的可运行性，不是与官方插件体系等价。**

### 6.2 记忆系统：Craft 有生命周期治理，但缺“可用证据”和“安全边界”

- **MemGPT/Letta**（arXiv 2310.08560）提出分层记忆和虚拟上下文管理；**Mem0**（arXiv 2504.19413）强调 production memory 的提取/更新/去重与 token 效率；**Zep/Graphiti**（arXiv 2501.13956）走时序知识图；**LongMemEval**（500 题）与 LoCoMo 是公开记忆基准；厂商公布的数字要按版本/检索深度/读模型对齐，且多为自报。
- **Claude Code** 官方 memory 文档区分项目指令 `CLAUDE.md`、用户级、自动记忆（项目级 `MEMORY.md` 前 200 行 / 25KB）与 subagent memory；这解释了为什么个人/项目隔离是核心。
- **OWASP 2026 LLM01 / ASI06** 把“持久记忆/上下文投毒”列为一等风险：系统提示、检索文档、工具输出、历史和记忆被平铺到同一 token 流，没有信任边界；一次写入可污染后续会话。防御要点包括：分段/来源标记、最小权限、记忆写入/读取分离、用户可见/可删、不要把记忆当指令。
- **Craft 对照**：BM25 + 同义词的零 LLM 检索是合理的本地低开销选择（Anthropic 也公开谈过对代码搜索的纯文本/关键词回归，需以官方文档为准）；问题不在“没有向量”，而在**没有语义/安全评估、没有来源隔离、没有遗忘传播、Windows 全局化、停用词误召回**。应先修边界和评测，再决定是否引入 embedding。

### 6.3 上下文与成本：Craft 的减法方向对，但测算和覆盖还粗

- **Anthropic 上下文工程**（2025-09）与 **Context Rot**（Chroma 2025；18 个模型的输入长度退化研究）说明：上下文是有限注意力预算，长上下文会退化；compaction、结构化笔记、子代理是长任务核心手段。**LLMLingua**（arXiv 2310.05736）展示 token 级压缩可达高倍率，但需要模型和任务评估。
- **OpenTelemetry GenAI 语义约定**（`gen_ai.*`、agent spans、token attributes；仍在 Development，且已迁移到独立 GenAI semconv repo）是成本/trace 的行业共同语言；Langfuse/Phoenix/LangSmith 等在此之上做 trace/评估。
- **Claude Code 成本文档**明确说明客户端 `total_cost_usd` 是估算，不是 authoritative billing；定价、模型、缓存、reasoning、batch 等会变，不能直接对外计费。
- **Craft 对照**：Slim 的“只压缩新输出、不改历史、原文可回查、失败则回退”与上下文工程方向一致；Usage 的 `null` 不当 0、去重、trace 也认真。但 Slim 是字符/行启发式（且会丢 JSON 错误细节），Usage 时区/价格/thinking 有 bug，预算不硬；没有与宿主 compaction/context editing 的整合，也没有和 OTel/Langfuse 的导出。先修 bug + 增加“任务正确性/成本”配对评估，再谈压缩率。

### 6.4 代码智能：Craft 自研程度高，但生态接口缺位

- **LSP** 是跨语言标准；**SCIP**（Sourcegraph）是语言无关的代码索引格式；**tree-sitter** 是增量语法解析；**Serena** 通过 LSP 向 agent 暴露符号级工具；**Aider repo map** 用 tree-sitter + 排序生成 token 预算内的仓库地图；2026 年社区还在比较 CodeGraph/LSP/Aider 的 token 收益（部分为二手评测，需看原论文）。
- **Craft 对照**：craft-codebase 的不可变快照/摘要/partial 标记很强，TS/Python/Java 语义也非纯正则；但 1500 文件/24MiB 上限、缓存 1000 冲突、Go 仅 basic、其他语言无语义、LSP 信任问题、无 SCIP/LSIF 导入导出，导致它无法服务大仓/多语言团队。Anthropic 曾公开表示代码搜索回归纯文本 + 关键词（二手报道，需谨慎），但这不意味着不需要精确符号图；Craft 应保留 BM25/关键词作为零 LLM 快路径，叠加 LSP/SCIP/tree-sitter 做精确层，而不是完全自研替代。

### 6.5 评测与多代理：craft-eval 方法领先，Craft Capability 的实测欠账

- **SWE-bench Verified** 是 500 题人工验证子集；**Terminal-Bench / AgentBench / τ-bench / BFCL** 覆盖不同 agent 能力；**Anthropic 多代理研究系统**报告多代理比单代理在内部研究任务高约 90% 但消耗约 15× token（二手转述；官方博文可查），说明多代理不是免费午餐。
- **OpenHands** 把工具执行放进 Docker sandbox、使用可重放事件流；**Cline/Roo/Cursor/Windsurf/Copilot** 的竞争焦点是 IDE 集成、MCP、规则/记忆、BYOK 与体验（部分资料来自对比/社区文章）。
- **Craft 对照**：`craft-eval` 的 paired/trials/flaky/judge calibration/mutation/统计能力在插件生态中很突出；但实际评测集只有文本 probe、2 题 3 轮配对，未形成 120 个独立开发任务的盲测；多代理只有状态机，没有 OpenHands 级 sandbox/runtime。**建议把 craft-eval 当作产品核心能力，而不是附件；让每个发布候选都必须通过预注册的留出评测。**

### 6.6 安全与供应链

- **OWASP LLM Top 10 2025**：LLM01 Prompt Injection、LLM02 Sensitive Information Disclosure、LLM06 Excessive Agency 等；2026 又细化 agentic 风险（ASI06 Memory & Context Poisoning）。**TruffleHog/gitleaks 的对比研究**（arXiv 2307.00714）表明：单纯正则+熵仍有误报/漏报，验证（provider-backed）和上下文很关键；gitleaks recall 高但 precision 约 46%，TruffleHog 可验证真实凭据。
- **Craft 对照**：DataSec 的 vault/媒体沙箱是真实工程；默认只做中国大陆手机号/邮箱脱敏是已确认的轻量范围，不宜直接与企业 DLP/secret scanning 对比定级。站在这一定位内，仍需修的是仓库自定义规则信任、Hook 事件/文档不一致、`PreToolUse` 自动 `allow` 和失败不可见；若未来转向企业 DLP，再评估接入 gitleaks/TruffleHog/Presidio 级检测、git 历史/CI 与 provider 验证。

### 6.7 工作流框架 / 其他 agent

- **Spec Kit / BMAD / Superpowers / OpenSpec** 都把 spec/plan/tasks 持久化、用门禁/角色提高完成率；Superpowers 强调 TDD 与 fresh subagent；BMAD 模拟完整团队；Spec Kit 强调可执行 spec 与收敛循环（社区比较多为 2026 文章，快速迭代需核对）。
- **Craft Super Code** 的差异化应该是“可验证的钩子 + 交付证据 + 本地隐私”，而不是再造一套 14 阶段 prompt；它当前在 prompt 层与这些框架高度重叠（且 double-source），在确定性执行/guard 层才有优势。应把阶段文档精简为少量权威源，专注 guard/verification/eval/交付证据，并补齐真实调度。

---

## 7. 还差什么（按优先级）

### P0（先让产品可信）

1. **仓库配置信任模型**：禁止/限制从目标仓库读取可执行 LSP 路径；自定义 DataSec 规则首次确认+大小/正则预算；`.super-code/policy.json` 纳入保护与签名，守卫默认路径取并集；安全 Hook 失败不静默。
2. **DataSec Hook 对齐**：保持默认仅手机号/邮箱的产品范围（已写入 README/ADR）；补齐 `UserPromptSubmit`/失败输出/附件/Antigravity PostToolUse 的真实接线，或明确删除文档承诺；取消 PreToolUse 的自动 `allow`；所有“无法检查”显式化。
3. **记忆安全与隔离**：修 Windows 解码/ephemeral 过滤；注入采用 untrusted-data envelope；`forget` 覆盖 host sync 与副本；每文件 mtime 变更检测、删除清理；补去重/反馈/停用词。
4. **构建/测试可复现**：单一版本源、锁文件更新、Windows esbuild 修复、CI 双平台矩阵、测试与实现/行为一致（marketplace matrix 更新）。
5. **发布/文档单一真相**：决定 14-skill 还是 6-skill 是产品；删除另一套或明确命名关系；补齐/删除 agents/commands；所有 README/版本/release.json/dist 自动生成校验；给每个目标标 `verified/unverified`。
6. **真实评测闭环**：把 120 条文本 probe 升级/补充为 120 个隔离开发任务 + 独立留出盲测；三宿主至少真实验证（Antigravity 登录后运行）；报告置信区间/配对/失败样本；用 craft-eval 产出可复现报告。

### P1（补齐核心能力）

7. **宿主原生接入**：为 Claude/Codex/Antigravity 生成 `agents`（带工具白名单）、`mcpServers`/`mcp.json`、`lspServers`、`rules`；CLI 作为回退；用宿主 validator 验证。
8. **真实多代理调度**：实现/委托 host 的 subagent 启动、隔离 worktree、文件所有权、lease 验证（git 校验 changed files）、merge queue、冲突与失败恢复；不支持的宿主明确标记 serial fallback。
9. **记忆 v2**：可选本地 embedding + 混合检索；来源/修订/冲突/时间有效性；团队/多机可选；加密与保留策略；LongMemEval/LoCoMo 风格评测；CLI/UI 审核。
10. **Codebase 规模化与标准化**：SCIP/LSIF 导入导出、tree-sitter/LSP 可插拔、Go/Rust/C#/C++/Kotlin/Scala 至少 LSP 级、远程/大仓索引、缓存/回执清理、真实大仓基准；保留 partial 语义。
11. **Slim/Usage 升级**：tokenizer 计数、结构化/语义压缩、覆盖 MCP/工具输出、JSON 错误保真；OTel GenAI/OTLP 导出、真实账单/价格生效日期、硬预算/告警；修复时区/thinking/价格 bug。
12. **Runtime 真实化**：接真实 OTel collector/K8s/云日志、环境对比、自动复现（sandbox）、证据自动回流 Codebase/Context。
13. **DataSec 可选增强（仅在企业定位时）**：gitleaks/TruffleHog/Presidio 级检测、git 历史/CI、媒体/OCR 扩展、Windows ACL/KMS/OS keychain、策略审计/轮转、DSR/遗忘传播；默认轻量范围已确认，不作为 P0/P1 前提。
14. **插件供应链**：签名/可复现构建/SLSA、依赖锁定、权限清单、沙箱化适配器、发布来源审计。

### P2（差异化与规模化）

15. **团队/企业**：RBAC/SSO/审计日志、共享知识/策略分发、私有市场、成本/合规看板；若仍坚持个人本地，则明确非目标，不把“团队内存”当隐含承诺。
16. **生态/互操作**：Agent Skills/MCP/A2A、插件 SDK、公开评测基准、社区贡献流程。
17. **跨平台与国际化**：Windows/macOS/Linux 全量 CI，英文文档/技能描述与中文本地化。

---

## 8. 路线图（可证伪验收）

### 阶段 0（先把“可信”做实）

- **范围**：策略保护、仓库配置信任、DataSec Hook 接线/授权语义（保持默认手机号/邮箱范围）、Context Windows/ephemeral/forget、锁文件/版本/Windows build、文档单一真相。
- **验收**：
  - 安全回归：恶意 repo 的 `.craft/config.yaml`/`.craft/datasec-rules*.md`/`.super-code/policy.json`/`scripts/quality-gates.mjs` 不可绕过/执行（有自动化攻击 fixture，全部拒绝或需显式确认）；PreToolUse 改写/脱敏不产生 `permissionDecision:"allow"`。
  - 平台回归：Windows + POSIX 上 `pnpm install --frozen-lockfile && pnpm build && pnpm test` 全绿；市场/能力测试无 drift。
  - 文档回归：README 中每个“支持/默认/自动”均有测试或明确标 `unverified`；source/marketplace skill 集一致。

### 阶段 1（把“能用”补齐）

- **范围**：MCP/agents/LSP 原生清单；真实 subagent/orchestrator；Context 边界与评测；Codebase SCIP/tree-sitter/大仓；Usage/Slim 修复与 OTel；DataSec 检测扩展。
- **验收**：
  - 在 Claude Code、Codex、Antigravity 各完成至少 1 个真实端到端开发任务（不是 mock），通过独立 reviewer/QA 验收，记录 token/耗时/失败。
  - 120 个隔离开发任务中的 80 日常 + 40 留出盲测完成；报告置信区间与失败分类；达到或明确达不到 ≥90% / −30% 目标。
  - 一个 10k 文件级多语言仓库：索引时间、P95 查询、内存/磁盘、部分覆盖；与 SCIP/LSP 基线对比。
  - 100 个配对任务上 Usage 估算 vs 供应商实际账单误差有界；时区/缓存/thinking 对账通过。

### 阶段 2（差异化）

- **范围**：团队/企业、签名/供应链、公开基准、生态兼容。
- **验收**：第三方可复现构建/签名验证；跨机器同步与遗忘；真实团队 2 周试点（人工介入、返工、复发、成本四项均与基线对比）；同样任务下质量不降且有统计显著改善。

---

## 9. 保留 / 复用 / 砍掉

**保留并加强**：`craft-eval`、确定性 guards/verification、不可变代码快照与摘要、Context 反作弊学习生命周期、DataSec vault/媒体沙箱、本地优先/零污染（修复违背处）、诚实验收台账。

**复用而不是重造**：LSP/SCIP/tree-sitter、gitleaks/TruffleHog/Presidio 级检测、OpenTelemetry GenAI、Agent Skills/MCP 标准、宿主原生 agent/rules 机制。

**砍掉/合并**：14-skill 与 6-skill 双份源；重复的 README/references 文档；从仓库配置自动执行 LSP；不可验证的“九链路/全自动”宣称；把“orchestrate 状态机”叫“多代理编排”。

---

## 10. 局限与未验证事项

- 未在真实日常宿主中安装/切换插件；未跑真实用户数据；未验证长期任务、真实团队、真实线上环境。
- 由于当前锁文件/依赖漂移，部分测试失败是环境性的；本报告同时保留了“线索”和“根因需要干净环境复现”的边界。
- 外部研究受 anysearch 额度、Agent Reach 不可用限制；官方文档已尽量取一手来源，论坛/对比文章已标为二手/体验证据。
- Codebase 与 DataSec 的审计包含在本机 Windows 的复现实验；部分 Linux/macOS 行为可能在原设计环境不同，不能把 Windows 失败简单视为全平台失败，但产品若宣称跨平台，这些就是必须解决的缺陷。

---

## 11. 参考来源

### 本地代码/文档（相对仓库根）

- `README.md`、`GLOSSARY.md`、`docs/capability-boundaries.md`、`docs/capability-evolution.md`、`docs/storage-and-memory-spec.md`、`docs/adr/0001-*`~`0003-*`、`docs/acceptance.md`
- `craft-super-code/README.md`、`skills/*/SKILL.md`、`references/*.md`、`hooks/*.mjs`、`hooks/hooks.json`、`scripts/loop.mjs`、`scripts/orchestrate.mjs`、`scripts/autopilot.mjs`、`scripts/rework.mjs`、`scripts/handoff.mjs`、`scripts/quality-gates.mjs`、`scripts/craft-coverage.mjs`
- `craft-context/README.md`、`hook.ts`、`host-memory-sync.ts`、`context-cli-store.ts`、`portable-experience.ts`、`tests/*`
- `craft-codebase/README.md`、`cli.ts`、`lsp-broker.ts`、`lsp-config.ts`、`repository-files.ts`、`repository-onboarding.ts`、`codebase-index.ts`、`project-graph-store.ts`、`structural-index.ts`、`structural-parser.ts`
- `craft-slim/README.md`、`slim.mjs`、`hook.mjs`、`test-craft-slim.mjs`
- `craft-usage/README.md`、`cli.ts`、`pricing.ts`、`aggregate.ts`、`transcripts.ts`、`session-audit.ts`、`task.ts`、`tests/*`
- `craft-datasec/README.md`、`rules.ts`、`hook.ts`、`vault.ts`、`custom-rules.ts`、`ocr.ts`、`structured.ts`、`tests/*`
- `scripts/build-cli-plugins.mjs`、`scripts/test-v043-architecture.mjs`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、各 `package.json`、`plugin.json`
- `../craft-marketplace/release.json`、`plugins/*`、`scripts/sync-from-capability.mjs`、`scripts/token-budget-check.mjs`、`tests/*`
- `../craft-eval/README.md`、`docs/baseline-status.md`、`docs/paired-observations/README.md`、`examples/engineering/README.md`、`scripts/ci/plugin-matrix.mjs`

### 外部来源（访问日期：2026-12-26）

- [S1] Claude Code — Plugin manifest reference: https://code.claude.com/docs/en/plugins/manifest-reference
- [S2] Claude Code — Hooks reference: https://code.claude.com/docs/en/hooks
- [S3] Claude Code — Memory: https://code.claude.com/docs/en/memory
- [S4] OpenAI — Package your plugin: https://developers.openai.com/plugins/build/plugins
- [S5] OpenAI — Codex hooks: https://developers.openai.com/codex/hooks
- [S6] Google Antigravity — Plugins: https://antigravity.google/docs/plugins/
- [S7] Google Antigravity — Hooks: https://antigravity.google/docs/hooks/
- [S8] Anthropic — Effective context engineering for AI agents: https://www.anthropic.com/research/effective-context-engineering-for-ai-agents
- [S9] Chroma — Context Rot: https://www.trychroma.com/research/context-rot
- [S10] Microsoft — LLMLingua (arXiv:2310.05736): https://arxiv.org/abs/2310.05736
- [S11] Packer et al. — MemGPT (arXiv:2310.08560): https://arxiv.org/abs/2310.08560
- [S12] Chhikara et al. — Mem0 (arXiv:2504.19413): https://arxiv.org/abs/2504.19413
- [S13] LongMemEval: https://github.com/xiaowu0162/longmemeval
- [S14] SWE-bench Verified: https://www.swebench.com/verified.html
- [S15] OWASP — LLM01:2026 Prompt Injection: https://genai.owasp.org/llm2026/llm012026-prompt-injection
- [S16] OWASP — ASI06: Memory & Context Poisoning: https://genai.owasp.org/agentic-applications-2026/asi06-memory-context-poisoning
- [S17] OWASP Top 10 for LLM Applications: https://genai.owasp.org/llm-top-10/
- [S18] OpenTelemetry — GenAI semantic conventions: https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/
- [S19] SCIP Code Intelligence Protocol: https://github.com/scip-code/scip
- [S20] Agent Skills specification: https://agentskills.me/specification
- [S21] Anthropic — How we built our multi-agent research system: https://www.anthropic.com/research/multi-agent-research-system
- [S22] Secret detection tools comparative study (arXiv:2307.00714): https://arxiv.org/html/2307.00714
- [S23] GitHub Spec Kit: https://github.com/github/spec-kit；BMAD-METHOD: https://github.com/bmad-code-org/BMAD-METHOD；Superpowers: https://github.com/obra/superpowers；OpenSpec: https://github.com/Fission-AI/OpenSpec
- [S24] Reddit r/ClaudeAI — context compression MCP hook discussion: https://reddit.com/r/ClaudeAI/comments/1vkma3v/
- [S25] Hacker News — Claude Code memory/compaction discussion: https://news.ycombinator.com/item?id=47316563
- [S26] Claude Code cost tracking (客户端估算非账单): https://code.claude.com/docs/en/agent-sdk/cost-tracking
- [S27] TruffleHog custom detectors (regex/entropy/verify): https://trufflesecurity.com/docs/custom-detectors
- [S28] Microsoft Presidio: https://microsoft.github.io/presidio/

> 注：社区帖（S24/S25）和部分 2026 对比文章只作体验/趋势证据，不作为统计结论；厂商自报 benchmark（Mem0/Zep 等）需按版本和检索深度复核。
