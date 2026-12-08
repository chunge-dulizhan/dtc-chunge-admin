/**
 * 回滚：删除市场趋势情报基础表
 *
 * 注意：会删除所有趋势条件、趋势记录与采集日志，请先备份数据库。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const TABLES = ["social_trend_runs", "social_trends", "social_trend_conditions"];
const INDEXES = [
  "idx_social_trend_runs_brand",
  "idx_social_trends_shared",
  "idx_social_trends_brand",
  "uq_social_trends_auto_url",
  "uq_social_trends_manual_url",
  "uq_social_trend_conditions_brand",
];

export function runRollbackSocialTrendsV1(db) {
  const dropped = [];
  const errors = [];
  try {
    db.exec("BEGIN");
    for (const index of INDEXES) {
      db.exec(`DROP INDEX IF EXISTS ${index}`);
      dropped.push(index);
    }
    for (const table of TABLES) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
      dropped.push(table);
    }
    db.exec("COMMIT");
    return { ok: true, dropped, errors };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, dropped, errors };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log([...INDEXES.map((i) => `DROP INDEX IF EXISTS ${i};`), ...TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`)].join("\n"));
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runRollbackSocialTrendsV1(db);
  if (!result.ok) {
    console.error("[rollback-social-trends-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-trends-v1] 已删除:", result.dropped.join(", "));
}
