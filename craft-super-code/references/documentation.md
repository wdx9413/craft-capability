# 文档规范：语言与位置

配套 [`super-code-design.md`](../docs/design/super-code-design.md) §7.7。本文件回答两个问题：**文档用什么语言写、放在哪里。**

## 1. 语言

原则一句话：**给人读的写简体中文，给机器读的用英文，技术专名保留英文原词。**

| 内容 | 语言 | 例子 / 说明 |
| --- | --- | --- |
| skill 正文、`references/`、README、设计文档、模板里的说明文字 | **简体中文** | 本文件就是 |
| 技术专名 | **英文原词，不翻译** | spec、seam、ADR、ER、TDD、hook、policy、token、diff、PR、CI、PII |
| frontmatter `description` | **英文摘要 + 中文触发词** | 英文部分满足 agentskills 规范与跨宿主路由；中文部分保证中文提问能命中。两者都要，不要只留一种 |
| YAML / JSON 字段名、状态值、错误码、脚本参数 | **英文** | `schema_version`、`status: current`、`RETURN_BEFORE_BORROW`、`--min-rank1` |
| 文件路径、目录名、文件名 | **英文 kebab-case** | `docs/domain/aggregates.md`、`lr_20261207_a1b2c3.yaml` |
| 生成物的结构表头与标记 | **英文** | `Generated from:`、`table \| column \| type`、Mermaid 关键字。这些是机器契约，翻译会破坏 `--check` |
| 代码注释、commit message | **按项目规则**；项目无规则时用简明英文 | 与多数仓库和本机全局规范一致；业务原因可以用中文补充 |
| 面向国际读者或开源发布的文档 | **英文**（操作手册按 ASD-STE100 简化技术英语） | 只在确实有外部读者时；不要为了「显得专业」把中文文档翻成英文 |

排版约定：

- 中文正文用中文标点（，。：；），代码、命令、标识符用半角并放在反引号内。
- 中英文混排时，英文/数字与中文之间留一个空格（`跑 pnpm test` 而不是 `跑pnpm test`）。
- 首次出现的英文缩写给全称：`ADR（Architecture Decision Record）`；同一文档内之后只用缩写。
- 同一概念只用一个名字：术语表（`CONTEXT.md`）里定了哪个词，全文就用哪个词。

**为什么 description 必须双语。** 纯英文的 description 在中文提问上的词法命中率会掉到 60% 以下（本包 v3 的实测）；纯中文的 description 又不符合 agentskills 的英文描述惯例，跨宿主路由也吃亏。双语是成本（约 +200 字符/技能）换准确率，不是冗余。

**为什么生成物表头不翻译。** `check-artifacts.mjs` 用 `Generated from:` 判断派生件有没有被手改，`generate-docs --check` 做字节比对。翻译表头会让检查器失效，属于「翻译了不该翻译的东西」。结构是机器契约，语义区块才是人读的。

## 2. 位置

三种文档，三个位置。**不要把所有东西都塞进 `docs/`，也不要把临时工作文档放进 `docs/`。**

| 类别 | 位置 | 是否提交 | 例子 |
| --- | --- | --- | --- |
| **长期资产**：领域、数据、架构、决策、运维 | `docs/` | 提交 | `docs/domain/aggregates.md`、`docs/data/logical-er.md`、`docs/architecture/c4-container.md`、`docs/adr/0007-*.md`、`docs/runbooks/*.md` |
| **入口术语表** | `CONTEXT.md`（默认项目根） | 提交 | 单文件；`policy.docs.glossary` 可改成 `docs/CONTEXT.md` |
| **单次需求的工作文档** | `.tmp/craft/<effort>/` | 不提交（或按项目规则） | `spec.md`、`issues/NN-*.md`、`reviews/standards.md`、`reviews/spec.md`、`defects/`、`handoff.md`、`retro.md` |
| **学习记录** | `.tmp/craft/super-code-learnings/` | 按项目规则 | `lr_YYYYMMDD_*.yaml` |
| **本包自身的人读文档** | `docs/design/` | 提交 | 设计文档、实现记录 |
| **本包的 skill 载荷** | `references/` | 提交 | 由 skill 按需加载，不给人当手册读 |

`node scripts/init-docs.mjs --root .` 会按上面的规则创建目录、`CONTEXT.md`、`CONSTRAINTS.md` 和 `docs/README.md`；不会预创建生成物或综合型产物（空文件会让人误以为模型已经做完）。

推荐的项目结构：

```text
project/
├── CONTEXT.md                  # 术语表（入口）
├── CONSTRAINTS.md              # 底线约束
├── docs/
│   ├── domain/
│   │   ├── aggregates.md
│   │   ├── events.md
│   │   └── states/<entity>.md
│   ├── data/
│   │   ├── logical-er.md
│   │   ├── physical-er.md      # 生成，不手写
│   │   ├── data-dictionary.md  # 混合：结构生成 + 语义人工
│   │   └── migrations/NN-<slug>.md
│   ├── architecture/
│   │   ├── c4-context.md
│   │   ├── c4-container.md
│   │   └── <context>/CONTEXT.md   # Bounded Context Canvas（跨模块变更）
│   ├── adr/NNNN-<slug>.md
│   └── runbooks/<feature>.md
├── .tmp/craft/<effort>/          # 单次需求，不提交
└── .super-code/policy.json
```

**为什么临时文档不进 `docs/`。** `docs/` 是「可被引用的事实」；`.tmp/craft/` 是「这次任务的工作台」。把 spec 和 ticket 放进 `docs/`，下一个 agent 会把过期的一次性文档当成长期事实读。反过来，把 ADR 放进 `.tmp/craft/`，换人后就丢了。

**为什么术语表默认在根目录。** `CONTEXT.md` 是 agent 进入仓库时第一个要读的导航锚点；放在根目录少一跳。想统一收进 `docs/` 也可以，改 `policy.docs.glossary` 即可——所有 skill 都从 policy 读路径，不硬编码。

**为什么 `references/` 不挪进 `docs/`。** 它是 skill 的载荷（progressive disclosure 的第二层），由 `${CLAUDE_PLUGIN_ROOT}` 按需读取，不是给人从头读的手册。把它放进 `docs/` 会让「人读的文档」和「agent 读的指令」混在一起，两边都变差。

## 3. 检查

- `scripts/check-artifacts.mjs` 校验产物是否在登记表声明的路径上、头部三行是否齐全。
- `scripts/validate-skills.mjs` 校验 SKILL.md 的 description 长度与结构。
- 语言本身没有自动检查（会误报）；靠 review 的 Standards 轴看「同一概念是否只有一个名字」「生成物表头是否被翻译」。
