---
name: sc-selfverify
description: Discipline skill for reliable agent self-verification and efficient execution so low-risk delivery can be trusted with minimal human correction and token waste. Covers environment preflight, contract-based true-red tests, failure-signature classification, subagent delegation, context management, and experience distillation. Use when implementing or fixing code and about to run tests or commands; when a test or command fails and you are deciding whether to retry; when a session grows long or context-heavy; when exploration or independent verification is noisy. Part of the Super Code pack. 中文：让 Agent 自验证可靠、执行省 token 的纪律。环境预检、按契约写真红测试、失败签名分类、子代理委派、上下文管理、经验沉淀；当要跑测试/命令、失败后决定是否重试、会话变长、勘察或独立验收噪声大时使用。
---

# sc-selfverify: 可靠自验证与高效执行（纪律型）

## Overview

目标：让 Agent 对**低风险**交付的质量负责，减少人工纠错与 token 浪费。核心不是拆人工门，而是让自验证可信——验证器自己写错、盲目重试、上下文膨胀，才是人工干预和成本的最大来源。本 skill 是约束参考，不是执行器。来源：一次真实会话复盘（13 次自致失败、多次写错测试断言、上下文 217% 却无 rollover、重会话 0 子代理、经验未沉淀）。安全/授权/价值判断仍必须留人，本 skill 不覆盖那些。

## When to Use

用：

- 实现或修 bug，正要跑测试/命令前。
- 测试或命令失败，要决定是否重试、改什么。
- 会话变长、上下文变重。
- 多仓勘察或独立验收噪声大。

不用：

- 凭据、授权、安全敏感、价值/范围取舍（必须留人，见 craft-security 与风险分级）。
- 需求或 seam 未确认（先 sc-requirements / sc-grill）。

## The Process

### 1. 环境预检（跑命令前）

- macOS/zsh：无 `timeout`；`rm` 变量目标会被安全拦截，用字面绝对路径；复杂 shell 循环易失效，优先显式命令。
- git 中文 locale：报错是中文，靠匹配英文报错的逻辑会失效；git 调用固定 `LC_ALL=C`。
- 依赖/registry：本机 registry 可能没起，pnpm 联网校验会卡；优先离线/本地链接，不改锁文件。
- 测试夹具：临时目录取 realpath；写文件先建目录；async 要 await；隔离 `CRAFT_DATA_DIR`/`XDG_STATE_HOME`，别写真实 `~/.craft_data`。

### 2. 按契约写真红测试

- 写测试前先读**契约**（既有行为/文档/相邻测试），不靠假设。
- 断言对齐契约，别写与既有契约矛盾的断言。
- 先跑，确认**因正确原因而红**（真红），不是语法/夹具/环境错。

### 3. 失败签名分类（失败后）

- 区分**实现 bug / 测试 bug / 环境 bug**：看失败签名，别混。
- 同签名不重复重试；先比对，再决定改实现、改测试还是修环境。
- 测试输入本身要合法（坏 JSON 会让守卫 fail-open，造成假通过/假 bug）。

### 4. 委派子代理

- 多仓噪声勘察 → 只读 Explore 子代理；独立验收 → 独立 verifier 子代理；主上下文只留结论。
- 重会话 0 子代理 = 上下文膨胀信号。

### 5. 上下文管理

- 上下文 >=75% 就准备 rollover（context-monitor 已按此提示），别等压缩或凑满轮数。
- 不重读已在上下文的文件；不重输已有证据，只展开变化行；独立调用并行。

### 6. 经验沉淀

- 验证通过的修复后蒸馏进 craft-ctx（experience）；会话结束沉淀。别让同一个坑踩两次。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| “再跑一次也许就过了” | 同签名重试只烧 token；先分类失败原因 |
| “测试红了就是实现的错” | 可能是测试/夹具/环境错；先确认真红 |
| “我自己查更快” | 噪声勘察挤主上下文，委派更省 |
| “上下文还够” | 217% 前没提示就是教训；75% 就准备交接 |
| “这次记住就行” | 不沉淀下次还踩；写进 craft-ctx |

## Red Flags

- 同一失败签名反复重试。
- 断言与既有契约矛盾、测试没真红就实现。
- 命令因环境（locale/registry/shell）失败却当成代码 bug。
- 重会话 0 子代理、上下文 >100% 仍不 rollover。
- 测试夹具写进真实数据目录。
- 验证通过的修复没沉淀。

## Verification

- [ ] 跑命令前做了环境预检
- [ ] 测试先真红、断言对齐契约
- [ ] 失败按签名分类，同签名不盲目重试
- [ ] 噪声勘察/独立验收已委派
- [ ] 上下文 >=75% 准备 rollover，无重复输出
- [ ] 验证通过的修复已沉淀