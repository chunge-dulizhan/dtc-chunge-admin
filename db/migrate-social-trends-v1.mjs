/**
 * 第四阶段第二部分：市场趋势情报基础表
 *
 * 表：
 *   social_trend_conditions  每个会员品牌独立的采集条件
 *   social_trends            自动趋势 + 学员自主案例
 *   social_trend_runs        每次采集运行与逐数据源状态
 *
 * 迁移幂等：全部使用 IF NOT EXISTS。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const SOCIAL_TRENDS_SCHEMA = `
CREATE TABLE IF NOT EXISTS social_trend_conditions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id          INTEGER NOT NULL REFERENCES members(id),
  brand_id           INTEGER NOT NULL REFERENCES social_brands(id) ON DELETE CASCADE,
  industry           TEXT,
  niche              TEXT,
  product_types      TEXT,
  product_keywords   TEXT,
  countries          TEXT,
  customer_segments  TEXT,
  platforms          TEXT,
  topics             TEXT,
  keywords           TEXT,
  generated_at       TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_social_trend_conditions_brand
  ON social_trend_conditions(member_id, brand_id);

CREATE TABLE IF NOT EXISTS social_trends (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id          INTEGER NOT NULL REFERENCES members(id),
  brand_id           INTEGER NOT NULL REFERENCES social_brands(id) ON DELETE CASCADE,
  source_type        TEXT NOT NULL DEFAULT 'manual',
  source_name        TEXT,
  source_adapter     TEXT,
  platform           TEXT NOT NULL DEFAULT 'other',
  source_url         TEXT NOT NULL,
  url_hash           TEXT NOT NULL,
  external_id        TEXT,
  title              TEXT,
  summary            TEXT,
  match_terms        TEXT,
  relevance_score    INTEGER,
  country            TEXT,
  industry           TEXT,
  hashtags           TEXT,
  content_format     TEXT DEFAULT 'other',
  published_at       TEXT,
  collected_at       TEXT NOT NULL,
  views              INTEGER,
  likes              INTEGER,
  comments           INTEGER,
  note               TEXT,
  visibility         TEXT NOT NULL DEFAULT 'private',
  submitted_by       INTEGER REFERENCES members(id),
  collection_status  TEXT NOT NULL DEFAULT 'success',
  error_message      TEXT,
  raw_json           TEXT,
  status             TEXT NOT NULL DEFAULT 'active',
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_social_trends_manual_url
  ON social_trends(member_id, url_hash)
  WHERE source_type = 'manual' AND status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS uq_social_trends_auto_url
  ON social_trends(brand_id, url_hash)
  WHERE source_type = 'automatic' AND status = 'active';

CREATE INDEX IF NOT EXISTS idx_social_trends_brand
  ON social_trends(member_id, brand_id, source_type, status, collected_at);

CREATE INDEX IF NOT EXISTS idx_social_trends_shared
  ON social_trends(visibility, status, source_type, created_at);

CREATE TABLE IF NOT EXISTS social_trend_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id    INTEGER NOT NULL REFERENCES members(id),
  brand_id     INTEGER NOT NULL REFERENCES social_brands(id) ON DELETE CASCADE,
  status       TEXT NOT NULL,
  sources_json TEXT,
  item_count   INTEGER NOT NULL DEFAULT 0,
  message      TEXT,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_social_trend_runs_brand
  ON social_trend_runs(member_id, brand_id, created_at);
`;

export function runMigrationSocialTrendsV1(db) {
  const applied = [];
  const errors = [];
  const hasColumn = (table, column) => {
    try {
      return db.prepare(`PRAGMA table_info(${table})`).all().some((item) => item.name === column);
    } catch {
      return false;
    }
  };
  const ensureColumn = (table, column, definition) => {
    if (hasColumn(table, column)) return false;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
    applied.push(`${table}.${column}`);
    return true;
  };
  try {
    db.exec("BEGIN");
    db.exec(SOCIAL_TRENDS_SCHEMA);
    // 兼容修复前创建的本地库：列已包含在 SOCIAL_TRENDS_SCHEMA 中，
    // 此处仅对历史库补列（幂等，已存在则跳过），保证 --print-sql 与正式迁移结构一致。
    ensureColumn("social_trends", "match_terms", "match_terms TEXT");
    ensureColumn("social_trends", "relevance_score", "relevance_score INTEGER");
    applied.push(
      "social_trend_conditions",
      "uq_social_trend_conditions_brand",
      "social_trends",
      "uq_social_trends_manual_url",
      "uq_social_trends_auto_url",
      "idx_social_trends_brand",
      "idx_social_trends_shared",
      "social_trend_runs",
      "idx_social_trend_runs_brand"
    );
    db.exec("COMMIT");
    return { ok: true, applied, errors };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, applied, errors };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(SOCIAL_TRENDS_SCHEMA);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationSocialTrendsV1(db);
  if (!result.ok) {
    console.error("[migrate-social-trends-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-trends-v1] 已应用:", result.applied.join(", "));
}
