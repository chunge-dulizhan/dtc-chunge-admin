/**
 * 第四阶段迁移：移除固定提示词库
 *
 * 背景：
 *   - 图片 / 视频固定提示词库已从产品功能中移除
 *   - 服务端 API、页面、前端组件与测试均已清理
 *   - social_assets 为未启用的历史表，仅通过 prompt_id 引用 social_prompts，
 *     本项目从未读写该表，因此不阻塞本迁移
 *
 * 本迁移只做一件事：删除 social_prompts 表及其索引。
 * 若检测到视图或触发器仍引用该表，则中止并返回错误，避免误删。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const TABLE = "social_prompts";
const INDEXES = ["idx_social_prompts_member", "idx_social_prompts_post"];

function tableExists(db) {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE);
}

function findDependentObjects(db) {
  return db
    .prepare(
      `SELECT type, name FROM sqlite_master
        WHERE sql IS NOT NULL
          AND name != ?
          AND type IN ('view', 'trigger')
          AND lower(sql) LIKE '%social_prompts%'`
    )
    .all(TABLE);
}

export function runMigrationSocialPromptsCleanupV1(db) {
  const dropped = [];
  const errors = [];
  try {
    if (!tableExists(db)) {
      return { ok: true, skipped: true, dropped, errors, row_count: 0 };
    }
    const dependents = findDependentObjects(db);
    if (dependents.length) {
      return {
        ok: false,
        skipped: false,
        dropped,
        errors: [
          "仍存在引用 social_prompts 的对象：" +
            dependents.map((item) => `${item.type}:${item.name}`).join(", "),
        ],
        row_count: 0,
      };
    }
    const countRow = db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).get();
    const rowCount = Number(countRow ? countRow.n : 0);

    db.exec("BEGIN");
    for (const name of INDEXES) {
      db.exec(`DROP INDEX IF EXISTS ${name}`);
      dropped.push(name);
    }
    db.exec(`DROP TABLE IF EXISTS ${TABLE}`);
    dropped.push(TABLE);
    db.exec("COMMIT");
    return { ok: true, skipped: false, dropped, errors, row_count: rowCount };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, skipped: false, dropped, errors, row_count: 0 };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(
    [...INDEXES.map((name) => `DROP INDEX IF EXISTS ${name};`), `DROP TABLE IF EXISTS ${TABLE};`].join("\n")
  );
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationSocialPromptsCleanupV1(db);
  if (!result.ok) {
    console.error("[migrate-social-prompts-cleanup-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  if (result.skipped) {
    console.log("[migrate-social-prompts-cleanup-v1] 表不存在，已跳过");
  } else {
    console.log("[migrate-social-prompts-cleanup-v1] 删除对象:", result.dropped.join(", "));
    console.log("[migrate-social-prompts-cleanup-v1] 清理旧记录:", result.row_count);
  }
}
