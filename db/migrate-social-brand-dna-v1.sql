-- Brand DNA V1：品牌知识档案 + 来源表
-- 设计要点：
--   1. 不修改 social_brands 旧表，历史数据继续可读
--   2. DNA 以 JSON 保存字段级 value/status/source_ids/notes/verified_by/verified_at
--   3. 来源独立成表，字段通过 source_ids 多对多关联
--   4. 可重复执行（IF NOT EXISTS）

CREATE TABLE IF NOT EXISTS social_brand_dna (
  brand_id    INTEGER PRIMARY KEY,
  member_id   INTEGER NOT NULL,
  data        TEXT    NOT NULL DEFAULT '{}',
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_social_brand_dna_member
  ON social_brand_dna(member_id, brand_id);

CREATE TABLE IF NOT EXISTS social_brand_sources (
  id                 TEXT PRIMARY KEY,
  brand_id           INTEGER NOT NULL,
  member_id          INTEGER NOT NULL,
  source_type        TEXT    NOT NULL,
  source_name        TEXT    NOT NULL,
  source_url         TEXT,
  source_description TEXT,
  collected_at       TEXT,
  verified_at        TEXT,
  verified_by        TEXT,
  created_at         TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_social_brand_sources_brand
  ON social_brand_sources(member_id, brand_id);
