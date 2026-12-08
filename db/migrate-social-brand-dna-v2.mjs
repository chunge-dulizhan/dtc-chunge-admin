/**
 * Brand DNA V2 数据迁移：V1 JSON → V2 12 模块结构
 *
 * 不新增主表，只转换 social_brand_dna.data 的字段 key/状态/来源类型。
 * 迁移前把原始数据写入 social_brand_dna_v2_backup，可回滚。
 * 幂等：version >= 2 的行直接跳过。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BRAND_DNA_SCHEMA_VERSION,
  BRAND_DNA_SOURCE_TYPES,
  migrateBrandDnaV1ToV2,
  normalizeSourceType,
} from "../public/_server/brand-dna.mjs";

const DDL = `
CREATE TABLE IF NOT EXISTS social_brand_dna_v2_backup (
  brand_id    INTEGER PRIMARY KEY,
  data        TEXT    NOT NULL,
  backed_up_at TEXT   NOT NULL
);

CREATE TABLE IF NOT EXISTS social_brand_sources_v2_backup (
  id          TEXT    PRIMARY KEY,
  source_type TEXT    NOT NULL,
  backed_up_at TEXT   NOT NULL
);
`;

export function runMigrationBrandDnaV2(db, options) {
  const opts = options || {};
  const dryRun = Boolean(opts.dryRun);
  const applied = [];
  const errors = [];
  const report = { brands_scanned: 0, brands_migrated: 0, brands_skipped: 0, sources_updated: 0 };
  try {
    if (!dryRun) {
      db.exec("BEGIN");
      db.exec(DDL);
    }
    const rows = db.prepare("SELECT brand_id, member_id, data, created_at, updated_at FROM social_brand_dna").all();
    const now = new Date().toISOString();
    const insertBackup = dryRun ? null : db.prepare(
      "INSERT INTO social_brand_dna_v2_backup (brand_id, data, backed_up_at) VALUES (?, ?, ?) ON CONFLICT(brand_id) DO NOTHING"
    );
    const updateDna = dryRun ? null : db.prepare(
      "UPDATE social_brand_dna SET data = ?, updated_at = ? WHERE brand_id = ? AND member_id = ?"
    );
    for (const row of rows) {
      report.brands_scanned += 1;
      let parsed = null;
      try {
        parsed = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== "object" || !parsed.fields) {
        report.brands_skipped += 1;
        continue;
      }
      const version = Number(parsed.version || (parsed.meta && parsed.meta.schema_version) || 1);
      if (version >= BRAND_DNA_SCHEMA_VERSION) {
        report.brands_skipped += 1;
        continue;
      }
      const fields = migrateBrandDnaV1ToV2(parsed.fields);
      const data = JSON.stringify({
        version: BRAND_DNA_SCHEMA_VERSION,
        fields,
        meta: { ...(parsed.meta || {}), schema_version: BRAND_DNA_SCHEMA_VERSION, migrated_at: now },
      });
      if (!dryRun) {
        insertBackup.run(row.brand_id, row.data, now);
        updateDna.run(data, now, row.brand_id, row.member_id);
      }
      report.brands_migrated += 1;
    }

    const sourceRows = db.prepare("SELECT id, source_type FROM social_brand_sources").all();
    const backupSource = dryRun ? null : db.prepare(
      "INSERT INTO social_brand_sources_v2_backup (id, source_type, backed_up_at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING"
    );
    const updateSource = dryRun ? null : db.prepare("UPDATE social_brand_sources SET source_type = ?, updated_at = ? WHERE id = ?");
    for (const source of sourceRows) {
      const next = normalizeSourceType(source.source_type);
      if (!BRAND_DNA_SOURCE_TYPES.includes(next) || next === source.source_type) continue;
      if (!dryRun) {
        backupSource.run(source.id, source.source_type, now);
        updateSource.run(next, now, source.id);
      }
      report.sources_updated += 1;
    }

    if (!dryRun) db.exec("COMMIT");
    applied.push("social_brand_dna(v2 data)", "social_brand_sources(v2 types)");
    return { ok: true, applied, errors, report };
  } catch (err) {
    if (!dryRun) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, applied, errors, report };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(DDL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationBrandDnaV2(db, { dryRun: process.argv.includes("--dry-run") });
  if (!result.ok) {
    console.error("[migrate-social-brand-dna-v2] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-brand-dna-v2] 完成");
  console.log("[migrate-social-brand-dna-v2] 报告:", JSON.stringify(result.report));
  console.log("[migrate-social-brand-dna-v2] 数据库:", dbFile);
}
