/**
 * 回滚第四阶段第三部分：AI 趋势分析与选题联动
 * 仅删除本阶段新增表，不触碰趋势、选题、文案等既有数据。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function runRollbackAiTrendsV1(db) {
  const dropped = [];
  const errors = [];
  try {
    db.exec("BEGIN");
    for (const table of ["social_topic_trends", "social_trend_analyses", "social_ai_reservations", "social_ai_usage"]) {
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

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runRollbackAiTrendsV1(db);
  if (!result.ok) {
    console.error("[rollback-ai-trends-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-ai-trends-v1] 已删除:", result.dropped.join(", "));
}
