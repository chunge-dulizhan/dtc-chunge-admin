/**
 * 品牌全案迁移（P1）：品牌资料表 + 产品关联品牌
 *
 * 设计要点：
 *   1. 新增 social_brands（品牌资料，按 member_id 隔离）
 *   2. social_products 增加 brand_id，允许产品关联品牌
 *   3. 全部幂等：表/索引用 IF NOT EXISTS，列用 PRAGMA 判断后新增
 *   4. 不修改既有字段与数据；回滚见 db/rollback-social-brand-v1.mjs
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function ensureColumn(db, table, column, ddl, applied) {
  if (hasColumn(db, table, column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  applied.push(`${table}.${column}`);
  return true;
}

const BRAND_DDL = `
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
`;

const INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_social_products_brand
  ON social_products(member_id, brand_id);
`;

const STATIC_SQL = `
${BRAND_DDL}
ALTER TABLE social_products ADD COLUMN brand_id INTEGER;
${INDEX_DDL}
`;

export function runMigrationBrandV1(db) {
  const applied = [];
  const errors = [];
  try {
    db.exec("BEGIN");
    db.exec(BRAND_DDL);
    ensureColumn(db, "social_products", "brand_id", "brand_id INTEGER", applied);
    db.exec(INDEX_DDL);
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
  console.log(STATIC_SQL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationBrandV1(db);
  if (!result.ok) {
    console.error("[migrate-social-brand-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-brand-v1] 完成");
  console.log("[migrate-social-brand-v1] 新增列:", result.applied.join(", ") || "（已存在）");
  console.log("[migrate-social-brand-v1] 数据库:", dbFile);
}
