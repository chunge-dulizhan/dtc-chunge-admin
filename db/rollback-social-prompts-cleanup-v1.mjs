/**
 * 回滚：恢复固定提示词库表结构
 *
 * 仅恢复表与索引结构，不恢复历史数据。
 * 如需恢复数据，请在执行清理迁移前备份 sqlite 文件。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const CREATE_TABLE = `
CREATE TABLE IF NOT EXISTS social_prompts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id        INTEGER NOT NULL REFERENCES members(id),
  kind             TEXT    NOT NULL,
  title            TEXT    NOT NULL,
  platform         TEXT,
  product_id       INTEGER REFERENCES social_products(id),
  topic_id         INTEGER REFERENCES social_topics(id),
  post_id          INTEGER REFERENCES social_posts(id),
  prompt_text      TEXT    NOT NULL,
  negative_prompt  TEXT,
  params_json      TEXT,
  ref_asset_key    TEXT,
  output_asset_key TEXT,
  status           TEXT    NOT NULL DEFAULT 'active',
  created_at       TEXT    NOT NULL,
  updated_at       TEXT    NOT NULL
);`;

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((item) => item.name === column);
}

export function runRollbackSocialPromptsCleanupV1(db) {
  const applied = [];
  try {
    db.exec("BEGIN");
    db.exec(CREATE_TABLE);
    applied.push("social_prompts");
    if (!hasColumn(db, "social_prompts", "source")) {
      db.exec("ALTER TABLE social_prompts ADD COLUMN source TEXT");
      applied.push("social_prompts.source");
    }
    if (!hasColumn(db, "social_prompts", "usage_note")) {
      db.exec("ALTER TABLE social_prompts ADD COLUMN usage_note TEXT");
      applied.push("social_prompts.usage_note");
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_social_prompts_member
        ON social_prompts(member_id, kind, status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_social_prompts_post
        ON social_prompts(member_id, post_id);
    `);
    applied.push("idx_social_prompts_member", "idx_social_prompts_post");
    db.exec("COMMIT");
    return { ok: true, applied, errors: [], data_restored: false };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      applied,
      errors: [err && err.message ? err.message : String(err)],
      data_restored: false,
    };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(CREATE_TABLE);
  console.log("ALTER TABLE social_prompts ADD COLUMN source TEXT;");
  console.log("ALTER TABLE social_prompts ADD COLUMN usage_note TEXT;");
  console.log("CREATE INDEX IF NOT EXISTS idx_social_prompts_member ON social_prompts(member_id, kind, status, updated_at);");
  console.log("CREATE INDEX IF NOT EXISTS idx_social_prompts_post ON social_prompts(member_id, post_id);");
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runRollbackSocialPromptsCleanupV1(db);
  if (!result.ok) {
    console.error("[rollback-social-prompts-cleanup-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[rollback-social-prompts-cleanup-v1] 已恢复结构:", result.applied.join(", "));
  console.log("[rollback-social-prompts-cleanup-v1] 注意：历史数据不会恢复");
}
