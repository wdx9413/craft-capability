# 项目认知与变更影响

查看单仓 impact.business.intelligence 或多仓 business.intelligence。仅扫描任务已批准路径中受支持的文件，不搜索父目录，不加载项目配置代码，不执行构建命令。SC_TEST_IMPACT=off 关闭整个影响分析。一次 proposeTests 内结构扫描与业务扫描共享成功读取的源码快照，每阶段独立核对 2 MiB 总额和 256 KiB 单文件上限。选项 history=false 时不查询 Git 历史。

## 如何读结果

- projects 在每个 repo 下列出语言和框架线索、构建系统、容器配置及改动文件序号。读取获批的 package.json、go.mod、pyproject.toml、pom.xml、Gradle 构建文件、pnpm 工作区配置、Dockerfile 及常见 Compose 文件。缺少线索只表示未知。清单发生变更时，把该仓已批准的文件纳入复核。配置存在不证明环境实际部署。
- types 对照同名类型下同名字段的简单类型及可选标记，支持冒号形式、Java 显式访问修饰字段和 Go JSON 标签。conflict 提示人工核对。仅按声明拼写比较，不能处理全部泛型、继承或序列化规则。
- transitions 将相邻状态判断或赋值与后续不同字面量赋值关联。guarded 表示前一条是等值判断，不能证明该判断支配后续写入。lineage 保留语义图里的赋值和使用位置。
- services 合并跨仓显式契约线索和调用方提交的 runtime 观测。affected 从改动文件出发，沿同仓调用、类型引用、跨仓契约及观测边传播。tests 列出触达的候选测试。gaps 列出未能沿文件关系到达任何测试的候选位置。即使找到测试也需要独立核对断言和实际执行。
- repo、index 是输入仓库和批准路径的零基下标，line 是一基行号。输出省略名称、源码、命令和实际业务值。每份源码最多处理前 32768 个 UTF-16 单元及前 512 行，单类关联最多保留 256 条，partial 表明证据可能不全。

## 运行观察

调用 businessImpact 时可传 options.runtime。调用方先核对任务和修订，再提供最多 128 条脱敏有向边。每条边的 count 必须是正安全整数，两个端点需在已读源码的前 2048 行内。无效端点不进入图。该数据仅用于定位，不授予权限或证明测试通过。

```json
{"edges":[{"from":{"repo":0,"index":1,"line":3},"to":{"repo":1,"index":0,"line":7},"count":2}]}
```

## 可选的 TypeScript 编译器解析

默认 compiler.status 为 off。程序调用 proposeTests、businessImpact 或 intelligence 时，可以在 options.typescript 注入已加载的可信 TypeScript API。也可在可信工具安装中设置 CRAFT_TYPESCRIPT=on，只尝试工具自身根目录的 node_modules/typescript/lib/typescript.js。市场包不附加此依赖。加载或分析异常时返回 unavailable 和 partial，保留结构分析。

启用后，每仓单独创建内存 Program，仅使用本次已读取的 TS、JS 及其 JSX、模块变体。解析相对导入和别名，不读取磁盘上的依赖、标准库、tsconfig 或额外源码，不执行工程代码。compiler.edges 从首个声明指向引用位置，用于补充 affected 和测试候选。相同行的不同引用可能映射到同一坐标。scoped 仅表示在给定材料内解析，不能证明类型检查通过或列出全部调用者。

一次调用最多纳入 32 个文件、128 KiB 源码，跳过超过 32768 个 UTF-16 单元的文件。最多查询 1024 个标识符、保留 256 个关系。超限、缺少导入或语法错误会标记 partial。遇到未解析的标识符可能没有对应关系。
