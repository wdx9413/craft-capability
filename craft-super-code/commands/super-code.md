---
description: Super Code 总入口。不知道从哪开始、该走哪一步、要不要写文档时，先用这个命令。
---

# /super-code

Super Code 的唯一入口。**不知道这套能力怎么用，就输这个命令。**

## 不带参数时：先问一个问题，不要背菜单

如果用户只输入了 `/super-code` 或一句话都没说，先问：

> 你想做的是哪一类？
> 1. 改个小东西（错字、单文件 bug、常量调整）
> 2. 加或改一个功能（有行为变化）
> 3. 排查一个故障（原因未知）
> 4. 做一次复盘或沉淀经验
> 5. 不确定，帮我判断

问完就停，等用户回答。不要一次列出九个阶段，不要把整条链背给用户。

## 带参数时：直接路由

用户说明任务后，按 `super-code` skill 的 Step 1–4 执行：

1. 判定档位（L0 / L1 / L2 / L3），用一行说明理由，允许用户纠正。
2. 只选**下一步**，不要列出整条链。
3. 跳过的阶段必须写原因（`spec.md` 的 `Skipped stages` 或 PR body）。
4. 到了人的门就停下：不替用户回答 grill 的问题、不替用户确认 seam、不替用户批准 ticket 拆分。

## 第一次使用

项目还没有文档骨架时，先跑一次：

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/init-docs.mjs" --root .
node "${CLAUDE_PLUGIN_ROOT}/scripts/detect-stack.mjs" --root .
node "${CLAUDE_PLUGIN_ROOT}/scripts/init-policy.mjs" --dir . --detect --tier L1
```

三个命令都只读或只建缺失文件，不覆盖已有内容。之后 `/super-code` 再判档。

## 什么时候不用它

- 已经明确要某个阶段：直接 `/sc-grill`、`/sc-model`、`/sc-spec`、`/sc-tickets`、`/sc-tdd`、`/sc-review`、`/sc-audit`、`/sc-loop`、`/sc-orchestrate`、`/sc-retro`、`/sc-learn`、`/sc-classify`。
- L0 小修：直接改，跑 lint 和 focused tests 即可。
- 纯问答、查资料、解释代码：不需要流程。

Skill 正文：`${CLAUDE_PLUGIN_ROOT}/skills/super-code/SKILL.md`。本命令与 skill 共用同一套 Step 1–4，不构成第二个 router。

## 边界

- 本命令是唯一入口，其他 `sc-*` 命令是阶段入口，不会反过来路由。
- 不在入口处替用户做技术决策；入口只负责「从哪开始」。
