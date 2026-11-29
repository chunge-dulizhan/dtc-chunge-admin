/**
 * 阶段四迁移脚本：运营资料库（六固定分类 + resources 表结构扩展）
 *
 * 设计目标：
 *   1. 增量：只在缺失时新增列 / 重建表，不改动任何已有资料行数据
 *   2. 幂等：重复执行不会重复建分类或重复重建表
 *   3. 可回滚：配套 db/rollback-stage4-resources.mjs
 *   4. 事务保护：结构变更与分类创建全在一个事务里，失败回滚
 *   5. 配置唯一：六分类来自 public/_config/resource-library.mjs
 *
 * 影响范围：
 *   - resources：新增 slug / resource_type / cover_image / excerpt / body / tags 列；
 *     file_key、file_name 由 NOT NULL 放宽为可空（图文教程无文件，需重建表实现）；
 *     新增 idx_resources_slug 唯一索引（NULL 不冲突）与 idx_resources_category 索引
 *   - content_categories：确保 res-market ~ res-tools 六条 type='resource' 固定分类存在
 *   - 不修改历史资料行的 file_key / file_name / category_id / access_level / status
 *   - 不删除 sop / prompt 等已有 resource 分类，不删除任何内容与文件关联
 */

import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  RESOURCE_LIBRARY_CATEGORIES,
  RESOURCE_LIBRARY_CATEGORY_SLUGS,
} from "../public/_config/resource-library.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 阶段四新增列（ALTER 路径逐列补齐；slug 的唯一性由唯一索引保证） */
const NEW_COLUMNS = [
  { name: "slug", ddl: "ALTER TABLE resources ADD COLUMN slug TEXT" },
  { name: "resource_type", ddl: "ALTER TABLE resources ADD COLUMN resource_type TEXT NOT NULL DEFAULT 'file'" },
  { name: "cover_image", ddl: "ALTER TABLE resources ADD COLUMN cover_image TEXT" },
  { name: "excerpt", ddl: "ALTER TABLE resources ADD COLUMN excerpt TEXT" },
  { name: "body", ddl: "ALTER TABLE resources ADD COLUMN body TEXT" },
  { name: "tags", ddl: "ALTER TABLE resources ADD COLUMN tags TEXT" },
];

/** 重建后的 resources 完整结构（file_key / file_name 可空） */
const NEW_TABLE_DDL = `CREATE TABLE resources_stage4 (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT    NOT NULL,
  slug          TEXT,
  description   TEXT,
  excerpt       TEXT,
  body          TEXT,
  resource_type TEXT    NOT NULL DEFAULT 'file',
  cover_image   TEXT,
  tags          TEXT,
  file_key      TEXT,
  file_name     TEXT,
  file_type     TEXT,
  file_size     INTEGER,
  category_id   INTEGER REFERENCES content_categories(id),
  access_level  TEXT    NOT NULL DEFAULT 'member',
  status        TEXT    NOT NULL DEFAULT 'draft',
  version       TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
)`;

function tableInfo(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all();
}

function snapshotResources(db) {
  return db
    .prepare("SELECT id, title, file_key, file_name, category_id, access_level, status FROM resources ORDER BY id")
    .all();
}

export function runMigration(db) {
  const warnings = [];
  const errors = [];

  const beforeCols = tableInfo(db, "resources");
  if (!beforeCols.length) {
    return { ok: false, stage: "pre-check", errors: ["resources 表不存在"] };
  }
  const colMap = new Map(beforeCols.map((c) => [c.name, c]));
  const missingCols = NEW_COLUMNS.filter((c) => !colMap.has(c.name)).map((c) => c.name);
  // file_key / file_name 仍为 NOT NULL 时，必须通过重建表放宽约束
  const needRebuild =
    (colMap.get("file_key") && colMap.get("file_key").notnull === 1) ||
    (colMap.get("file_name") && colMap.get("file_name").notnull === 1);

  const countBefore = db.prepare("SELECT COUNT(*) AS n FROM resources").get().n;
  const rowsBefore = snapshotResources(db);
  const catSlugs = RESOURCE_LIBRARY_CATEGORY_SLUGS;
  const catsBefore = db
    .prepare(`SELECT slug FROM content_categories WHERE slug IN (${catSlugs.map(() => "?").join(",")})`)
    .all(...catSlugs)
    .map((r) => r.slug);

  db.exec("BEGIN TRANSACTION");
  try {
    const now = new Date().toISOString();
    let rebuilt = false;
    const columnsAdded = [];

    if (needRebuild) {
      // 1. 重建表：放宽 file_key / file_name 约束并一次性补齐新列
      db.exec(NEW_TABLE_DDL);
      const oldColNames = new Set(beforeCols.map((c) => c.name));
      // 新表列 → 旧表取值（旧表缺失的新列用默认值常量）
      const mapping = [
        ["id", "id"],
        ["title", "title"],
        ["slug", oldColNames.has("slug") ? "slug" : "NULL"],
        ["description", "description"],
        ["excerpt", oldColNames.has("excerpt") ? "excerpt" : "NULL"],
        ["body", oldColNames.has("body") ? "body" : "NULL"],
        ["resource_type", oldColNames.has("resource_type") ? "resource_type" : "'file'"],
        ["cover_image", oldColNames.has("cover_image") ? "cover_image" : "NULL"],
        ["tags", oldColNames.has("tags") ? "tags" : "NULL"],
        ["file_key", "file_key"],
        ["file_name", "file_name"],
        ["file_type", "file_type"],
        ["file_size", "file_size"],
        ["category_id", "category_id"],
        ["access_level", "access_level"],
        ["status", "status"],
        ["version", "version"],
        ["sort_order", "sort_order"],
        ["created_at", "created_at"],
        ["updated_at", "updated_at"],
      ];
      const insertCols = mapping.map(([c]) => c).join(", ");
      const selectCols = mapping.map(([, s]) => s).join(", ");
      db.exec(`INSERT INTO resources_stage4 (${insertCols}) SELECT ${selectCols} FROM resources`);
      db.exec("DROP TABLE resources");
      db.exec("ALTER TABLE resources_stage4 RENAME TO resources");
      rebuilt = true;
      for (const c of NEW_COLUMNS) {
        if (missingCols.includes(c.name)) columnsAdded.push(c.name);
      }
    } else {
      // 2. 增量补列（约束已放宽的库）
      for (const col of NEW_COLUMNS) {
        if (!colMap.has(col.name)) {
          db.exec(col.ddl);
          columnsAdded.push(col.name);
        }
      }
    }

    // 3. 索引（两条路径统一补齐）
    db.exec("CREATE INDEX IF NOT EXISTS idx_resources_status ON resources(status)");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_resources_file_key ON resources(file_key)");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_resources_slug ON resources(slug)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_resources_category ON resources(category_id)");

    // 4. 建六个固定分类（幂等 upsert；名称/顺序/状态以共享配置为准）
    const upsertCat = db.prepare(
      `INSERT INTO content_categories (name, slug, type, description, sort_order, status, created_at)
       VALUES (?, ?, 'resource', ?, ?, 'active', ?)
       ON CONFLICT(slug) DO UPDATE SET
         name = excluded.name,
         type = 'resource',
         description = excluded.description,
         sort_order = excluded.sort_order,
         status = 'active'`
    );
    for (const cat of RESOURCE_LIBRARY_CATEGORIES) {
      upsertCat.run(cat.label, cat.slug, cat.description, cat.sortOrder, now);
    }

    // 5. 校验六分类
    const catRows = db
      .prepare(
        `SELECT id, slug, name, type, status, sort_order FROM content_categories
          WHERE slug IN (${catSlugs.map(() => "?").join(",")})
          ORDER BY sort_order, id`
      )
      .all(...catSlugs);
    for (const cfg of RESOURCE_LIBRARY_CATEGORIES) {
      const row = catRows.find((r) => r.slug === cfg.slug);
      if (!row) throw new Error(`资料库分类 ${cfg.slug} 未创建成功`);
      if (row.type !== "resource") throw new Error(`分类 ${cfg.slug} type 应为 resource，实际 ${row.type}`);
      if (row.status !== "active") throw new Error(`分类 ${cfg.slug} status 应为 active，实际 ${row.status}`);
    }

    // 6. 校验表结构
    const afterCols = tableInfo(db, "resources");
    const afterMap = new Map(afterCols.map((c) => [c.name, c]));
    for (const col of NEW_COLUMNS) {
      if (!afterMap.has(col.name)) throw new Error(`resources.${col.name} 列缺失`);
    }
    if (afterMap.get("file_key").notnull !== 0) throw new Error("resources.file_key 仍为 NOT NULL");
    if (afterMap.get("file_name").notnull !== 0) throw new Error("resources.file_name 仍为 NOT NULL");

    // 7. 校验历史资料行不变
    const countAfter = db.prepare("SELECT COUNT(*) AS n FROM resources").get().n;
    if (countAfter !== countBefore) {
      throw new Error(`资料行数发生变化：${countBefore} → ${countAfter}`);
    }
    const rowsAfter = snapshotResources(db);
    for (const prev of rowsBefore) {
      const cur = rowsAfter.find((r) => r.id === prev.id);
      if (!cur) throw new Error(`资料 id=${prev.id} 丢失`);
      for (const key of ["title", "file_key", "file_name", "category_id", "access_level", "status"]) {
        if (cur[key] !== prev[key]) {
          throw new Error(`资料 id=${prev.id} 的 ${key} 被改变：${prev[key]} → ${cur[key]}`);
        }
      }
    }

    db.exec("COMMIT");

    return {
      ok: true,
      stage: "committed",
      rebuilt,
      columnsAdded,
      categories: catRows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, sort_order: r.sort_order })),
      categoriesCreated: catSlugs.filter((s) => !catsBefore.includes(s)),
      categoriesExisted: catsBefore,
      resourcesCount: countAfter,
      warnings,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务可能尚未开始 */
    }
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
  console.log(`[migrate-stage4-resources] db file: ${dbFilePath}`);
  const db = new DatabaseSync(dbFilePath);
  const result = runMigration(db);
  if (result.ok) {
    console.log("✅ 迁移成功");
    console.log(`  - 重建 resources 表：${result.rebuilt ? "是" : "否（结构已就绪）"}`);
    console.log(`  - 新增列：${result.columnsAdded.length ? result.columnsAdded.join(", ") : "无（均已存在）"}`);
    console.log(`  - 六分类：${result.categories.map((c) => `${c.sort_order}.${c.name}(${c.slug}#${c.id})`).join(" / ")}`);
    console.log(`  - 新建分类：${result.categoriesCreated.length ? result.categoriesCreated.join(", ") : "无（均已存在）"}`);
    console.log(`  - 资料行数：${result.resourcesCount}（未改动历史行）`);
  } else {
    console.log(`❌ 失败（${result.stage}）`);
    (result.errors || []).forEach((e) => console.log(`  error: ${e}`));
    process.exit(1);
  }
}
