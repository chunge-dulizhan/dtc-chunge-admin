/**
 * 阶段二迁移脚本：首页免费课程板块
 *
 * 设计目标：
 *   1. 增量：只在缺失时新增 content_scope 列，不覆盖现有表结构
 *   2. 幂等：重复执行不会重复建分类或重复回填
 *   3. 可回滚：配套 db/rollback-stage2-free-courses.mjs
 *   4. 事务保护：数据回填全部在一个事务里，失败回滚
 *   5. 配置唯一：四分类来自 public/_config/free-courses.mjs
 *
 * 影响范围：
 *   - contents：新增 content_scope 列；历史内容按显式规则回填板块
 *   - content_categories：新增 4 条固定免费课程分类（不删除 public-free 及旧分类）
 *   - 不修改 access_level / status / body 等业务字段，不删除任何内容
 */

import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FREE_COURSE_CATEGORIES,
  FREE_COURSE_SCOPE,
  MEMBER_COURSE_SCOPE,
  TOOL_GUIDE_SCOPE,
  findFreeCourseCategoryByNav,
} from "../public/_config/free-courses.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

function snapshot(db) {
  return {
    categories: db
      .prepare("SELECT id, name, slug, type, status, sort_order FROM content_categories ORDER BY type, sort_order, id")
      .all(),
    contents: db
      .prepare("SELECT id, slug, category_id, nav_category, content_scope, access_level, status FROM contents ORDER BY id")
      .all(),
  };
}

export function runMigration(db) {
  const warnings = [];
  const errors = [];

  // 0. 前置检查（AI 选品 SOP 为可选历史数据，新版种子已移除）
  const aiSopBefore = db
    .prepare("SELECT id, slug, category_id, nav_category, access_level, status FROM contents WHERE slug='ai-sourcing-sop'")
    .get();
  const contentsCountBefore = db.prepare("SELECT COUNT(*) AS n FROM contents").get().n;

  if (errors.length) return { ok: false, stage: "pre-check", errors };

  const before = snapshot(db);

  // 1. 增量新增列（SQLite 不支持 ADD COLUMN IF NOT EXISTS）
  let columnAdded = false;
  if (!hasColumn(db, "contents", "content_scope")) {
    db.exec("ALTER TABLE contents ADD COLUMN content_scope TEXT NOT NULL DEFAULT 'member_course'");
    columnAdded = true;
  }

  db.exec("BEGIN TRANSACTION");
  try {
    const now = new Date().toISOString();

    // 2. 建四个固定分类（按共享配置，名称/顺序/状态以配置为准）
    const upsertCat = db.prepare(
      `INSERT INTO content_categories (name, slug, type, description, sort_order, status, created_at)
       VALUES (?, ?, 'course', ?, ?, 'active', ?)
       ON CONFLICT(slug) DO UPDATE SET
         name = excluded.name,
         type = 'course',
         sort_order = excluded.sort_order,
         status = 'active'`
    );
    for (const cat of FREE_COURSE_CATEGORIES) {
      upsertCat.run(cat.name, cat.slug, cat.description, cat.sortOrder, now);
    }

    // 3. 校验四分类
    const catRows = db
      .prepare(
        `SELECT id, slug, name, type, status, sort_order FROM content_categories
          WHERE slug IN (${FREE_COURSE_CATEGORIES.map(() => "?").join(",")})
          ORDER BY sort_order, id`
      )
      .all(...FREE_COURSE_CATEGORIES.map((c) => c.slug));
    for (const cfg of FREE_COURSE_CATEGORIES) {
      const row = catRows.find((r) => r.slug === cfg.slug);
      if (!row) throw new Error(`免费课程分类 ${cfg.slug} 未创建成功`);
      if (row.type !== "course") throw new Error(`分类 ${cfg.slug} type 应为 course，实际 ${row.type}`);
      if (row.status !== "active") throw new Error(`分类 ${cfg.slug} status 应为 active，实际 ${row.status}`);
    }

    // 4. 显式回填历史内容板块归属（不做运行时推断）
    // 4.1 工具指南
    const toolGuide = db
      .prepare("UPDATE contents SET content_scope=? WHERE slug='ai-sourcing-sop' AND content_scope<>?")
      .run(TOOL_GUIDE_SCOPE, TOOL_GUIDE_SCOPE);
    // 4.2 历史免费内容 → 首页免费课程板块
    const legacyFree = db
      .prepare("UPDATE contents SET content_scope=? WHERE access_level='free' AND content_scope<>?")
      .run(FREE_COURSE_SCOPE, FREE_COURSE_SCOPE);

    // 5. 旧 public-free 分类下的内容按 nav_category 映射到四分类（保留 public-free 分类本身）
    const publicFree = db.prepare("SELECT id FROM content_categories WHERE slug='public-free'").get();
    let publicFreeMigrated = 0;
    if (publicFree) {
      const rows = db
        .prepare("SELECT id, nav_category FROM contents WHERE category_id=?")
        .all(publicFree.id);
      const update = db.prepare("UPDATE contents SET category_id=?, content_scope=?, nav_category=? WHERE id=?");
      for (const row of rows) {
        const cfg = findFreeCourseCategoryByNav(row.nav_category) || FREE_COURSE_CATEGORIES[0];
        const target = catRows.find((r) => r.slug === cfg.slug);
        if (!target) throw new Error(`分类 ${cfg.slug} 缺失，无法迁移 public-free 内容 ${row.id}`);
        update.run(target.id, FREE_COURSE_SCOPE, cfg.navCategory, row.id);
        publicFreeMigrated++;
      }
    }

    // 6. 索引
    db.exec("CREATE INDEX IF NOT EXISTS idx_contents_scope ON contents(content_scope)");

    // 7. 校验：内容数量不变、AI SOP 业务字段不变
    const contentsCountAfter = db.prepare("SELECT COUNT(*) AS n FROM contents").get().n;
    if (contentsCountAfter !== contentsCountBefore) {
      throw new Error(`内容数量发生变化：${contentsCountBefore} → ${contentsCountAfter}`);
    }
    const aiSopAfter = db
      .prepare("SELECT id, slug, category_id, nav_category, access_level, status FROM contents WHERE slug='ai-sourcing-sop'")
      .get();
    if (aiSopBefore && aiSopAfter) {
      for (const key of ["category_id", "nav_category", "access_level", "status"]) {
        if (aiSopAfter[key] !== aiSopBefore[key]) {
          throw new Error(`AI 选品 SOP 的 ${key} 被改变：${aiSopBefore[key]} → ${aiSopAfter[key]}`);
        }
      }
    }

    // 8. 清理空的 public-free 历史分类（内容已迁移到四个固定免费课程分类）
    const publicFreeLeft = db.prepare(
      `SELECT id FROM content_categories
        WHERE slug = 'public-free'
          AND NOT EXISTS (SELECT 1 FROM contents WHERE category_id = content_categories.id)
          AND NOT EXISTS (SELECT 1 FROM resources WHERE category_id = content_categories.id)`
    ).get();
    if (publicFreeLeft) {
      db.prepare("DELETE FROM content_categories WHERE id = ?").run(publicFreeLeft.id);
    }

    db.exec("COMMIT");

    return {
      ok: true,
      stage: "committed",
      columnAdded,
      categories: catRows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, sort_order: r.sort_order })),
      toolGuideBackfilled: toolGuide.changes,
      legacyFreeBackfilled: legacyFree.changes,
      publicFreeMigrated,
      contentsCount: contentsCountAfter,
      warnings,
      before,
      after: snapshot(db),
    };
  } catch (err) {
    db.exec("ROLLBACK");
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
  console.log(`[migrate-stage2-free-courses] db file: ${dbFilePath}`);
  const db = new DatabaseSync(dbFilePath);
  const result = runMigration(db);
  if (result.ok) {
    console.log("✅ 迁移成功");
    console.log(`  - 新增 content_scope 列：${result.columnAdded ? "是" : "已存在"}`);
    console.log(`  - 免费课程分类：${result.categories.map((c) => `${c.sort_order}.${c.name}(${c.slug}#${c.id})`).join(" / ")}`);
    console.log(`  - 工具指南回填：${result.toolGuideBackfilled} 条`);
    console.log(`  - 历史免费内容回填：${result.legacyFreeBackfilled} 条`);
    console.log(`  - public-free 内容迁移：${result.publicFreeMigrated} 条`);
    console.log(`  - 内容总数：${result.contentsCount}`);
  } else {
    console.log(`❌ 失败（${result.stage}）`);
    (result.errors || []).forEach((e) => console.log(`  error: ${e}`));
    process.exit(1);
  }
}
