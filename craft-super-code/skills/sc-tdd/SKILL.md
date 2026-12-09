---
name: sc-tdd
description: Discipline skill for test-driven development on confirmed public seams. Red-green loops where tests assert external behavior only. Use when a spec-confirmed seam exists and code needs test-first implementation; when the user asks to write unit tests or add tests; not for spec writing, seam discovery, or refactor-first work. Part of the Super Code pack. 中文：在已确认的公开 seam 上做红绿循环，测试只断言外部行为；当 seam 已确认、要测试先行写代码，或用户说要写单元测试、补测试时使用。
---

# sc-tdd: 测试驱动开发（纪律型）

## Overview

把 TDD 变成可重复、可审查的红绿循环：先写失败测试，再写最小实现使其通过，循环一次只走一个垂直切片，重构不在红绿循环内。测试只断言公共 seam 上的外部行为，不触碰私有实现。本 skill 是约束参考，不是执行器——每次循环前确认 seam，每次循环后检查是否只做了一个切片。

## When to Use

用：

- spec 已确认，seam 已由人确认，需要按 ticket 实现代码。
- 需要 test-first 实现一个新行为，且测试能通过公共接口观察。
- 需要修复 bug，先写捕获该 bug 的失败测试，再修复。

不用：

- spec 未确认或 seam 未经人确认（先走 sc-spec / sc-grill）。
- 只写测试不写实现，或只写实现不写测试。
- refactor 为主的任务（放到 review 阶段）。
- 尚未确认 seam 时编写测试。

## The Process

### Step 1: 确认 seam

不要在未确认的 seam 上写测试。seam 是公共边界，测试通过它观察行为，不查私有方法、不绕过接口。seam 必须在 spec 的 `Seams` 一节里列出并由人确认。每条 seam 记录：观察什么行为，不观察什么。

**选择标准：** seam 应是真实调用方已经在用的入口（公开 API、HTTP handler、消息消费者、CLI），不是为测试新造的内部门面。找不到这样的边界时停下，把「缺公共入口」作为设计问题升级回 spec，而不是创建一个只为测试存在的接口。

**探索在循环外。** 进入红绿循环前，允许比较多个方案或做 spike；探索结论回写 spec 的 Implementation decisions，spike 产物不进入最终 diff。循环内只做当前切片的最小实现。

### Step 2: 红 — 写失败测试

针对当前垂直切片，写一条通过公共 seam 调用、断言外部行为的测试。运行它，确认失败（红）。测试不得：

- 断言私有方法、内部字段或实现细节；
- 用与代码相同的逻辑重新计算期望值（tautological test）；
- mock 内部协作者、通过侧信道验证（implementation-coupled test）。

**确认失败原因（必做）。** 红色必须来自新断言本身（期望值不匹配），不是 import 错误、setup 崩溃或编译失败。看错误信息确认是哪条断言失败；有疑问时故意改错一处被测逻辑再跑，确认该断言变红，然后还原。红得不对等于没红。

**替身政策。** 替身只用于系统边界：外部服务、时间、随机数、文件系统。数据库、缓存、消息队列优先用项目已有的真实实例或容器，内存实现只作降级。不 mock 自己的模块和内部协作者；对边界替身的调用次数可以断言，对内部协作者不可以。依赖时注明是真实依赖还是替身，以及为什么。

期望值必须来自独立事实源：已知正确的字面量、已验证的示例、spec。

**bug → 属性测试**：每修一个 bug，都把它转成一条针对公共 seam 的属性测试：找出被破坏的不变量，要么证明它在所有可达输入上成立，要么给出一个具体反例。找不到可表达的不变量时，给出「该 bug 是具体输入错误、没有可推广不变量」的具体反例式说明（精确输入 + 期望/实际结果），不要只写一句无法属性化的理由。

**前端（React/Vue）。** 组件测试用 React Testing Library / Vue Test Utils，断言用户可见行为（角色、文本、可访问名称、键盘交互），不测内部 state、hooks 调用次数或组件实例；按 `references/engineering-checks.md` §10 检查 hooks/composables 规则与可访问性。

### Step 3: 绿 — 写最小实现

只写足够让该测试通过的代码。不预判后续测试，不加投机特性。运行该测试及相关 focused 检查，全部通过。

**最小改动 ≠ 最小思考。** 方案探索已在循环外完成；进入循环后只写让当前测试通过的最小实现，既不欠交付，也不加投机特性。

### Step 4: 重复，一个切片一次

下一个循环从下一个垂直切片开始：一条新测试 → 一条新失败 → 最小实现 → 全部通过。每次循环只改一个行为点。

### Step 5: 重构不在红绿循环内

所有重构、清理、重命名、抽取，放到 review 阶段，在完整测试套件通过的基础上进行。红绿循环期间只允许为通过测试而写代码。

### Step 6: spec-locked 测试不得削弱

被 spec 锁定的测试，不得在 ticket 内被弱化（加 `.skip`、删断言、改简单）。确需修改，必须显式说明并由人确认。

## Common Rationalizations

| 借口 | 事实 |
|---|---|
| "这条改动很小，直接改实现，测试后补" | 先写实现再补测试，补出来的是"实现现在这样"的断言，不是规范 |
| "seam 暂时没确认，先写个测试再说" | 未确认的 seam 上写的测试，改接口时全要推倒重写 |
| "私有方法也要测，覆盖率才够" | 测私有实现会让重构时测试随之崩溃，测试本身变成债务 |
| "测试红了就行" | 红于 import/setup 错误不等于红于新断言。红得不对等于没红 |
| "一次把所有测试都写了，再写实现" | 批量测试验证的是想象中的行为，对真实变更迟钝，且提前锁定了测试结构 |
| "重构就在红绿循环里一起做" | 循环内掺入重构，测试失败时分不清是实现错了还是重构错了 |
| "既然允许探索，就把想到的方案都实现" | 探索发生在写代码前；落地只写让当前测试通过的最小实现 |
| "spec 锁定的测试太严，先跳过再改" | spec-locked 测试不得削弱，改必须显式说明并经人确认 |

## Red Flags

- 未确认 seam 就开始写测试。
- 测试断言私有方法、内部字段、实现细节。
- 测试用与代码相同逻辑计算期望值（tautological）。
- 循环内同时做重构和实现。
- 一个循环改了多个行为点（不是垂直切片）。
- 方案探索结论未回写 spec，或 spike 代码混入最终 diff。
- spec-locked 测试被 `.skip`、删断言或改简单，且没有人确认。
- 测试先于 seam 确认，或 seam 在 spec 中未列出。

## Verification

- [ ] seam 已在 spec 的 `Seams` 一节列出并由人确认，且是真实调用方在用的入口。
- [ ] 每条测试只通过公共 seam 调用，断言外部行为。
- [ ] 若有已修 bug：已转成属性测试，或给出精确输入 + 期望/实际结果的具体反例式说明。
- [ ] 无测试断言私有方法、内部字段或实现细节。
- [ ] 无 tautological 测试（期望值来自独立事实源）。
- [ ] 每条测试的红色来自新断言本身，不是 import/setup/编译错误。
- [ ] 无 implementation-coupled 测试（不 mock 内部协作者）；替身只用于系统边界。
- [ ] 每个循环只处理一个垂直切片。
- [ ] 若做过方案探索：spec 的 Implementation decisions 记录了被否方案及理由，spike 产物未进入最终 diff。
- [ ] 红绿循环期间未做重构。
- [ ] spec-locked 测试未被削弱；如有修改，已显式说明并由人确认。
- [ ] 完整测试套件通过，focused 检查无失败。
- [ ] `node scripts/quality-gates.mjs --mode fast` 通过（或 policy 未配置并写明原因）。
- [ ] `node scripts/coverage-gate.mjs` 的 changed-line 覆盖率达标；`test-quality-check.mjs --strict` 无发现。

## See Also

- `super-code` — 路由与档位判定，决定是否进入 sc-tdd
- `sc-spec` — 提供已确认的 seam 与 spec，sc-tdd 的输入
- `sc-review` — 重构与两轴 review，在 sc-tdd 之后进行
- `sc-retro` — 将 TDD 过程中的问题沉淀为学习记录
- `references/quality-gates.md` — coverage-gate、test-quality-check、quality-gates
- `references/agent-prompts.md` — bug → property test / 方案探索的英文原文或改写 + 中文注释（可选注入）。
