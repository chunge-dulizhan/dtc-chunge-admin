/**
 * 回滚：社媒内容策划工作台第一阶段
 *
 * 警告：会删除全部 social_* 表及其中数据。仅用于本地/测试环境。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const TABLES = [
  "social_events",
  "social_assets",
  "social_prompts",
  "social_posts",
  "social_topics",
  "social_products",
];

export function runRollback(db) {
  const dropped = [];
  db.exec("BEGIN");
  try {
    for (const table of TABLES) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
      dropped.push(table);
    }
    db.exec("COMMIT");
    return { ok: true, dropped, errors: [] };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    return { ok: false, dropped, errors: [err && err.message ? err.message : String(err)] };
  }
}

// 输出生产回滚 SQL：node db/rollback-social-studio-v1.mjs --print-sql
if (process.argv.includes("--print-sql")) {
  console.log(TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`).join("\n"));
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runRollback(db);
  if (!result.ok) {
    console.error("[rollback-social-studio-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-studio-v1] 已删除:", result.dropped.join(", "));
}
