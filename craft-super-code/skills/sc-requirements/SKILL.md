---
name: sc-requirements
description: 根据已澄清的目标整理需求说明，写成可验证的行为约定，界定这次做什么、不做什么，列出用户故事、验收标准、测试决策和非目标。Use when documenting feature requirements, acceptance criteria or non-goals.
license: MIT
compatibility: Claude Code, Codex
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Write Edit Bash
---

# 需求说明

## Overview

优先复用已有文档、对话和项目证据。向用户说明本次要解决的问题、受影响的人、成功条件和明确不做的事。列出每个场景的前提、动作、结果和禁止发生的副作用。必要时附反例。已有结论直接沿用，仅澄清会改变行为、决策或权限的缺口。

## When to Use

目标已澄清，需要记录可观察行为、约束和验收场景。

## The Process

将可观察结果登记为计划验收项。首次设计前先找出价值最高的完整路径。实现细节、方案取舍、故障恢复和测试位置由技术方案说明，避免把同一规则复制到多个文件。小需求直接保留在任务中。跨模块长期约束同步到已有项目文档。

按[阶段交付](../../references/lifecycle.md)完成需求说明、必要的业务建模、技术方案和独立评审。手动模式确认关键决策，自动模式在授权内继续。下一步形成实施计划。

## Common Rationalizations

无需按固定条数凑验收条件。一个场景足够说明变化时保留一个。

## Red Flags

结果不可观察、范围出现冲突或忽略失败路径。

## Verification

逐项核实需求与项目事实，确认关键场景有可用的验证入口。
