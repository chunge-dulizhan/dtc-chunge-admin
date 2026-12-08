/**
 * 产品事实字段迁移：为 social_products 增加系列/材料/工艺/尺寸/重量
 *
 * 全部为可空 TEXT，不影响现有产品数据与接口；幂等。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const COLUMNS = [
  ["series", "TEXT"],
  ["materials", "TEXT"],
  ["crafts", "TEXT"],
  ["dimensions", "TEXT"],
  ["weight", "TEXT"],
];

export function runMigrationProductFactsV1(db) {
  const applied = [];
  const errors = [];
  try {
    const existing = new Set(
      db.prepare("PRAGMA table_info(social_products)").all().map((row) => row.name)
    );
    db.exec("BEGIN");
    for (const [name, type] of COLUMNS) {
      if (existing.has(name)) continue;
      db.exec(`ALTER TABLE social_products ADD COLUMN ${name} ${type}`);
      applied.push(name);
    }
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
  console.log(COLUMNS.map(([name, type]) => `ALTER TABLE social_products ADD COLUMN ${name} ${type};`).join("\n"));
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationProductFactsV1(db);
  if (!result.ok) {
    console.error("[migrate-social-products-facts-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-products-facts-v1] 完成，新增列:", result.applied.join(", ") || "无");
  console.log("[migrate-social-products-facts-v1] 数据库:", dbFile);
}
