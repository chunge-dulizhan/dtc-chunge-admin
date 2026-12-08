/**
 * Brand DNA V2 全新初始化迁移（生产）
 *
 * 设计要点：
 *   1. 只创建 V2 所需的两张表与索引，不做任何 V1 → V2 数据转换；
 *   2. 生产环境当前不存在 social_brand_dna / social_brand_sources，
 *      因此本次为全新初始化，不保留任何 V1 品牌档案 JSON；
 *   3. 不触碰 social_brands / social_products / social_posts 等既有业务数据；
 *   4. 幂等：表与索引均为 IF NOT EXISTS，可重复执行；
 *   5. V2 数据结构为 social_brand_dna.data 内的 version=2 JSON，
 *      由 public/_server/brand-dna.mjs 在读写时保证字段完整；
 *   6. --print-sql 输出与正式迁移使用的 DDL 完全一致，可直接交给
 *      `npx wrangler d1 execute chunge-db --remote --file=...` 执行；
 *   7. 回滚见 db/rollback-social-brand-dna-v2-init.mjs（会删除品牌档案表）。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const BRAND_DNA_V2_INIT_SCHEMA = `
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

export function runMigrationBrandDnaV2Init(db) {
  const applied = [];
  const errors = [];
  try {
    db.exec("BEGIN");
    db.exec(BRAND_DNA_V2_INIT_SCHEMA);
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
  console.log(BRAND_DNA_V2_INIT_SCHEMA);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationBrandDnaV2Init(db);
  if (!result.ok) {
    console.error("[migrate-social-brand-dna-v2-init] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-brand-dna-v2-init] 完成");
  console.log("[migrate-social-brand-dna-v2-init] 表:", result.applied.join(", "));
  console.log("[migrate-social-brand-dna-v2-init] 数据库:", dbFile);
}
