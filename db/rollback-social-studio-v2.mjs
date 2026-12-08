/**
 * 回滚：第二阶段增量（仅索引）
 *
 * SQLite 不支持安全删除列；prompt_text / ai_result / source / usage_note 保留，
 * 不影响第一阶段功能。仅删除第二阶段新增索引。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const INDEXES = [
  "uq_social_posts_active_platform",
  "idx_social_posts_member_status",
  "idx_social_prompts_post",
];

export function runRollbackV2(db) {
  const dropped = [];
  try {
    db.exec("BEGIN");
    for (const name of INDEXES) {
      db.exec(`DROP INDEX IF EXISTS ${name}`);
      dropped.push(name);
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

if (process.argv.includes("--print-sql")) {
  console.log(INDEXES.map((n) => `DROP INDEX IF EXISTS ${n};`).join("\n"));
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runRollbackV2(db);
  if (!result.ok) {
    console.error("[rollback-social-studio-v2] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-studio-v2] 已删除索引:", result.dropped.join(", "));
}
