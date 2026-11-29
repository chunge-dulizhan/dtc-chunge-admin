/**
 * 免费课程页分类结构优化 V1.0 回滚脚本
 *
 * 执行内容：
 *   1. 删除 13 个专题分类及其关联记录
 *   2. 删除多对多关联表 content_category_links
 *
 * 不影响：contents 文章本体、四个固定免费课程分类、会员课程与会员页面。
 * 注意：回滚会一并清除后台已维护的专题关联，仅用于本地/预发环境撤销本次改造。
 *
 * 用法：
 *   node db/rollback-free-course-topics.mjs <sqlite 文件路径>
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FREE_COURSE_TOPIC_SLUGS } from "../public/_config/free-courses.mjs";

export function runRollback(db) {
  db.exec("BEGIN");
  try {
    const placeholders = FREE_COURSE_TOPIC_SLUGS.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT id, slug FROM content_categories WHERE slug IN (${placeholders})`)
      .all(...FREE_COURSE_TOPIC_SLUGS);

    let removedLinks = 0;
    if (rows.length) {
      const ids = rows.map((r) => r.id);
      const idPlaceholders = ids.map(() => "?").join(",");
      removedLinks = Number(
        db.prepare(`DELETE FROM content_category_links WHERE category_id IN (${idPlaceholders})`).run(...ids).changes
      ) || 0;
      db.prepare(`DELETE FROM content_categories WHERE id IN (${idPlaceholders})`).run(...ids);
    }

    db.exec("DROP INDEX IF EXISTS idx_category_links_category");
    db.exec("DROP TABLE IF EXISTS content_category_links");

    db.exec("COMMIT");
    return { ok: true, removedCategories: rows.map((r) => r.slug), removedLinks };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务可能尚未开始 */
    }
    return { ok: false, errors: [err.message], error: err.stack };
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
  console.log(`[rollback-free-course-topics] db file: ${dbFilePath}`);
  const db = new DatabaseSync(dbFilePath);
  const result = runRollback(db);
  if (result.ok) {
    console.log("✅ 回滚完成");
    console.log(`  - 删除专题分类：${result.removedCategories.length ? result.removedCategories.join(", ") : "无"}`);
    console.log(`  - 删除关联记录：${result.removedLinks} 条`);
  } else {
    console.log("❌ 回滚失败");
    (result.errors || []).forEach((e) => console.log(`  error: ${e}`));
    process.exit(1);
  }
}
