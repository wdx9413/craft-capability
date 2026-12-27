# Craft Codebase CLI

`craft-cb` 常用命令：`outline <file>`、`symbol <name>`、`read <file:start-end>`、`impact <symbol> [--lsp]`、`diff-impact [--base REF] [--staged]`、`deps <file>`、`hotspots`。符号索引默认保存在 `~/.craft_data/projects/<slug>/worktrees/<wtHash>/code-index.sqlite`，按工作树隔离且不污染代码仓库。只配置可信的语言服务器。

# @craft/capability-codebase

Standalone codebase kernel package. Depends on `craft-common-store-local`, `craft-common-base`, and `craft-common-log`; it does not depend on `craft`. Import the capability descriptor and register it with a `CraftStore` and optional `CraftTelemetry` via `CORE_KERNELS`. The market CLI is the host-facing surface.

`./repository-onboarding` exports `ensureRepository` and its host-neutral Workspace/checkpoint ports. Source discovery runs before the publication transaction; unchanged include paths are not rewritten. The bounded selection set (maximum 1500 files, 1 MiB per file, 24 MiB total bytes) recognizes common source/config extensions across 30+ language families and is selected in deterministic language-family rounds, then sorted by path; `repositoryFiles().omitted_files` and `ensureRepository().omitted_file_details` contain up to 100 `{ path, reason }` entries **in total**, and `omitted_files_truncated` flags a longer list. Existing kernel clients continue to receive a numeric `ensureRepository().omitted_files`, also exposed as `omitted_file_count` and `summary.omitted_files`. Grouped counters and samples remain available as `omitted_by_language`, `omitted_by_reason`, `omitted_paths` and `omitted_paths_truncated`. Round-robin selection never exceeds `maxFiles`; a partial result for the final group may stop early due to the byte budget. Extension recognition means a file can enter the bounded checkpoint; it does not imply a built-in semantic analyzer or symbol/call graph for that language. The repository index policy is versioned so a selection-policy change rebuilds older snapshots. A task query prioritizes bounded file selection. `./context-search` provides ranked path/symbol candidates and explicit Chinese intent aliases. These are lexical hints, not a completeness guarantee.

New repository checkpoints, graph shards, analysis caches and retrieval evaluation reports live under `~/.craft_data/projects/<readable-name--path-sha256>/codebase/`. The project directory contains `project.json` with the canonical real path and full path hash. The graph manifest remains in the configured Craft data store so bounded query APIs can resolve it. Old repository-local `.craft_data/codebase/` and global runtime checkpoint paths remain read-only migration sources. Historical checkpoints are not migrated by rebuilding the current index: use the paged Codebase storage preflight, verified file-copy migration and explicit project-root rebinding for missing roots before retiring old storage. Repository source discovery still excludes `.craft_data`; it no longer needs to modify `.git/info/exclude` for new project storage.

Semantic repository onboarding automatically analyzes TS/JS, Python, and Java files from the immutable checkpoint. TypeScript, Python, and Java symbols retain portable declaration categories in the digest-pinned graph; analyzer schema versions change when these facts change so old file-unit caches are rebuilt. Python uses stdlib AST by default and may use Jedi when installed; Craft never installs an analyzer or executes repository code. Java uses the JDK Compiler Tree API with annotation processing disabled; it reads no project build files or external source. Resolved JDK/library symbols are excluded from the repository graph, while unresolved compiler bindings and compile errors keep the affected graph unsafe for reuse. Java caches per-file graph units without source text, invalidates changed files plus reverse call/import/inheritance dependents and same-package files, and reuses unchanged units only when bindings are complete. Javac still parses and attributes the bounded snapshot to resolve symbols, so incremental mode reduces graph extraction and persistence work rather than compiler startup or whole-snapshot attribution. External LSP is off by default, including during semantic onboarding. Only `ensureRepository(service, { project_root, index_depth: "semantic", lsp: true })` selects adapters registered in the user-managed `<CRAFT_DATA_DIR>/config/codebase-lsp.json`; each selected adapter replaces that language's built-in analyzer for this index. Repository files cannot register or alter executable adapters. Each configured server receives a bounded temporary mirror of the selected snapshot documents, never the live repository path, and runs without a shell under the user's OS account. This is explicit executable trust, not a process sandbox. Without a matching trusted adapter, the basic index remains available and semantic diagnostics say which language lacks an adapter. The same stdio LSP client is also available for explicit analysis or normalized `craft-static-analysis-v1` imports; LSP numeric `SymbolKind` values are normalized to the same declaration category. It imports DocumentSymbol definitions and can request references, definitions, call hierarchy, implementations, type definitions, and Type Hierarchy when configured and advertised by the server. Definition requests enumerate references first and resolve at most 20 locations per symbol and 500 per request; resulting edges keep the exact reference-token span and are globally deduplicated. Type hierarchy requests are sent only for type-like LSP symbol kinds; their results are mapped to snapshot symbols and stored as static `extends` candidates. Unsupported, failed, unmappable, or over-budget relations remain explicit in diagnostics. Adapter configuration digests participate in index identity, so changes trigger re-analysis. All imported language facts pass the same `analysis_import` validation and graph budgets. Indexes store immutable, digest-checked node/edge shards plus hashed node and adjacency routes; symbol search scans node shards, while per-file symbol outlines route by checkpoint path and known-node relation, context-slice, and impact queries load only routed node/edge shards. The `craft_codebase_symbols_overview` tool returns a bounded declaration outline without source bodies; older sharded indexes retain a verified full-node fallback. Route records have per-record and aggregate byte limits. Legacy inline indexes remain readable.

Example trusted adapter registration (the executable path must exist and be executable):

```json
{
  "schema_version": 1,
  "adapters": [
    {
      "language": "cpp",
      "command": "/usr/bin/clangd",
      "args": [],
      "analyzer_version": "local",
      "relations": ["references", "calls", "implementations", "type_definitions", "type_hierarchy"],
      "max_documents": 100,
      "relation_symbol_limit": 100,
      "request_timeout_ms": 30000
    }
  ]
}
```

`request_timeout_ms` bounds each LSP request from 1 to 120,000 ms and defaults to 10,000 ms. Use a larger value for trusted servers that need time to initialize a workspace; it does not raise file, response, or graph budgets.

## LSP trust and executable safety

`craft-cb impact NAME --lsp` prefers an explicitly registered user adapter. Otherwise, the repository's `.craft/config.yaml` `codebase.lsp` entry must be trusted for this repository and LSP config digest (ADR-0005). The CLI never discovers or launches a server from PATH by default. Without trust, `--json` includes the static result plus:

```json
{ "lsp_status": { "mode": "fallback", "reason": "untrusted_repository_lsp_config", "repository_lsp_config_trusted": false }, "lsp": { "status": "untrusted_config", "note": "[syntactic] LSP fallback ..." } }
```

Review the command and arguments before manually approving the digest reported in `lsp.note`. Changing the LSP configuration invalidates the old approval. Argument parsing never writes trust.

```sh
node <plugin>/bin/craft-trust.mjs trust --kind lsp --digest sha256:<reviewed_digest> --root <repo>
```

Only user-level adapters in `<CRAFT_DATA_DIR>/config/codebase-lsp.json` are executed without prior approval (user-managed config). Every LSP subprocess runs with `shell: false` and a **minimal environment**: only `PATH`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`, `TMPDIR`, `SystemRoot`, `WINDIR`, `COMSPEC`, `PATHEXT`, `LANG`, `LC_ALL` are inherited, plus `JAVA_HOME` for jdtls and `GOPATH`/`GOMODCACHE`/`GOCACHE`/`GOPLSCACHE` for gopls when present. `API_KEY`, `TOKEN`, `SECRET`, `AWS_*`, `GITHUB_*` and similar credential variables are never passed. `minimalLspEnv()` exports this allowlist for reuse and testing; the resolved executable's SHA-256 digest (`binary_digest`) participates in the adapter config digest so replacing a binary invalidates cached semantic facts. The CLI does not call `detectInstalledLspServer`. Selecting `--lsp` alone is not executable approval. A missing packaged Python or Java analyzer does not trigger lookup in the target repository.

`relation_symbol_limit` bounds relation queries to 1–1,000 symbols and defaults to 100. The client spreads this budget across checkpoint files; when `calls` is enabled, callable declarations are considered first. A larger value can improve caller coverage on large repositories but increases LSP work, and all unqueried symbols remain reported as partial.

`craft_codebase_control_flow_query` builds a bounded, source-free, statement-level control-flow graph for an indexed TypeScript, JavaScript, Python or Java function using its digest-verified checkpoint source. It represents branches, loop conditions/back edges, returns and exceptional exits; unsupported syntax, Java `try`/`switch`/`synchronized`, Python `try`/`with`/`match`/`break`/`continue`, short-circuit expressions and syntax errors are reported as partial. It does not compute variable definitions/uses, interprocedural data flow, path feasibility, or runtime behavior. It creates no persistent source-derived graph records; its content-free receipt pins the index and source digest.

`craft_codebase_data_flow_query` accepts an indexed TypeScript, JavaScript or Python function and a variable name, then returns bounded definition/use spans and `may_reach` edges over that function's statement CFG. Definitions and uses report reachability from the function entry, so dead code after a terminal statement cannot create a flow edge. The TypeScript analyzer uses compiler symbol identity to distinguish shadowed variables; Python has one function-local binding per name and reports nested-scope, destructuring, unsupported syntax and budget gaps as `partial`. Results contain no source text and are recomputed from the digest-verified checkpoint. Neither analyzer claims interprocedural flow, taint, path feasibility or runtime behavior.

`craft_codebase_symbol_explore` is the task-oriented Agent entry point: start with a task goal, bug symptom, or code concept; a symbol name is optional. It returns the top eight bounded ranked candidates by default (maximum 10), each with static graph evidence and `relation_analysis` coverage (`analyzed`, `not_analyzed`, `partial`, or `unknown`). An empty relation list only establishes “no indexed relation” when coverage is `analyzed`; for `not_analyzed`, rebuild with semantic depth and repeat, while `partial`/`unknown` must remain inconclusive. The tool reports `exact_unique`, `exact_ambiguous`, `candidate`, `ambiguous`, or `not_found`; it never silently selects one same-named symbol and never returns source bodies. Then use `craft_codebase_symbol_read` to inspect checkpoint-bound source evidence, followed by `relations_find` or `callers_find` to continue through the graph. When caller coverage is partial or empty, use `craft_codebase_callers_query` for a bounded live call-hierarchy query of that exact symbol against the same immutable checkpoint. The query never updates the index; its result includes source digests, checkpoint and adapter provenance, and explicit partial coverage. `definition_find` is a low-level Host adapter for an already-known path and offset, not a required Agent entry point.

For an AI-first small schema, `craft_context_tools_discover` with `intent="code"` returns the eight core Codebase navigation tools (symbol search/exploration/read/outline, callers, relations, impact and context slice). Use `intent="code-analysis"` when the task needs definition lookup, TypeScript/JavaScript/Python control flow, TypeScript/JavaScript data flow, or trusted-LSP diagnostics. Discovery only recommends schemas; it does not change Host registration. Both profiles expose read-only Codebase tools and preserve checkpoint-bound evidence.

`craft_codebase_diagnostics_find` requires an explicitly registered language server in the user-managed config. It mirrors only bounded, digest-verified files from the current checkpoint into a temporary directory, supports LSP pull diagnostics and `publishDiagnostics`, and returns findings for the requested file. The response distinguishes an empty published diagnostic set from a missing report and reports document/item omissions as partial. Diagnostic messages are included only in the live query response; receipts persist their digest and status, never the messages or source body. The configured executable remains trusted local code and is not sandboxed by Craft.

TS/JS, Python AST, and Java graph units are cached per file without source text. Repeated calls reuse a current index before invoking analyzers; modifications to existing modules recompute changed files and their known dependency closure, then reuse unaffected facts. TypeScript file-set changes, ambient/global scope, `.d.ts`, and uncertain cases fall back to a full bind. Python file-set changes, dynamic/wildcard imports, mixed analyzer versions, corrupt cache, and budget-limited output fall back to a full AST graph; Jedi output without file units also remains on the safe full path. Python and Java still parse/attribute the bounded checkpoint to resolve names; they emit/recompute graph edges only for affected units. Java file-set changes, unresolved bindings, compiler errors, mixed analyzer versions, corrupt cache, and budget-limited output trigger a full graph rebuild. Cache rows and the new index publish after snapshot validation.

`CodebaseIndexKernel.contextProjection` owns index eligibility, bounded lexical/dependency candidates, required-node completion and normalized snapshot-pinned references. `assertContextProjectionCurrent` rechecks index/workspace/activation revisions and selected file digests after Context awaits. Context consumes candidates through these SDK methods and keeps shared budget/receipt selection; it no longer reads `codebase_index` or assembles node references. Codebase remains a task projection, not an accumulated Memory/Knowledge/Experience member.

## SCIP JSON import (`craft-cb scip-import`)

Import requires an **active workspace with a current checkpoint** in the selected Craft store. Use the host’s repository onboarding first; `craft-cb onboard` is a read-only profile, not a checkpoint writer. Use the async CLI entry (`runCraftCbAsync`) for stored indexes. Convert binary protobuf to SCIP JSON before importing. `--repo` is an alias for `--root`.

```sh
craft-cb scip-import index.scip.json --root DIR --json
# Alternatively, pipe the same JSON to: craft-cb scip-import - --root DIR --json
craft-cb symbol Foo --index INDEX_ID --root DIR --json
craft-cb prune --root DIR --json
```

Use the returned `index.id` as `INDEX_ID` to read matching symbols and their relations. Without `--index`, `symbol` continues to use the local structural index. The input is untrusted: only checkpoint paths are accepted, symlinks are skipped, and the source must match its checkpoint digest. Imports are limited to 32 MiB of JSON, 5,000 documents, 100,000 symbols and 100,000 edges, plus the source byte budgets above. Both camelCase and snake_case keys are accepted. The importer maps file and symbol nodes, `signatureDocumentation.text` to `signature_digest` (no signature body), definition and reference spans, imports, and relationship edges. `local` symbols are document-scoped. Graphs carry the JSON `source_digest`, `coverage: "partial"`, and omission counts. Positions are interpreted as UTF-16 offsets.

Each workspace retains the 500 newest distinct query receipts in the catalog. `prune` applies the same limit to older catalogs; it does not remove indexes or other workspaces’ receipts. Failed graph publication rolls back only newly staged project shards, not files reused by another manifest. Analyzer truncation is reported as `partial: true`, `reason: "budget_exceeded"` with counts in diagnostics when available. A usable degraded index still has `status: "ready"`; an exhausted hard limit returns `status: "partial"` without claiming an index was built. Malformed input remains an error.

## CLI 行为线索

在 Git 项目根目录运行以下命令。结果沿用仓库文件筛选和总量上限，默认最多 50 项，`--max` 接受 1 到 500。

```sh
craft-cb dataflow req.amount
craft-cb state status
craft-cb config-impact ENABLED
craft-cb flow charge
craft-cb contracts item.schema.json ../consumer --base HEAD
```

前三条命令输出候选事件、测试路径、未支持的扩展名及截断状态。`flow` 在调用链外提供 `behavior`。这些线索按行读取当前文件，覆盖 Java、TS/JS、Python、Go 及常见配置文件。超过 4096 个字符的行会跳过并报告截断。局部赋值来源和最近条件行仅供定位，字符串、注释、跨作用域同名字段或动态调用均可能影响准确性。请结合语义索引与真实测试确认影响。

`contracts` 的消费者候选增加 `bindings`。扁平 JSON Schema 可与 TypeScript 单行属性、Go JSON 标签、Java 独立行 JsonProperty 和 Python Field 别名比较。可选标记来自声明，Go 的 omitempty 只说明编码行为。类型相同仍需验证对象归属、缺省值和业务兼容性。

### 用调用、参数和版本证据检查影响

- 在 `dataflow` 的 `graph.hops` 检查实参位置、同语言唯一同名定义的形参和下游存储、发消息位置。例如 `fee = req.amount` 经 `persist(fee)` 到另一文件中的 `db.save(price)`。支持连续传参和简单局部别名。每条边的 `parent` 指向上游边的数组下标，入口为 null，`position` 从 0 开始。
- `flow Payment` 的 `behavior.graph.links` 标注显式继承、实现、注入和模型关系，也给出反射线索。用 `flow charge` 查看 `symbols` 的声明范围、路由注解和同名实现的重复位置。相同指纹仅说明空白归一后的声明体相同。
- `state status` 的 `transitions` 将条件比较与赋值对应为本次查询内的状态编号，未识别起点时省略 `from`。分支可达性应结合控制流图与测试确认。
- `history src/orders.ts --json` 保留提交列表，在 `evolution` 展示最新 11 个文件修订之间的新增、删除及修改符号。遇到无法读取或超预算的文件修订会计入 `skipped`，跳过涉及该修订的比较。

行为索引随本地 CLI 查询按内容摘要刷新，删除失效路径，复用未变更文件的符号和关系。新增的 SQLite 表仅保留位置、标识符、标志和摘要，既有结构索引仍会缓存签名和引用片段。查询仍需枚举并读取范围内的文件以核对摘要。单个结构分析文件限 256 Ki 个字符，单文件声明和关系各限约 256 条，整个查询约 16000 个声明。检查 `graph.truncated` 和顶层 `omitted` 判断覆盖范围。设置 `CRAFT_CB_GRAPH=off` 可关闭新增结构索引分析与符号历史。移除此设置可恢复使用。

### 多跳数据流的边界

例如 `craft-cb dataflow req.value --max 50` 会从调用位置按广度优先追踪参数。`first(req.value)` 到 `second(ctx, local)` 再到 `third(cost)` 的三条边可以分别回查每个文件的声明行和调用行。调用目标按同语言符号名匹配，局部别名只跟踪按行直接赋值，重新赋值会停止原别名传播。结果是静态候选，无法判断运行时选中了哪个实现。

`graph.boundaries` 记录停止位置、参数下标、原因及候选声明。遇到多态或重载时列出同名声明并停止该路径，最多列 8 项。缺少声明、跨语言、无法映射参数、已识别的动态派发、路径内重复访问同一声明和参数，会分别标记为 `missing`、`language`、`parameter`、`dynamic`、`cycle`。仍可通过 `graph.unresolved` 读取未解析名称。

每条路径最多 8 跳，超出后报告 `depth`。总调用位置与参数组合受 `--max` 限制，每次展开读取声明行及随后最多 512 行，最多返回 10 个存储或消息候选。预算用尽时检查 `graph.truncated`。复杂嵌套表达式、闭包、重载签名和注入绑定仍需结合语义分析或运行观察复核。

### 跨仓连字符字段

`craft-cb contracts item.schema.json ../consumer` 会查找类似 `item-id` 的扁平 JSON 字段，包括 Go 的 JSON 标签（可带 `omitempty`）、Java 独立行的 `@JsonProperty`、Python 的 `Field(alias=...)` 和 TypeScript 带引号的属性。候选文件中的字符串可能只是示例，需核对 `bindings` 中的成员和类型。嵌套映射、自定义序列化器及运行时读写仍需单独确认。

### 跨仓命名对象的字段来源

使用 `craft-cb contracts openapi.json ../consumer --base HEAD` 比较命名对象的嵌套字段。例如 `Order.billing.status` 变化时，若消费仓有 `interface Order { billing: Bill; shipping: Address }`，会沿 `Bill` 查找 `status`，排除 `Address.status`。在 `consumers[].candidates[].bindings[]` 查看完整 `field`、基础类型风险和逐跳 `sources`。每一跳给出消费仓相对路径、行号及文件内容摘要。核实后可在消费仓中用 Context 的 `upsert --path` 分别绑定来源文件，再用 `--derives-from` 组合结论。Codebase 本身不写入知识。

命名链路目前只识别 TypeScript 唯一声明的简单顶层 interface 和对象 type。重复声明或找不到成员时看 `unresolvedNamedFields`。它不解析模块导入、泛型、数组、继承、复杂序列化或运行时调用。匿名根对象与数组仍保留原有文本候选。结果均为静态线索，检查 `omitted` 和 `truncated` 后再判断影响范围。

## 从运行跨度回查跨语言调用

使用 `craft-cb runtime-path trace.json --root /path/to/web /path/to/backend`。第一仓库目录作为相对报告路径的基准，额外仓库用显式路径指定，共限 8 个。输入为 Super Code 的 `runtime trace --json` 报告，普通文件最大 1 MiB。命令不依赖 Super Code 安装。

每个跨度需要环境、服务和版本指纹，以及仓库相对路径指纹和行号。用各仓库 HEAD 的完整提交号匹配 service.version，从提交树读取对应 Git blob。脏工作区的同名文件不参与解析。对 Java、TypeScript、JavaScript、Python、Go 输出覆盖该行的候选声明，不输出源代码。仅在同一环境、同一 trace 且父子两端都定位成功时显示边。crossService 表示服务不同，不能据此推断字段传递或失败原因。

最多检查时间线前 50 个跨度，缺失环境、版本不匹配、找不到声明、父级缺失或原始报告不完整时返回 partial。重复或循环跨度、无效报告、Git 读取失败时命令失败。单仓提交树输出上限 4 MiB，单个源码文件 128 KiB，超过 4096 字符的源码行不参与定位。指纹相同仅说明提交与申报标识一致，需另行核实真实部署。
