---
name: sc-grill
description: 研发需求模糊、有歧义、概念冲突或领域术语尚未对齐时澄清。先查源码和 CONTEXT.md，按用户要求一次问一个问题，确认后更新术语表。Grilling for ambiguous requirements and domain terminology.
license: MIT
compatibility: Claude Code, Codex
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Edit Write
---

# sc-grill

按[研发需求澄清](../../references/clarify.md)执行一次，复用已确认的决定，不再启动其他澄清入口。只做澄清时交回结论，不自动写代码。
