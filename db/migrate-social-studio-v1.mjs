/**
 * 第一阶段迁移：社媒内容策划工作台
 *
 * 设计原则：
 *   1. 增量：只新增 social_* 表，不修改任何现有表与数据
 *   2. 幂等：全部使用 CREATE TABLE / INDEX IF NOT EXISTS，可重复执行
 *   3. 可回滚：配套 db/rollback-social-studio-v1.mjs
 *   4. 数据隔离：所有业务表都带 member_id，且 not null
 *   5. 预留第二阶段：帖子（多平台文案）、提示词、资产、事件表一并建好，
 *      第二阶段只加字段/页面，不重建表
 *
 * 第一阶段实际使用的表：
 *   - social_products（产品资料）
 *   - social_topics（AI 选题）
 *   - social_events（操作历史）
 */

import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const DDL = `
-- 1. 产品资料
CREATE TABLE IF NOT EXISTS social_products (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id      INTEGER NOT NULL REFERENCES members(id),
  title          TEXT    NOT NULL,
  category       TEXT,
  description    TEXT,
  selling_points TEXT,
  target_customer TEXT,
  target_market  TEXT,
  target_audience TEXT,
  keywords       TEXT,
  price          REAL,
  currency       TEXT    NOT NULL DEFAULT 'USD',
  product_url    TEXT,
  notes          TEXT,
  status         TEXT    NOT NULL DEFAULT 'active',
  created_at     TEXT    NOT NULL,
  updated_at     TEXT    NOT NULL,
  deleted_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_social_products_member
  ON social_products(member_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_social_products_category
  ON social_products(member_id, category);

-- 2. 选题
CREATE TABLE IF NOT EXISTS social_topics (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id      INTEGER NOT NULL REFERENCES members(id),
  product_id     INTEGER REFERENCES social_products(id),
  product_title  TEXT,
  title          TEXT    NOT NULL,
  direction      TEXT,
  platforms      TEXT    NOT NULL DEFAULT '[]',
  content_type   TEXT    NOT NULL DEFAULT 'post',
  audience       TEXT,
  goal           TEXT,
  prompt_text    TEXT,
  ai_result      TEXT,
  status         TEXT    NOT NULL DEFAULT 'planned',
  created_at     TEXT    NOT NULL,
  updated_at     TEXT    NOT NULL,
  deleted_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_social_topics_member
  ON social_topics(member_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_social_topics_product
  ON social_topics(member_id, product_id);

-- 3. 平台内容（第二阶段启用，第一阶段只建表）
CREATE TABLE IF NOT EXISTS social_posts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id    INTEGER NOT NULL REFERENCES members(id),
  topic_id     INTEGER REFERENCES social_topics(id),
  product_id   INTEGER REFERENCES social_products(id),
  platform     TEXT    NOT NULL,
  content_type TEXT    NOT NULL DEFAULT 'post',
  title        TEXT,
  caption      TEXT,
  hashtags     TEXT,
  cta          TEXT,
  media_brief  TEXT,
  publish_date TEXT,
  publish_time TEXT,
  timezone     TEXT    NOT NULL DEFAULT 'Asia/Shanghai',
  status       TEXT    NOT NULL DEFAULT 'draft',
  published_at TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  deleted_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_social_posts_member_date
  ON social_posts(member_id, publish_date, sort_order);
CREATE INDEX IF NOT EXISTS idx_social_posts_member_platform
  ON social_posts(member_id, platform, status);
CREATE INDEX IF NOT EXISTS idx_social_posts_topic
  ON social_posts(member_id, topic_id);

-- 4. 图片 / 视频提示词（第二阶段启用）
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
);
CREATE INDEX IF NOT EXISTS idx_social_prompts_member
  ON social_prompts(member_id, kind, status, updated_at);

-- 5. 文件资产（第二阶段启用）
CREATE TABLE IF NOT EXISTS social_assets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id   INTEGER NOT NULL REFERENCES members(id),
  kind        TEXT    NOT NULL,
  product_id  INTEGER REFERENCES social_products(id),
  post_id     INTEGER REFERENCES social_posts(id),
  prompt_id   INTEGER REFERENCES social_prompts(id),
  file_key    TEXT    NOT NULL UNIQUE,
  file_name   TEXT,
  mime        TEXT,
  file_size   INTEGER,
  width       INTEGER,
  height      INTEGER,
  created_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_social_assets_member
  ON social_assets(member_id, kind, created_at);

-- 6. 操作历史（会员可见）
CREATE TABLE IF NOT EXISTS social_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id   INTEGER NOT NULL REFERENCES members(id),
  entity_type TEXT    NOT NULL,
  entity_id   INTEGER NOT NULL,
  action      TEXT    NOT NULL,
  from_value  TEXT,
  to_value    TEXT,
  note        TEXT,
  created_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_social_events_entity
  ON social_events(member_id, entity_type, entity_id, created_at);
`;

export function runMigration(db) {
  const errors = [];
  const created = [];
  try {
    const before = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'social_%'").all().map((r) => r.name)
    );
    db.exec("BEGIN");
    db.exec(DDL);
    db.exec("COMMIT");
    const after = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'social_%'")
      .all()
      .map((r) => r.name);
    for (const name of after) if (!before.has(name)) created.push(name);
    return { ok: true, created, errors };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, created, errors };
  }
}

// 直接执行：node db/migrate-social-studio-v1.mjs
// 输出生产用 SQL：node db/migrate-social-studio-v1.mjs --print-sql
if (process.argv.includes("--print-sql")) {
  console.log(DDL);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigration(db);
  if (!result.ok) {
    console.error("[migrate-social-studio-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-social-studio-v1] 完成，新建表:", result.created.join(", ") || "（已存在，跳过）");
  console.log("[migrate-social-studio-v1] 数据库:", dbFile);
}
