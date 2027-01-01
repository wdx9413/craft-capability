---
name: sc-learn
description: 判断并记录具体缺陷或经验（defect 或 learning record），包括事故教训、review 反复出现的同一类问题和用户要求记住、下次别再犯的失误。核对 file:line 证据，采用验证交给 craft-context。
license: MIT
compatibility: Claude Code, Codex
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Bash
---

# sc-learn

按[研发复盘与经验移交](../../references/learning.md)核实这条教训。把缺陷事实留在原任务，只有可复验的方法才交给 Context。不可用时只在回复中给出候选。
