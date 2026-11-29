-- 独立站春哥 · 会员中心数据库结构（Cloudflare D1 / SQLite）
-- 使用方式：wrangler d1 execute chunge-db --file=db/schema.sql --remote

PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------
-- 会员
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS members (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  member_code  TEXT    NOT NULL UNIQUE,              -- 会员编号，如 CG0001（删除时改为 DEL-… 释放编码）
  archived_member_code TEXT,                          -- 删除时归档的原会员编号，仅留档不占用唯一编码
  name         TEXT    NOT NULL,
  contact      TEXT,                                  -- 联系方式（选填）
  wechat_note  TEXT,                                  -- 微信备注（选填）
  source       TEXT,                                  -- 会员来源（选填）
  notes        TEXT,                                  -- 管理员备注（选填）
  status       TEXT    NOT NULL DEFAULT 'active',     -- active | paused | disabled
  member_type  TEXT    NOT NULL DEFAULT 'lifetime',   -- 永久会员
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  last_login_at TEXT,
  deleted_at   TEXT                                   -- 软删除时间
);
CREATE INDEX IF NOT EXISTS idx_members_status ON members(status);
CREATE INDEX IF NOT EXISTS idx_members_deleted ON members(deleted_at);

-- ------------------------------------------------------------
-- 访问码（只保存哈希，不保存明文）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS access_codes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id   INTEGER NOT NULL REFERENCES members(id),
  code_hash   TEXT    NOT NULL UNIQUE,               -- SHA-256(pepper + 规范化访问码)
  code_hint   TEXT,                                  -- 仅用于后台辨识，如 VG8K-••••-••••
  status      TEXT    NOT NULL DEFAULT 'active',     -- active | revoked
  created_at  TEXT    NOT NULL,
  revoked_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_access_codes_member ON access_codes(member_id);

-- ------------------------------------------------------------
-- 会员登录会话
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id   INTEGER NOT NULL REFERENCES members(id),
  token_hash  TEXT    NOT NULL UNIQUE,               -- 会话令牌的 SHA-256
  expires_at  TEXT    NOT NULL,
  created_at  TEXT    NOT NULL,
  last_seen_at TEXT   NOT NULL,
  ip_hash     TEXT,
  user_agent  TEXT,
  revoked_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_member ON sessions(member_id);
-- 单会话保障：同一会员只允许一条未撤销的 session
CREATE UNIQUE INDEX IF NOT EXISTS uq_sessions_member_active ON sessions(member_id) WHERE revoked_at IS NULL;

-- ------------------------------------------------------------
-- 管理员
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admins (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE,
  password_hash TEXT    NOT NULL,                    -- PBKDF2-SHA256 迭代 210000
  status        TEXT    NOT NULL DEFAULT 'active',   -- active | disabled
  created_at    TEXT    NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id    INTEGER NOT NULL REFERENCES admins(id),
  token_hash  TEXT    NOT NULL UNIQUE,
  expires_at  TEXT    NOT NULL,
  created_at  TEXT    NOT NULL,
  last_seen_at TEXT    NOT NULL,
  ip_hash     TEXT,
  revoked_at  TEXT
);

-- ------------------------------------------------------------
-- 内容分类
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS content_categories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL,
  slug        TEXT    NOT NULL UNIQUE,
  type        TEXT    NOT NULL DEFAULT 'course',      -- course | resource | tool | topic
  description TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  status      TEXT    NOT NULL DEFAULT 'active',      -- active | disabled
  created_at  TEXT    NOT NULL
);

-- ------------------------------------------------------------
-- 课程 / 图文内容
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS contents (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  title          TEXT    NOT NULL,
  slug           TEXT    NOT NULL,
  category_id    INTEGER REFERENCES content_categories(id),
  content_type   TEXT    NOT NULL DEFAULT 'article',    -- article | chapter
  nav_category   TEXT,                                   -- guide|products|build|marketing
  content_scope  TEXT    NOT NULL DEFAULT 'member_course', -- free_course | member_course | tool_guide
  content_format TEXT    NOT NULL DEFAULT 'markdown',   -- markdown | html
  excerpt        TEXT,
  body           TEXT    NOT NULL DEFAULT '',           -- Markdown 或过滤后的 HTML
  cover_image    TEXT,                                   -- /media/ 开头的站内图片
  access_level   TEXT    NOT NULL DEFAULT 'member',     -- free | member
  status         TEXT    NOT NULL DEFAULT 'draft',      -- draft | published | archived
  sort_order     INTEGER NOT NULL DEFAULT 0,
  lesson_no      INTEGER NOT NULL DEFAULT 0,            -- 课程序号：会员课程按 "01.N" 的 N，免费课程按标题前缀 "01｜"/"一、" 解析；0 表示无编号（排在最后）
  created_at     TEXT    NOT NULL,
  updated_at     TEXT    NOT NULL,
  published_at   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_contents_slug ON contents(slug);
CREATE INDEX IF NOT EXISTS idx_contents_category ON contents(category_id);
CREATE INDEX IF NOT EXISTS idx_contents_status ON contents(status);
CREATE INDEX IF NOT EXISTS idx_contents_nav_category ON contents(nav_category);
CREATE INDEX IF NOT EXISTS idx_contents_scope ON contents(content_scope);

-- 章节课的章节内容（同页内切换）
CREATE TABLE IF NOT EXISTS content_chapters (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  content_id INTEGER NOT NULL REFERENCES contents(id) ON DELETE CASCADE,
  title      TEXT    NOT NULL,
  body       TEXT    NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_content_chapters_content ON content_chapters(content_id, sort_order);

-- 内容与分类的多对多关联（免费课程专题等；文章本体仍只有一条记录）
CREATE TABLE IF NOT EXISTS content_category_links (
  content_id  INTEGER NOT NULL REFERENCES contents(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES content_categories(id) ON DELETE CASCADE,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL,
  PRIMARY KEY (content_id, category_id)
);
CREATE INDEX IF NOT EXISTS idx_category_links_category ON content_category_links(category_id, sort_order);

-- ------------------------------------------------------------
-- 附件 / 资料（文件本体在 R2 私有存储）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS resources (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT    NOT NULL,
  slug          TEXT,                                  -- 详情页 URL 标识（唯一索引，NULL 不冲突）
  description   TEXT,
  excerpt       TEXT,                                  -- 内容摘要
  body          TEXT,                                  -- 图文教程正文
  resource_type TEXT    NOT NULL DEFAULT 'file',       -- article 图文教程 | file 文件资料
  cover_image   TEXT,                                  -- 封面图片（/media/ 或 R2 地址）
  tags          TEXT,                                  -- 标签（逗号分隔）
  file_key      TEXT,                                  -- R2 object key（文件资料必填，图文教程为空）
  file_name     TEXT,
  file_type     TEXT,                                  -- pdf | xlsx | docx | image | zip
  file_size     INTEGER,
  category_id   INTEGER REFERENCES content_categories(id),
  access_level  TEXT    NOT NULL DEFAULT 'member',     -- free | member（运营资料库固定 member）
  status        TEXT    NOT NULL DEFAULT 'draft',      -- draft | published | archived
  version       TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resources_status ON resources(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_resources_file_key ON resources(file_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_resources_slug ON resources(slug);
CREATE INDEX IF NOT EXISTS idx_resources_category ON resources(category_id);

-- ------------------------------------------------------------
-- 网页工具
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tools (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  slug         TEXT    NOT NULL UNIQUE,
  intro        TEXT,
  usage_text   TEXT,
  entry_url    TEXT    NOT NULL,                      -- 站内受保护路径，如 /tools/pricing/
  access_level TEXT    NOT NULL DEFAULT 'member',     -- free | member
  status       TEXT    NOT NULL DEFAULT 'draft',      -- draft | published | archived
  sort_order   INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT    NOT NULL
);

-- ------------------------------------------------------------
-- 网站基础设置（键值存储，未写入时使用代码内默认值）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ------------------------------------------------------------
-- 课程附件（文件本体在 R2 私有存储，每篇课程可多附件）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS content_files (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  content_id INTEGER NOT NULL REFERENCES contents(id) ON DELETE CASCADE,
  file_key   TEXT    NOT NULL,                      -- R2 object key
  file_name  TEXT    NOT NULL,
  file_type  TEXT,
  file_size  INTEGER,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL,
  updated_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_content_files_content_id ON content_files(content_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_content_files_file_key ON content_files(file_key);

-- ------------------------------------------------------------
-- 运营资料库附件（文件资料/图文教程均可多附件）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS resource_files (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  resource_id INTEGER NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  file_key    TEXT    NOT NULL,
  file_name   TEXT    NOT NULL,
  file_type   TEXT,
  file_size   INTEGER,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resource_files_resource_id ON resource_files(resource_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_resource_files_file_key ON resource_files(file_key);

-- ------------------------------------------------------------
-- 安全操作日志
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT    NOT NULL,                        -- member | admin | system
  actor_id   INTEGER,
  action     TEXT    NOT NULL,
  detail     TEXT,
  ip_hash    TEXT,
  created_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

-- ------------------------------------------------------------
-- 登录限流
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS login_attempts (
  attempt_key   TEXT PRIMARY KEY,                     -- 如 ip:<hash> 或 code:<hash前缀>
  failures      INTEGER NOT NULL DEFAULT 0,
  window_start  TEXT    NOT NULL,
  locked_until  TEXT
);

-- ------------------------------------------------------------
-- 学员案例（首页与 /cases/ 共用这一套数据）
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cases (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT    NOT NULL,
  slug          TEXT    NOT NULL UNIQUE,
  cover_image   TEXT,                                  -- /media/ 开头的站内图片地址
  summary       TEXT,
  student_background TEXT,                             -- 学员背景（选填，空则不展示）
  project_direction  TEXT,                             -- 项目方向（选填，空则不展示）
  main_features      TEXT,                             -- 主要特点（选填，空则不展示）
  body          TEXT    NOT NULL DEFAULT '',           -- Markdown 或过滤后的 HTML
  content_format TEXT   NOT NULL DEFAULT 'markdown',   -- markdown | html
  category      TEXT,
  external_link TEXT,                                  -- 选填外部链接
  status        TEXT    NOT NULL DEFAULT 'draft',      -- draft | published | archived | deleted
  sort_order    INTEGER NOT NULL DEFAULT 0,
  show_on_home  INTEGER NOT NULL DEFAULT 0,            -- 1 = 在首页学员案例板块展示
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL,
  published_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_cases_status ON cases(status);

-- ------------------------------------------------------------
-- 内容分类
-- 正式分类（五阶段 / 免费课程四分类 / 资料库六分类）由 db/migrate-*.mjs 迁移脚本创建。
-- 历史通用分类（start/validate/... 与 sop/prompt）已下线，不再写入初始数据。
-- ------------------------------------------------------------
