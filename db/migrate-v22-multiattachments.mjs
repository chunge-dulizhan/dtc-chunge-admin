/**
 * V2.2 补充优化迁移：多附件支持
 *
 * 设计目标：
 *   1. 增量、幂等、事务保护
 *   2. content_files 去掉 content_id 的 UNIQUE 约束 → 一门课程可多附件
 *   3. 新增 resource_files 表 → 运营资料库多附件
 *   4. 保留所有历史附件行与 R2 文件关联
 *   5. 可重跑、不会破坏已迁移库
 *
 * 影响范围：
 *   - content_files：重建表，同内容复制全部旧行，只把 content_id 从 UNIQUE 改为普通索引
 *   - resource_files：全新建表（运营资料库多附件）
 *   - 不动 resources / contents / content_categories 任何一行
 */

import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const CONTENT_FILES_NEW_DDL = `CREATE TABLE content_files_v22 (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  content_id INTEGER NOT NULL REFERENCES contents(id) ON DELETE CASCADE,
  file_key   TEXT    NOT NULL,
  file_name  TEXT    NOT NULL,
  file_type  TEXT,
  file_size  INTEGER,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL,
  updated_at TEXT    NOT NULL
)`;

const RESOURCE_FILES_DDL = `CREATE TABLE resource_files (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  resource_id INTEGER NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  file_key    TEXT    NOT NULL,
  file_name   TEXT    NOT NULL,
  file_type   TEXT,
  file_size   INTEGER,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
)`;

function getIndexes(db, table) {
  return db.prepare(`PRAGMA index_list(${table})`).all();
}

function indexColumns(db, idxName) {
  return db.prepare(`PRAGMA index_info(${idxName})`).all();
}

function tableInfo(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all();
}

function tableExists(db, name) {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
  return !!rows;
}

export function runMigration(db) {
  const warnings = [];
  const errors = [];

  // 前置检查
  if (!tableExists(db, "content_files")) {
    return { ok: false, stage: "pre-check", errors: ["content_files 表不存在"] };
  }
  if (!tableExists(db, "resources")) {
    return { ok: false, stage: "pre-check", errors: ["resources 表不存在（请先跑阶段四迁移）"] };
  }

  // 检测 content_files.content_id 是否还有 UNIQUE
  let contentFilesNeedRebuild = false;
  try {
    const indexes = getIndexes(db, "content_files");
    // SQLite 会自动给 UNIQUE 列建隐式索引；查找唯一索引中唯一列是 content_id 的
    const contentIdUnique = indexes.find((i) => {
      if (!i.unique) return false;
      const cols = indexColumns(db, i.name);
      return cols.length === 1 && cols[0].name === "content_id";
    });
    if (contentIdUnique) contentFilesNeedRebuild = true;
  } catch (err) {
    warnings.push(`无法判断 content_files 索引状态：${err.message}`);
    contentFilesNeedRebuild = true; // 保守重建
  }

  // 检测 resource_files 是否已存在
  const resourceFilesExists = tableExists(db, "resource_files");

  // 备份 content_files 行数（校验用）
  let contentFilesCountBefore = null;
  if (contentFilesNeedRebuild) {
    contentFilesCountBefore = db.prepare("SELECT COUNT(*) AS n FROM content_files").get().n;
  }

  db.exec("BEGIN TRANSACTION");
  try {
    const now = new Date().toISOString();
    let rebuiltContentFiles = false;
    let createdResourceFiles = false;

    // 1. 重建 content_files（去掉 content_id UNIQUE）
    if (contentFilesNeedRebuild) {
      db.exec(CONTENT_FILES_NEW_DDL);
      // 列映射：content_files 旧表可能没有 sort_order
      const oldCols = tableInfo(db, "content_files").map((c) => c.name);
      const mapping = [
        ["id", "id"],
        ["content_id", "content_id"],
        ["file_key", "file_key"],
        ["file_name", "file_name"],
        ["file_type", "file_type"],
        ["file_size", "file_size"],
        ["sort_order", oldCols.includes("sort_order") ? "sort_order" : "0"],
        ["created_at", "created_at"],
        ["updated_at", "updated_at"],
      ];
      const insertCols = mapping.map(([c]) => c).join(", ");
      const selectCols = mapping.map(([, s]) => s).join(", ");
      db.exec(`INSERT INTO content_files_v22 (${insertCols}) SELECT ${selectCols} FROM content_files`);
      db.exec("DROP TABLE content_files");
      db.exec("ALTER TABLE content_files_v22 RENAME TO content_files");
      rebuiltContentFiles = true;

      // 重建索引（不再给 content_id 加 UNIQUE，只普通索引）
      db.exec("CREATE INDEX IF NOT EXISTS idx_content_files_content_id ON content_files(content_id, sort_order, id)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_content_files_file_key ON content_files(file_key)");

      // 校验行数不变
      const countAfter = db.prepare("SELECT COUNT(*) AS n FROM content_files").get().n;
      if (countAfter !== contentFilesCountBefore) {
        throw new Error(`content_files 行数变化：${contentFilesCountBefore} → ${countAfter}`);
      }
    }

    // 2. 新建 resource_files（幂等）
    if (!resourceFilesExists) {
      db.exec(RESOURCE_FILES_DDL);
      db.exec("CREATE INDEX IF NOT EXISTS idx_resource_files_resource_id ON resource_files(resource_id, sort_order, id)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_resource_files_file_key ON resource_files(file_key)");
      createdResourceFiles = true;
    } else {
      // 确保索引存在
      db.exec("CREATE INDEX IF NOT EXISTS idx_resource_files_resource_id ON resource_files(resource_id, sort_order, id)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_resource_files_file_key ON resource_files(file_key)");
    }

    db.exec("COMMIT");

    return {
      ok: true,
      stage: "committed",
      rebuiltContentFiles,
      createdResourceFiles,
      contentFilesCount: db.prepare("SELECT COUNT(*) AS n FROM content_files").get().n,
      resourceFilesCount: resourceFilesExists
        ? db.prepare("SELECT COUNT(*) AS n FROM resource_files").get().n
        : 0,
      warnings,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch { /* 可能尚未开始 */ }
    return { ok: false, stage: "rolled_back", errors: [err.message], warnings, error: err.stack };
  }
}

/* ============ 独立脚本运行 ============ */

const invokedAsScript =
  typeof process !== "undefined" &&
  process.argv &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  const dbFilePath = process.argv[2] || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  console.log(`[migrate-v22-multiattachments] db file: ${dbFilePath}`);
  const db = new DatabaseSync(dbFilePath);
  const result = runMigration(db);
  if (result.ok) {
    console.log("✅ 迁移成功");
    console.log(`  - content_files 重建（去 UNIQUE）：${result.rebuiltContentFiles ? "是" : "否（已就绪）"}`);
    console.log(`  - resource_files 新建：${result.createdResourceFiles ? "是" : "否（已存在）"}`);
    console.log(`  - content_files 行数：${result.contentFilesCount}（未改历史）`);
  } else {
    console.log(`❌ 失败（${result.stage}）`);
    (result.errors || []).forEach((e) => console.log(`  error: ${e}`));
    process.exit(1);
  }
}
