/**
 * 第三阶段迁移：内容排期 + 内容分类/制作形式
 *
 * 设计要点：
 *   1. 新增 social_post_schedules（平台从 social_posts.platform 读取，不重复存储）
 *   2. 部分唯一索引兼容取消/软删除，允许重新排期
 *   3. social_topics / social_posts 新增 content_category、content_format
 *   4. content_format 从历史 content_type 回填，旧字段保留
 *   5. 历史 publish_date 回填为排期，可重复执行且不重复插入
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function ensureColumn(db, table, column, ddl, applied) {
  if (hasColumn(db, table, column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  applied.push(`${table}.${column}`);
  return true;
}

const FORMAT_MAP = `
  CASE content_type
    WHEN 'post' THEN 'single_image'
    WHEN 'carousel' THEN 'carousel'
    WHEN 'reel' THEN 'reels'
    WHEN 'video' THEN 'product_video'
    WHEN 'story' THEN 'other'
    ELSE 'other'
  END
`;

const STATIC_SQL = `
CREATE TABLE IF NOT EXISTS social_post_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id),
  post_id INTEGER NOT NULL REFERENCES social_posts(id),
  scheduled_date TEXT NOT NULL,
  scheduled_time TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  status TEXT NOT NULL DEFAULT 'planned',
  published_at TEXT,
  published_url TEXT,
  external_post_id TEXT,
  note TEXT,
  publish_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

ALTER TABLE social_topics ADD COLUMN content_category TEXT;
ALTER TABLE social_topics ADD COLUMN content_format TEXT;
ALTER TABLE social_posts ADD COLUMN content_category TEXT;
ALTER TABLE social_posts ADD COLUMN content_format TEXT;

UPDATE social_topics SET content_format = (${FORMAT_MAP})
 WHERE content_format IS NULL OR content_format = '';
UPDATE social_posts SET content_format = (${FORMAT_MAP})
 WHERE content_format IS NULL OR content_format = '';

INSERT INTO social_post_schedules
  (member_id, post_id, scheduled_date, scheduled_time, timezone, status,
   published_at, note, created_at, updated_at)
SELECT p.member_id, p.id, p.publish_date, NULLIF(p.publish_time, ''),
       COALESCE(NULLIF(p.timezone, ''), 'Asia/Shanghai'),
       CASE WHEN p.status = 'published' THEN 'published' ELSE 'planned' END,
       p.published_at, '历史文案回填',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM social_posts p
 WHERE p.member_id IN (SELECT id FROM members)
   AND p.status != 'deleted'
   AND p.publish_date IS NOT NULL AND p.publish_date != ''
   AND p.publish_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
   AND date(p.publish_date) IS NOT NULL
   AND date(p.publish_date) = p.publish_date
   AND NOT EXISTS (
     SELECT 1 FROM social_post_schedules s
      WHERE s.member_id = p.member_id AND s.post_id = p.id
        AND s.scheduled_date = p.publish_date
        AND COALESCE(s.scheduled_time, '') = COALESCE(NULLIF(p.publish_time, ''), '')
        AND s.timezone = COALESCE(NULLIF(p.timezone, ''), 'Asia/Shanghai')
        AND s.status != 'canceled' AND s.deleted_at IS NULL
   );

CREATE UNIQUE INDEX IF NOT EXISTS uq_social_schedules_slot
  ON social_post_schedules(member_id, post_id, scheduled_date, COALESCE(scheduled_time, ''), timezone)
  WHERE status != 'canceled' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_social_schedules_calendar
  ON social_post_schedules(member_id, scheduled_date, status);
CREATE INDEX IF NOT EXISTS idx_social_schedules_post
  ON social_post_schedules(member_id, post_id);
`;

export function runMigrationV3(db) {
  const applied = [];
  const errors = [];
  let formatsBackfilled = 0;
  let schedulesBackfilled = 0;
  try {
    db.exec("BEGIN");
    db.exec(`
      CREATE TABLE IF NOT EXISTS social_post_schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL REFERENCES members(id),
        post_id INTEGER NOT NULL REFERENCES social_posts(id),
        scheduled_date TEXT NOT NULL,
        scheduled_time TEXT,
        timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        status TEXT NOT NULL DEFAULT 'planned',
        published_at TEXT,
        published_url TEXT,
        external_post_id TEXT,
        note TEXT,
        publish_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );
    `);
    ensureColumn(db, "social_post_schedules", "publish_note", "publish_note TEXT", applied);
    // 发布效果记录：播放/点赞/评论/分享/收藏/涨粉 + 表现标签（只补列，不改动已有数据）
    ensureColumn(db, "social_post_schedules", "views", "views INTEGER NOT NULL DEFAULT 0", applied);
    ensureColumn(db, "social_post_schedules", "likes", "likes INTEGER NOT NULL DEFAULT 0", applied);
    ensureColumn(db, "social_post_schedules", "comments", "comments INTEGER NOT NULL DEFAULT 0", applied);
    ensureColumn(db, "social_post_schedules", "shares", "shares INTEGER NOT NULL DEFAULT 0", applied);
    ensureColumn(db, "social_post_schedules", "saves", "saves INTEGER NOT NULL DEFAULT 0", applied);
    ensureColumn(db, "social_post_schedules", "new_followers", "new_followers INTEGER NOT NULL DEFAULT 0", applied);
    ensureColumn(db, "social_post_schedules", "performance", "performance TEXT NOT NULL DEFAULT ''", applied);

    const addedTopicCategory = ensureColumn(db, "social_topics", "content_category", "content_category TEXT", applied);
    const addedTopicFormat = ensureColumn(db, "social_topics", "content_format", "content_format TEXT", applied);
    const addedPostCategory = ensureColumn(db, "social_posts", "content_category", "content_category TEXT", applied);
    const addedPostFormat = ensureColumn(db, "social_posts", "content_format", "content_format TEXT", applied);
    // 中文对照：英文标题/正文对应的中文翻译（选填，只补列，不改动已有数据）
    const addedPostTitleZh = ensureColumn(db, "social_posts", "title_zh", "title_zh TEXT NOT NULL DEFAULT ''", applied);
    const addedPostCaptionZh = ensureColumn(db, "social_posts", "caption_zh", "caption_zh TEXT NOT NULL DEFAULT ''", applied);
    void addedTopicCategory; void addedTopicFormat; void addedPostCategory; void addedPostFormat; void addedPostTitleZh; void addedPostCaptionZh;

    const topicFormats = db
      .prepare(
        `UPDATE social_topics SET content_format = (${FORMAT_MAP})
          WHERE content_format IS NULL OR content_format = ''`
      )
      .run();
    const postFormats = db
      .prepare(
        `UPDATE social_posts SET content_format = (${FORMAT_MAP})
          WHERE content_format IS NULL OR content_format = ''`
      )
      .run();
    formatsBackfilled = Number(topicFormats.changes || 0) + Number(postFormats.changes || 0);

    // 历史 publish_date 回填排期：仅未删除、日期格式合法、且没有有效排期的文案
    const candidates = db
      .prepare(
        `SELECT p.id, p.member_id, p.publish_date, p.publish_time, p.timezone, p.status, p.published_at
           FROM social_posts p
          WHERE p.member_id IN (SELECT id FROM members)
            AND p.status != 'deleted'
            AND p.publish_date IS NOT NULL
            AND p.publish_date != ''
            AND p.publish_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
            AND date(p.publish_date) IS NOT NULL
            AND date(p.publish_date) = p.publish_date`
      )
      .all();
    const now = new Date().toISOString();
    for (const row of candidates) {
      const timezone = row.timezone || "Asia/Shanghai";
      const scheduledTime = row.publish_time || null;
      const existing = db
        .prepare(
          `SELECT id FROM social_post_schedules
            WHERE member_id = ? AND post_id = ? AND scheduled_date = ?
              AND COALESCE(scheduled_time, '') = COALESCE(?, '')
              AND timezone = ? AND status != 'canceled' AND deleted_at IS NULL`
        )
        .get(row.member_id, row.id, row.publish_date, scheduledTime, timezone);
      if (existing) continue;
      const status = row.status === "published" ? "published" : "planned";
      db.prepare(
        `INSERT INTO social_post_schedules
          (member_id, post_id, scheduled_date, scheduled_time, timezone, status,
           published_at, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '历史文案回填', ?, ?)`
      ).run(
        row.member_id,
        row.id,
        row.publish_date,
        scheduledTime,
        timezone,
        status,
        row.published_at || null,
        now,
        now
      );
      schedulesBackfilled++;
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_social_schedules_slot
        ON social_post_schedules(member_id, post_id, scheduled_date, COALESCE(scheduled_time, ''), timezone)
        WHERE status != 'canceled' AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_social_schedules_calendar
        ON social_post_schedules(member_id, scheduled_date, status);
      CREATE INDEX IF NOT EXISTS idx_social_schedules_post
        ON social_post_schedules(member_id, post_id);
    `);
    db.exec("COMMIT");
    return { ok: true, applied, formatsBackfilled, schedulesBackfilled, errors };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, applied, formatsBackfilled, schedulesBackfilled, errors };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(STATIC_SQL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationV3(db);
  if (!result.ok) {
    console.error("[migrate-social-studio-v3] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-studio-v3] 完成");
  console.log("[migrate-social-studio-v3] 新增列:", result.applied.join(", ") || "（已存在）");
  console.log("[migrate-social-studio-v3] 回填制作形式:", result.formatsBackfilled);
  console.log("[migrate-social-studio-v3] 回填历史排期:", result.schedulesBackfilled);
}
