/**
 * 阶段四回滚脚本：运营资料库（六固定分类 + resources 表结构扩展）
 *
 * 安全策略：
 *   - 只有当六个固定分类下没有任何资料时才删除分类，避免资料分类归属丢失
 *   - resources 表恢复旧结构（file_key / file_name NOT NULL、无阶段四新列）的前提是：
 *     所有资料行都有 file_key 且 file_name（即没有图文教程），否则跳过重建并给出警告
 *   - 不删除任何资料行、不删除 sop / prompt 等历史 resource 分类、不触碰 R2 文件
 */

import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RESOURCE_LIBRARY_CATEGORIES } from "../public/_config/resource-library.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const OLD_TABLE_DDL = `CREATE TABLE resources_stage4_rollback (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  title        TEXT    NOT NULL,
  description  TEXT,
  file_key     TEXT    NOT NULL,
  file_name    TEXT    NOT NULL,
  file_type    TEXT,
  file_size    INTEGER,
  category_id  INTEGER REFERENCES content_categories(id),
  access_level TEXT    NOT NULL DEFAULT 'member',
  status       TEXT    NOT NULL DEFAULT 'draft',
  version      TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL
)`;

function tableInfo(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all();
}

export function runRollback(db) {
  const removed = [];
  const skipped = [];
  const warnings = [];
  const errors = [];

  const cols = tableInfo(db, "resources");
  if (!cols.length) return { ok: false, removed, skipped, warnings, errors: ["resources 表不存在"] };
  const colNames = new Set(cols.map((c) => c.name));

  // 有图文教程或无文件资料时，恢复到 file_key NOT NULL 会破坏数据，禁止重建
  const unsafe = colNames.has("resource_type")
    ? db.prepare("SELECT COUNT(*) AS n FROM resources WHERE resource_type='article' OR file_key IS NULL OR file_name IS NULL").get().n
    : db.prepare("SELECT COUNT(*) AS n FROM resources WHERE file_key IS NULL OR file_name IS NULL").get().n;

  db.exec("BEGIN TRANSACTION");
  try {
    // 1. 删除未被使用的六分类
    for (const cat of RESOURCE_LIBRARY_CATEGORIES) {
      const row = db.prepare("SELECT id, slug FROM content_categories WHERE slug = ?").get(cat.slug);
      if (!row) {
        skipped.push(`${cat.slug}: 不存在`);
        continue;
      }
      const used = db.prepare("SELECT COUNT(*) AS n FROM resources WHERE category_id = ?").get(row.id).n;
      if (used > 0) {
        skipped.push(`${cat.slug}: ${used} 条资料仍在使用，已跳过`);
        continue;
      }
      db.prepare("DELETE FROM content_categories WHERE id = ?").run(row.id);
      removed.push(cat.slug);
    }

    // 2. 恢复 resources 旧结构（仅当数据兼容时）
    let rebuilt = false;
    if (colNames.has("slug") || colNames.has("resource_type")) {
      if (unsafe > 0) {
        warnings.push(`存在 ${unsafe} 条图文教程或无文件资料，跳过表结构恢复（保留新列）`);
      } else {
        db.exec(OLD_TABLE_DDL);
        db.exec(
          `INSERT INTO resources_stage4_rollback
             (id, title, description, file_key, file_name, file_type, file_size, category_id, access_level, status, version, sort_order, created_at, updated_at)
           SELECT id, title, description, file_key, file_name, file_type, file_size, category_id, access_level, status, version, sort_order, created_at, updated_at
           FROM resources`
        );
        db.exec("DROP TABLE resources");
        db.exec("ALTER TABLE resources_stage4_rollback RENAME TO resources");
        rebuilt = true;
      }
    }

    // 3. 索引（两条路径统一补齐，保持与原 schema 一致）
    db.exec("CREATE INDEX IF NOT EXISTS idx_resources_status ON resources(status)");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_resources_file_key ON resources(file_key)");
    if (rebuilt) {
      // 旧结构不带 slug / category 索引，显式丢弃可能残留的 slug 索引由 DROP TABLE 一并处理
    }

    db.exec("COMMIT");
    return { ok: true, removed, skipped, warnings, rebuilt, errors };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务可能尚未开始 */
    }
    errors.push(String((error && error.message) || error));
    return { ok: false, removed, skipped, warnings, errors };
  }
}

const invokedAsScript =
  typeof process !== "undefined" &&
  process.argv &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  const dbPath = process.argv[2] || join(__dirname, "..", ".dev-data", "chunge.sqlite");
  console.log(`[rollback-stage4-resources] db file: ${dbPath}`);
  const db = new DatabaseSync(dbPath);
  const result = runRollback(db);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
