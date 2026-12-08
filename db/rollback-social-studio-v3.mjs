/**
 * 第三阶段回滚：删除排期表与索引
 *
 * 说明：
 *   - 新增列 content_category / content_format 保留（SQLite 不支持安全删列）
 *   - 回滚不删除平台文案、产品、选题与历史数据
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const STATIC_SQL = `
DROP INDEX IF EXISTS uq_social_schedules_slot;
DROP INDEX IF EXISTS idx_social_schedules_calendar;
DROP INDEX IF EXISTS idx_social_schedules_post;
DROP TABLE IF EXISTS social_post_schedules;
`;

export function runRollbackV3(db) {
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
  const result = runRollbackV3(db);
  if (!result.ok) {
    console.error("[rollback-social-studio-v3] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-studio-v3] 完成（排期表与索引已删除，新增列保留）");
}
