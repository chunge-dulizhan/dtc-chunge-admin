/**
 * Brand DNA V2 全新初始化回滚：删除 V2 品牌档案表与索引
 *
 * 注意：
 *   1. 本回滚只删除 social_brand_dna / social_brand_sources，
 *      不会恢复任何数据，执行前必须已完成整库备份；
 *   2. 不影响 social_brands / social_products / social_posts 等其他业务表；
 *   3. 幂等：DROP ... IF EXISTS，可重复执行。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DROP_SQL = `
DROP INDEX IF EXISTS idx_social_brand_sources_brand;
DROP INDEX IF EXISTS idx_social_brand_dna_member;
DROP TABLE IF EXISTS social_brand_sources;
DROP TABLE IF EXISTS social_brand_dna;
`;

export function rollbackBrandDnaV2Init(db) {
  const dropped = [];
  const errors = [];
  try {
    db.exec("BEGIN");
    db.exec(DROP_SQL);
    db.exec("COMMIT");
    dropped.push("social_brand_sources", "social_brand_dna");
    return { ok: true, dropped, errors, data_restored: false };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, dropped, errors, data_restored: false };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(DROP_SQL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = rollbackBrandDnaV2Init(db);
  if (!result.ok) {
    console.error("[rollback-social-brand-dna-v2-init] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-brand-dna-v2-init] 已删除:", result.dropped.join(", "));
  console.log("[rollback-social-brand-dna-v2-init] 数据库:", dbFile);
}
