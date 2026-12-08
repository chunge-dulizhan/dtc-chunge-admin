/**
 * Brand DNA V2 回滚：从备份表恢复 V1 JSON 与来源类型
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function rollbackBrandDnaV2(db) {
  const errors = [];
  const restored = { brands: 0, sources: 0 };
  try {
    db.exec("BEGIN");
    const hasDnaBackup = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'social_brand_dna_v2_backup'"
    ).get();
    if (hasDnaBackup) {
      const rows = db.prepare("SELECT brand_id, data FROM social_brand_dna_v2_backup").all();
      const update = db.prepare("UPDATE social_brand_dna SET data = ?, updated_at = ? WHERE brand_id = ?");
      const now = new Date().toISOString();
      for (const row of rows) {
        update.run(row.data, now, row.brand_id);
        restored.brands += 1;
      }
      db.exec("DROP TABLE IF EXISTS social_brand_dna_v2_backup");
    }
    const hasSourceBackup = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'social_brand_sources_v2_backup'"
    ).get();
    if (hasSourceBackup) {
      const rows = db.prepare("SELECT id, source_type FROM social_brand_sources_v2_backup").all();
      const update = db.prepare("UPDATE social_brand_sources SET source_type = ? WHERE id = ?");
      for (const row of rows) {
        update.run(row.source_type, row.id);
        restored.sources += 1;
      }
      db.exec("DROP TABLE IF EXISTS social_brand_sources_v2_backup");
    }
    db.exec("COMMIT");
    return { ok: true, restored, errors };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, restored, errors };
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = rollbackBrandDnaV2(db);
  if (!result.ok) {
    console.error("[rollback-social-brand-dna-v2] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-brand-dna-v2] 完成:", JSON.stringify(result.restored));
  console.log("[rollback-social-brand-dna-v2] 数据库:", dbFile);
}
