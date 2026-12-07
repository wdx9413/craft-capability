# 物理 ERD（自动生成）

Generated from: schema.sql at fixture-v1. Do not edit.
Generator: generate-docs.mjs v0.4.0.

```mermaid
erDiagram
  customers {
    bigserial id PK
    varchar email UK
    text display_name
    timestamptz created_at
  }
  order_items {
    bigint order_id PK, FK
    integer line_no PK
    varchar sku
    integer quantity
    integer unit_cents
  }
  orders {
    bigserial id PK
    bigint customer_id FK
    varchar status
    integer total_cents
    timestamptz placed_at
  }
  shipments {
    bigserial id PK
    bigint order_id FK, UK
    varchar carrier
    timestamptz shipped_at
  }

  customers ||--o{ orders : "customer_id"
  orders ||--o{ order_items : "order_id"
  orders ||--o| shipments : "order_id"
```
