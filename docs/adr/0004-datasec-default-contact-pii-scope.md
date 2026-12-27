---
status: accepted
date: 2026-12-26
---

# DataSec 默认只检查中国大陆手机号和邮箱

`craft-datasec` 的默认自动脱敏范围**只包含中国大陆手机号和邮箱**。凭据、API Key、私钥、JWT、密码字段、身份证、银行卡、地址等类别不默认开启；需要时通过 `CRAFT_DATASEC_PROFILE=strict`、`CRAFT_DATASEC_RULES` 或项目自定义规则显式启用。

## 背景

Craft 的 DataSec 定位是**轻量、本地、低干扰的接触信息脱敏 Hook**，不是企业 DLP 或全量 secret scanner。默认开启过多高误报规则会阻断日常命令、放大 Hook 时延，并让用户因噪音忽略真正的风险。

## 决策

- 默认规则固定为：`phone`（中国大陆手机号）+ `email`（同时识别并放行 Git SSH/SCP 仓库地址）。
- 其他规则作为可选能力保留；`strict` profile、`CRAFT_DATASEC_RULES` 和项目规则可按需启用。
- 默认范围为产品边界，不按“缺失能力”处理；文档和验收只对该范围内的行为负责。
- 不在默认路径承诺完整防止秘密外发、多模态内容检查或企业 DLP 合规；这些属于未来独立评估范围。

## 后果

- 默认安装不会因密码/密钥/身份证等类别触发自动脱敏或阻断；README 需明确提示，不要依赖默认设置保护这些类别。
- 后续新增默认规则必须单独评审，并带来真实的误报/时延评估；不能用“名称叫 DataSec”作为扩大默认范围的理由。
- 默认范围之外的保护依赖宿主自身能力、其他插件、用户显式配置或手工 `craft-datasec-hook check/protect/flow` 命令。
