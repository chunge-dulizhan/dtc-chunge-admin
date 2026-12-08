/**
 * 第四阶段迁移：全球目标市场时区
 *
 *   1. social_post_schedules 新增 market_city（目标市场城市 key）、scheduled_at_utc（UTC 时刻）
 *   2. scheduled_date / scheduled_time / timezone 语义统一为「目标市场当地墙钟 + IANA 时区」
 *   3. 历史行按原 timezone 精确回填 scheduled_at_utc（含夏令时），market_city 能识别则回填
 *   4. 只加列与回填，不删除任何业务数据
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import "../public/assets/js/social/tz.js";

const TZ = globalThis.SocialTZ;

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function ensureColumn(db, table, column, ddl, applied) {
  if (hasColumn(db, table, column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  applied.push(`${table}.${column}`);
  return true;
}

const STATIC_SQL = `ALTER TABLE social_post_schedules ADD COLUMN market_city TEXT NOT NULL DEFAULT '';
ALTER TABLE social_post_schedules ADD COLUMN scheduled_at_utc TEXT;
CREATE INDEX IF NOT EXISTS idx_social_schedules_utc
  ON social_post_schedules(member_id, scheduled_at_utc);`;

// 历史行回填：按原 timezone 精确换算；无法识别的时区按北京时间处理。
export function backfillScheduleUtc(db) {
  const rows = db.prepare(
    `SELECT id, scheduled_date, scheduled_time, timezone, market_city
       FROM social_post_schedules
      WHERE scheduled_at_utc IS NULL AND scheduled_date IS NOT NULL AND scheduled_date != ''`
  ).all();
  let count = 0;
  const update = db.prepare(
    "UPDATE social_post_schedules SET scheduled_at_utc = ?, market_city = ?, timezone = ? WHERE id = ?"
  );
  for (const row of rows) {
    const time = row.scheduled_time || "09:00";
    let iana = row.timezone || "Asia/Shanghai";
    let city = row.market_city || "";
    if (!city) {
      const hit = Object.values(TZ.MARKET_CITY_MAP).find((c) => c.iana === iana);
      if (hit) city = hit.key;
    }
    let r = TZ.wallToUtc(row.scheduled_date, time, iana);
    if (r.error || r.nonexistent) {
      iana = "Asia/Shanghai";
      city = "";
      r = TZ.wallToUtc(row.scheduled_date, time, iana);
    }
    if (r.error) continue;
    update.run(r.utc, city, iana, row.id);
    count++;
  }
  return count;
}

export function runMigrationV4(db) {
  const applied = [];
  const errors = [];
  let utcBackfilled = 0;
  try {
    db.exec("BEGIN");
    ensureColumn(db, "social_post_schedules", "market_city", "market_city TEXT NOT NULL DEFAULT ''", applied);
    ensureColumn(db, "social_post_schedules", "scheduled_at_utc", "scheduled_at_utc TEXT", applied);
    utcBackfilled = backfillScheduleUtc(db);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_social_schedules_utc
      ON social_post_schedules(member_id, scheduled_at_utc)`);
    db.exec("COMMIT");
    return { ok: true, applied, utcBackfilled, errors };
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, applied, utcBackfilled, errors };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(STATIC_SQL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationV4(db);
  if (!result.ok) {
    console.error("[migrate-social-studio-v4] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-studio-v4] 完成");
  console.log("[migrate-social-studio-v4] 新增列:", result.applied.join(", ") || "（已存在）");
  console.log("[migrate-social-studio-v4] 回填 UTC 排期:", result.utcBackfilled);
}
