---
name: sc-plan
description: 按技术方案把需求说明拆成独立交付项，制定实施计划，说明先后依赖、边界和验证方法。Use when planning delivery steps or splitting a wide refactor into expand-contract phases.
license: MIT
compatibility: Claude Code, Codex
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Write Edit Bash
---

# 实施计划

## Overview

读取批准的验收场景、技术方案和文件范围，按[阶段交付](../../references/lifecycle.md)的 outcomes 格式组织交付项。给人看结果和关键依赖，按需展开执行步骤。

## When to Use

已有技术方案，需要划分能独立验证的结果或调整执行顺序。

## The Process

1. 先选择最能验证方案的一条用户路径。按独立价值、验证入口、移交和恢复需要拆分。保持权限检查、数据一致性与异常恢复。多个紧密相关的场景可以合成一项。
2. 对照全部验收场景，填写目标、真实验证方式、可写文件、直接依赖。相关层的实现和测试放在同一项。记录无法独立发布的共同发布条件。文件名和顺序号没有调度含义。
3. 提交规划并检查返回的当前项。未知依赖、环、范围不符或缺少场景时先修正。只为可执行项展开步骤。共享写入区域串行，优先验证最关键的假设。
4. 逐项验证并记录实际证据。集成后重新验证全部用户路径。范围或关键方案变化时重走计划。只在手动模式确认关键决策，自动模式直接推进已授权工作。外部发布、创建工单或启动额外代理须另有授权。

## Common Rationalizations

涉及多个模块无需默认拆成多项，按可观察的完整结果决定。

## Red Flags

依赖成环、共享写入冲突、文件超出计划、无法验证结果。

## Verification

逐项核对场景、入口、文件和直接依赖。检查整体集成与回退条件。
