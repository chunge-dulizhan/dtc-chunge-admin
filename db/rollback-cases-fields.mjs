/**
 * 回滚案例三个展示维度：清空 student_background / project_direction / main_features
 * 说明：采用清空而非 DROP COLUMN，避免旧版本 SQLite 不支持删列；结构保留不影响旧代码。
 *
 * 用法：node db/rollback-cases-fields.mjs <sqlite 文件路径>
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function runRollback(db) {
  const cols = new Set(db.prepare("PRAGMA table_info(cases)").all().map((c) => c.name));
  const targets = ["student_background", "project_direction", "main_features"].filter((c) => cols.has(c));
  if (!targets.length) return { ok: true, cleared: 0 };
  const res = db
    .prepare(`UPDATE cases SET ${targets.map((c) => `${c} = NULL`).join(", ")}`)
    .run();
  return { ok: true, cleared: Number(res.changes || 0) };
}

const invokedAsScript =
  typeof process !== "undefined" &&
  process.argv &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  const dbFilePath = process.argv[2] || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFilePath);
  const result = runRollback(db);
  console.log(`[rollback-cases-fields] 已清空 ${result.cleared} 条案例的三个展示维度`);
}
