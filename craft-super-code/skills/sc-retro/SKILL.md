---
name: sc-retro
description: 复盘研发迭代、review 或事故的流程教训，提取有证据的环境改进候选交给 craft-context。Retrospective after a completed engineering session.
license: MIT
compatibility: Claude Code, Codex
metadata:
  super-code-version: "0.3.0"
  super-code-role: stage
allowed-tools: Read Grep Glob Bash
---

# sc-retro

按[研发复盘与经验移交](../../references/learning.md)检查这轮的结果、反例和可复验的改进。没有新发现就结束。Context 不可用时只在回复中给出候选。
