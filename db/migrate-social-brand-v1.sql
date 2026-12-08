-- 品牌全案迁移（P1）
-- 生产执行前请先备份；本文件只执行一次。
-- ALTER TABLE 在列已存在时会报错，重复执行请跳过该行。

CREATE TABLE IF NOT EXISTS social_brands (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id       INTEGER NOT NULL REFERENCES members(id),
  name            TEXT    NOT NULL,
  official_url    TEXT,
  industry        TEXT,
  positioning     TEXT,
  brand_story     TEXT,
  target_audience TEXT,
  tone            TEXT,
  keywords        TEXT,
  banned_words    TEXT,
  brand_colors    TEXT,
  social_accounts TEXT,
  notes           TEXT,
  status          TEXT    NOT NULL DEFAULT 'active',
  source_url      TEXT,
  source_status   TEXT,
  source_fetched_at TEXT,
  source_snapshot TEXT,
  source_error    TEXT,
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL,
  deleted_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_social_brands_member
  ON social_brands(member_id, status, updated_at);

CREATE INDEX IF NOT EXISTS idx_social_brands_name
  ON social_brands(member_id, name);

ALTER TABLE social_products ADD COLUMN brand_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_social_products_brand
  ON social_products(member_id, brand_id);
