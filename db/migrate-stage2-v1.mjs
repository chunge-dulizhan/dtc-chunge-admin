/**
 * 阶段二迁移脚本：课程分类 6 项 + 导航栏目 5 项 + 9 门普通课程迁移
 *
 * 设计目标：
 *   1. 幂等：重复执行不会重复创建分类或错误覆盖
 *   2. 独立运行：node db/migrate-stage2-v1.mjs [dbFilePath]
 *   3. 可被 dev-server import：import { runMigration } from "./db/migrate-stage2-v1.mjs"
 *   4. 事务保护：全在一个事务里执行，失败回滚
 *   5. 不硬编码自增 ID：全部用 slug 动态查 ID
 *
 * 影响范围：
 *   - content_categories：新增 6 条 type='course' 的正式分类；旧 10 条 type='course' 标记 status='disabled'
 *   - contents：9 门普通临时课程的 category_id 改为新分类 public-free；nav_category 按 mapping 更新
 *   - 资源分类 id=11/12 完全不动
 *   - AI 选品 SOP (slug=ai-sourcing-sop) 完全不动
 */

import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/* ============ 迁移常量（全部来自任务书 §3 / §4） ============ */

// 六个新正式课程分类
const NEW_COURSE_CATS = [
  { slug: "stage-01",    name: "会员-01 产品与市场验证",         sort_order: 1, description: "产品方向与目标市场的初步验证" },
  { slug: "stage-02",    name: "会员-02 独立站搭建与转化准备",   sort_order: 2, description: "网站搭建、转化链路与基础设施准备" },
  { slug: "stage-03",    name: "会员-03 社媒内容营销与自然获客", sort_order: 3, description: "社媒内容生产与自然流量获取" },
  { slug: "stage-04",    name: "会员-04 付费广告与精准获客",     sort_order: 4, description: "付费广告投放、优化与放量" },
  { slug: "stage-05",    name: "会员-05 SEO、订单转化与持续优化", sort_order: 5, description: "SEO、订单转化与数据复盘" },
  { slug: "public-free", name: "首页-免费课程",                  sort_order: 6, description: "首页公开免费入口的所有课程" },
];

// 旧 10 条课程分类（type='course'）全部 disabled
// 旧分类 slug: start / validate / brand / build / tracking / ads / social / seo / ops / growth
// （schema.sql seed 写入时 id 为 1-10，但迁移脚本不依赖 id，用 type='course' AND slug 过滤）

// 9 门普通课程迁移：category_id → public-free，nav_category 按 mapping
const MIGRATE_COURSES = [
  { slug: "what-is-dtc",             nav_category: "guide"    },
  { slug: "90-day-roadmap",          nav_category: "member"   },
  { slug: "product-validation-3-days", nav_category: "products" },
  { slug: "supplier-sample-checklist", nav_category: "member"   },
  { slug: "shopify-day-one",         nav_category: "build"    },
  { slug: "meta-ads-cold-start",     nav_category: "member"   },
  { slug: "pixel-events-setup",      nav_category: "member"   },
  { slug: "seo-checklist",            nav_category: "member"   },
  { slug: "weekly-review-6-numbers", nav_category: "member"   },
];

// 白名单：nav_category 只允许这 5 个值（和 _worker.js / admin.js 一致）
const NAV_WHITELIST = ["guide", "products", "build", "marketing", "member"];

/* ============ 快照：迁移前状态 ============ */

function snapshot(db) {
  return {
    categories: db.prepare(
      "SELECT id, name, slug, type, status, sort_order FROM content_categories ORDER BY type, sort_order, id"
    ).all(),
    courses: db.prepare(
      "SELECT id, slug, title, category_id, nav_category, access_level, status FROM contents ORDER BY id"
    ).all(),
  };
}

/* ============ 主入口 ============ */

export function runMigration(db) {
  const before = snapshot(db);
  const warnings = [];
  const errors = [];

  // 0. 历史资源分类与 AI 选品 SOP 均为可选：新版种子数据已移除它们，
  //    存在时仅做一致性校验，不存在不影响迁移
  const resourceCats = db.prepare(
    "SELECT id, slug, type, status FROM content_categories WHERE type='resource' ORDER BY id"
  ).all();

  // 1. AI 选品 SOP 存在时校验其业务字段
  const aiSop = db.prepare(
    "SELECT id, slug, category_id, access_level, status FROM contents WHERE slug='ai-sourcing-sop'"
  ).get();
  if (aiSop) {
    if (aiSop.access_level !== "member") {
      errors.push(`AI SOP access_level 应为 member，实际是 ${aiSop.access_level}`);
    }
    if (aiSop.status !== "published") {
      errors.push(`AI SOP status 应为 published，实际是 ${aiSop.status}`);
    }
  }

  if (errors.length) {
    return { ok: false, stage: "pre-check", errors, before };
  }

  // 2. 启动事务（SQLite 3.33+ 支持 BEGIN TRANSACTION）
  db.exec("BEGIN TRANSACTION");

  try {
    const now = new Date().toISOString();

    // 3. 插入 6 条新正式课程分类（幂等：INSERT OR IGNORE）
    for (const cat of NEW_COURSE_CATS) {
      db.prepare(
        `INSERT OR IGNORE INTO content_categories (name, slug, type, description, sort_order, status, created_at)
         VALUES (?, ?, 'course', ?, ?, 'active', ?)`
      ).run(cat.name, cat.slug, cat.description, cat.sort_order, now);
    }

    // 4. 验证 6 条新分类都存在且 type='course'、status='active'
    for (const cat of NEW_COURSE_CATS) {
      const row = db.prepare(
        "SELECT id, type, status FROM content_categories WHERE slug=?"
      ).get(cat.slug);
      if (!row) {
        throw new Error(`新分类 ${cat.slug} 未找到`);
      }
      if (row.type !== "course") {
        throw new Error(`新分类 ${cat.slug} type 应为 course，实际 ${row.type}`);
      }
      if (row.status !== "active") {
        warnings.push(`新分类 ${cat.slug} status 预期 active，实际 ${row.status}（已强制修正）`);
        db.prepare("UPDATE content_categories SET status='active' WHERE id=?").run(row.id);
      }
    }

    // 5. 获取 public-free 分类 ID（9 门课程要迁移到这里）
    const publicFreeCat = db.prepare(
      "SELECT id FROM content_categories WHERE slug='public-free' AND type='course'"
    ).get();
    if (!publicFreeCat) {
      throw new Error("public-free 分类未创建成功");
    }
    const publicFreeId = publicFreeCat.id;

    // 6. 将旧 10 条 type='course' 分类标记为 disabled（保留记录）
    // 注意：不碰 type='resource' 的分类
    const oldCourseCats = db.prepare(
      "SELECT id, slug FROM content_categories WHERE type='course' AND status='active' AND slug NOT IN (" +
        NEW_COURSE_CATS.map(() => "?").join(",") +
        ")"
    ).all(...NEW_COURSE_CATS.map((c) => c.slug));

    const disabledCount = db.prepare(
      "UPDATE content_categories SET status='disabled' WHERE type='course' AND status='active' AND slug NOT IN (" +
        NEW_COURSE_CATS.map(() => "?").join(",") +
        ")"
    ).run(...NEW_COURSE_CATS.map((c) => c.slug));

    // 7. 迁移 9 门普通课程
    let migratedCount = 0;
    for (const course of MIGRATE_COURSES) {
      // 前置校验：课程存在
      const row = db.prepare(
        "SELECT id, category_id, nav_category, access_level, status FROM contents WHERE slug=?"
      ).get(course.slug);
      if (!row) {
        warnings.push(`课程 ${course.slug} 不存在，跳过`);
        continue;
      }
      // 校验 nav_category 在白名单里
      if (!NAV_WHITELIST.includes(course.nav_category)) {
        throw new Error(
          `课程 ${course.slug} 的 nav_category 值 ${course.nav_category} 不在白名单 [${NAV_WHITELIST.join(",")}] 中`
        );
      }
      // 校验不是 AI 选品 SOP（保险）
      if (course.slug === "ai-sourcing-sop") {
        throw new Error("AI 选品 SOP 被错误地包含在迁移课程列表里");
      }
      // 更新 category_id → public-free + nav_category
      db.prepare(
        "UPDATE contents SET category_id=?, nav_category=? WHERE id=?"
      ).run(publicFreeId, course.nav_category, row.id);
      migratedCount++;
    }

    // 8. 检查 AI SOP 没变
    const aiAfter = db.prepare(
      "SELECT id, slug, category_id, nav_category, access_level, status FROM contents WHERE slug='ai-sourcing-sop'"
    ).get();
    // category_id 应该还是 12（prompt resource 分类）
    const promptCat = db.prepare(
      "SELECT id FROM content_categories WHERE slug='prompt' AND type='resource'"
    ).get();
    if (promptCat && aiAfter && aiAfter.category_id !== promptCat.id) {
      throw new Error(
        `迁移后 AI SOP category_id 应为 ${promptCat.id}（prompt resource 分类），实际是 ${aiAfter.category_id}`
      );
    }
    if (aiAfter && (aiAfter.access_level !== "member" || aiAfter.status !== "published")) {
      throw new Error(
        `AI SOP 权限/状态被改变：access_level=${aiAfter.access_level}, status=${aiAfter.status}`
      );
    }

    // 9. 提交事务
    db.exec("COMMIT");

    const after = snapshot(db);

    return {
      ok: true,
      stage: "committed",
      disabledOldCourseCats: oldCourseCats.length,
      migratedCourses: migratedCount,
      publicFreeCategoryId: publicFreeId,
      newCourseCatsCreated: NEW_COURSE_CATS.length,
      warnings,
      before,
      after,
      aiSopPreserved: aiAfter,
      resourceCategories: resourceCats,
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

// 判断是否作为主脚本运行（CLI 方式）
const invokedAsScript =
  typeof process !== "undefined" &&
  process.argv &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  const dbFilePath = process.argv[2] || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  console.log(`[migrate-stage2-v1] db file: ${dbFilePath}`);
  const db = new DatabaseSync(dbFilePath);
  const result = runMigration(db);
  console.log("\n=== 迁移结果 ===");
  if (result.ok) {
    console.log(`✅ 成功`);
    console.log(`  - 新正式课程分类：${result.newCourseCatsCreated} 条`);
    console.log(`  - 旧 course 分类设为 disabled：${result.disabledOldCourseCats} 条`);
    console.log(`  - 迁移课程：${result.migratedCourses} 门`);
    console.log(`  - public-free 分类 id：${result.publicFreeCategoryId}`);
    console.log(`  - 资源分类（未动）：${result.resourceCategories.length} 条`);
    console.log(`  - AI SOP（未动）：slug=ai-sourcing-sop, category_id=${result.aiSopPreserved.category_id}, access_level=${result.aiSopPreserved.access_level}, status=${result.aiSopPreserved.status}`);
    if (result.warnings.length) {
      console.log(`  - 警告：${result.warnings.length} 条`);
      result.warnings.forEach((w) => console.log(`    ⚠️ ${w}`));
    }

    // 打印 9 门课程迁移前后对照表
    console.log("\n=== 9 门普通课程迁移后数据 ===");
    result.after.courses
      .filter((c) => MIGRATE_COURSES.some((m) => m.slug === c.slug))
      .forEach((c) => {
        const bc = result.before.courses.find((x) => x.slug === c.slug);
        const catName = result.after.categories.find((x) => x.id === c.category_id)?.name || "(未分类)";
        console.log(
          `  ${c.slug.padEnd(30)} category_id: ${bc.category_id}→${c.category_id} (${catName}), nav_category: ${bc.nav_category || "null"}→${c.nav_category}, access_level: ${c.access_level}, status: ${c.status}`
        );
      });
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
