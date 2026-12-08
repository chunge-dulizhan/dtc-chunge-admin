/**
 * Brand DNA V1 回滚：删除 DNA 与来源表。
 * 注意：回滚会丢失 Brand DNA 字段级知识与来源，但不会影响 social_brands 旧字段。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SQL = `
DROP INDEX IF EXISTS idx_social_brand_sources_brand;
DROP TABLE IF EXISTS social_brand_sources;
DROP INDEX IF EXISTS idx_social_brand_dna_member;
DROP TABLE IF EXISTS social_brand_dna;
`;

export function rollbackBrandDnaV1(db) {
  try {
    db.exec("BEGIN");
    db.exec(SQL);
    db.exec("COMMIT");
    return { ok: true, errors: [] };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    return { ok: false, errors: [err && err.message ? err.message : String(err)] };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(SQL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = rollbackBrandDnaV1(db);
  if (!result.ok) {
    console.error("[rollback-social-brand-dna-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-brand-dna-v1] 已删除 social_brand_dna / social_brand_sources");
  console.log("[rollback-social-brand-dna-v1] 数据库:", dbFile);
}
