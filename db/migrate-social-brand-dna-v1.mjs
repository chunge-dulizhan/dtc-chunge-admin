/**
 * Brand DNA V1 迁移：品牌知识档案 + 来源表
 *
 * 设计要点：
 *   1. 只新增 social_brand_dna / social_brand_sources，不改动 social_brands
 *   2. 旧品牌没有 DNA 行时由 API 回退到旧字段，不影响历史数据
 *   3. 幂等：表/索引均使用 IF NOT EXISTS
 *   4. 回滚见 db/rollback-social-brand-dna-v1.mjs
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DDL = `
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
`;

export function runMigrationBrandDnaV1(db) {
  const applied = [];
  const errors = [];
  try {
    db.exec("BEGIN");
    db.exec(DDL);
    db.exec("COMMIT");
    applied.push("social_brand_dna", "social_brand_sources");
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
  console.log(DDL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationBrandDnaV1(db);
  if (!result.ok) {
    console.error("[migrate-social-brand-dna-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-brand-dna-v1] 完成");
  console.log("[migrate-social-brand-dna-v1] 表:", result.applied.join(", "));
  console.log("[migrate-social-brand-dna-v1] 数据库:", dbFile);
}
