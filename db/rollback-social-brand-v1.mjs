/**
 * 品牌全案回滚（P1）
 *
 * 说明：
 *   - 先清空 social_products.brand_id，避免外键残留
 *   - 删除品牌表与索引
 *   - brand_id 列保留（SQLite 不支持安全删列），不影响旧逻辑
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const STATIC_SQL = `
UPDATE social_products SET brand_id = NULL WHERE brand_id IS NOT NULL;
DROP INDEX IF EXISTS idx_social_products_brand;
DROP INDEX IF EXISTS idx_social_brands_name;
DROP INDEX IF EXISTS idx_social_brands_member;
DROP TABLE IF EXISTS social_brands;
`;

export function runRollbackBrandV1(db) {
  try {
    db.exec(STATIC_SQL);
    return { ok: true, errors: [] };
  } catch (err) {
    return { ok: false, errors: [err && err.message ? err.message : String(err)] };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(STATIC_SQL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runRollbackBrandV1(db);
  if (!result.ok) {
    console.error("[rollback-social-brand-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-brand-v1] 完成（品牌表与索引已删除，brand_id 列保留）");
}
