/**
 * 第四阶段第三部分：AI 趋势分析与 AI 选题联动
 *
 * 表：
 *   social_ai_usage          每次 AI 调用的用量日志（模型 / tokens / Neurons / 状态）
 *   social_trend_analyses    趋势 AI 分析结果（按品牌与输入缓存，记录引用趋势与来源快照）
 *   social_topic_trends      选题与趋势 / 案例的持久关联（含来源快照）
 *
 * 迁移幂等：全部使用 IF NOT EXISTS。
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const AI_TRENDS_SCHEMA = `
CREATE TABLE IF NOT EXISTS social_ai_usage (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id          INTEGER NOT NULL REFERENCES members(id),
  brand_id           INTEGER,
  feature            TEXT NOT NULL,
  model              TEXT NOT NULL,
  model_id           TEXT,
  status             TEXT NOT NULL DEFAULT 'success',
  prompt_tokens      INTEGER NOT NULL DEFAULT 0,
  completion_tokens  INTEGER NOT NULL DEFAULT 0,
  neurons            REAL NOT NULL DEFAULT 0,
  neuron_source      TEXT NOT NULL DEFAULT 'none',
  error_message      TEXT,
  meta_json          TEXT,
  created_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_social_ai_usage_member_day
  ON social_ai_usage(member_id, created_at);

CREATE INDEX IF NOT EXISTS idx_social_ai_usage_day
  ON social_ai_usage(created_at);

-- 并发预算保护：调用前预留额度，成功后按真实用量结算，失败后释放
CREATE TABLE IF NOT EXISTS social_ai_reservations (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id         INTEGER NOT NULL REFERENCES members(id),
  brand_id          INTEGER,
  feature           TEXT NOT NULL,
  model             TEXT NOT NULL,
  reserved_neurons  REAL NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'reserved',
  settled_neurons   REAL,
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_social_ai_reservations_member
  ON social_ai_reservations(member_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_social_ai_reservations_status
  ON social_ai_reservations(status, expires_at);

CREATE TABLE IF NOT EXISTS social_trend_analyses (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id            INTEGER NOT NULL REFERENCES members(id),
  brand_id             INTEGER NOT NULL REFERENCES social_brands(id) ON DELETE CASCADE,
  mode                 TEXT NOT NULL DEFAULT 'standard',
  model                TEXT NOT NULL,
  trend_ids            TEXT NOT NULL,
  trend_ids_key        TEXT NOT NULL DEFAULT '',
  cache_key            TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'success',
  result_json          TEXT,
  source_snapshot_json TEXT,
  prompt_tokens        INTEGER NOT NULL DEFAULT 0,
  completion_tokens    INTEGER NOT NULL DEFAULT 0,
  neurons              REAL NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_social_trend_analyses_cache
  ON social_trend_analyses(member_id, brand_id, cache_key);

CREATE INDEX IF NOT EXISTS idx_social_trend_analyses_brand
  ON social_trend_analyses(member_id, brand_id, created_at);

CREATE TABLE IF NOT EXISTS social_topic_trends (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id     INTEGER NOT NULL REFERENCES members(id),
  topic_id      INTEGER NOT NULL,
  trend_id      INTEGER,
  source_scope  TEXT NOT NULL DEFAULT 'brand',
  snapshot_json TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_social_topic_trends_topic
  ON social_topic_trends(member_id, topic_id);

CREATE INDEX IF NOT EXISTS idx_social_topic_trends_trend
  ON social_topic_trends(member_id, trend_id);
`;

export function runMigrationAiTrendsV1(db) {
  const applied = [];
  const errors = [];
  try {
    db.exec("BEGIN");
    db.exec(AI_TRENDS_SCHEMA);
    applied.push(
      "social_ai_usage",
      "idx_social_ai_usage_member_day",
      "idx_social_ai_usage_day",
      "social_ai_reservations",
      "idx_social_ai_reservations_member",
      "idx_social_ai_reservations_status",
      "social_trend_analyses",
      "uq_social_trend_analyses_cache",
      "idx_social_trend_analyses_brand",
      "social_topic_trends",
      "idx_social_topic_trends_topic",
      "idx_social_topic_trends_trend"
    );
    db.exec("COMMIT");
    return { ok: true, applied, errors };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    errors.push(err && err.message ? err.message : String(err));
    return { ok: false, applied, errors };
  }
}

if (process.argv.includes("--print-sql")) {
  console.log(AI_TRENDS_SCHEMA);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  const db = new DatabaseSync(dbFile);
  const result = runMigrationAiTrendsV1(db);
  if (!result.ok) {
    console.error("[migrate-ai-trends-v1] 失败:", result.errors.join("; "));
    process.exit(1);
  }
  console.log("[migrate-ai-trends-v1] 已应用:", result.applied.join(", "));
}
