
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
-- 中文对照（选填）：英文标题/正文对应的中文翻译，只补列，不改动已有数据
ALTER TABLE social_posts ADD COLUMN title_zh TEXT NOT NULL DEFAULT '';
ALTER TABLE social_posts ADD COLUMN caption_zh TEXT NOT NULL DEFAULT '';

-- 发布效果记录：播放/点赞/评论/分享/收藏/涨粉 + 表现标签，只补列
ALTER TABLE social_post_schedules ADD COLUMN views INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN likes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN comments INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN shares INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN saves INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN new_followers INTEGER NOT NULL DEFAULT 0;
ALTER TABLE social_post_schedules ADD COLUMN performance TEXT NOT NULL DEFAULT '';

UPDATE social_topics SET content_format = (
  CASE content_type
    WHEN 'post' THEN 'single_image'
    WHEN 'carousel' THEN 'carousel'
    WHEN 'reel' THEN 'reels'
    WHEN 'video' THEN 'product_video'
    WHEN 'story' THEN 'other'
    ELSE 'other'
  END
)
 WHERE content_format IS NULL OR content_format = '';
UPDATE social_posts SET content_format = (
  CASE content_type
    WHEN 'post' THEN 'single_image'
    WHEN 'carousel' THEN 'carousel'
    WHEN 'reel' THEN 'reels'
    WHEN 'video' THEN 'product_video'
    WHEN 'story' THEN 'other'
    ELSE 'other'
  END
)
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
