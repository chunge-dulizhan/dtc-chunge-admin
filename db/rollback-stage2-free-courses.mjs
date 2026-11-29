/**
 * 阶段二回滚脚本：首页免费课程板块
 *
 * 安全原则：
 *   1. 不删除任何 contents 业务数据，只回退 content_scope 归属
 *   2. 四个免费课程分类只有在「没有任何内容引用」时才删除；有引用则保留并报告
 *   3. 不删除 public-free 及任何历史分类
 *   4. 不改动 access_level / status / body
 *
 * 运行：node db/rollback-stage2-free-courses.mjs [dbFilePath]
 */

import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FREE_COURSE_CATEGORIES, MEMBER_COURSE_SCOPE, FREE_COURSE_SCOPE } from "../public/_config/free-courses.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

export function runRollback(db) {
  const warnings = [];
  const errors = [];

  if (!hasColumn(db, "contents", "content_scope")) {
    return { ok: true, stage: "nothing_to_rollback", warnings: ["contents.content_scope 不存在，无需回滚"] };
  }

  const countBefore = db.prepare("SELECT COUNT(*) AS n FROM contents").get().n;
  const catIds = db
    .prepare(`SELECT id, slug FROM content_categories WHERE slug IN (${FREE_COURSE_CATEGORIES.map(() => "?").join(",")})`)
    .all(...FREE_COURSE_CATEGORIES.map((c) => c.slug));

  db.exec("BEGIN TRANSACTION");
  try {
    // 1. 回退板块归属（不动业务字段）
    const backfilled = db
      .prepare("UPDATE contents SET content_scope=? WHERE content_scope=?")
      .run(MEMBER_COURSE_SCOPE, FREE_COURSE_SCOPE);

    // 2. 仅删除无引用的四分类；有引用则保留
    const referencedStmt = db.prepare("SELECT COUNT(*) AS n FROM contents WHERE category_id = ?");
    const deleted = [];
    const kept = [];
    for (const cat of catIds) {
      const n = referencedStmt.get(cat.id).n;
      if (n > 0) {
        kept.push(`${cat.slug}(${n} 条内容引用)`);
        continue;
      }
      db.prepare("DELETE FROM content_categories WHERE id=?").run(cat.id);
      deleted.push(cat.slug);
    }

    const countAfter = db.prepare("SELECT COUNT(*) AS n FROM contents").get().n;
    if (countAfter !== countBefore) {
      throw new Error(`回滚导致内容数量变化：${countBefore} → ${countAfter}`);
    }

    db.exec("COMMIT");

    if (kept.length) warnings.push(`以下分类仍被内容引用，已保留：${kept.join("，")}`);
    return {
      ok: true,
      stage: "rolled_back",
      scopeBackfilled: backfilled.changes,
      categoriesDeleted: deleted,
      categoriesKept: kept,
      contentsCount: countAfter,
      warnings,
    };
  } catch (err) {
    db.exec("ROLLBACK");
    return { ok: false, stage: "rollback_failed", errors: [err.message], warnings, error: err.stack };
  }
}

const invokedAsScript =
  typeof process !== "undefined" &&
  process.argv &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  const dbFilePath = process.argv[2] || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  console.log(`[rollback-stage2-free-courses] db file: ${dbFilePath}`);
  const db = new DatabaseSync(dbFilePath);
  const result = runRollback(db);
  if (result.ok) {
    console.log(`✅ 回滚完成（${result.stage}）`);
    console.log(`  - 板块归属回退：${result.scopeBackfilled || 0} 条`);
    console.log(`  - 删除分类：${(result.categoriesDeleted || []).join(",") || "无"}`);
    console.log(`  - 保留分类：${(result.categoriesKept || []).join(",") || "无"}`);
    console.log(`  - 内容总数：${result.contentsCount ?? "未变更"}`);
    (result.warnings || []).forEach((w) => console.log(`  ⚠️ ${w}`));
  } else {
    console.log(`❌ 失败（${result.stage}）`);
    (result.errors || []).forEach((e) => console.log(`  error: ${e}`));
    process.exit(1);
  }
}
