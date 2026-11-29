/**
 * 免费课程页分类结构优化 V1.0 迁移：专题分类 + 多对多关联表
 *
 * 设计目标：
 *   1. 增量：只新增 content_category_links 表与 13 条 type='topic' 分类
 *   2. 幂等：重复执行不会重复建分类，也不会覆盖后台已改的名称/介绍/排序
 *   3. 无文章写入：13 个专题初始不关联任何文章，关联关系由后台维护
 *   4. 可回滚：配套 db/rollback-free-course-topics.mjs
 *
 * 不影响：
 *   - contents 表结构与现有文章数据（不复制、不迁移、不改正文）
 *   - 原有四个固定免费课程分类与四个公开栏目页
 *   - 会员课程、会员权限与会员页面
 *
 * 用法：
 *   node db/migrate-free-course-topics.mjs <sqlite 文件路径>
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FREE_COURSE_TOPICS, FREE_COURSE_TOPIC_SLUGS } from "../public/_config/free-courses.mjs";

export function runMigration(db) {
  const warnings = [];
  const errors = [];

  db.exec("BEGIN");
  try {
    // 1. 多对多关联表（内容 → 分类）
    db.exec(`CREATE TABLE IF NOT EXISTS content_category_links (
      content_id  INTEGER NOT NULL REFERENCES contents(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES content_categories(id) ON DELETE CASCADE,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT    NOT NULL,
      PRIMARY KEY (content_id, category_id)
    )`);
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_category_links_category ON content_category_links(category_id, sort_order)"
    );

    // 2. 按 slug 插入 13 个专题分类；已存在时保留后台维护的名称/介绍/排序
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO content_categories (name, slug, type, description, sort_order, status, created_at)
       VALUES (?, ?, 'topic', '', ?, 'active', ?)
       ON CONFLICT(slug) DO NOTHING`
    );
    const created = [];
    for (const topic of FREE_COURSE_TOPICS) {
      const existed = db.prepare("SELECT id FROM content_categories WHERE slug = ?").get(topic.slug);
      insert.run(topic.name, topic.slug, topic.sortOrder, now);
      if (!existed) created.push(topic.slug);
    }

    // 3. 校验 13 个专题均存在且为启用状态
    const placeholders = FREE_COURSE_TOPIC_SLUGS.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT id, slug, name, type, description, sort_order, status
           FROM content_categories WHERE slug IN (${placeholders}) ORDER BY sort_order, id`
      )
      .all(...FREE_COURSE_TOPIC_SLUGS);
    for (const slug of FREE_COURSE_TOPIC_SLUGS) {
      const row = rows.find((r) => r.slug === slug);
      if (!row) throw new Error(`专题分类 ${slug} 未创建成功`);
      if (row.type !== "topic") throw new Error(`专题分类 ${slug} type 应为 topic，实际 ${row.type}`);
      if (row.status !== "active") throw new Error(`专题分类 ${slug} status 应为 active，实际 ${row.status}`);
    }

    // 4. 关联表初始为空（不写入任何文章关联）
    const linkCount = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM content_category_links l
             JOIN content_categories c ON c.id = l.category_id
            WHERE c.slug IN (${placeholders})`
        )
        .get(...FREE_COURSE_TOPIC_SLUGS).n
    ) || 0;
    if (linkCount > 0) {
      warnings.push(`专题关联表已有 ${linkCount} 条记录（沿用现有数据，未做改动）`);
    }

    db.exec("COMMIT");

    return {
      ok: true,
      created,
      topics: rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, sort_order: r.sort_order })),
      linkCount,
      warnings,
      errors,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务可能尚未开始 */
    }
    return { ok: false, stage: "rolled_back", errors: [err.message], error: err.stack, warnings };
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
  console.log(`[migrate-free-course-topics] db file: ${dbFilePath}`);
  const db = new DatabaseSync(dbFilePath);
  const result = runMigration(db);
  if (result.ok) {
    console.log("✅ 迁移成功");
    console.log(`  - 新增专题分类：${result.created.length ? result.created.join(", ") : "无（均已存在）"}`);
    console.log(`  - 专题总数：${result.topics.length}`);
    result.topics.forEach((t) => console.log(`      ${t.sort_order}. ${t.name} (${t.slug}#${t.id})`));
    console.log(`  - 现有专题关联记录：${result.linkCount} 条`);
    result.warnings.forEach((w) => console.log(`  warning: ${w}`));
  } else {
    console.log(`❌ 失败（${result.stage}）`);
    (result.errors || []).forEach((e) => console.log(`  error: ${e}`));
    process.exit(1);
  }
}
