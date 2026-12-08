-- 生产增量迁移（2026-12-09）：社媒运营 UI 优化 + 发布效果记录 + 全球目标市场时区
-- 只加列与索引，不修改、不删除任何业务数据。
-- 已核对该日生产结构：social_posts 缺 title_zh/caption_zh；
-- social_post_schedules 缺效果统计 7 列与 market_city/scheduled_at_utc。
-- 历史排期的 scheduled_at_utc 由应用层按原时区（含夏令时规则）精确回填，不用固定时差近似。

ALTER TABLE social_posts ADD COLUMN title_zh TEXT NOT NULL DEFAULT '';
ALTER TABLE social_posts ADD COLUMN caption_zh TEXT NOT NULL DEFAULT '';

ALTER TABLE social_post_schedules ADD COLUMN views INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN likes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN comments INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN shares INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN saves INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN new_followers INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN performance TEXT NOT NULL DEFAULT '';

ALTER TABLE social_post_schedules ADD COLUMN market_city TEXT NOT NULL DEFAULT '';
ALTER TABLE social_post_schedules ADD COLUMN scheduled_at_utc TEXT;

CREATE INDEX IF NOT EXISTS idx_social_schedules_utc
  ON social_post_schedules(member_id, scheduled_at_utc);
