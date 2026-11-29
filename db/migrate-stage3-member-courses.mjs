/**
 * 阶段三迁移脚本：图文实战课程五阶段固定分类
 *
 * 设计目标：
 *   1. 增量：只新增缺失的阶段分类，不改动 contents 表结构与任何课程数据
 *   2. 幂等：重复执行不会重复创建分类（content_categories.slug 唯一）
 *   3. 可回滚：配套 db/rollback-stage3-member-courses.mjs
 *   4. 配置唯一：五阶段来自 public/_config/member-stages.mjs
 *
 * 影响范围：
 *   - content_categories：确保 stage-01 ~ stage-05 五条 type='course' 分类存在
 *   - 不修改课程分类归属、权限、状态、章节、附件与学习记录
 *   - 不删除 public-free 与旧分类，不删除任何内容
 *
 * 说明：db/migrate-stage2-v1.mjs 也会创建五阶段分类；本脚本用于在未执行该脚本的
 * 环境（如测试内存库）补齐固定阶段，且不会覆盖已存在的同名 slug 分类。
 */

import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MEMBER_STAGE_CATEGORIES } from "../public/_config/member-stages.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

export function runMigration(db) {
  const errors = [];
  const created = [];
  const stageSlugs = MEMBER_STAGE_CATEGORIES.map((stage) => stage.slug);

  const before = db
    .prepare(`SELECT slug FROM content_categories WHERE slug IN (${stageSlugs.map(() => "?").join(",")})`)
    .all(...stageSlugs)
    .map((row) => row.slug);

  db.exec("BEGIN");
  try {
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT OR IGNORE INTO content_categories (name, slug, type, description, sort_order, status, created_at)
       VALUES (?, ?, 'course', ?, ?, 'active', ?)`
    );
    for (const stage of MEMBER_STAGE_CATEGORIES) {
      const result = insert.run(
        stage.label,
        stage.slug,
        `图文实战课程固定阶段：${stage.label}`,
        stage.sortOrder,
        now
      );
      if (Number(result.changes) > 0) created.push(stage.slug);
    }

    const after = db
      .prepare(`SELECT slug FROM content_categories WHERE slug IN (${stageSlugs.map(() => "?").join(",")})`)
      .all(...stageSlugs)
      .map((row) => row.slug);
    const missing = stageSlugs.filter((slug) => !after.includes(slug));
    if (missing.length) errors.push(`五阶段分类缺失：${missing.join(", ")}`);

    if (errors.length) db.exec("ROLLBACK");
    else db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务可能尚未开始 */
    }
    errors.push(String((error && error.message) || error));
  }

  return { ok: errors.length === 0, created, existed: before, errors };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const dbPath = process.argv[2] || join(__dirname, "..", ".dev-data", "chunge.sqlite");
  const db = new DatabaseSync(dbPath);
  const result = runMigration(db);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
