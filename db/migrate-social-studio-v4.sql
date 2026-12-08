-- 社媒工作台 · 第四阶段：全球目标市场时区
-- 只加列与索引，不删除任何业务数据。
-- scheduled_at_utc 的历史行回填由应用层按原时区（含夏令时规则）精确完成，
-- 不在这里用固定时差近似，避免纽约/洛杉矶/伦敦等城市的夏令时误差。

ALTER TABLE social_post_schedules ADD COLUMN market_city TEXT NOT NULL DEFAULT '';
ALTER TABLE social_post_schedules ADD COLUMN scheduled_at_utc TEXT;

CREATE INDEX IF NOT EXISTS idx_social_schedules_utc
  ON social_post_schedules(member_id, scheduled_at_utc);
