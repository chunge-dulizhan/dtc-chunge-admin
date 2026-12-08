/**
 * 产品事实字段回滚：移除 social_products 的系列/材料/工艺/尺寸/重量
 *
 * 说明：
 *   - 五个字段均为可空 TEXT，且未建立索引，使用 SQLite 3.35+ 的 DROP COLUMN 即可安全移除；
 *   - 只删除这五列，原有产品记录、主键、brand_id 及其他字段数据保持不变；
 *   - 幂等：字段不存在时跳过，可重复执行。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const COLUMNS = ["series", "materials", "crafts", "dimensions", "weight"];

export function rollbackProductFactsV1(db) {
  const removed = [];
  const errors = [];
  try {
    const versionRow = db.prepare("SELECT sqlite_version() AS v").get();
    const [major, minor] = String((versionRow && versionRow.v) || "0.0")
      .split(".")
      .map((part) => Number(part) || 0);
    if (major < 3 || (major === 3 && minor < 35)) {
      return {
        ok: false,
        removed,
        errors: ["当前 SQLite 版本不支持 DROP COLUMN，需要 3.35 及以上"],
      };
    }
    const existing = new Set(
      db.prepare("PRAGMA table_info(social_products)").all().map((row) => row.name)
    );
    db.exec("BEGIN");
    for (const name of [...COLUMNS].reverse()) {
      if (!existing.has(name)) continue;
      db.exec(`ALTER TABLE social_products DROP COLUMN ${name}`);
      removed.push(name);
    }
    db.exec("COMMIT");
    return { ok: true, removed, errors };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, removed, errors };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(
    [...COLUMNS].reverse().map((name) => `ALTER TABLE social_products DROP COLUMN ${name};`).join("\n")
  );
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = rollbackProductFactsV1(db);
  if (!result.ok) {
    console.error("[rollback-social-products-facts-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-products-facts-v1] 完成，移除列:", result.removed.join(", ") || "无");
  console.log("[rollback-social-products-facts-v1] 数据库:", dbFile);
}
