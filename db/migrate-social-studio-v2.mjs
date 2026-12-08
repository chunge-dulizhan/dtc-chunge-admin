/**
 * 第二阶段迁移：多平台文案 + 图片/视频提示词
 *
 * 已核对第一阶段实际结构（PRAGMA table_info）：
 *   social_posts   无 prompt_text / ai_result
 *   social_prompts 无 source / usage_note
 *   两表均无任何 UNIQUE 约束
 *   软删除：status='deleted' + deleted_at
 *
 * 本迁移：
 *   1. 幂等补列（先查 PRAGMA 再 ALTER）
 *   2. 清理同一会员/选题/平台的历史重复有效文案（保留最新一条，其余软删除）
 *   3. 新增部分唯一索引，兼容软删除：删除后可重新创建
 *   4. 新增查询索引
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function ensureColumn(db, table, column, ddl, applied) {
  if (hasColumn(db, table, column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  applied.push(`${table}.${column}`);
}

const STATIC_SQL = `
ALTER TABLE social_posts ADD COLUMN prompt_text TEXT;
ALTER TABLE social_posts ADD COLUMN ai_result TEXT;
ALTER TABLE social_prompts ADD COLUMN source TEXT;
ALTER TABLE social_prompts ADD COLUMN usage_note TEXT;

-- 同一会员 + 选题 + 平台，只允许一条未删除文案
CREATE UNIQUE INDEX IF NOT EXISTS uq_social_posts_active_platform
  ON social_posts(member_id, topic_id, platform)
  WHERE topic_id IS NOT NULL AND status != 'deleted';

CREATE INDEX IF NOT EXISTS idx_social_posts_member_status
  ON social_posts(member_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_social_prompts_post
  ON social_prompts(member_id, post_id);
`;

export function runMigrationV2(db) {
  const applied = [];
  const errors = [];
  let deduped = 0;
  try {
    db.exec("BEGIN");
    ensureColumn(db, "social_posts", "prompt_text", "prompt_text TEXT", applied);
    ensureColumn(db, "social_posts", "ai_result", "ai_result TEXT", applied);
    ensureColumn(db, "social_prompts", "source", "source TEXT", applied);
    ensureColumn(db, "social_prompts", "usage_note", "usage_note TEXT", applied);

    // 清理历史重复：同会员 + 同选题 + 同平台 + 未删除，保留 id 最大的一条
    const duplicates = db
      .prepare(
        `SELECT member_id, topic_id, platform, COUNT(*) AS n
           FROM social_posts
          WHERE topic_id IS NOT NULL AND status != 'deleted'
          GROUP BY member_id, topic_id, platform
         HAVING COUNT(*) > 1`
      )
      .all();
    for (const dup of duplicates) {
      const rows = db
        .prepare(
          `SELECT id FROM social_posts
            WHERE member_id = ? AND topic_id = ? AND platform = ? AND status != 'deleted'
            ORDER BY id DESC`
        )
        .all(dup.member_id, dup.topic_id, dup.platform);
      for (const row of rows.slice(1)) {
        db.prepare(
          "UPDATE social_posts SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ? AND member_id = ?"
        ).run(new Date().toISOString(), new Date().toISOString(), row.id, dup.member_id);
        deduped++;
      }
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_social_posts_active_platform
        ON social_posts(member_id, topic_id, platform)
        WHERE topic_id IS NOT NULL AND status != 'deleted';
      CREATE INDEX IF NOT EXISTS idx_social_posts_member_status
        ON social_posts(member_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_social_prompts_post
        ON social_prompts(member_id, post_id);
    `);
    db.exec("COMMIT");
    return { ok: true, applied, deduped, errors };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, applied, deduped, errors };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(STATIC_SQL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationV2(db);
  if (!result.ok) {
    console.error("[migrate-social-studio-v2] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-studio-v2] 完成");
  console.log("[migrate-social-studio-v2] 新增列:", result.applied.join(", ") || "（已存在）");
  console.log("[migrate-social-studio-v2] 清理重复文案:", result.deduped);
}
