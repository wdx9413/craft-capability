<!-- BEGIN GENERATED: structural block. Do not edit between these markers. -->

Generated from: schema.sql at fixture-v1. Do not edit.
Generator: generate-docs.mjs v0.4.0.

| table | column | type | nullable | default | key |
| --- | --- | --- | --- | --- | --- |
| customers | id | BIGSERIAL | no |  | PK |
| customers | email | VARCHAR(320) | no |  | UK |
| customers | display_name | TEXT | yes |  |  |
| customers | created_at | TIMESTAMPTZ | no | now() |  |
| order_items | order_id | BIGINT | no |  | PK, FK→orders.id |
| order_items | line_no | INTEGER | no |  | PK |
| order_items | sku | VARCHAR(64) | no |  |  |
| order_items | quantity | INTEGER | no | 1 |  |
| order_items | unit_cents | INTEGER | no |  |  |
| orders | id | BIGSERIAL | no |  | PK |
| orders | customer_id | BIGINT | no |  | FK→customers.id |
| orders | status | VARCHAR(32) | no | 'pending' |  |
| orders | total_cents | INTEGER | no |  |  |
| orders | placed_at | TIMESTAMPTZ | no | now() |  |
| shipments | id | BIGSERIAL | no |  | PK |
| shipments | order_id | BIGINT | no |  | FK→orders.id, UK |
| shipments | carrier | VARCHAR(64) | no |  |  |
| shipments | shipped_at | TIMESTAMPTZ | yes |  |  |

<!-- END GENERATED -->

## 语义（人工维护）

Status: stale
Last verified: 1970-01-01
Owner: @unassigned

> 由人填写：业务含义、枚举取值、PII 级别。此区块不被生成器改写。
> 填完后把 Status 改成 current，Last verified 改成今天，Owner 改成具体的人。

| 字段 | 业务含义 | 取值 / 枚举 | PII | 备注 |
| --- | --- | --- | --- | --- |
