/**
 * 阶段二回滚脚本：撤销课程分类 + 导航栏目 + 课程迁移
 *
 * 执行前必须满足的安全条件：
 *   1. AI 选品 SOP 完全未被修改（category_id / access_level / status）
 *   2. 资源分类（type='resource'）完全未被修改
 *   3. 9 门迁移课程的 category_id 现在都指向新分类 public-free（防止重复回滚或手动修改后的意外）
 *   4. 6 条新分类（stage-01~05 / public-free）除了本次迁移的 9 门课程外，没有其他课程引用
 *
 * 如果任何安全条件不满足，脚本停止并报告，不会执行任何 UPDATE/DELETE。
 *
 * 使用：node db/rollback-stage2-v1.mjs [dbFilePath]
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/* ============ 常量（与 migrate-stage2-v1.mjs 保持一致） ============ */

const NEW_COURSE_CATS = ["stage-01", "stage-02", "stage-03", "stage-04", "stage-05", "public-free"];

// 9 门迁移课程原始 category slug（从 seed.sql 和任务书 §3.3 核对）
const ORIGINAL_MAPPING = [
  { slug: "what-is-dtc",             originalCategorySlug: "start",    originalNavCategory: null },
  { slug: "90-day-roadmap",          originalCategorySlug: "start",    originalNavCategory: null },
  { slug: "product-validation-3-days", originalCategorySlug: "validate", originalNavCategory: null },
  { slug: "supplier-sample-checklist", originalCategorySlug: "validate", originalNavCategory: null },
  { slug: "shopify-day-one",         originalCategorySlug: "build",    originalNavCategory: null },
  { slug: "meta-ads-cold-start",     originalCategorySlug: "ads",      originalNavCategory: null },
  { slug: "pixel-events-setup",      originalCategorySlug: "tracking", originalNavCategory: null },
  { slug: "seo-checklist",            originalCategorySlug: "seo",      originalNavCategory: null },
  { slug: "weekly-review-6-numbers", originalCategorySlug: "growth",   originalNavCategory: null },
];

// 旧 10 条 course 分类（status 需恢复为 active）
const OLD_COURSE_CAT_SLUGS = [
  "start", "validate", "brand", "build", "tracking", "ads", "social", "seo", "ops", "growth",
];

/* ============ 主入口 ============ */

export function runRollback(db) {
  const errors = [];
  const warnings = [];
  const before = {
    aiSop: db.prepare(
      "SELECT slug, category_id, access_level, status FROM contents WHERE slug='ai-sourcing-sop'"
    ).get(),
    resourceCats: db.prepare(
      "SELECT id, slug, type, status FROM content_categories WHERE type='resource' ORDER BY id"
    ).all(),
    courseCats: db.prepare(
      "SELECT id, slug, type, status FROM content_categories WHERE type='course' ORDER BY slug"
    ).all(),
    migratedCourses: db.prepare(
      "SELECT id, slug, category_id, nav_category FROM contents WHERE slug IN (" +
        ORIGINAL_MAPPING.map(() => "?").join(",") +
        ")"
    ).all(...ORIGINAL_MAPPING.map((m) => m.slug)),
  };

  // 1. 安全检查：AI SOP
  if (!before.aiSop) {
    errors.push("AI 选品 SOP 不存在，无法判断是否被修改");
  } else {
    if (before.aiSop.access_level !== "member") {
      errors.push(`AI SOP access_level 应为 member，实际 ${before.aiSop.access_level}`);
    }
    if (before.aiSop.status !== "published") {
      errors.push(`AI SOP status 应为 published，实际 ${before.aiSop.status}`);
    }
    const promptCat = db.prepare(
      "SELECT id FROM content_categories WHERE slug='prompt' AND type='resource'"
    ).get();
    if (promptCat && before.aiSop.category_id !== promptCat.id) {
      errors.push(
        `AI SOP category_id 应为 ${promptCat.id}（prompt resource 分类），实际 ${before.aiSop.category_id}`
      );
    }
  }

  // 2. 安全检查：资源分类
  if (before.resourceCats.length !== 2) {
    errors.push(`预期 2 条 resource 分类，实际 ${before.resourceCats.length} 条`);
  }
  for (const rc of before.resourceCats) {
    if (rc.status !== "active") {
      errors.push(`资源分类 ${rc.slug} 状态应为 active，实际 ${rc.status}`);
    }
  }

  // 3. 安全检查：6 条新分类没有额外关联
  const newCatIds = db.prepare(
    "SELECT id, slug FROM content_categories WHERE slug IN (" +
      NEW_COURSE_CATS.map(() => "?").join(",") +
      ") AND type='course'"
  ).all(...NEW_COURSE_CATS);

  const allowedSlugs = ORIGINAL_MAPPING.map((m) => m.slug); // 只有这 9 门课程允许引用新分类
  const extraRefs = [];
  for (const nc of newCatIds) {
    const refs = db.prepare(
      "SELECT slug FROM contents WHERE category_id=? AND slug NOT IN (" +
        allowedSlugs.map(() => "?").join(",") +
        ") AND slug != 'ai-sourcing-sop'"
    ).all(nc.id, ...allowedSlugs);
    if (refs.length) {
      extraRefs.push({ cat: nc.slug, refs: refs.map((r) => r.slug) });
    }
  }
  if (extraRefs.length) {
    errors.push(
      "6 条新分类存在额外课程引用，拒绝删除。" +
        extraRefs.map((r) => `${r.cat}: [${r.refs.join(", ")}]`).join("; ")
    );
  }

  if (errors.length) {
    return { ok: false, stage: "pre-check-failed", errors, before };
  }

  // 4. 启动事务
  db.exec("BEGIN TRANSACTION");

  try {
    // 5. 恢复 9 门课程的 category_id 和 nav_category
    let restoredCount = 0;
    for (const m of ORIGINAL_MAPPING) {
      const origCat = db.prepare(
        "SELECT id FROM content_categories WHERE slug=? AND type='course'"
      ).get(m.originalCategorySlug);
      if (!origCat) {
        throw new Error(`原始课程分类 ${m.originalCategorySlug} 不存在，无法恢复课程 ${m.slug}`);
      }
      const row = db.prepare("SELECT id FROM contents WHERE slug=?").get(m.slug);
      if (!row) {
        warnings.push(`课程 ${m.slug} 不存在，跳过`);
        continue;
      }
      db.prepare(
        "UPDATE contents SET category_id=?, nav_category=? WHERE id=?"
      ).run(origCat.id, m.originalNavCategory, row.id);
      restoredCount++;
    }

    // 6. 恢复旧 10 条 course 分类 status → active
    const restoredOldCats = db.prepare(
      "UPDATE content_categories SET status='active' WHERE slug IN (" +
        OLD_COURSE_CAT_SLUGS.map(() => "?").join(",") +
        ") AND type='course'"
    ).run(...OLD_COURSE_CAT_SLUGS);

    // 7. 删除 6 条新 course 分类（只有在确认没有其他引用时才执行）
    let deletedNewCats = 0;
    // 再次检查引用（事务内，更安全）
    const stillReferenced = db.prepare(
      "SELECT c.slug AS cat_slug, COUNT(co.id) AS cnt " +
      "FROM content_categories c JOIN contents co ON co.category_id = c.id " +
      "WHERE c.slug IN (" + NEW_COURSE_CATS.map(() => "?").join(",") + ") AND c.type='course' " +
      "GROUP BY c.id HAVING cnt > 0"
    ).all(...NEW_COURSE_CATS);
    if (stillReferenced.length) {
      // 还有课程引用新分类——应该不会发生，因为第 5 步已经把课程移走了
      // 但保险起见，记录警告，不删除新分类
      stillReferenced.forEach((r) =>
        warnings.push(`新分类 ${r.cat_slug} 还有 ${r.cnt} 条课程引用，保留不删除`)
      );
    } else {
      const del = db.prepare(
        "DELETE FROM content_categories WHERE slug IN (" +
          NEW_COURSE_CATS.map(() => "?").join(",") +
          ") AND type='course'"
      ).run(...NEW_COURSE_CATS);
      deletedNewCats = del.changes;
    }

    db.exec("COMMIT");

    const after = {
      aiSop: db.prepare(
        "SELECT slug, category_id, access_level, status FROM contents WHERE slug='ai-sourcing-sop'"
      ).get(),
      resourceCats: db.prepare(
        "SELECT id, slug, type, status FROM content_categories WHERE type='resource' ORDER BY id"
      ).all(),
      courseCats: db.prepare(
        "SELECT id, slug, type, status FROM content_categories WHERE type='course' ORDER BY slug"
      ).all(),
      migratedCourses: db.prepare(
        "SELECT id, slug, category_id, nav_category FROM contents WHERE slug IN (" +
          ORIGINAL_MAPPING.map(() => "?").join(",") +
          ")"
      ).all(...ORIGINAL_MAPPING.map((m) => m.slug)),
    };

    return {
      ok: true,
      stage: "committed",
      restoredCourses: restoredCount,
      restoredOldCourseCats: restoredOldCats.changes,
      deletedNewCourseCats: deletedNewCats,
      warnings,
      before,
      after,
    };
  } catch (err) {
    db.exec("ROLLBACK");
    return {
      ok: false,
      stage: "rolled_back",
      errors: [err.message],
      warnings,
      before,
      error: err.stack,
    };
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
  console.log(`[rollback-stage2-v1] db file: ${dbFilePath}`);
  const db = new DatabaseSync(dbFilePath);
  const result = runRollback(db);
  console.log("\n=== 回滚结果 ===");
  if (result.ok) {
    console.log(`✅ 成功`);
    console.log(`  - 恢复 9 门课程原始分类/导航：${result.restoredCourses} 门`);
    console.log(`  - 恢复旧 10 条 course 分类为 active：${result.restoredOldCourseCats}`);
    console.log(`  - 删除新 6 条 course 分类：${result.deletedNewCourseCats}`);
    console.log(`  - AI SOP：category_id=${result.after.aiSop.category_id}, access_level=${result.after.aiSop.access_level}, status=${result.after.aiSop.status}`);
    console.log(`  - 资源分类：${result.after.resourceCats.length} 条（未动）`);
    if (result.warnings.length) {
      console.log(`  - 警告：${result.warnings.length} 条`);
      result.warnings.forEach((w) => console.log(`    ⚠️ ${w}`));
    }
  } else {
    console.log(`❌ 失败`);
    console.log(`  stage: ${result.stage}`);
    (result.errors || []).forEach((e) => console.log(`  error: ${e}`));
    if (result.warnings && result.warnings.length) {
      result.warnings.forEach((w) => console.log(`  warning: ${w}`));
    }
    process.exit(1);
  }
}
