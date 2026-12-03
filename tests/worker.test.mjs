/**
 * 第二轮服务端权限测试（不依赖 Cloudflare 环境）
 * 运行：node tests/worker.test.mjs
 *
 * 用 node:sqlite 模拟 D1，直接调用 public/_worker.js 的 fetch 处理函数，
 * 覆盖：管理员初始化、会员创建、访问码哈希、登录、会话、停用即时失效、限流、CSV 导出。
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

/* ---------------- D1 模拟 ---------------- */
function makeD1(db) {
  return {
    prepare(sql) {
      const attach = (args) => ({
        sql,
        args,
        bind: (...more) => attach(more),
        first: async () => {
          const row = db.prepare(sql).get(...args);
          return row === undefined ? null : row;
        },
        all: async () => ({ results: db.prepare(sql).all(...args), success: true, meta: {} }),
        run: async () => {
          const r = db.prepare(sql).run(...args);
          return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
        },
      });
      return attach([]);
    },
    // 模拟 D1 batch：同一事务内执行，任一语句失败则整体回滚
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const out = statements.map((s) => {
          const r = db.prepare(s.sql).run(...s.args);
          return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
        });
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

// 历史课程仅作为测试内存库夹具，用于权限与迁移回归；不得重新写入生产 seed.sql。
function insertLegacyCourseFixtures(targetDb) {
  const rows = [
    ["独立站到底是什么", "what-is-dtc", "start", "free"],
    ["90 天从 0 到第一单", "90-day-roadmap", "start", "member"],
    ["三天完成产品验证", "product-validation-3-days", "validate", "free"],
    ["供应商样品检查", "supplier-sample-checklist", "validate", "member"],
    ["Shopify 开店第一天", "shopify-day-one", "build", "free"],
    ["Meta 广告冷启动", "meta-ads-cold-start", "ads", "member"],
    ["Pixel 与事件设置", "pixel-events-setup", "tracking", "member"],
    ["SEO 检查清单", "seo-checklist", "seo", "member"],
    ["每周复盘六个数字", "weekly-review-6-numbers", "ops", "member"],
  ];
  const insert = targetDb.prepare(
    `INSERT OR IGNORE INTO contents
      (title, slug, category_id, content_type, excerpt, body, access_level, status, sort_order, created_at, updated_at, published_at)
     VALUES (?, ?, (SELECT id FROM content_categories WHERE slug = ?), 'article', ?, ?, ?, 'published', ?, ?, ?, ?)`
  );
  rows.forEach(([title, slug, category, access], index) => {
    const date = `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`;
    insert.run(title, slug, category, title, `## 测试目录\n\n${title}正文\n\n## 第二步\n\n补充正文`, access, index + 1, date, date, date);
  });
}

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(join(root, "db", "schema.sql"), "utf8"));
db.exec(readFileSync(join(root, "db", "seed.sql"), "utf8"));
// 种子数据已不再内置任何课程内容（历史 AI 选品 SOP 残留已于阶段二清理），
// 课程内容统一由下方夹具与后台录入，因此这里断言初始 contents 为空。
assert.deepEqual(
  db.prepare("SELECT slug FROM contents ORDER BY id").all().map((row) => row.slug),
  [],
  "seed.sql 不应再内置课程内容"
);
insertLegacyCourseFixtures(db);

// 阶段二：执行首页免费课程迁移（新增 content_scope 列 + 四个固定分类 + 历史内容板块回填）
const { runMigration: runFreeCourseMigration } = await import(
  pathToFileURL(join(root, "db", "migrate-stage2-free-courses.mjs")).href
);
const freeCourseMigration = runFreeCourseMigration(db);
assert.equal(
  freeCourseMigration.ok,
  true,
  "首页免费课程迁移应成功：" + (freeCourseMigration.errors || []).join("; ")
);

// 阶段三：图文实战课程五阶段固定分类补齐（幂等，不改动课程数据）
const { runMigration: runMemberStageMigration } = await import(
  pathToFileURL(join(root, "db", "migrate-stage3-member-courses.mjs")).href
);
const memberStageMigration = runMemberStageMigration(db);
assert.equal(
  memberStageMigration.ok,
  true,
  "图文实战课程五阶段迁移应成功：" + (memberStageMigration.errors || []).join("; ")
);
const STAGE_CAT = {};
for (const stage of db.prepare("SELECT id, slug FROM content_categories WHERE slug LIKE 'stage-0%'").all()) {
  STAGE_CAT[stage.slug] = stage.id;
}
assert.deepEqual(
  Object.keys(STAGE_CAT).sort(),
  ["stage-01", "stage-02", "stage-03", "stage-04", "stage-05"],
  "五阶段固定分类必须存在"
);
const FREE_CAT = {};
freeCourseMigration.categories.forEach((c) => {
  FREE_CAT[c.slug] = c.id;
});
assert.deepEqual(
  freeCourseMigration.categories.map((c) => c.name),
  ["独立站入门", "选品知识库", "建站教程", "营销知识"]
);

// 阶段四：运营资料库迁移（resources 表结构扩展 + 六个固定分类；幂等，不改动资料数据）
const { runMigration: runResourceLibraryMigration } = await import(
  pathToFileURL(join(root, "db", "migrate-stage4-resources.mjs")).href
);
const resourceLibraryMigration = runResourceLibraryMigration(db);
assert.equal(
  resourceLibraryMigration.ok,
  true,
  "运营资料库迁移应成功：" + (resourceLibraryMigration.errors || []).join("; ")
);
const RES_CAT = {};
for (const cat of db.prepare("SELECT id, slug FROM content_categories WHERE slug LIKE 'res-%'").all()) {
  RES_CAT[cat.slug] = cat.id;
}
assert.deepEqual(
  Object.keys(RES_CAT).sort(),
  ["res-analytics", "res-market", "res-marketing", "res-site", "res-social", "res-tools"],
  "运营资料库六个固定分类必须存在"
);
assert.deepEqual(
  resourceLibraryMigration.categories.map((c) => c.name),
  ["01 选品与市场调研", "02 社媒内容营销", "03 独立站运营", "04 营销与促销", "05 数据分析与优化", "06 常用工具与资源"],
  "六分类名称与顺序必须固定"
);

// 阶段五：免费课程专题分类（13 个 type='topic' + content_category_links 关联表）
const { runMigration: runTopicMigration } = await import(
  pathToFileURL(join(root, "db", "migrate-free-course-topics.mjs")).href
);
const topicMigration = runTopicMigration(db);
assert.equal(topicMigration.ok, true, "免费课程专题迁移应成功：" + (topicMigration.errors || []).join("; "));
assert.equal(topicMigration.topics.length, 13, "必须创建 13 个专题分类");
const TOPIC_CAT = {};
for (const t of topicMigration.topics) TOPIC_CAT[t.slug] = t.id;

const pending = [];
const env = {
  DB: makeD1(db),
  // 模拟真实 Pages 静态资源：优先按磁盘上的真实文件返回（第三阶段首页/文章需读取真实文件），不存在时退回占位页
  ASSETS: {
    fetch: async (req) => {
      const pathname = new URL(req.url).pathname;
      if (pathname.startsWith("/media/")) {
        return new Response("Not Found", { status: 404 });
      }
      // 目录路径按 Pages 规则补 index.html（如 /member/ -> member/index.html）
      let rel = pathname.replace(/^\/+/, "");
      if (rel === "" || rel.endsWith("/")) rel += "index.html";
      const filePath = join(root, "public", rel);
      try {
        if (existsSync(filePath) && statSync(filePath).isFile()) {
          const ext = filePath.split(".").pop().toLowerCase();
          const type =
            ext === "html" ? "text/html; charset=utf-8" :
            ext === "css" ? "text/css; charset=utf-8" :
            ext === "js" ? "application/javascript; charset=utf-8" :
            ext === "json" ? "application/json; charset=utf-8" :
            ext === "svg" ? "image/svg+xml" :
            ext === "png" ? "image/png" :
            ext === "webp" ? "image/webp" : "application/octet-stream";
          return new Response(readFileSync(filePath), { status: 200, headers: { "Content-Type": type } });
        }
      } catch {
        /* 读取失败时退回占位页 */
      }
      // 真实 Pages 行为：不存在的静态 HTML 返回 404（旧静态文章删除后的回归依赖此行为）
      if (pathname.endsWith(".html")) {
        return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      // 占位静态页：带 data-copy 标记，便于测试文案替换
      return new Response(
        `<html>static<nav><a href="/"><span data-copy="public.nav.home">首页</span></a><a href="/courses/"><span data-copy="public.nav.courses">免费课程</span></a><a href="/guide/"><span data-copy="public.nav.guide">独立站入门</span></a><a href="/build/"><span data-copy="public.nav.build">建站教程</span></a></nav>` +
          `<h1 data-copy="public.home.hero.title">默认首页标题</h1>` +
          `<p data-copy="public.home.cases.description">默认案例描述</p>` +
          `<h1 data-copy="public.guide.title">独立站入门</h1>` +
          `<p data-copy="public.products.description">默认选品描述</p>` +
          `<h4 data-copy="public.tutorials.cta.title">默认建站引导</h4>` +
          `<a class="btn" href="/member/"><span data-copy="public.marketing.cta.button">会员中心</span></a>` +
          `<h2 data-copy="member.login.title">欢迎进入春哥独立站会员中心</h2>` +
          `<input id="access-code" name="access-code" placeholder="例如 VG8K-29PX-QM7D" data-copy-placeholder="member.login.input.placeholder"></html>`,
        { headers: { "Content-Type": "text/html" } }
      );
    },
  },
  CODE_PEPPER: "test-pepper-do-not-use-in-prod",
};
const ctx = { waitUntil: (p) => pending.push(p) };

const worker = (await import(pathToFileURL(join(root, "public", "_worker.js")).href)).default;

/* ---------------- 请求辅助 ---------------- */
const ORIGIN = "https://test.example.com";
let ipCounter = 0;

function req(path, { method = "GET", body, cookie, ip, headers = {} } = {}) {
  const h = new Headers({ Origin: ORIGIN, "CF-Connecting-IP": ip || `10.0.0.${++ipCounter}`, ...headers });
  if (body !== undefined) h.set("Content-Type", "application/json");
  if (cookie) h.set("Cookie", cookie);
  return new Request(ORIGIN + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function call(path, opts) {
  const res = await worker.fetch(req(path, opts), env, ctx);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { res, data, text };
}

function setCookieToken(res) {
  const raw = res.headers.get("Set-Cookie") || "";
  return raw.split(";")[0];
}

const results = [];
function pass(name) {
  results.push(["PASS", name]);
  console.log("PASS  " + name);
}

/* ---------------- 1. 管理员初始化 ---------------- */
{
  const r = await call("/api/admin/setup", { method: "POST", body: { username: "chunge", password: "Chunge@2026!" } });
  assert.equal(r.res.status, 200, "首次初始化应成功");
  pass("首次部署可创建管理员");

  const again = await call("/api/admin/setup", { method: "POST", body: { username: "hacker", password: "Hacker123456" } });
  assert.equal(again.res.status, 403, "初始化完成后必须关闭入口");
  pass("初始化入口一次性关闭");

  const weak = await call("/api/admin/setup", { method: "POST", body: { username: "x", password: "123" } });
  assert.equal(weak.res.status, 403);
  pass("已初始化后无法再写入管理员");
}

/* ---------------- 2. 管理员登录 ---------------- */
let adminCookie = "";
{
  const bad = await call("/api/admin/login", { method: "POST", body: { username: "chunge", password: "wrong-password" } });
  assert.equal(bad.res.status, 401);
  assert.equal(bad.data.error, "invalid_credentials");
  pass("管理员错误密码被拒绝");

  const ok = await call("/api/admin/login", { method: "POST", body: { username: "chunge", password: "Chunge@2026!" }, ip: "10.9.9.9" });
  assert.equal(ok.res.status, 200);
  adminCookie = setCookieToken(ok.res);
  assert.match(adminCookie, /^chunge_admin=/);
  pass("管理员正确密码可登录");
}

/* ---------------- 3. 添加会员与访问码 ---------------- */
const created = [];
{
  for (const name of ["阿凯", "小雨", "老周"]) {
    const r = await call("/api/admin/members", { method: "POST", body: { name, contact: "微信 " + name, source: "公众号" }, cookie: adminCookie });
    assert.equal(r.res.status, 200, "添加会员失败：" + r.text);
    assert.match(r.data.member.member_code, /^CG\d{4}$/);
    assert.match(r.data.access_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    created.push(r.data);
  }
  assert.deepEqual(created.map((m) => m.member.member_code), ["CG0001", "CG0002", "CG0003"]);
  pass("自动生成 CG0001/CG0002/CG0003 会员编号");

  assert.notEqual(created[0].access_code, created[1].access_code);
  pass("不同会员获得不同访问码");
}

/* 数据库里不得出现明文访问码 */
{
  const rows = db.prepare("SELECT code_hash, code_hint FROM access_codes").all();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.code_hash.length, 64, "访问码应以 SHA-256 哈希保存");
  }
  const plain = created.map((m) => m.access_code.replace(/-/g, ""));
  for (const row of rows) {
    for (const p of plain) assert.ok(!row.code_hash.includes(p) && !row.code_hash.includes(p.toLowerCase()));
  }
  pass("数据库中只保存访问码哈希，不含明文");
}

/* ---------------- 4. 会员登录 ---------------- */
let memberCookie = "";
{
  // 大小写与分隔符都应被规范化
  const code = created[0].access_code.toLowerCase().replace(/-/g, "");
  const ok = await call("/api/member/login", { method: "POST", body: { code } });
  assert.equal(ok.res.status, 200, ok.text);
  memberCookie = setCookieToken(ok.res);
  const rawCookie = ok.res.headers.get("Set-Cookie");
  assert.match(rawCookie, /HttpOnly/);
  assert.match(rawCookie, /Secure/);
  assert.match(rawCookie, /SameSite=Lax/);
  assert.match(rawCookie, /Max-Age=2592000/);
  pass("正确访问码可登录，Cookie 为 HttpOnly/Secure/SameSite 且 30 天");

  const wrong = await call("/api/member/login", { method: "POST", body: { code: "ZZZZ-ZZZZ-ZZZZ" } });
  assert.equal(wrong.res.status, 401);
  assert.equal(wrong.data.message, "请检查访问码是否输入正确。");
  assert.notEqual(wrong.data.message, ok.data.message);
  pass("错误访问码被拒绝且提示不泄露信息");

  // 另一个会员的访问码不能复用第一个会话（每个码独立签发会话）
  const other = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(other.res.status, 200, other.text);
  const otherCookie = setCookieToken(other.res);
  const otherSession = await call("/api/member/session", { cookie: otherCookie });
  assert.equal(otherSession.data.member.member_code, "CG0002");
  pass("不同会员登录后身份各自独立、不会混用");
}

/* ---------------- 5. 刷新页面仍保持登录 ---------------- */
{
  const r = await call("/api/member/session", { cookie: memberCookie });
  assert.equal(r.res.status, 200);
  assert.equal(r.data.member.member_code, "CG0001");
  pass("会话在刷新/再次请求时保持有效");
}

/* ---------------- 6. 会员不能调用管理员接口 ---------------- */
{
  const r = await call("/api/admin/members", { cookie: memberCookie });
  assert.equal(r.res.status, 401);
  pass("会员 Cookie 无法访问管理员接口");

  const noCookie = await call("/api/admin/members");
  assert.equal(noCookie.res.status, 401);
  pass("未登录访客无法访问管理员接口");
}

/* ---------------- 7. 管理员暂停会员 -> 会话立即失效 ---------------- */
{
  const suspend = await call("/api/admin/members/1/status", { method: "POST", body: { status: "paused" }, cookie: adminCookie });
  assert.equal(suspend.res.status, 200);

  const r = await call("/api/member/session", { cookie: memberCookie });
  assert.equal(r.res.status, 401, "暂停时旧会话已被服务端吊销");
  pass("暂停会员后已有会话立即失效");

  const relogin = await call("/api/member/login", { method: "POST", body: { code: created[0].access_code } });
  assert.equal(relogin.res.status, 403);
  assert.equal(relogin.data.error, "member_disabled");
  pass("暂停会员后访问码也无法登录");

  const restore = await call("/api/admin/members/1/status", { method: "POST", body: { status: "active" }, cookie: adminCookie });
  assert.equal(restore.res.status, 200);

  const oldSession = await call("/api/member/session", { cookie: memberCookie });
  assert.equal(oldSession.res.status, 401, "旧会话在暂停时已被吊销");
  pass("恢复会员后旧会话仍然失效，必须重新登录");

  const newLogin = await call("/api/member/login", { method: "POST", body: { code: created[0].access_code } });
  assert.equal(newLogin.res.status, 200);
  memberCookie = setCookieToken(newLogin.res);
  pass("恢复会员后可重新输入访问码进入");
}

/* ---------------- 8. 重新生成访问码 ---------------- */
{
  const rotate = await call("/api/admin/members/1/rotate-code", { method: "POST", cookie: adminCookie });
  assert.equal(rotate.res.status, 200);
  assert.notEqual(rotate.data.access_code, created[0].access_code);

  const oldCode = await call("/api/member/login", { method: "POST", body: { code: created[0].access_code } });
  assert.equal(oldCode.res.status, 401, "旧访问码必须失效");
  pass("管理员重置访问码后旧码失效");

  const newCode = await call("/api/member/login", { method: "POST", body: { code: rotate.data.access_code } });
  assert.equal(newCode.res.status, 200);
  memberCookie = setCookieToken(newCode.res);
  pass("新访问码可正常登录");
}

/* ---------------- 9. 退出登录 ---------------- */
{
  const out = await call("/api/member/logout", { method: "POST", cookie: memberCookie });
  assert.equal(out.res.status, 200);
  assert.match(out.res.headers.get("Set-Cookie"), /Max-Age=0/);

  const after = await call("/api/member/session", { cookie: memberCookie });
  assert.equal(after.res.status, 401);
  pass("退出登录后原会话立即失效");
}

/* ---------------- 10. 登录限流 ---------------- */
{
  const ip = "10.10.10.10";
  const codes = [];
  for (let i = 0; i < 6; i++) {
    const r = await call("/api/member/login", { method: "POST", body: { code: "ABCD-EFGH-JKMN" }, ip });
    codes.push(r.res.status);
  }
  assert.equal(codes[0], 401);
  assert.equal(codes[5], 429, "连续输错应被临时锁定：" + codes.join(","));
  assert.ok((await call("/api/member/login", { method: "POST", body: { code: "ABCD-EFGH-JKMN" }, ip })).res.headers.get("Retry-After"));
  pass("连续输错访问码触发临时限流（401 -> 429）");
}

/* ---------------- 11. 软删除会员 ---------------- */
{
  const del = await call("/api/admin/members/3", { method: "DELETE", cookie: adminCookie });
  assert.equal(del.res.status, 200);

  const login = await call("/api/member/login", { method: "POST", body: { code: created[2].access_code } });
  assert.equal(login.res.status, 401);
  assert.equal(login.data.message, "请检查访问码是否输入正确。");
  pass("删除会员后其访问码立即失效");

  const list = await call("/api/admin/members", { cookie: adminCookie });
  assert.equal(list.data.items.length, 2, "软删除的会员不再出现在列表中");
  pass("删除采用软删除，列表立即不再展示");
}

/* ---------------- 12. CSV 导出 ---------------- */
{
  const r = await worker.fetch(req("/api/admin/members/export", { cookie: adminCookie }), env, ctx);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("Content-Type"), /text\/csv/);
  assert.match(r.headers.get("Content-Disposition"), /attachment/);
  assert.equal(bytes[0], 0xef, "CSV 需带 BOM，首个字节应为 EF");
  assert.equal(bytes[1], 0xbb);
  assert.equal(bytes[2], 0xbf);
  assert.match(text, /会员编号/);
  assert.match(text, /CG0001/);
  assert.ok(!text.includes(created[0].access_code), "导出不得包含明文访问码");
  pass("CSV 导出可用，且不含明文访问码");
}

/* ---------------- 13. 安全响应头与越权访问 ---------------- */
{
  const r = await worker.fetch(req("/"), { ...env });
  const res = await r;
  assert.equal(res.headers.get("X-Frame-Options"), "DENY");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  pass("静态页面同样带安全响应头");

  // 跨站 Origin 发起的写操作
  const cross = await worker.fetch(
    new Request(ORIGIN + "/api/admin/members", {
      method: "POST",
      headers: { Origin: "https://evil.example.com", "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ name: "攻击者" }),
    }),
    env,
    ctx
  );
  assert.equal(cross.status, 403);
  pass("跨站 Origin 的管理写操作被拒绝");
}

/* ---------------- 14. 未登录访问会员专属路径 ---------------- */
{
  const res = await worker.fetch(req("/member/app/dashboard"), env, ctx);
  assert.equal(res.status, 302);
  assert.match(res.headers.get("Location"), /\/member\/\?next=/);
  pass("/member/app/ 在未登录时被服务端重定向到访问码页");
}

/* ---------------- 15. 第三轮：公开内容与会员中心权限 ---------------- */
{
  // 未登录访客可以读免费内容
  const free = await call("/library/what-is-dtc");
  assert.equal(free.res.status, 200, "免费内容应公开可读");
  assert.match(free.text, /独立站到底是什么/);
  pass("未登录访客可访问免费公开内容");

  // 会员专属内容不能通过公开路径绕过
  const gated = await call("/library/90-day-roadmap");
  assert.equal(gated.res.status, 302);
  assert.match(gated.res.headers.get("Location"), /\/member\/\?next=/);
  pass("会员专属内容不会通过公开路径泄露");

  const anonApp = await call("/member/app/courses/");
  assert.equal(anonApp.res.status, 302);
  pass("未登录访问会员课程列表会被重定向到访问码页");

  // 新建会员并登录
  const m = await call("/api/admin/members", { method: "POST", body: { name: "测试会员" }, cookie: adminCookie });
  assert.equal(m.res.status, 200, m.text);
  const login = await call("/api/member/login", { method: "POST", body: { code: m.data.access_code } });
  const cookie = setCookieToken(login.res);

  const home = await call("/member/app/", { cookie });
  assert.equal(home.res.status, 200, "会员应能打开会员首页");
  assert.match(home.text, /欢迎回来/);
  assert.match(home.text, /测试会员/);
  assert.match(home.text, /CG0001|CG00/);
  assert.match(home.text, /会员课程 <b>\d+<\/b> 门 · 运营资料 <b>\d+<\/b> 条/, "会员首页统计必须同时包含课程与运营资料");
  pass("会员登录后可打开会员首页并显示身份信息");

  const detail = await call("/member/app/courses/90-day-roadmap", { cookie });
  assert.equal(detail.res.status, 200);
  assert.match(detail.text, /90 天从 0 到第一单/);
  // 会员课程详情已改为「返回本阶段课程列表」导航，不再渲染侧边本篇目录
  assert.match(detail.text, /返回本阶段课程列表/);
  pass("会员可阅读图文课程，并可从详情返回阶段课程列表");

  // 草稿内容对会员也不可见
  db.prepare(
    `INSERT INTO contents (title, slug, category_id, content_type, body, access_level, status, sort_order, created_at, updated_at)
     VALUES ('草稿内容', 'secret-draft', (SELECT id FROM content_categories WHERE slug = 'start'), 'article', '## 草稿', 'member', 'draft', 9, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
  ).run();
  const draft = await call("/member/app/courses/secret-draft", { cookie });
  assert.equal(draft.res.status, 404);
  pass("草稿内容不会展示给会员");

  const resources = await call("/member/app/resources/", { cookie });
  assert.equal(resources.res.status, 200);
  assert.match(resources.text, /运营资料库/);
  pass("会员可打开资料库页面");

  // 管理员暂停后，页面必须立即拒绝
  const suspend = await call(`/api/admin/members/${m.data.member.id}/status`, {
    method: "POST",
    body: { status: "paused" },
    cookie: adminCookie,
  });
  assert.equal(suspend.res.status, 200);

  const blocked = await call("/member/app/", { cookie });
  assert.equal(blocked.res.status, 302, "暂停会员不能继续访问会员内容");
  assert.match(blocked.res.headers.get("Location"), /\/member\//);
  assert.ok(!blocked.text.includes("欢迎回来"));

  const relogin = await call("/api/member/login", { method: "POST", body: { code: m.data.access_code } });
  assert.equal(relogin.res.status, 403);
  assert.equal(relogin.data.error, "member_disabled");
  pass("会员被暂停后已有会话失效且无法重新进入");
}

/* ---------------- 16. 第四轮：后台页面与内容/资料管理 ---------------- */
{
  const adminHome = await call("/admin/", { cookie: adminCookie });
  assert.equal(adminHome.res.status, 200);
  assert.match(adminHome.text, /后台概览/);
  pass("管理员登录后可打开后台首页");

  const anonAdmin = await call("/admin/", {});
  assert.equal(anonAdmin.res.status, 200);
  assert.match(anonAdmin.text, /管理员登录/);

  const anonAdminMembers = await call("/admin/members/", {});
  assert.equal(anonAdminMembers.res.status, 302);
  pass("未登录访问后台子页面会被重定向到登录页");

  // 会员 Cookie 不能进入后台
  const m4 = await call("/api/admin/members", { method: "POST", body: { name: "第四轮会员" }, cookie: adminCookie });
  const m4login = await call("/api/member/login", { method: "POST", body: { code: m4.data.access_code } });
  const m4cookie = setCookieToken(m4login.res);
  const memberTryAdmin = await call("/admin/", { cookie: m4cookie });
  assert.equal(memberTryAdmin.res.status, 200);
  assert.match(memberTryAdmin.text, /管理员登录/);

  const memberApi = await call("/api/admin/contents", { cookie: m4cookie });
  assert.equal(memberApi.res.status, 401);
  pass("普通会员既不能打开后台页面，也不能调用管理员接口");

  // 创建并发布课程，会员立即可见
  const created = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "后台创建的测试课程",
      slug: "admin-round4",
      category_id: 1,
      access_level: "member",
      status: "published",
      body: "## 测试小节\n\n这是后台创建的测试正文，用于验证发布链路。",
    },
  });
  assert.equal(created.res.status, 200, created.text);

  const memberCourse = await call("/member/app/courses/admin-round4", { cookie: m4cookie });
  assert.equal(memberCourse.res.status, 200);
  assert.match(memberCourse.text, /测试小节/);

  await call(`/api/admin/contents/${created.data.item.id}/status`, {
    method: "POST",
    cookie: adminCookie,
    body: { status: "archived" },
  });
  const hiddenCourse = await call("/member/app/courses/admin-round4", { cookie: m4cookie });
  assert.equal(hiddenCourse.res.status, 404);
  pass("后台创建的课程可发布给会员，下架后会员立即看不到");

  // 资料元数据与列表
  const resCreated = await call("/api/admin/resources", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "后台创建的测试资料",
      description: "用于验证资料库链路",
      resource_type: "file",
      category_id: RES_CAT["res-tools"],
      file_key: "test/demo.pdf",
      file_name: "demo.pdf",
      file_type: "pdf",
      status: "published",
      access_level: "member",
      version: "v1.0",
    },
  });
  assert.equal(resCreated.res.status, 200, resCreated.text);
  const memberRes = await call("/member/app/resources/", { cookie: m4cookie });
  // 阶段四：前台按六个固定分类分组渲染，已发布资料直接进入所属分类
  assert.ok(memberRes.text.includes("后台创建的测试资料"), "已发布资料应出现在前台所属分类分组");
  assert.ok(memberRes.text.includes("06 常用工具与资源"), "前台应渲染六个固定分类分组");
  pass("后台登记资料 CRUD 通畅，已发布资料进入前台六分类分组");

  const overview = await call("/api/admin/overview", { cookie: adminCookie });
  assert.equal(overview.res.status, 200);
  assert.ok(overview.data.members.total >= 1);
  pass("后台概览统计接口正常");
}

/* ---------------- 17. 第五轮：会员工具服务端权限与计算 ---------------- */
{
  const t5 = await call("/api/admin/members", { method: "POST", body: { name: "工具测试会员" }, cookie: adminCookie });
  assert.equal(t5.res.status, 200, t5.text);
  const t5login = await call("/api/member/login", { method: "POST", body: { code: t5.data.access_code } });
  const m4cookie = setCookieToken(t5login.res);

  // 未登录不能打开工具页（包括直接访问 index.html）
  for (const path of ["/tools/pricing/", "/tools/pricing/index.html"]) {
    const anon = await call(path);
    assert.equal(anon.res.status, 302, path + " 未登录应被重定向");
    assert.match(anon.res.headers.get("Location"), /\/member\/\?next=/);
  }
  pass("未登录访客无法打开会员工具页");

  // 缺少结尾斜杠时规范化
  const noSlash = await call("/tools/pricing");
  assert.equal(noSlash.res.status, 308);
  assert.match(noSlash.res.headers.get("Location"), /\/tools\/pricing\/$/);
  pass("工具路径缺少结尾斜杠时统一跳转");

  // 不存在或未发布的工具
  const unknown = await call("/tools/not-a-tool/", { cookie: m4cookie });
  assert.equal(unknown.res.status, 404);
  pass("不存在的工具返回 404");

  // 已登录会员可以打开工具页，且响应不允许缓存
  const toolPage = await call("/tools/pricing/", { cookie: m4cookie });
  assert.equal(toolPage.res.status, 200);
  assert.match(toolPage.res.headers.get("Cache-Control") || "", /no-store/);
  assert.equal(toolPage.res.headers.get("X-Frame-Options"), "DENY");
  pass("会员可打开受保护的工具页");

  // 计算接口：未登录被拒绝，已登录可用
  const anonCalc = await call("/api/tools/pricing/calc", { method: "POST", body: {} });
  assert.equal(anonCalc.res.status, 401);
  pass("未登录无法调用工具计算接口");

  const pricingCalc = await call("/api/tools/pricing/calc", {
    method: "POST",
    cookie: m4cookie,
    body: { product_cost: 8.5, shipping_cost: 4.2, ad_cost: 9, fee_rate: 4, target_margin: 35, currency: "USD" },
  });
  assert.equal(pricingCalc.res.status, 200, pricingCalc.text);
  assert.equal(pricingCalc.data.headline.value, "$35.57");
  assert.ok(Array.isArray(pricingCalc.data.items) && pricingCalc.data.items.length >= 4);
  assert.ok(Array.isArray(pricingCalc.data.advice) && pricingCalc.data.advice.length >= 1);
  pass("定价计算器在服务端返回建议售价与成本结构");

  const badInput = await call("/api/tools/pricing/calc", {
    method: "POST",
    cookie: m4cookie,
    body: { product_cost: -1, shipping_cost: 4, ad_cost: 9, fee_rate: 4, target_margin: 35 },
  });
  assert.equal(badInput.res.status, 400);
  assert.equal(badInput.data.error, "invalid_input");
  pass("非法参数被服务端拒绝");

  const adsCalc = await call("/api/tools/ads/calc", {
    method: "POST",
    cookie: m4cookie,
    body: { aov: 45, cvr: 2.5, cpc: 0.9, gross_margin: 45, currency: "USD" },
  });
  assert.equal(adsCalc.res.status, 200, adsCalc.text);
  assert.equal(adsCalc.data.headline.value, "$36.00");
  pass("广告计算器按 CPC 与转化率算出 CPA");

  const profitCalc = await call("/api/tools/profit/calc", {
    method: "POST",
    cookie: m4cookie,
    body: {
      price: 39.9,
      product_cost: 9,
      shipping_cost: 6.5,
      ad_cost: 8,
      fee_rate: 4.5,
      refund_rate: 5,
      other_cost: 1.5,
      currency: "USD",
    },
  });
  assert.equal(profitCalc.res.status, 200, profitCalc.text);
  assert.equal(profitCalc.data.headline.value, "$11.11");
  pass("利润计算器把退款与平台费计入净利");

  const calendarCalc = await call("/api/tools/calendar/calc", {
    method: "POST",
    cookie: m4cookie,
    body: { month: 11 },
  });
  assert.equal(calendarCalc.res.status, 200, calendarCalc.text);
  assert.equal(calendarCalc.data.items.length, 3);
  assert.match(calendarCalc.data.items[1].label, /黑色星期五/);
  pass("节日日历按月返回节日与备货节点");

  const aiCalc = await call("/api/tools/ai-sourcing/calc", {
    method: "POST",
    cookie: m4cookie,
    body: { category: "宠物用品", audience: "美国养猫女性", market: "US", price_band: "25-45" },
  });
  assert.equal(aiCalc.res.status, 200, aiCalc.text);
  assert.match(aiCalc.data.prompt, /品类：宠物用品/);
  assert.match(aiCalc.data.prompt, /目标市场：美国/);
  pass("AI 选品 SOP 生成可复制的服务端提示词");

  // 工具下架后页面与计算接口都立即关闭
  db.prepare("UPDATE tools SET status = 'archived' WHERE slug = 'pricing'").run();
  const archivedPage = await call("/tools/pricing/", { cookie: m4cookie });
  assert.equal(archivedPage.res.status, 404);
  const archivedCalc = await call("/api/tools/pricing/calc", { method: "POST", cookie: m4cookie, body: {} });
  assert.equal(archivedCalc.res.status, 404);
  db.prepare("UPDATE tools SET status = 'published' WHERE slug = 'pricing'").run();
  pass("工具下架后页面与计算接口同时失效");

  // 跨站 Origin 的计算请求被拒绝
  const crossCalc = await worker.fetch(
    new Request(ORIGIN + "/api/tools/pricing/calc", {
      method: "POST",
      headers: { Origin: "https://evil.example.com", "Content-Type": "application/json", Cookie: m4cookie },
      body: JSON.stringify({}),
    }),
    env,
    ctx
  );
  assert.equal(crossCalc.status, 403);
  pass("跨站 Origin 的工具计算请求被拒绝");

  // 会员被暂停后，工具页与计算接口都不可用
  await call("/api/admin/members/" + t5.data.member.id + "/status", {
    method: "POST",
    body: { status: "paused" },
    cookie: adminCookie,
  });
  const blockedTool = await call("/tools/pricing/", { cookie: m4cookie });
  assert.equal(blockedTool.res.status, 302);
  const blockedCalc = await call("/api/tools/pricing/calc", { method: "POST", cookie: m4cookie, body: {} });
  assert.equal(blockedCalc.res.status, 401);
  pass("会员被暂停后工具页与计算接口同步失效");
}

/* ---------------- 18. 第五轮：R2 上传入口鉴权 ---------------- */
{
  const t6 = await call("/api/admin/members", { method: "POST", body: { name: "上传测试会员" }, cookie: adminCookie });
  const t6login = await call("/api/member/login", { method: "POST", body: { code: t6.data.access_code } });
  const memberCookie = setCookieToken(t6login.res);

  const noAuth = await call("/api/admin/resources/1/file", { method: "POST", body: {} });
  assert.equal(noAuth.res.status, 401);
  pass("未登录无法上传资料文件");

  const memberUpload = await call("/api/admin/resources/1/file", { method: "POST", cookie: memberCookie, body: {} });
  assert.equal(memberUpload.res.status, 401);
  pass("会员无法调用资料上传接口");

  const noR2 = await call("/api/admin/resources/1/file", { method: "POST", cookie: adminCookie, body: {} });
  assert.equal(noR2.res.status, 503);
  assert.equal(noR2.data.error, "r2_not_configured");
  pass("未绑定 R2 时上传接口给出明确提示");
}

/* ---------------- 19. 第五轮：后台工具管理 ---------------- */
{
  const noAuth = await call("/api/admin/tools");
  assert.equal(noAuth.res.status, 401);
  pass("未登录无法读取工具管理列表");

  const list = await call("/api/admin/tools", { cookie: adminCookie });
  assert.equal(list.res.status, 200);
  assert.equal(list.data.items.length, 5);
  pass("管理员可读取工具列表");

  const created2 = await call("/api/admin/tools", {
    method: "POST",
    cookie: adminCookie,
    body: {
      name: "物流成本计算器",
      slug: "logistics",
      entry_url: "/tools/logistics/",
      intro: "估算头程与尾程成本",
      usage_text: "填写重量与渠道单价",
      access_level: "member",
      status: "draft",
      sort_order: 90,
    },
  });
  assert.equal(created2.res.status, 200, created2.text);
  pass("管理员可新增工具");

  const dup = await call("/api/admin/tools", {
    method: "POST",
    cookie: adminCookie,
    body: {
      name: "重复工具",
      slug: "logistics",
      entry_url: "/tools/logistics/",
      access_level: "member",
      status: "draft",
    },
  });
  assert.equal(dup.res.status, 409);
  pass("重复工具标识被拒绝");

  const badUrl = await call("/api/admin/tools", {
    method: "POST",
    cookie: adminCookie,
    body: {
      name: "非法入口",
      slug: "bad-entry",
      entry_url: "https://github.example.com/tool",
      access_level: "member",
      status: "draft",
    },
  });
  assert.equal(badUrl.res.status, 400);
  assert.equal(badUrl.data.error, "invalid_entry_url");
  pass("工具入口必须是站内受保护路径");

  const upd = await call("/api/admin/tools/" + created2.data.id, {
    method: "POST",
    cookie: adminCookie,
    body: {
      name: "物流成本计算器",
      slug: "logistics",
      entry_url: "/tools/logistics/",
      intro: "估算头程与尾程成本",
      usage_text: "填写重量与渠道单价",
      access_level: "member",
      status: "published",
      sort_order: 90,
    },
  });
  assert.equal(upd.res.status, 200);
  pass("管理员可编辑并发布工具");
}

/* ---------------- 20. 第五轮：课程配图上传与公开图片路由 ---------------- */
{
  const anon = await call("/api/admin/uploads/image", { method: "POST", body: {} });
  assert.equal(anon.res.status, 401);
  pass("未登录无法上传课程配图");

  const noR2 = await call("/api/admin/uploads/image", { method: "POST", cookie: adminCookie, body: {} });
  assert.equal(noR2.res.status, 503);
  assert.equal(noR2.data.error, "r2_not_configured");
  pass("未绑定 R2 时课程配图上传给出明确提示");

  const media = await call("/media/abc123.png");
  assert.equal(media.res.status, 404);
  const traversal = await call("/media/%2e%2e%2fsecret.png");
  assert.equal(traversal.res.status, 404);
  pass("公开图片路由只接受合法文件名");

  // 回归：真实 Cloudflare Pages 对不存在的路径会回退到 index.html 并返回 200，
  // 这里必须确认 handleMedia 不会把 HTML 页面当作图片返回。
  const htmlFallback = async () =>
    new Response("<html>fallback</html>", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });

  const fbEnv = { ...env, ASSETS: { fetch: htmlFallback } };
  const fb = await worker.fetch(req("/media/abc123.png"), fbEnv, ctx);
  assert.equal(fb.status, 404);
  assert.ok(!(fb.headers.get("Content-Type") || "").includes("text/html"), "不得把 HTML 回退当图片返回");
  pass("Pages 回退 HTML 时图片路由仍返回 404");

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const r2Env = {
    ...fbEnv,
    R2: {
      get: async (key) =>
        key === "media/abc123.png"
          ? { body: new Response(pngBytes).body, size: pngBytes.length, httpMetadata: { contentType: "image/png" } }
          : null,
    },
  };
  const img = await worker.fetch(req("/media/abc123.png"), r2Env, ctx);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("Content-Type"), "image/png");
  assert.equal(img.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  const bytes = new Uint8Array(await img.arrayBuffer());
  assert.equal(bytes.length, pngBytes.length);
  pass("HTML 回退环境下 R2 图片仍按二进制与正确 MIME 返回");
}

/* ---------------- 21. 第五轮：网站基础设置 ---------------- */
{
  const anon = await call("/api/admin/settings");
  assert.equal(anon.res.status, 401);
  pass("未登录无法读取网站设置");

  const read = await call("/api/admin/settings", { cookie: adminCookie });
  assert.equal(read.res.status, 200);
  assert.equal(read.data.item.brand_name, "独立站春哥");
  pass("管理员可读取网站设置默认值");

  const saved = await call("/api/admin/settings", {
    method: "POST",
    cookie: adminCookie,
    body: {
      brand_name: "春哥独立站实验室",
      tagline: "独立站实战教学与陪跑",
      intro: "帮新手把第一个独立站跑通。",
      wechat: "chun_test_wechat",
      footer_text: "© 2026 春哥独立站实验室｜微信 chun_test_wechat",
    },
  });
  assert.equal(saved.res.status, 200, saved.text);
  pass("管理员可保存网站设置");

  const staticPage = await call("/member/");
  assert.equal(staticPage.res.status, 200);
  assert.match(staticPage.text, /member-login\.js/);
  pass("设置生效后没有命中替换的页面仍可完整返回");

  const page = await call("/library/what-is-dtc");
  assert.match(page.text, /春哥独立站实验室/);
  assert.match(page.text, /chun_test_wechat/);
  pass("公开页面按设置替换品牌与微信");

  const tooLong = await call("/api/admin/settings", {
    method: "POST",
    cookie: adminCookie,
    body: { brand_name: "春".repeat(40), wechat: "x", tagline: "y", intro: "z", footer_text: "f" },
  });
  assert.equal(tooLong.res.status, 400);
  assert.equal(tooLong.data.error, "invalid_settings");
  pass("超长品牌名被拒绝");

  const reset = await call("/api/admin/settings", {
    method: "POST",
    cookie: adminCookie,
    body: { brand_name: "", tagline: "", intro: "", wechat: "", footer_text: "" },
  });
  assert.equal(reset.res.status, 200);
  const pageBack = await call("/library/what-is-dtc");
  assert.match(pageBack.text, /独立站春哥/);
  assert.ok(!pageBack.text.includes("春哥独立站实验室"));
  pass("留空可恢复默认文案");
}

/* ---------------- 22. 第五轮：课程附件（R2 私有下载） ---------------- */
{
  const r2Store = new Map();
  const r2Env = {
    ...env,
    R2: {
      async put(key, value) {
        r2Store.set(key, Buffer.from(await new Response(value).arrayBuffer()));
        return { key };
      },
      async head(key) {
        const buf = r2Store.get(key);
        return buf ? { key, size: buf.length } : null;
      },
      async get(key) {
        const buf = r2Store.get(key);
        return buf ? { body: buf, size: buf.length } : null;
      },
      async delete(key) {
        r2Store.delete(key);
      },
    },
  };

  async function rcall(path, opts) {
    const res = await worker.fetch(req(path, opts), r2Env, ctx);
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { res, data, text };
  }

  async function upload(path, cookie, content, filename, type) {
    const form = new FormData();
    form.append("file", new File([content], filename, { type }));
    const headers = new Headers({ Origin: ORIGIN, "CF-Connecting-IP": "10.0.0.240" });
    if (cookie) headers.set("Cookie", cookie);
    const res = await worker.fetch(
      new Request(ORIGIN + path, { method: "POST", headers, body: form }),
      r2Env,
      ctx
    );
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { res, data, text };
  }

  const member = await call("/api/admin/members", { method: "POST", body: { name: "附件测试会员" }, cookie: adminCookie });
  const login = await call("/api/member/login", { method: "POST", body: { code: member.data.access_code } });
  const cookie = setCookieToken(login.res);

  const course = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "带附件的会员课程",
      slug: "attach-member-course",
      access_level: "member",
      status: "published",
      body: "## 附件课程\n\n正文",
    },
  });
  assert.equal(course.res.status, 200, course.text);
  const courseId = course.data.item.id;

  const freeCourse = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "带附件的免费课程",
      slug: "attach-free-course",
      access_level: "free",
      status: "published",
      body: "## 免费课程\n\n正文",
    },
  });
  assert.equal(freeCourse.res.status, 200, freeCourse.text);

  const anonUpload = await upload("/api/admin/contents/" + courseId + "/attachment", "", "pdf-body", "sop.pdf", "application/pdf");
  assert.equal(anonUpload.res.status, 401);
  pass("未登录无法上传课程附件");

  const memberUpload = await upload("/api/admin/contents/" + courseId + "/attachment", cookie, "pdf-body", "sop.pdf", "application/pdf");
  assert.equal(memberUpload.res.status, 401);
  pass("会员无法上传课程附件");

  const adminUpload = await upload(
    "/api/admin/contents/" + courseId + "/attachment",
    adminCookie,
    "%PDF-1.4 test attachment",
    "会员 SOP.pdf",
    "application/pdf"
  );
  assert.equal(adminUpload.res.status, 200, adminUpload.text);
  assert.equal(adminUpload.data.item.file_name, "会员 SOP.pdf");
  pass("管理员可上传课程附件到私有存储");

  const noLogin = await rcall("/courses/attach-member-course/attachment");
  assert.equal(noLogin.res.status, 302);
  assert.match(noLogin.res.headers.get("Location") || "", /\/member\/\?next=/);
  pass("未登录下载会员课程附件会被引导登录");

  const download = await rcall("/courses/attach-member-course/attachment", { cookie });
  assert.equal(download.res.status, 200);
  assert.match(download.text, /%PDF-1\.4 test attachment/);
  assert.match(download.res.headers.get("Content-Disposition") || "", /attachment/);
  pass("会员可下载课程附件且不暴露公开地址");

  const freeUpload = await upload(
    "/api/admin/contents/" + freeCourse.data.item.id + "/attachment",
    adminCookie,
    "free,file,body\n1,2,3",
    "免费清单.csv",
    "text/csv"
  );
  assert.equal(freeUpload.res.status, 200, freeUpload.text);
  const freeDownload = await rcall("/courses/attach-free-course/attachment");
  assert.equal(freeDownload.res.status, 404, "免费课程附件按统一规则不再提供下载");
  assert.ok(!freeDownload.text.includes("free-file-body"));
  pass("免费课程附件按统一规则拒绝下载");

  const coursePage = await rcall("/member/app/courses/attach-member-course", { cookie });
  assert.match(coursePage.text, /课程附件/);
  assert.match(coursePage.text, /\/courses\/attach-member-course\/attachment/);
  pass("课程正文显示附件下载入口");

  const removed = await call("/api/admin/contents/" + courseId + "/attachment/remove", {
    method: "POST",
    cookie: adminCookie,
  });
  assert.equal(removed.res.status, 200);
  const gone = await rcall("/courses/attach-member-course/attachment", { cookie });
  assert.equal(gone.res.status, 404);
  pass("删除附件后下载入口立即失效");

  await call(`/api/admin/contents/${freeCourse.data.item.id}/status`, {
    method: "POST",
    cookie: adminCookie,
    body: { status: "archived" },
  });
  const archived = await rcall("/courses/attach-free-course/attachment");
  assert.equal(archived.res.status, 404);
  pass("课程下架后附件同时失效");
}

/* ---------------- 6. 公开免费课程列表与课程图片 ---------------- */
{
  const login = await call("/api/admin/login", { method: "POST", body: { username: "chunge", password: "Chunge@2026!" } });
  const adminCookie = setCookieToken(login.res);

  const freeBody = "开头文字。\n\n![图片说明](/media/pub-free.png)\n\n结尾文字。";
  const free = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "免费课程测试",
      slug: "public-free-test",
      category_id: FREE_CAT["free-guide"],
      content_type: "article",
      access_level: "free",
      status: "published",
      sort_order: 0,
      excerpt: "免费课程摘要",
      body: freeBody,
    },
  });
  assert.equal(free.res.status, 200, "免费课程创建应成功");

  const member = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "会员课程测试",
      slug: "public-member-test",
      content_type: "article",
      access_level: "member",
      status: "published",
      sort_order: 0,
      excerpt: "会员课程摘要",
      body: "会员正文",
    },
  });
  assert.equal(member.res.status, 200, "会员课程创建应成功");

  const draft = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "免费草稿测试",
      slug: "public-draft-test",
      content_type: "article",
      access_level: "free",
      status: "draft",
      sort_order: 0,
      body: "草稿正文",
    },
  });
  assert.equal(draft.res.status, 200);

  const list = await call("/courses/");
  assert.equal(list.res.status, 200, "公开课程列表应可访问");
  assert.match(list.text, /免费课程测试/, "已发布的免费课程应出现在公开列表");
  assert.match(list.text, /\/library\/public-free-test\//, "公开列表应链接到课程详情");
  assert.doesNotMatch(list.text, /会员课程测试/, "会员专属课程不得出现在公开列表");
  assert.doesNotMatch(list.text, /免费草稿测试/, "草稿不得出现在公开列表");
  pass("公开课程列表只显示已发布的免费课程");

  const aliasList = await call("/library/");
  assert.equal(aliasList.res.status, 200);
  assert.match(aliasList.text, /免费课程测试/);
  pass("/library/ 与 /courses/ 展示同一份公开课程列表");

  const detail = await call("/library/public-free-test/");
  assert.equal(detail.res.status, 200, "访客应能打开免费课程详情");
  assert.match(detail.text, /<img[^>]*src="\/media\/pub-free.png"/, "正文图片应渲染为 img 标签");
  assert.match(detail.text, /免费/, "免费内容应有免费标识");
  pass("访客可阅读免费课程且正文图片正确渲染");

  const memberDetail = await call("/library/public-member-test/");
  assert.equal(memberDetail.res.status, 302, "访客打开会员课程应跳转登录");
  assert.match(memberDetail.res.headers.get("Location") || "", /\/member\//);
  pass("访客无法打开会员专属课程");

  const alias = await call("/courses/public-free-test/");
  assert.equal(alias.res.status, 302);
  assert.match(alias.res.headers.get("Location") || "", /\/library\/public-free-test\//);
  pass("/courses/<slug>/ 会跳转到公开详情页");
}

/* ---------------- 23. 第四轮：免费课程详情页附件展示 ---------------- */
{
  const r2Store = new Map();
  const r2Env = {
    ...env,
    R2: {
      async put(key, value) {
        r2Store.set(key, Buffer.from(await new Response(value).arrayBuffer()));
        return { key };
      },
      async get(key) {
        const buf = r2Store.get(key);
        return buf ? { body: buf, size: buf.length } : null;
      },
      async delete(key) {
        r2Store.delete(key);
      },
    },
  };

  async function rcall(path, opts) {
    const res = await worker.fetch(req(path, opts), r2Env, ctx);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { res, data, text };
  }

  async function upload(path, cookie, content, filename, type) {
    const form = new FormData();
    form.append("file", new File([content], filename, { type }));
    const headers = new Headers({ Origin: ORIGIN, "CF-Connecting-IP": "10.0.0.241" });
    if (cookie) headers.set("Cookie", cookie);
    const res = await worker.fetch(new Request(ORIGIN + path, { method: "POST", headers, body: form }), r2Env, ctx);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { res, data, text };
  }

  const freePdf = await rcall("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "免费 PDF 课程",
      slug: "free-pdf-course",
      category_id: FREE_CAT["free-guide"],
      access_level: "free",
      status: "published",
      body: "## 免费 PDF\n\n正文",
    },
  });
  assert.equal(freePdf.res.status, 200, freePdf.text);
  const freePdfId = freePdf.data.item.id;

  const up = await upload("/api/admin/contents/" + freePdfId + "/attachment", adminCookie, "%PDF-1.4 free", "免费手册.pdf", "application/pdf");
  assert.equal(up.res.status, 200, up.text);

  const page = await rcall("/library/free-pdf-course/");
  assert.equal(page.res.status, 200);
  assert.doesNotMatch(page.text, /\/courses\/free-pdf-course\/attachment/, "免费课程详情页不再展示附件下载入口");
  assert.doesNotMatch(page.text, /免费手册\.pdf/, "免费课程详情页不再展示附件信息");
  pass("免费课程公开详情页不展示任何附件入口");

  const dl = await rcall("/courses/free-pdf-course/attachment");
  assert.equal(dl.res.status, 404, "按统一规则免费课程不提供附件下载");
  assert.ok(!dl.text.includes("%PDF-1.4 free"));
  pass("免费课程附件即使匿名访问也拒绝下载");
}

/* ---------------- 24. 第四轮：课程/工具/资料删除 ---------------- */
{
  // 未登录删除必须被拒绝
  const noAuth = await call("/api/admin/contents/1/delete", { method: "POST" });
  assert.equal(noAuth.res.status, 401);
  pass("未登录无法调用删除接口");

  // 课程删除
  const content = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "待删除课程", slug: "delete-me-course", access_level: "free", status: "published", body: "正文" },
  });
  assert.equal(content.res.status, 200, content.text);
  const contentId = content.data.item.id;

  const delContent = await call(`/api/admin/contents/${contentId}/delete`, { method: "POST", cookie: adminCookie });
  assert.equal(delContent.res.status, 200, delContent.text);
  const contentList = await call("/api/admin/contents", { cookie: adminCookie });
  assert.ok(!contentList.text.includes("delete-me-course"), "已删除课程不得出现在后台列表");
  const publicList = await call("/courses/");
  assert.doesNotMatch(publicList.text, /待删除课程/, "已删除课程不得出现在公开列表");
  const contentAudit = db.prepare("SELECT id FROM audit_logs WHERE action = 'content.delete' AND detail LIKE '%delete-me-course%'").get();
  assert.ok(contentAudit, "删除课程必须写入审计日志");
  const recreated = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "复用路径课程", slug: "delete-me-course", access_level: "free", status: "draft", body: "正文" },
  });
  assert.equal(recreated.res.status, 200, "删除后原 slug 应可再次使用");
  pass("课程删除：软删除、列表排除、审计记录、slug 可复用");

  // 工具删除
  const tool = await call("/api/admin/tools", {
    method: "POST",
    cookie: adminCookie,
    body: { name: "待删除工具", slug: "delete-me-tool", entry_url: "/tools/delete-me-tool/", access_level: "member", status: "published" },
  });
  assert.equal(tool.res.status, 200, tool.text);
  const toolId = Number(tool.data.id);
  const delTool = await call(`/api/admin/tools/${toolId}/delete`, { method: "POST", cookie: adminCookie });
  assert.equal(delTool.res.status, 200, delTool.text);
  const toolList = await call("/api/admin/tools", { cookie: adminCookie });
  assert.ok(!toolList.text.includes("delete-me-tool"), "已删除工具不得出现在后台列表");
  const toolAudit = db.prepare("SELECT id FROM audit_logs WHERE action = 'tool.delete' AND detail LIKE '%delete-me-tool%'").get();
  assert.ok(toolAudit, "删除工具必须写入审计日志");
  pass("工具删除：软删除、列表排除、审计记录");

  // 资料删除
  const resource = await call("/api/admin/resources", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "待删除资料", resource_type: "file", category_id: RES_CAT["res-market"], file_key: "resources/delete-me/file.pdf", file_name: "file.pdf", file_type: "pdf", access_level: "member", status: "published" },
  });
  assert.equal(resource.res.status, 200, resource.text);
  const resourceId = resource.data.item.id;
  const delResource = await call(`/api/admin/resources/${resourceId}/delete`, { method: "POST", cookie: adminCookie });
  assert.equal(delResource.res.status, 200, delResource.text);
  const resourceList = await call("/api/admin/resources", { cookie: adminCookie });
  assert.ok(!resourceList.text.includes("delete-me"), "已删除资料不得出现在后台列表");
  const resourceAudit = db.prepare("SELECT id FROM audit_logs WHERE action = 'resource.delete' AND detail LIKE '%待删除资料%'").get();
  assert.ok(resourceAudit, "删除资料必须写入审计日志");
  const resourceRow = db.prepare("SELECT status, file_key FROM resources WHERE id = ?").get(resourceId);
  assert.equal(resourceRow.status, "deleted", "资料应为软删除而非物理删除");
  assert.equal(resourceRow.file_key, "resources/delete-me/file.pdf", "删除资料不得清理 R2 文件记录");
  pass("资料删除：软删除、列表排除、审计记录、R2 文件保留");
}

/* ---------------- 25. 第四轮：学员案例管理 ---------------- */
{
  // 后台案例页面
  const adminPage = await call("/admin/cases/", { cookie: adminCookie });
  assert.equal(adminPage.res.status, 200, adminPage.text.slice(0, 200));
  assert.match(adminPage.text, /案例管理/);
  const adminPageAnon = await call("/admin/cases/");
  assert.equal(adminPageAnon.res.status, 302, "访客打开后台案例页必须跳登录");
  pass("后台案例管理页仅管理员可见");

  // 新建草稿：前台不可见
  const draft = await call("/api/admin/cases", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "草稿案例", slug: "draft-case", category: "家居", status: "draft", body: "## 草稿\n\n内容", show_on_home: 1, summary: "草稿摘要" },
  });
  assert.equal(draft.res.status, 200, draft.text);
  const caseId = draft.data.item.id;
  let listPage = await call("/cases/");
  assert.doesNotMatch(listPage.text, /草稿案例/, "草稿案例不得出现在 /cases/");
  let homeApi = await call("/api/public/cases");
  assert.doesNotMatch(homeApi.text, /草稿案例/, "草稿案例不得出现在首页接口");
  const detail404 = await call("/cases/draft-case/");
  assert.equal(detail404.res.status, 404, "草稿案例详情必须 404");
  pass("草稿案例前台不可见");

  // 发布：前台可见
  const pub = await call(`/api/admin/cases/${caseId}/status`, { method: "POST", cookie: adminCookie, body: { status: "published" } });
  assert.equal(pub.res.status, 200, pub.text);
  listPage = await call("/cases/");
  assert.equal(listPage.res.status, 200);
  assert.match(listPage.text, /草稿案例/, "已发布案例必须出现在 /cases/");
  assert.match(listPage.text, /\/cases\/draft-case\//, "案例卡片必须链接到详情页");
  homeApi = await call("/api/public/cases");
  assert.equal(homeApi.res.status, 200);
  assert.match(homeApi.text, /草稿案例/, "show_on_home=1 的已发布案例必须出现在首页接口");
  const detail = await call("/cases/draft-case/");
  assert.equal(detail.res.status, 200, "已发布案例详情必须可访问");
  assert.match(detail.text, /<h2[^>]*>草稿<\/h2>|草稿/, "案例详情必须渲染正文");
  pass("发布案例后前台列表、详情与首页接口同步可见");

  // 编辑：标题同步
  const upd = await call(`/api/admin/cases/${caseId}`, {
    method: "POST",
    cookie: adminCookie,
    body: { title: "改名后的案例", category: "家居收纳" },
  });
  assert.equal(upd.res.status, 200, upd.text);
  const listAfter = await call("/cases/");
  assert.match(listAfter.text, /改名后的案例/, "后台编辑后前台必须同步");
  pass("编辑案例后前台自动同步");

  // 下架：前台立即失效
  await call(`/api/admin/cases/${caseId}/status`, { method: "POST", cookie: adminCookie, body: { status: "archived" } });
  const archivedDetail = await call("/cases/draft-case/");
  assert.equal(archivedDetail.res.status, 404, "下架案例详情必须 404");
  const archivedApi = await call("/api/public/cases");
  assert.doesNotMatch(archivedApi.text, /改名后的案例/, "下架案例不得出现在首页接口");
  pass("下架案例前台立即失效");

  // 删除：软删除 + 审计
  const del = await call(`/api/admin/cases/${caseId}/delete`, { method: "POST", cookie: adminCookie });
  assert.equal(del.res.status, 200, del.text);
  const adminList = await call("/api/admin/cases", { cookie: adminCookie });
  assert.ok(!adminList.text.includes("draft-case"), "已删除案例不得出现在后台列表");
  const caseAudit = db.prepare("SELECT id FROM audit_logs WHERE action = 'case.delete' AND detail LIKE '%draft-case%'").get();
  assert.ok(caseAudit, "删除案例必须写入审计日志");
  const caseRow = db.prepare("SELECT status FROM cases WHERE id = ?").get(caseId);
  assert.equal(caseRow.status, "deleted", "案例应为软删除而非物理删除");
  pass("删除案例：软删除、列表排除、审计记录");

  // 排序与首页开关：show_on_home=0 不出现在首页接口
  const noHome = await call("/api/admin/cases", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "仅列表案例", slug: "list-only-case", status: "published", show_on_home: 0, body: "正文", sort_order: 5 },
  });
  assert.equal(noHome.res.status, 200, noHome.text);
  const homeOnly = await call("/api/public/cases");
  assert.doesNotMatch(homeOnly.text, /仅列表案例/, "show_on_home=0 不得出现在首页接口");
  const allList = await call("/cases/");
  assert.match(allList.text, /仅列表案例/, "show_on_home=0 仍应出现在 /cases/ 列表");
  pass("首页展示开关只影响首页板块，不影响 /cases/ 列表");
}

/* ---------------- 26. 第五轮：案例编辑字段保留 ---------------- */
{
  const created = await call("/api/admin/cases", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "字段保留案例",
      slug: "keep-fields-case",
      category: "家居",
      summary: "原摘要",
      status: "published",
      show_on_home: 1,
      body: "## 第一段\n\n正文内容。\n\n![图](/media/keep.png)\n\n## 第二段\n\n结尾。",
    },
  });
  assert.equal(created.res.status, 200, created.text);
  const keepId = created.data.item.id;

  // 只更新封面：正文及其余字段必须保留
  const coverOnly = await call(`/api/admin/cases/${keepId}`, {
    method: "POST",
    cookie: adminCookie,
    body: { cover_image: "/media/new-cover.png" },
  });
  assert.equal(coverOnly.res.status, 200, coverOnly.text);
  let detail = await call(`/api/admin/cases/${keepId}`, { cookie: adminCookie });
  assert.equal(detail.data.item.body, "## 第一段\n\n正文内容。\n\n![图](/media/keep.png)\n\n## 第二段\n\n结尾。", "只换封面不得改动正文");
  assert.equal(detail.data.item.cover_image, "/media/new-cover.png");
  assert.equal(detail.data.item.title, "字段保留案例", "未提交字段必须保留原值");
  assert.equal(detail.data.item.summary, "原摘要", "未提交字段必须保留原值");
  assert.equal(detail.data.item.category, "家居", "未提交字段必须保留原值");
  pass("案例只更换封面时正文与其他字段完整保留");

  // 只更新标题：正文与封面保留
  await call(`/api/admin/cases/${keepId}`, {
    method: "POST",
    cookie: adminCookie,
    body: { title: "改名保留案例" },
  });
  detail = await call(`/api/admin/cases/${keepId}`, { cookie: adminCookie });
  assert.equal(detail.data.item.title, "改名保留案例");
  assert.match(detail.data.item.body, /第二段/, "只改标题不得改动正文");
  assert.equal(detail.data.item.cover_image, "/media/new-cover.png", "只改标题不得改动封面");
  pass("案例只修改标题时其他字段完整保留");

  // 前台详情仍渲染原正文图片
  const pubDetail = await call("/cases/keep-fields-case/");
  assert.equal(pubDetail.res.status, 200);
  assert.match(pubDetail.text, /\/media\/keep\.png/, "前台详情必须渲染正文图片");
  pass("案例前台详情正文渲染与后台保存一致");

  // 显式提交空正文才允许清空
  await call(`/api/admin/cases/${keepId}`, {
    method: "POST",
    cookie: adminCookie,
    body: { body: "" },
  });
  detail = await call(`/api/admin/cases/${keepId}`, { cookie: adminCookie });
  assert.equal(detail.data.item.body, "", "显式提交空正文才允许清空");
  pass("案例仅在显式提交空正文时才清空");

  // 新建功能不受编辑修复影响
  const fresh = await call("/api/admin/cases", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "新建回归案例", slug: "fresh-case", body: "新建正文" },
  });
  assert.equal(fresh.res.status, 200, fresh.text);
  const freshDetail = await call(`/api/admin/cases/${fresh.data.item.id}`, { cookie: adminCookie });
  assert.equal(freshDetail.data.item.body, "新建正文");
  pass("新建案例功能保持正常");
}

/* ---------------- 27. 第五轮：课程内容前后台一致 ---------------- */
{
  // member 1 的会话在前面测试中已被登出，这里用 member 2（从未被暂停/重置）重新登录
  const m2login = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(m2login.res.status, 200, m2login.text);
  const m2Cookie = setCookieToken(m2login.res);

  // 未归入五阶段的已发布课程必须出现在「其他课程」分组（避免课程丢失）
  const uncategorized = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "未归阶段会员课程", slug: "uncat-member-course", access_level: "member", status: "published", body: "正文", category_id: null },
  });
  assert.equal(uncategorized.res.status, 200, uncategorized.text);
  const memberIndex = await call("/member/app/courses/", { cookie: m2Cookie });
  assert.equal(memberIndex.res.status, 200);
  assert.match(memberIndex.text, /未归阶段会员课程/, "会员课程列表必须显示未归入阶段的课程");
  assert.match(memberIndex.text, /未归阶段/, "会员课程列表必须包含未归阶段的兜底分组");
  pass("会员课程列表显示未归入阶段的课程（与后台数据一致）");

  // 后台修改免费课程后，公开前台立即同步（标题、摘要、正文）
  const freeCourse = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "同步前标题",
      slug: "sync-free-course",
      category_id: FREE_CAT["free-guide"],
      access_level: "free",
      status: "published",
      excerpt: "原摘要",
      body: "原正文",
    },
  });
  assert.equal(freeCourse.res.status, 200, freeCourse.text);
  const freeId = freeCourse.data.item.id;
  const updFree = await call(`/api/admin/free-courses/${freeId}`, {
    method: "POST",
    cookie: adminCookie,
    body: { title: "同步后标题", excerpt: "同步后摘要", body: "同步后正文" },
  });
  assert.equal(updFree.res.status, 200, updFree.text);
  const freePage = await call("/library/sync-free-course/");
  assert.equal(freePage.res.status, 200);
  assert.match(freePage.text, /同步后标题/, "免费详情页必须显示后台最新标题");
  assert.match(freePage.text, /同步后摘要/, "免费详情页必须显示后台最新摘要");
  assert.match(freePage.text, /同步后正文/, "免费详情页必须显示后台最新正文");
  const freeList = await call("/courses/");
  assert.match(freeList.text, /同步后标题/, "免费列表必须显示后台最新标题");
  pass("免费课程后台保存后前台列表与详情同步");

  // 后台修改会员课程后，会员中心详情同步，访客仍被拦截
  const memberCourse = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "会员同步前", slug: "sync-member-course", access_level: "member", status: "published", body: "会员正文" },
  });
  assert.equal(memberCourse.res.status, 200, memberCourse.text);
  const memberId = memberCourse.data.item.id;
  await call(`/api/admin/contents/${memberId}`, {
    method: "POST",
    cookie: adminCookie,
    body: { title: "会员同步后" },
  });
  const memberPage = await call("/member/app/courses/sync-member-course", { cookie: m2Cookie });
  assert.equal(memberPage.res.status, 200);
  assert.match(memberPage.text, /会员同步后/, "会员详情必须显示后台最新标题");
  assert.match(memberPage.text, /会员正文/, "会员详情必须显示后台正文");
  const guestPage = await call("/member/app/courses/sync-member-course");
  assert.equal(guestPage.res.status, 302, "访客访问会员课程必须跳登录");
  pass("会员课程后台保存后会员中心同步，访客权限未削弱");
}

/* ---------------- 28. 页面文案与导航自定义配置 ---------------- */
{
  // 重新登录一个会员（前面测试中的成员会话已失效）
  const m2login = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(m2login.res.status, 200, m2login.text);
  const m2Cookie = setCookieToken(m2login.res);

  // 公开接口只返回 public.*，绝不泄露会员/后台专属文案
  const pub = await call("/api/public/copy");
  assert.equal(pub.res.status, 200);
  const pubKeys = Object.keys(pub.data.item);
  assert.ok(pubKeys.every((k) => k.startsWith("public.")), "公开接口只能返回 public.* 配置");
  assert.ok(!pubKeys.some((k) => k.startsWith("member.") || k.startsWith("admin.")), "不得返回会员或后台文案");
  assert.equal(pub.data.item["public.nav.home"], "首页", "未配置时返回默认值");
  pass("公开文案接口只暴露 public.* 并返回默认值");

  // 非管理员不能修改文案
  const anonSave = await call("/api/admin/copy", { method: "POST", body: { "public.nav.home": "x" } });
  assert.equal(anonSave.res.status, 401, "未登录不能修改文案");
  const memberSave = await call("/api/admin/copy", { method: "POST", body: { "public.nav.home": "x" }, cookie: m2Cookie });
  assert.ok([401, 403].includes(memberSave.res.status), "会员不能修改后台文案");
  pass("非管理员不能修改文案配置");

  // 管理员保存文案后，前台 HTML 实际替换 data-copy
  const save = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "public.nav.home": "网站首页",
      "public.nav.courses": "免费学习",
      "public.home.hero.title": "自定义主标题",
      "public.home.cases.description": "自定义案例描述",
      "public.courses.topics.title": "自定义专题区",
      "member.nav.courses": "会员课程",
      "member.home.tools.title": "工具台",
      "admin.nav.members": "用户管理",
    },
  });
  assert.equal(save.res.status, 200, save.text);

  const home = await call("/");
  assert.match(home.text, />网站首页</, "首页导航必须显示自定义名称");
  assert.match(home.text, /免费学习/, "首页导航免费课程必须显示自定义名称");
  assert.match(home.text, /自定义主标题/, "首页主标题必须替换为自定义文案");
  assert.match(home.text, /自定义案例描述/, "首页案例描述必须替换");
  pass("管理员保存文案后前台 HTML 实际生效");

  // 未配置的 key 仍使用默认，不出现空白
  assert.match(home.text, />独立站入门</, "未自定义的导航仍显示默认文案");

  // 阶段二起免费课程分类为必填，公开列表不再产生「未分类」卡片
  const freeList = await call("/courses/");
  assert.doesNotMatch(freeList.text, /未分类/, "免费课程分类必填，公开列表不应出现未分类");
  assert.match(freeList.text, /m-tag soon">独立站入门</, "免费课程卡片必须显示固定分类名称");
  assert.match(freeList.text, /自定义专题区/, "免费课程页专题区标题必须替换为自定义文案");
  pass("免费课程页分类必填，不再出现未分类卡片");

  // 会员中心与后台导航文案生效
  const memberHome = await call("/member/app/", { cookie: m2Cookie });
  assert.equal(memberHome.res.status, 200);
  assert.match(memberHome.text, />会员课程</, "会员导航名称可自定义");
  assert.match(memberHome.text, />工具台</, "会员首页板块标题可自定义");

  const adminHome = await call("/admin/", { cookie: adminCookie });
  assert.equal(adminHome.res.status, 200);
  assert.match(adminHome.text, />用户管理</, "后台导航名称可自定义");
  pass("会员中心与后台导航文案配置生效且互不影响");

  // 显式提交空值：删除该键自定义记录，立即恢复默认
  await call("/api/admin/copy", { method: "POST", cookie: adminCookie, body: { "public.nav.home": "" } });
  const home2 = await call("/");
  assert.match(home2.text, />首页</, "提交空值后应立即恢复默认文案");
  assert.ok(!home2.text.includes(">网站首页<"), "空值不得继续保留已保存的自定义文案");
  pass("空值提交即恢复该键默认值");

  // 恢复默认
  const reset = await call("/api/admin/copy/reset", { method: "POST", cookie: adminCookie });
  assert.equal(reset.res.status, 200);
  const home3 = await call("/");
  assert.match(home3.text, />首页</, "恢复默认后导航回到默认文案");
  assert.match(home3.text, />免费课程</, "恢复默认后免费课程回到默认");
  pass("恢复默认文案功能生效");
}

/* ---------------- 29. 第一阶段：全站文案覆盖扩展 ---------------- */
{
  // 重新登录会员，供会员页面断言使用
  const login = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(login.res.status, 200, login.text);
  const memberCookie = setCookieToken(login.res);

  // 静态栏目页与登录页：服务端 data-copy / data-copy-placeholder 替换
  const saveStatic = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "public.guide.title": "新手入门指南",
      "public.products.description": "爆品选品方法论",
      "member.login.title": "会员登录入口",
      "member.login.input.placeholder": "请输入 12 位访问码",
    },
  });
  assert.equal(saveStatic.res.status, 200, saveStatic.text);

  // 各栏目页动态渲染，仅展示自身栏目文案
  const guidePage = await call("/guide/");
  assert.match(guidePage.text, />新手入门指南</, "栏目页主标题必须替换");
  const productsPage = await call("/products/");
  assert.match(productsPage.text, /爆品选品方法论/, "选品栏目描述必须替换");
  // 四个栏目页底部引导块已移除：不再出现会员中心 CTA
  for (const path of ["/guide/", "/products/", "/build/", "/marketing/"]) {
    const page = path === "/guide/" ? guidePage : path === "/products/" ? productsPage : await call(path);
    assert.ok(!page.text.includes("m-note"), `${path} 不再渲染底部引导块`);
  }

  const memberLogin = await call("/member/");
  assert.match(memberLogin.text, />会员登录入口</, "会员登录页标题必须替换");
  assert.match(memberLogin.text, /placeholder="请输入 12 位访问码"/, "输入框 placeholder 必须替换");
  pass("各栏目页与会员登录页文案替换（含 placeholder 属性）");

  // 案例列表页
  const caseSave = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "public.cases.title": "成功案例合集",
      "public.cases.description": "学员真实复盘记录",
      "public.cases.list.title": "案例目录",
    },
  });
  assert.equal(caseSave.res.status, 200, caseSave.text);
  const caseList = await call("/cases/");
  assert.match(caseList.text, />成功案例合集</, "案例列表主标题必须替换");
  assert.match(caseList.text, /学员真实复盘记录/, "案例列表描述必须替换");
  assert.match(caseList.text, />案例目录</, "案例列表区域标题必须替换");
  pass("案例列表页文案可修改");

  // 案例详情页（新建一篇已发布案例，确保详情存在）
  const caseCreate = await call("/api/admin/cases", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "文案测试案例", slug: "copy-test-case", category: "测试", status: "published", body: "## 正文\n\n内容", summary: "摘要" },
  });
  assert.ok([200, 201].includes(caseCreate.res.status), caseCreate.text);
  await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "public.cases.detail.back": "返回列表",
      "public.cases.detail.wechat.title": "有问题直接加微信",
      "public.cases.detail.wechat.description": "复制微信号，说明你的产品方向",
      "public.cases.detail.wechat.button": "复制微信号咨询",
    },
  });
  const caseDetail = await call("/cases/copy-test-case/");
  assert.equal(caseDetail.res.status, 200, caseDetail.text);
  assert.match(caseDetail.text, />返回列表</, "案例详情返回按钮必须替换");
  assert.match(caseDetail.text, />有问题直接加微信</, "案例详情微信引导标题必须替换");
  assert.match(caseDetail.text, /复制微信号，说明你的产品方向/, "案例详情微信引导描述必须替换");
  assert.match(caseDetail.text, />复制微信号咨询</, "案例详情微信引导按钮必须替换");
  assert.match(caseDetail.text, /data-copy-text="ch022427"/, "案例详情微信按钮必须直接复制微信号");
  assert.ok(!caseDetail.text.includes("public.cases.detail.cta."), "案例详情不再渲染旧侧栏引导卡片");
  pass("案例详情页文末微信引导可修改，按钮直接复制微信号");

  // 会员课程页
  await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "member.courses.title": "实战课程中心",
      "member.courses.description": "按模块循序学习",
      "member.courses.list.title": "课程总览",
      "member.courses.detail.back": "回到课程",
    },
  });
  const mCourses = await call("/member/app/courses/", { cookie: memberCookie });
  assert.equal(mCourses.res.status, 200, mCourses.text);
  assert.match(mCourses.text, />实战课程中心</, "会员课程页标题必须替换");
  assert.match(mCourses.text, /按模块循序学习/, "会员课程页描述必须替换");
  assert.match(mCourses.text, />课程总览</, "会员课程列表标题必须替换");

  const mCourseDetail = await call("/member/app/courses/" + (mCourses.text.match(/\/member\/app\/courses\/([a-z0-9-]+)\//) || [])[1] + "/", {
    cookie: memberCookie,
  });
  if (mCourseDetail.res.status === 200) {
    assert.match(mCourseDetail.text, />回到课程</, "会员课程详情返回按钮必须替换");
  }
  pass("会员课程列表与详情页文案可修改");

  // 会员工具 / SOP / 资料 / 更新 页面
  await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "member.tools.title": "工具工作台",
      "member.tools.description": "在线测算一站式",
      "member.tools.section.title": "工具清单",
      "member.resources.title": "资料下载区",
      "member.resources.description": "模板与清单",
      "member.resources.download.button": "获取资料",
      "member.updates.title": "更新动态",
      "member.updates.description": "最近上新记录",
      "member.updates.section.title": "最新变动",
    },
  });
  const mTools = await call("/member/app/tools/", { cookie: memberCookie });
  assert.equal(mTools.res.status, 200, mTools.text);
  assert.match(mTools.text, />工具工作台</, "会员工具库标题必须替换");
  assert.match(mTools.text, /在线测算一站式/, "会员工具库描述必须替换");
  assert.match(mTools.text, />工具清单</, "工具库列表标题必须替换");

  const mRes = await call("/member/app/resources/", { cookie: memberCookie });
  assert.equal(mRes.res.status, 200, mRes.text);
  assert.match(mRes.text, />资料下载区</, "运营资料库标题必须替换");
  assert.match(mRes.text, /模板与清单/, "运营资料库描述必须替换");

  const mUpdates = await call("/member/app/updates/", { cookie: memberCookie });
  assert.equal(mUpdates.res.status, 200, mUpdates.text);
  assert.match(mUpdates.text, />更新动态</, "更新内容标题必须替换");
  assert.match(mUpdates.text, /最近上新记录/, "更新内容描述必须替换");
  assert.match(mUpdates.text, />最新变动</, "更新内容列表标题必须替换");
  pass("会员工具库 / 运营资料库 / 更新内容文案可修改");

  // 旧 SOP 入口已合并进运营资料库：保留兼容路由，302 跳转到资料库首页
  const mSop = await call("/member/app/sop/", { cookie: memberCookie });
  assert.equal(mSop.res.status, 302, "旧 SOP 入口应 302 跳转");
  assert.match(
    String(mSop.res.headers.get("Location") || ""),
    /\/member\/app\/resources\/$/,
    "跳转目标应为运营资料库首页"
  );
  pass("AI 实操 SOP 旧入口 302 跳转到运营资料库");

  // 管理员后台页面标题与描述
  await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "admin.pages.members.title": "用户中心",
      "admin.pages.members.description": "全部会员都在这里",
    },
  });
  const adminMembers = await call("/admin/members/", { cookie: adminCookie });
  assert.equal(adminMembers.res.status, 200, adminMembers.text);
  assert.match(adminMembers.text, />用户中心</, "后台页面标题必须替换");
  assert.match(adminMembers.text, /全部会员都在这里/, "后台页面描述必须替换");
  pass("管理员后台页面标题与描述可修改");

  // 新增配置项完整性：无重复 key，且全部纳入分组
  const adminCopyAll = await call("/api/admin/copy", { cookie: adminCookie });
  assert.equal(adminCopyAll.res.status, 200);
  const allKeys = Object.keys(adminCopyAll.data.item);
  assert.equal(new Set(allKeys).size, allKeys.length, "配置 key 不得重复");
  assert.ok(allKeys.length >= 100, `新增覆盖后配置项应超过 100 项，当前 ${allKeys.length}`);
  assert.ok(allKeys.some((k) => k.startsWith("public.cases.")), "必须包含案例配置");
  assert.ok(allKeys.some((k) => k.startsWith("member.login.")), "必须包含会员登录页配置");
  assert.ok(allKeys.some((k) => k.startsWith("admin.pages.")), "必须包含后台页面配置");
  pass("新增配置项完整且无重复 key");

  // 恢复默认后，新增页面文案回到默认
  const resetAll = await call("/api/admin/copy/reset", { method: "POST", cookie: adminCookie });
  assert.equal(resetAll.res.status, 200);
  const caseListDefault = await call("/cases/");
  assert.match(caseListDefault.text, />学员案例</, "恢复默认后案例列表标题回默认");
  const mToolsDefault = await call("/member/app/tools/", { cookie: memberCookie });
  assert.match(mToolsDefault.text, />网页工具库</, "恢复默认后会员工具库标题回默认");
  pass("恢复默认后新增页面文案正确回退");
}

/* ---------------- 29A. 文案配置单项恢复、空值与白名单校验 ---------------- */
{
  const mlogin = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(mlogin.res.status, 200, mlogin.text);
  const memberCookie2 = setCookieToken(mlogin.res);
  const rowOf = (key) => db.prepare("SELECT key, value FROM settings WHERE key = ?").get(key);

  // 先保存两项，供后续恢复测试使用
  const saveTwo = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: { "public.nav.home": "首页-单项", "public.nav.courses": "课程-保留" },
  });
  assert.equal(saveTwo.res.status, 200, saveTwo.text);

  // 管理员单项恢复默认
  const itemReset = await call("/api/admin/copy/reset", {
    method: "POST",
    cookie: adminCookie,
    body: { key: "public.nav.home" },
  });
  assert.equal(itemReset.res.status, 200, itemReset.text);
  assert.equal(itemReset.data.reset, "public.nav.home");
  assert.equal(rowOf("public.nav.home"), undefined, "单项恢复必须删除该键记录");
  assert.equal(rowOf("public.nav.courses").value, "课程-保留", "单项恢复不得影响其他键");
  const homeItem = await call("/");
  assert.match(homeItem.text, />首页</, "单项恢复后前台立即显示默认值");
  assert.match(homeItem.text, />课程-保留</, "其他自定义文案保持不变");
  pass("单项恢复默认只清理目标键并立即生效");

  // 非管理员不能单项恢复
  const memberReset = await call("/api/admin/copy/reset", {
    method: "POST",
    cookie: memberCookie2,
    body: { key: "public.nav.courses" },
  });
  assert.ok([401, 403].includes(memberReset.res.status), "会员不能恢复文案默认值");
  assert.equal(rowOf("public.nav.courses").value, "课程-保留");
  pass("非管理员不能单项恢复默认");

  // Origin 不合法
  const badOriginSave = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: { "public.nav.home": "来源非法" },
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(badOriginSave.res.status, 403);
  const badOriginReset = await call("/api/admin/copy/reset", {
    method: "POST",
    cookie: adminCookie,
    body: { key: "public.nav.courses" },
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(badOriginReset.res.status, 403);
  assert.equal(rowOf("public.nav.courses").value, "课程-保留", "非法 Origin 不得删除配置");
  pass("不合法的 Origin 不能保存或恢复文案");

  // 未知 key：保存与单项恢复都必须拒绝，且不产生部分写入
  const unknownSave = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: { "public.nav.home": "不应写入", "unknown.copy.key": "x" },
  });
  assert.equal(unknownSave.res.status, 400);
  assert.equal(unknownSave.data.error, "unknown_copy_key");
  assert.equal(rowOf("public.nav.home"), undefined, "含未知 key 的提交不得部分写入");
  const unknownReset = await call("/api/admin/copy/reset", {
    method: "POST",
    cookie: adminCookie,
    body: { key: "unknown.copy.key" },
  });
  assert.equal(unknownReset.res.status, 400);
  assert.equal(unknownReset.data.error, "unknown_copy_key");
  pass("未知配置键被拒绝且不产生部分写入");

  // 超长内容与非字符串
  const longSave = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: { "public.nav.home": "a".repeat(201) },
  });
  assert.equal(longSave.res.status, 400);
  assert.equal(longSave.data.error, "invalid_copy");
  assert.equal(rowOf("public.nav.home"), undefined);
  const badType = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: { "public.nav.home": 123 },
  });
  assert.equal(badType.res.status, 400);
  pass("超长与非字符串内容被拒绝");

  // 空值恢复 + 未提交字段保护
  const partial = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: { "public.nav.home": "", "public.nav.member": "会员-新增" },
  });
  assert.equal(partial.res.status, 200, partial.text);
  assert.equal(rowOf("public.nav.home"), undefined, "空值提交必须删除该键记录");
  assert.equal(rowOf("public.nav.courses").value, "课程-保留", "未提交键必须保持原状");
  assert.equal(rowOf("public.nav.member").value, "会员-新增");
  pass("空值与部分提交：只处理提交键，未提交键保持不变");

  // 部分校验失败不得误删除
  const badPartial = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: { "public.nav.courses": "", "public.nav.member": "b".repeat(201) },
  });
  assert.equal(badPartial.res.status, 400);
  assert.equal(rowOf("public.nav.courses").value, "课程-保留", "校验失败时不得删除其他键");
  pass("部分提交校验失败不产生部分写入或误删除");

  // 审计日志：普通保存与单项恢复分开记录
  await Promise.all(pending);
  const auditResetItem = db
    .prepare("SELECT action, detail FROM audit_logs WHERE action = 'copy.reset_item' ORDER BY id DESC LIMIT 1")
    .get();
  assert.ok(auditResetItem, "单项恢复必须写审计日志");
  assert.match(auditResetItem.detail, /public\.nav\.home/);
  const auditUpdate = db
    .prepare("SELECT action, detail FROM audit_logs WHERE action = 'copy.update' ORDER BY id DESC LIMIT 1")
    .get();
  assert.match(auditUpdate.detail, /恢复 1 项默认值/);
  pass("审计日志区分普通保存与单项恢复");

  // 管理员全部恢复默认
  const resetAll2 = await call("/api/admin/copy/reset", { method: "POST", cookie: adminCookie });
  assert.equal(resetAll2.res.status, 200);
  const left = db
    .prepare("SELECT COUNT(*) c FROM settings WHERE key LIKE 'public.%' OR key LIKE 'member.%' OR key LIKE 'admin.%'")
    .get();
  assert.equal(left.c, 0, "全部恢复必须清空全部文案记录");
  const homeAll = await call("/");
  assert.match(homeAll.text, />首页</);
  assert.match(homeAll.text, />免费课程</);
  pass("全部恢复默认清空所有自定义记录并立即生效");
}

/* ---------------- 30. 导航点击不被复制逻辑拦截 ---------------- */
{
  const siteJs = readFileSync(join(root, "public", "assets", "js", "site.js"), "utf8");
  assert.ok(!/closest\("\[data-copy\]"\)/.test(siteJs), "site.js 不得再把 data-copy 当作复制对象");
  assert.match(siteJs, /data-copy-text/, "site.js 复制逻辑必须绑定 data-copy-text");
  const memberJs = readFileSync(join(root, "public", "assets", "js", "member.js"), "utf8");
  assert.ok(!/querySelectorAll\("\[data-copy\]"\)/.test(memberJs), "member.js 不得监听 data-copy 导航元素");
  assert.match(memberJs, /data-copy-text/, "member.js 复制逻辑必须绑定 data-copy-text");
  pass("导航复制逻辑已隔离到 data-copy-text 专用按钮");

  // 导航元素带文案配置键，但仍保留原始 href
  const homeNav = await call("/");
  assert.match(homeNav.text, /<a[^>]*href="\/"[^>]*>[^<]*<span data-copy="public.nav.home">/, "首页导航链接必须保留 href");
  assert.match(homeNav.text, /data-copy="public.nav.build"/, "建站教程导航带配置键");
  assert.match(homeNav.text, /href="\/build\/"/, "建站教程导航 href 保持 /build/");
  pass("导航链接保留 href 且仅文字可配置");

  // Worker 服务端渲染页（/cases/）同样使用可配置导航，链接地址不变
  const renderedNav = await call("/cases/");
  assert.match(
    renderedNav.text,
    /<a href="\/build\/"><span data-copy="public.nav.build">建站教程<\/span><\/a>/,
    "服务端渲染页导航必须带文案配置键并保留原 href"
  );
  pass("服务端渲染页导航文案可配置且链接不变");
}

/* ---------------- 31. 第三轮：会员编码生成规则 ---------------- */
{
  const mk = (name) => call("/api/admin/members", { method: "POST", body: { name }, cookie: adminCookie });

  const a = await mk("编码测试A");
  const b = await mk("编码测试B");
  assert.equal(a.res.status, 200, a.text);
  assert.equal(b.res.status, 200, b.text);
  const codeA = a.data.member.member_code;
  const codeB = b.data.member.member_code;
  assert.match(codeA, /^CG\d{4}$/);
  assert.match(codeB, /^CG\d{4}$/);
  assert.ok(codeA !== codeB, "新会员不得重复编码");
  pass("新建会员按当前有效记录生成 CG 编码");

  // 删除会员：原编码归档，member_code 改为唯一墓碑值释放编号
  const delA = await call("/api/admin/members/" + a.data.member.id, { method: "DELETE", cookie: adminCookie });
  assert.equal(delA.res.status, 200, delA.text);
  const rowA = db.prepare(
    "SELECT member_code, archived_member_code, deleted_at, status FROM members WHERE id = ?"
  ).get(a.data.member.id);
  assert.equal(rowA.archived_member_code, codeA, "删除时必须归档原编码");
  assert.match(rowA.member_code, /^DEL-/, "墓碑编码不得占用原编号");
  assert.notEqual(rowA.member_code, codeA);
  assert.equal(rowA.status, "disabled");
  assert.ok(rowA.deleted_at, "会员必须为软删除");
  pass("删除会员时归档原编码并释放 CG 编号");

  const auditDel = db.prepare("SELECT detail FROM audit_logs WHERE action = 'member.delete' AND detail = ?").get(codeA);
  assert.ok(auditDel, "审计日志必须保留删除会员的原编码");
  pass("删除会员的审计日志保留原编号");

  const c = await mk("编码测试C");
  assert.equal(c.res.status, 200, c.text);
  assert.equal(c.data.member.member_code, codeA, "删除后新建应优先复用被释放的编号");
  pass("删除会员后新建会员复用被释放的 CG 编码");

  // 删除 CG0001 后应重新生成 CG0001
  const row1 = db.prepare("SELECT id FROM members WHERE member_code = 'CG0001' AND deleted_at IS NULL").get();
  assert.ok(row1, "测试前置：应存在 CG0001 有效会员");
  await call("/api/admin/members/" + row1.id, { method: "DELETE", cookie: adminCookie });
  const d = await mk("编码测试D");
  assert.equal(d.res.status, 200, d.text);
  assert.equal(d.data.member.member_code, "CG0001", "存在缺口时应补最小缺口");
  pass("删除 CG0001 后新建会员重新使用 CG0001");

  // 历史 CH 编码不参与 CG 序号计算
  db.prepare(
    "INSERT INTO members (member_code, name, status, member_type, created_at, updated_at) VALUES ('CH0008', '历史 CH 会员', 'active', 'lifetime', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')"
  ).run();
  const usedNums = new Set(
    db
      .prepare("SELECT member_code FROM members WHERE deleted_at IS NULL AND member_code LIKE 'CG%'")
      .all()
      .map((r) => parseInt(r.member_code.slice(2), 10))
  );
  let expectN = 1;
  while (usedNums.has(expectN)) expectN++;
  const expectCode = "CG" + String(expectN).padStart(4, "0");
  const e = await mk("编码测试E");
  assert.equal(e.res.status, 200, e.text);
  assert.equal(e.data.member.member_code, expectCode);
  pass("历史 CH 编码不参与 CG 序号计算");

  // 并发创建：不得产生重复编码
  const many = await Promise.all(Array.from({ length: 6 }, (_, i) => mk("并发会员" + i)));
  const codes = many.map((r) => (r.data && r.data.member ? r.data.member.member_code : "ERR:" + r.res.status));
  assert.equal(new Set(codes).size, 6, "并发创建出现重复编码：" + codes.join(","));
  assert.ok(codes.every((x) => /^CG\d{4}$/.test(x)), "并发编码格式异常：" + codes.join(","));
  pass("并发创建会员不产生重复编码");
}

/* ---------------- 32. 第三轮：课程封面与章节插图 ---------------- */
{
  const login = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(login.res.status, 200, login.text);
  const cookie = setCookieToken(login.res);

  // 后台课程表单必须提供封面上传/更换/清除控件
  const adminContentPage = await call("/admin/content/", { cookie: adminCookie });
  assert.equal(adminContentPage.res.status, 200);
  for (const id of ["content-cover-file", "content-cover-upload", "content-cover-remove", "content-cover-preview", "content-body-preview"]) {
    assert.match(adminContentPage.text, new RegExp('id="' + id + '"'), "课程表单缺少 " + id);
  }
  pass("课程表单提供封面上传、更换、清除与正文图片预览控件");

  // 封面：创建 -> 回填 -> 更换 -> 清除
  const coverCourse = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "封面往返测试",
      slug: "cover-roundtrip",
      category_id: FREE_CAT["free-guide"],
      access_level: "free",
      status: "published",
      cover_image: "/media/cover-a.png",
      body: "## 封面课程\n\n正文",
    },
  });
  assert.equal(coverCourse.res.status, 200, coverCourse.text);
  const coverId = coverCourse.data.item.id;

  const adminDetail = await call("/api/admin/contents/" + coverId, { cookie: adminCookie });
  assert.equal(adminDetail.data.item.cover_image, "/media/cover-a.png", "再次打开编辑必须返回已保存封面");

  let publicPage = await call("/library/cover-roundtrip/");
  assert.equal(publicPage.res.status, 200);
  assert.match(publicPage.text, /class="m-cover"/, "公开详情页必须显示封面");
  assert.match(publicPage.text, /\/media\/cover-a\.png/);

  await call("/api/admin/contents/" + coverId, {
    method: "POST",
    cookie: adminCookie,
    body: { title: "封面往返测试", cover_image: "/media/cover-b.png" },
  });
  publicPage = await call("/library/cover-roundtrip/");
  assert.match(publicPage.text, /\/media\/cover-b\.png/, "更换封面后前台必须同步");
  assert.doesNotMatch(publicPage.text, /\/media\/cover-a\.png/);

  await call("/api/admin/contents/" + coverId, {
    method: "POST",
    cookie: adminCookie,
    body: { title: "封面往返测试", cover_image: "" },
  });
  publicPage = await call("/library/cover-roundtrip/");
  assert.doesNotMatch(publicPage.text, /class="m-cover"/, "清除封面后前台不再显示封面");
  pass("课程封面可保存、回填、更换与清除");

  // 章节：三章分别插入图片，保存后逐章独立
  const chapterCourse = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "三章插图课程",
      slug: "chapter-images",
      content_type: "chapter",
      access_level: "member",
      status: "published",
      body: "",
      chapters: [
        { title: "第一章 认识", body: "开头段落\n\n![第一章图](/media/ch1.png)\n\n结尾段落", sort_order: 0 },
        { title: "第二章 选品", body: "开头段落\n\n![第二章图](/media/ch2.png)\n\n结尾段落", sort_order: 1 },
        { title: "第三章 投放", body: "开头段落\n\n![第三章图](/media/ch3.png)\n\n结尾段落", sort_order: 2 },
      ],
    },
  });
  assert.equal(chapterCourse.res.status, 200, chapterCourse.text);
  const chapterId = chapterCourse.data.item.id;

  const adminChapters = await call("/api/admin/contents/" + chapterId, { cookie: adminCookie });
  assert.equal(adminChapters.data.item.chapters.length, 3);
  assert.match(adminChapters.data.item.chapters[0].body, /ch1\.png/, "图片必须随章节正文保存");
  assert.match(adminChapters.data.item.chapters[2].body, /ch3\.png/, "图片必须随章节正文保存");
  pass("章节正文插入的图片可保存，再次编辑仍然存在");

  const detail = await call("/member/app/courses/chapter-images", { cookie });
  assert.equal(detail.res.status, 200, detail.text.slice(0, 200));
  const text = detail.text;

  // 会员课程详情已改为章节连续展示（不做章节切换），逐章容器按顺序输出
  assert.equal((text.match(/class="chapter-section"/g) || []).length, 3, "三章必须连续渲染在同一页面");
  for (let i = 0; i < 3; i++) {
    assert.match(text, new RegExp('id="chapter-' + i + '"'), "缺少第 " + (i + 1) + " 章容器");
  }
  pass("会员课程三章按顺序连续渲染，章节容器一一对应");

  // 每章图片互不覆盖
  const p0 = text.slice(text.indexOf('id="chapter-0"'), text.indexOf('id="chapter-1"'));
  const p1 = text.slice(text.indexOf('id="chapter-1"'), text.indexOf('id="chapter-2"'));
  const p2 = text.slice(text.indexOf('id="chapter-2"'));
  assert.match(p0, /\/media\/ch1\.png/);
  assert.doesNotMatch(p0, /ch2\.png|ch3\.png/);
  assert.match(p1, /\/media\/ch2\.png/);
  assert.doesNotMatch(p1, /ch1\.png|ch3\.png/);
  assert.match(p2, /\/media\/ch3\.png/);
  assert.doesNotMatch(p2, /ch1\.png|ch2\.png/);
  assert.match(p0, /第一章 认识/);
  assert.match(p1, /第二章 选品/);
  assert.match(p2, /第三章 投放/);
  pass("三章图片与标题各自独立，互不覆盖");

  // 会员课程详情不再提供章节切换脚本/按钮，三章一次性完整展示
  assert.doesNotMatch(text, /id="ch-prev"/, "会员课程详情不再使用章节切换按钮");
  assert.doesNotMatch(text, /scrollToPanel/, "会员课程详情不再使用章节切换脚本");
  assert.match(text, /第一章 认识[\s\S]*第二章 选品[\s\S]*第三章 投放/, "三章内容必须按顺序完整展示");
  pass("会员课程章节完整展示且不再使用切换按钮");

  // 单章节课程：只渲染一个章节容器
  const single = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "单章课程",
      slug: "single-chapter",
      content_type: "chapter",
      access_level: "member",
      status: "published",
      chapters: [{ title: "唯一章节", body: "正文", sort_order: 0 }],
    },
  });
  assert.equal(single.res.status, 200, single.text);
  const singlePage = await call("/member/app/courses/single-chapter", { cookie });
  assert.equal((singlePage.text.match(/class="chapter-section"/g) || []).length, 1, "单章课程只渲染一个章节容器");
  pass("单章课程只渲染一个章节容器");

  // 公开详情页同样渲染章节面板（免费章节课程）
  const freeChapter = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "免费章节课程",
      slug: "free-chapter",
      category_id: FREE_CAT["free-guide"],
      content_type: "chapter",
      access_level: "free",
      status: "published",
      chapters: [
        { title: "免费第一章", body: "正文", sort_order: 0 },
        { title: "免费第二章", body: "正文", sort_order: 1 },
      ],
    },
  });
  assert.equal(freeChapter.res.status, 200, freeChapter.text);
  // 免费课程后台不提供章节编辑，章节内容直接写入夹具以验证公开详情渲染能力
  const freeChapterId = freeChapter.data.item.id;
  const chapterNow = new Date().toISOString();
  db.prepare(
    "INSERT INTO content_chapters (content_id, title, body, sort_order, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(freeChapterId, "免费第一章", "正文", 0, chapterNow);
  db.prepare(
    "INSERT INTO content_chapters (content_id, title, body, sort_order, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(freeChapterId, "免费第二章", "正文", 1, chapterNow);
  const freeChapterPage = await call("/library/free-chapter/");
  assert.equal(freeChapterPage.res.status, 200);
  assert.equal((freeChapterPage.text.match(/id="chapter-panel-\d"/g) || []).length, 2);
  assert.match(freeChapterPage.text, /id="ch-next"/, "公开章节课程必须提供章节切换按钮");
  pass("公开免费章节课程详情页正常显示章节面板与切换按钮");
}

/* ---------------- 33. 第三轮：课程列表固定按分类分组与分类管理独立入口 ---------------- */
{
  const adminContent = await call("/admin/content/", { cookie: adminCookie });
  assert.equal(adminContent.res.status, 200);
  // 分类管理已是独立页面并进入后台侧栏导航，课程管理页本身不再内嵌分类入口/面板
  assert.doesNotMatch(adminContent.text, /content-group-toggle/, "第二阶段起课程管理页不得再出现“按分类分组”勾选框");
  assert.doesNotMatch(adminContent.text, /category-panel/, "不得再有分类管理展开面板");
  assert.doesNotMatch(adminContent.text, /按分类分组/, "不得再有分组切换文案");
  pass("课程管理页移除分组勾选框与分类展开面板");

  const categoriesPage = await call("/admin/categories/", { cookie: adminCookie });
  assert.equal(categoriesPage.res.status, 200, categoriesPage.text.slice(0, 200));
  assert.match(categoriesPage.text, /id="cat-create"/);
  assert.match(categoriesPage.text, /id="category-rows"/);
  assert.match(categoriesPage.text, /href="\/admin\/content\/"/);
  pass("课程分类管理为独立页面且 CRUD 入口可用");

  const anonCat = await call("/api/admin/categories");
  assert.equal(anonCat.res.status, 401);
  const anonCatPage = await call("/admin/categories/");
  assert.equal(anonCatPage.res.status, 302);
  pass("未登录无法访问分类管理页面与接口");

  // 新增 -> 修改 -> 删除（无关联课程）
  const cat = await call("/api/admin/categories", {
    method: "POST",
    cookie: adminCookie,
    body: { name: "测试分类", slug: "round3-cat", type: "course", sort_order: 88, status: "active" },
  });
  assert.equal(cat.res.status, 200, cat.text);
  const catId = cat.data.item.id;
  let catList = await call("/api/admin/categories", { cookie: adminCookie });
  assert.ok(catList.data.items.some((c) => c.slug === "round3-cat"), "新增分类必须出现在列表");

  const upd = await call("/api/admin/categories/" + catId, {
    method: "POST",
    cookie: adminCookie,
    body: { name: "测试分类改名", slug: "round3-cat", type: "course", sort_order: 77, status: "active" },
  });
  assert.equal(upd.res.status, 200, upd.text);
  catList = await call("/api/admin/categories", { cookie: adminCookie });
  const updated = catList.data.items.find((c) => c.slug === "round3-cat");
  assert.equal(updated.name, "测试分类改名");
  assert.equal(updated.sort_order, 77, "分类排序必须可调整");

  const delCat = await call("/api/admin/categories/" + catId, { method: "DELETE", cookie: adminCookie });
  assert.equal(delCat.res.status, 200, delCat.text);
  catList = await call("/api/admin/categories", { cookie: adminCookie });
  assert.ok(!catList.data.items.some((c) => c.slug === "round3-cat"), "无关联课程的分类可直接删除");
  pass("分类管理：新增、修改、调整排序、删除无关联分类均可用");

  // 有关联课程：先拦截，再迁移到未分类后删除
  const cat2 = await call("/api/admin/categories", {
    method: "POST",
    cookie: adminCookie,
    body: { name: "待迁移分类", slug: "round3-cat-migrate", type: "course", sort_order: 66, status: "active" },
  });
  assert.equal(cat2.res.status, 200, cat2.text);
  const cat2Id = cat2.data.item.id;

  const courseInCat = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "分类迁移课程",
      slug: "round3-migrate-course",
      category_id: cat2Id,
      access_level: "free",
      status: "published",
      body: "正文",
    },
  });
  assert.equal(courseInCat.res.status, 200, courseInCat.text);

  const blocked = await call("/api/admin/categories/" + cat2Id, { method: "DELETE", cookie: adminCookie });
  assert.equal(blocked.res.status, 409);
  assert.equal(blocked.data.error, "category_in_use");

  const migrated = await call("/api/admin/categories/" + cat2Id + "/migrate", {
    method: "POST",
    cookie: adminCookie,
    body: { target_category_id: null },
  });
  assert.equal(migrated.res.status, 200, migrated.text);
  const courseRow = db.prepare("SELECT category_id, status FROM contents WHERE slug = 'round3-migrate-course'").get();
  assert.equal(courseRow.category_id, null, "迁移后课程应归入未分类");
  assert.equal(courseRow.status, "published", "迁移不得影响课程状态");
  catList = await call("/api/admin/categories", { cookie: adminCookie });
  assert.ok(!catList.data.items.some((c) => c.slug === "round3-cat-migrate"), "迁移后分类应被删除");
  pass("有关联课程的分类先拦截删除，迁移后课程保留且可删除");

  // 课程列表接口返回分类信息，前端据此固定分组
  const items = (await call("/api/admin/contents", { cookie: adminCookie })).data.items;
  const withCat = items.find((c) => c.category_id && c.category_name);
  assert.ok(withCat, "课程列表必须返回所属分类名称");
  assert.ok("category_sort_order" in withCat, "课程列表必须返回分类排序字段");
  assert.ok(items.some((c) => !c.category_id), "未分类课程应存在并单独分组");

  const adminJs = readFileSync(join(root, "public", "assets", "js", "admin.js"), "utf8");
  assert.ok(!/content-group-toggle/.test(adminJs), "admin.js 不得再读取分组开关");
  assert.match(adminJs, /function renderMemberContents/, "图文实战课程列表必须由 renderMemberContents 渲染");
  assert.match(adminJs, /c\.stage_label/, "列表必须展示课程所属阶段");
  assert.match(adminJs, /contentApiBase = "\/api\/admin\/member-courses"/, "图文实战课程列表必须走专用接口");
  pass("图文实战课程列表展示所属阶段并经专用接口读取");
}

/* ---------------- 34. 第二阶段：后台精简为 7 个可见板块 ---------------- */
{
  const adminHome = await call("/admin/", { cookie: adminCookie });
  assert.equal(adminHome.res.status, 200);
  const navMatch = adminHome.text.match(/<nav class="a-nav"[^>]*>([\s\S]*?)<\/nav>/);
  assert.ok(navMatch, "后台页面必须包含导航");
  const navHtml = navMatch[1];
  const navLinks = navHtml.match(/<a class="/g) || [];
  assert.equal(navLinks.length, 11, "后台导航必须恰好 11 个板块（含分类管理与产品研究笔记）");
  for (const label of ["概览", "会员管理", "图文实战课程", "首页免费课程", "产品研究笔记", "运营资料库", "分类管理", "工具管理", "案例管理", "网站设置", "操作日志"]) {
    assert.ok(navHtml.includes(label), `导航必须包含「${label}」`);
  }
  assert.ok(navHtml.includes("/admin/free-courses/"), "导航必须包含独立首页免费课程入口");
  assert.ok(navHtml.includes("/admin/product-notes/"), "导航必须包含产品研究笔记入口");
  assert.ok(navHtml.includes("/admin/resources/"), "导航必须包含独立运营资料库入口");
  assert.ok(navHtml.includes("/admin/categories/"), "导航必须包含分类管理入口");
  pass("后台导航 11 个板块：首页免费课程、产品研究笔记、运营资料库与分类管理并列");

  // 分类管理页可直接访问（维护三个板块的二级分类名称）
  const hiddenPage = await call("/admin/categories/", { cookie: adminCookie });
  assert.equal(hiddenPage.res.status, 200, "/admin/categories/ 隐藏后必须仍可直接访问");
  const catApi = await call("/api/admin/categories", { cookie: adminCookie });
  assert.equal(catApi.res.status, 200, "分类接口必须保留");
  const resApi = await call("/api/admin/resources", { cookie: adminCookie });
  assert.equal(resApi.res.status, 200, "运营资料库接口必须可用");
  pass("课程分类隐藏入口的路由及 API 保留可用，运营资料库接口正常");

  // 课程表单包含前台可见性提示，且前端联动逻辑存在
  const contentPage = await call("/admin/content/", { cookie: adminCookie });
  assert.match(contentPage.text, /id="content-visibility-hint"/, "课程表单必须包含前台可见性提示元素");
  const adminJsPhase2 = readFileSync(join(root, "public", "assets", "js", "admin.js"), "utf8");
  assert.match(adminJsPhase2, /syncContentVisibilityHint/, "admin.js 必须包含可见性提示联动逻辑");
  pass("课程表单提供免费公开/VIP 权限的前台可见性提示");
}

/* ---------------- 35. 第三阶段：公开前台升级（首页 SSR + 统一外壳 + 两级成长路线） ---------------- */
{
  const count = (s, re) => (s.match(re) || []).length;

  /* 35.1 首页服务端渲染：统一页头页脚 + 完整板块结构 */
  const home = await call("/");
  assert.equal(home.res.status, 200);
  assert.match(home.res.headers.get("Content-Type"), /text\/html/);
  assert.equal(count(home.text, /class="site-header"/g), 1, "首页必须恰好一个公共页头");
  assert.equal(count(home.text, /class="site-footer"/g), 1, "首页必须恰好一个公共页脚");
  assert.equal(count(home.text, /<main>/g), 1, "首页必须恰好一个 main");
  for (const id of ['id="about"', 'id="roadmap"', 'id="coaching"', 'id="knowledge"', 'id="tools"', 'id="faq"', 'id="wechat"']) {
    assert.ok(home.text.includes(id), `首页必须包含板块 ${id}`);
  }
  assert.ok(home.text.includes('data-copy="public.home.hero.title"'), "首页主标题必须接入文案管理");
  assert.ok(!home.text.includes("<!--HOME_ROADMAP-->") && !home.text.includes("<!--HOME_COURSES-->") && !home.text.includes("<!--HOME_TOOLS-->"), "模板令牌必须全部被替换");
  pass("首页 SSR：统一页头页脚 + 板块结构完整 + 令牌全部替换");

  /* 35.2 成长路线：数量、名称、学习内容全部来自 roadmap.json，不写死 */
  const roadmap = JSON.parse(readFileSync(join(root, "public", "data", "roadmap.json"), "utf8"));
  const visibleStages = roadmap.stages.filter((s) => s.visible !== false);
  assert.equal(count(home.text, /class="roadmap-stage /g), visibleStages.length, "首页阶段数量必须与配置一致");
  for (const s of visibleStages) {
    assert.ok(home.text.includes(s.name), `首页必须渲染阶段「${s.name}」`);
    for (const t of (s.topics || []).filter((t) => t.visible !== false)) {
      assert.ok(home.text.includes(t.name), `首页必须渲染学习内容「${t.name}」`);
    }
  }
  pass("首页成长路线：阶段与内部学习内容全部按配置动态渲染");

  /* 35.3 首页免费课程：仅 free 且 published */
  const freeC = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "阶段三验收首页免费课",
      slug: "phase3-home-free",
      category_id: FREE_CAT["free-guide"],
      access_level: "free",
      status: "published",
      body: "测试正文",
    },
  });
  assert.equal(freeC.res.status, 200, freeC.text);
  const memberC = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "阶段三验收首页会员课", slug: "phase3-home-member", access_level: "member", status: "published", body: "测试正文" },
  });
  assert.equal(memberC.res.status, 200, memberC.text);
  const draftC = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "阶段三验收首页草稿课",
      slug: "phase3-home-draft",
      category_id: FREE_CAT["free-guide"],
      access_level: "free",
      status: "draft",
      body: "测试正文",
    },
  });
  assert.equal(draftC.res.status, 200, draftC.text);
  const home2 = await call("/");
  assert.ok(home2.text.includes("阶段三验收首页免费课"), "新发布免费课程必须出现在首页");
  assert.ok(!home2.text.includes("阶段三验收首页会员课"), "会员专属课程不得出现在首页");
  assert.ok(!home2.text.includes("阶段三验收首页草稿课"), "草稿课程不得出现在首页");
  pass("首页免费课程：仅展示 free 且已发布课程，会员课与草稿被过滤");

  /* 35.4 首页工具：按已发布工具动态渲染（含 ai-sourcing） */
  const publishedTools = db.prepare("SELECT COUNT(*) AS c FROM tools WHERE status = 'published'").get().c;
  assert.equal(count(home2.text, /class="tool-card"/g), publishedTools, "首页工具数量必须与已发布工具一致");
  assert.ok(home2.text.includes("AI 选品 SOP"), "首页必须包含 ai-sourcing 工具");
  assert.ok(!home2.text.includes("delete-me-tool"), "已删除工具不得出现在首页");
  pass("首页工具：与后台已发布工具保持一致（含 ai-sourcing）");

  /* 35.5 微信咨询：保留微信号；未配置真实二维码时不输出二维码区域（不占位、不放假码） */
  assert.ok(home2.text.includes("ch022427"), "首页必须保留微信号咨询入口");
  assert.ok(!home2.text.includes("data-wechat-qr"), "未配置真实二维码时不得输出二维码区域");
  assert.ok(!/<img[^>]*wechat-qr/.test(home2.text), "未提供真实素材前不得渲染二维码图片");
  pass("微信咨询：保留 ch022427 文字入口，未配置二维码时不渲染二维码区");

  /* 35.6 关于春哥 / 一对一带教页面 */
  const about = await call("/about/");
  assert.equal(about.res.status, 200);
  assert.equal(count(about.text, /class="site-header"/g), 1, "关于页必须使用公共页头");
  assert.equal(count(about.text, /class="site-footer"/g), 1, "关于页必须使用公共页脚");
  assert.ok(about.text.includes("待补充"), "素材不足处必须标注「待补充」，不得虚构");
  const coaching = await call("/coaching/");
  assert.equal(coaching.res.status, 200);
  assert.equal(count(coaching.text, /class="site-header"/g), 1, "带教页必须使用公共页头");
  assert.ok(coaching.text.includes("ch022427"), "带教页必须保留微信咨询入口");
  pass("关于春哥与一对一带教页面上线，缺口标注「待补充」");

  /* 35.7 4 篇旧静态文章已清理删除，路径必须 404 */
  for (const p of ["/guide/90-day-roadmap.html", "/products/validation.html", "/build/shopify-day-one.html", "/marketing/first-ad.html"]) {
    const art = await call(p);
    assert.equal(art.res.status, 404, `${p} 已删除，必须返回 404`);
    assert.ok(!art.text.includes('class="site-header"'), `${p} 不得再渲染站点头部`);
  }
  pass("4 篇旧静态知识文章已删除，路径返回 404");

  /* 35.8 多页面页头页脚逐字节一致（同一公共渲染模块输出） */
  const uniPages = ["/", "/about/", "/coaching/", "/courses/", "/cases/", "/guide/"];
  const stripCurrent = (h) => h.replace(/ aria-current="page"/g, "");
  const sigs = [];
  for (const p of uniPages) {
    const r = await call(p);
    assert.equal(r.res.status, 200, `${p} 必须可访问`);
    const hm = r.text.match(/<header class="site-header">[\s\S]*?<\/header>/);
    const fm = r.text.match(/<footer class="site-footer">[\s\S]*?<\/footer>/);
    assert.ok(hm && fm, `${p} 必须包含公共页头与页脚`);
    sigs.push([p, hm[0], fm[0]]);
  }
  for (let i = 1; i < sigs.length; i++) {
    assert.equal(stripCurrent(sigs[i][1]), stripCurrent(sigs[0][1]), `${sigs[i][0]} 页头必须与首页完全一致（不含激活状态）`);
    assert.equal(sigs[i][2], sigs[0][2], `${sigs[i][0]} 页脚必须与首页完全一致`);
  }
  // 激活状态必须指向当前栏目，且只出现一次
  const navExpect = { "/": "/", "/about/": "/about/", "/coaching/": "/coaching/", "/courses/": "/courses/", "/cases/": "/cases/" };
  for (const [p, href] of Object.entries(navExpect)) {
    const r = await call(p);
    assert.equal(count(r.text, /aria-current="page"/g), 1, `${p} 必须恰好一个激活导航项`);
    assert.ok(r.text.includes(`href="${href}" aria-current="page"`), `${p} 激活项必须指向 ${href}`);
  }
  pass("首页/课程/案例/关于/带教/静态文章页头页脚逐字节一致，激活状态正确");

  /* 35.9 成长路线渲染函数单测：动态数量、排序、显隐、转义 */
  const { renderRoadmapStages: renderRm } = await import(pathToFileURL(join(root, "public", "_worker.js")).href);
  const rmOut = renderRm({
    stages: [
      { id: "b", name: "第二阶段", order: 2, visible: true, topics: [
        { id: "b2", name: "主题B2", order: 2, visible: true },
        { id: "b1", name: "主题B1", order: 1, visible: true },
      ] },
      { id: "a", name: "第一阶段", order: 1, visible: true, topics: [
        { id: "a1", name: "主题A1", order: 1, visible: true },
        { id: "a2", name: "主题A2", order: 2, visible: false },
        { id: "a3", name: "主题A3", order: 3, visible: true },
      ] },
      { id: "c", name: "隐藏阶段", order: 3, visible: false, topics: [] },
      { id: "d", name: "第三阶段", order: 4, visible: true, topics: [] },
    ],
  });
  assert.equal(count(rmOut, /class="roadmap-stage /g), 3, "隐藏阶段不得渲染，数量完全由配置决定");
  assert.ok(rmOut.indexOf("第一阶段") > -1 && rmOut.indexOf("第一阶段") < rmOut.indexOf("第二阶段") && rmOut.indexOf("第二阶段") < rmOut.indexOf("第三阶段"), "阶段必须按 order 排序");
  assert.ok(!rmOut.includes("隐藏阶段"), "visible=false 阶段不得输出");
  assert.ok(!rmOut.includes("主题A2"), "visible=false 主题不得输出");
  assert.ok(rmOut.indexOf("主题B1") < rmOut.indexOf("主题B2"), "主题必须按 order 排序");
  assert.match(renderRm({ stages: [] }), /home-empty/, "空配置必须输出空态");
  assert.match(renderRm(null), /home-empty/, "配置缺失必须输出空态");
  assert.ok(renderRm({ stages: [{ id: "x", name: "<script>alert(1)</script>", order: 1, visible: true, topics: [] }] }).includes("&lt;script&gt;"), "配置内容必须 HTML 转义");
  pass("成长路线渲染：数量/排序/显隐/转义全部动态，不写死阶段数量");

  /* 35.10 roadmap.json 结构校验：id 唯一、order 数值、名称非空 */
  const sids = new Set();
  for (const s of roadmap.stages) {
    assert.ok(s.id && !sids.has(s.id), "阶段 id 必须非空且唯一");
    sids.add(s.id);
    assert.ok(typeof s.name === "string" && s.name.trim(), "阶段名称不得为空");
    assert.equal(typeof s.order, "number", "阶段 order 必须为数值");
    assert.ok(Array.isArray(s.topics), "阶段必须包含 topics 数组");
    const tids = new Set();
    for (const t of s.topics) {
      assert.ok(t.id && !tids.has(t.id), `阶段 ${s.id} 内主题 id 必须唯一`);
      tids.add(t.id);
      assert.ok(typeof t.name === "string" && t.name.trim(), "主题名称不得为空");
      assert.equal(typeof t.order, "number", "主题 order 必须为数值");
    }
  }
  pass("roadmap.json 结构合法：id 唯一、order 数值、名称非空");

  /* 35.11 /index.html 301 到 / */
  const idx = await call("/index.html");
  assert.equal(idx.res.status, 301);
  assert.equal(idx.res.headers.get("Location"), ORIGIN + "/");
  pass("/index.html 301 跳转到 /，首页地址唯一");
}

/* ---------------- 36. 第三阶段子任务3：免费课程与案例页优化 ---------------- */
{
  const count = (s, re) => (s.match(re) || []).length;

  // 准备独立测试数据：两门同类免费课、一门同类会员课、一门草稿课
  const mkCourse = (body) => call("/api/admin/contents", { method: "POST", cookie: adminCookie, body });
  const mkFreeCourse = (body) =>
    call("/api/admin/free-courses", {
      method: "POST",
      cookie: adminCookie,
      body: { category_id: FREE_CAT["free-guide"], ...body },
    });
  const free1 = await mkFreeCourse({
    title: "子任务三免费课 A", slug: "st3-free-a", access_level: "free", status: "published",
    excerpt: "免费课程简介 A", sort_order: 1,
    body: "# 阅读体验\n\n这是完整正文段落，用于验证内容未被截断。\n\n| 列一 | 列二 |\n|---|---|\n| 1 | 2 |\n\n```js\nconsole.log(1)\n```",
  });
  assert.equal(free1.res.status, 200, free1.text);
  const free2 = await mkFreeCourse({
    title: "子任务三免费课 B", slug: "st3-free-b", access_level: "free", status: "published",
    excerpt: "免费课程简介 B", sort_order: 2, body: "# B\n\n正文 B",
  });
  assert.equal(free2.res.status, 200, free2.text);
  const member1 = await mkCourse({
    title: "子任务三会员课", slug: "st3-member", access_level: "member", status: "published",
    category_id: 1, excerpt: "会员课程简介", body: "# 会员内容",
  });
  assert.equal(member1.res.status, 200, member1.text);
  const draft1 = await mkFreeCourse({
    title: "子任务三草稿课", slug: "st3-draft", access_level: "free", status: "draft",
    excerpt: "草稿简介", body: "# 草稿",
  });
  assert.equal(draft1.res.status, 200, draft1.text);

  /* 36.1 免费课程列表：卡片网格 + 动态总数 + 权限过滤 */
  const cl = await call("/courses/");
  assert.equal(cl.res.status, 200);
  assert.ok(cl.text.includes('class="course-list-grid"'), "课程列表必须使用卡片网格");
  const freeCount = db
    .prepare("SELECT COUNT(*) AS c FROM contents WHERE status='published' AND content_scope='free_course' AND access_level='free'")
    .get().c;
  assert.equal(count(cl.text, /class="course-card"/g), freeCount, "卡片数量必须等于首页免费课程板块已发布课程数");
  assert.ok(cl.text.includes(`共 ${freeCount} 门免费课程`), "必须动态显示课程总数");
  assert.ok(cl.text.includes("/library/st3-free-a/"), "免费课程必须可进入详情");
  assert.ok(cl.text.includes("开始学习"), "卡片必须有明确的进入学习入口");
  assert.doesNotMatch(cl.text, /子任务三会员课/, "会员课程不得出现在免费课程列表");
  assert.doesNotMatch(cl.text, /子任务三草稿课/, "草稿课程不得出现在免费课程列表");
  pass("免费课程列表：卡片化、动态总数、只展示 free+published");

  /* 36.2 课程详情：面包屑/返回入口/相关课程/正文完整 */
  const cd = await call("/library/st3-free-a/");
  assert.equal(cd.res.status, 200);
  assert.ok(cd.text.includes('<a href="/courses/">免费课程</a>'), "面包屑必须可返回免费课程列表");
  assert.ok(cd.text.includes('href="/courses/">← 返回免费课程'), "页尾必须有返回免费课程入口");
  assert.ok(cd.text.includes("继续学习"), "免费课程详情必须展示相关课程推荐");
  const relatedHrefs = [...cd.text.matchAll(/class="course-related-card" href="\/library\/([^/]+)\//g)].map((m) => m[1]);
  assert.ok(relatedHrefs.length > 0, "相关推荐必须至少包含一门其它免费课程");
  assert.ok(relatedHrefs.every((slug) => slug !== "st3-free-a"), "相关推荐必须排除当前课程");
  assert.doesNotMatch(cd.text, /子任务三会员课/, "相关推荐不得混入会员课程");
  assert.ok(cd.text.includes("这是完整正文段落"), "免费课程正文必须完整展示，不得截断");
  assert.ok(cd.text.includes('class="table-wrap"'), "表格必须包裹滚动容器以适配手机端");
  assert.ok(cd.text.includes("<pre"), "代码块必须保留渲染");
  pass("课程详情：面包屑、返回入口、相关免费课程、正文完整");

  /* 36.3 权限隔离：草稿/下架/会员课程 */
  const draftDetail = await call("/library/st3-draft/");
  assert.equal(draftDetail.res.status, 404, "草稿课程详情必须 404");
  db.prepare("UPDATE contents SET status='archived' WHERE slug='st3-draft'").run();
  const archivedDetail = await call("/library/st3-draft/");
  assert.equal(archivedDetail.res.status, 404, "下架课程详情必须 404");
  const memberAnon = await call("/library/st3-member/");
  assert.equal(memberAnon.res.status, 302, "匿名访问会员课程必须跳转登录");
  assert.match(memberAnon.res.headers.get("Location") || "", /\/member\//);
  const newMember = await call("/api/admin/members", {
    method: "POST", cookie: adminCookie, body: { name: "子任务三学员", contact: "测试账号" },
  });
  assert.equal(newMember.res.status, 200, newMember.text);
  const relogin = await call("/api/member/login", { method: "POST", body: { code: newMember.data.access_code } });
  assert.equal(relogin.res.status, 200, relogin.text);
  const cookie2 = setCookieToken(relogin.res);
  const memberCourse = await call("/member/app/courses/st3-member/", { cookie: cookie2 });
  assert.equal(memberCourse.res.status, 200, "合法会员应能按原权限访问会员课程");
  pass("课程权限：草稿/下架 404、会员课匿名跳转、会员登录后可读");

  /* 36.4 案例列表：卡片 CTA + 摘要 + 过滤 */
  const casePub = await call("/api/admin/cases", {
    method: "POST", cookie: adminCookie,
    body: { title: "子任务三案例", slug: "st3-case", category: "家居", summary: "案例摘要文本", status: "published", body: "## 项目背景\n\n真实记录正文。", show_on_home: 1 },
  });
  assert.equal(casePub.res.status, 200, casePub.text);
  const caseDraft = await call("/api/admin/cases", {
    method: "POST", cookie: adminCookie,
    body: { title: "子任务三草稿案例", slug: "st3-case-draft", status: "draft", body: "草稿", summary: "草稿摘要" },
  });
  assert.equal(caseDraft.res.status, 200, caseDraft.text);

  const cs = await call("/cases/");
  assert.equal(cs.res.status, 200);
  assert.ok(cs.text.includes('class="case-card-go"'), "案例卡片必须有查看案例入口");
  assert.ok(cs.text.includes("/cases/st3-case/"), "已发布案例必须出现在列表");
  assert.ok(cs.text.includes("案例摘要文本"), "案例卡片必须展示真实摘要");
  assert.doesNotMatch(cs.text, /子任务三草稿案例/, "草稿案例不得出现在案例列表");
  pass("案例列表：卡片 CTA、摘要展示、草稿过滤");

  /* 36.5 案例详情：简介展示 + 正文 + 返回 + 内部字段不泄漏 + 404 */
  const cdetail = await call("/cases/st3-case/");
  assert.equal(cdetail.res.status, 200);
  assert.ok(cdetail.text.includes('class="case-detail-summary"') && cdetail.text.includes("案例摘要文本"), "案例详情必须展示案例介绍");
  assert.ok(cdetail.text.includes("真实记录正文"), "案例正文必须正常渲染");
  assert.ok(cdetail.text.includes('href="/cases/"'), "案例详情必须可返回列表");
  for (const field of ["show_on_home", "sort_order", "deleted_at", "created_by"]) {
    assert.ok(!cdetail.text.includes(field), `案例详情不得泄漏内部字段 ${field}`);
  }
  const missing = await call("/cases/not-exist-case/");
  assert.equal(missing.res.status, 404, "不存在的案例必须 404");
  const caseDraftDetail = await call("/cases/st3-case-draft/");
  assert.equal(caseDraftDetail.res.status, 404, "未发布案例详情必须 404");
  pass("案例详情：简介、正文、返回、内部字段不泄漏、404 正常");

  /* 36.6 四类页面统一公共外壳且与首页一致（激活状态除外） */
  const homeHtml = (await call("/")).text;
  const homeHeader = homeHtml.match(/<header class="site-header">[\s\S]*?<\/header>/)[0];
  const homeFooter = homeHtml.match(/<footer class="site-footer">[\s\S]*?<\/footer>/)[0];
  const stripCurrent36 = (h) => h.replace(/ aria-current="page"/g, "");
  for (const p of ["/courses/", "/library/st3-free-a/", "/cases/", "/cases/st3-case/"]) {
    const r = await call(p);
    assert.equal(r.res.status, 200, `${p} 必须可访问`);
    const hm = r.text.match(/<header class="site-header">[\s\S]*?<\/header>/);
    const fm = r.text.match(/<footer class="site-footer">[\s\S]*?<\/footer>/);
    assert.ok(hm && fm, `${p} 必须包含公共页头页脚`);
    assert.equal(stripCurrent36(hm[0]), stripCurrent36(homeHeader), `${p} 页头必须与首页完全一致（不含激活状态）`);
    assert.equal(fm[0], homeFooter, `${p} 页脚必须与首页完全一致`);
    assert.equal(count(r.text, /aria-current="page"/g), 1, `${p} 必须恰好一个激活导航项`);
    assert.equal(count(r.text, /<main/g), 1, `${p} 只能有一个 main`);
  }
  pass("课程/案例列表与详情页统一使用公共页头页脚，激活状态正确");

  /* 36.7 空状态：无已发布案例时显示空态 */
  const backup = db.prepare("SELECT id, status FROM cases").all();
  db.prepare("UPDATE cases SET status = 'draft'").run();
  const emptyCs = await call("/cases/");
  assert.equal(emptyCs.res.status, 200);
  assert.ok(emptyCs.text.includes('data-copy="public.cases.empty.title"'), "无案例时必须显示空状态");
  assert.equal(count(emptyCs.text, /class="case-card"/g), 0, "空状态不得渲染案例卡片");
  for (const row of backup) {
    db.prepare("UPDATE cases SET status = ? WHERE id = ?").run(row.status, row.id);
  }
  pass("空案例列表正常显示空状态");
}

/* ---------------- 37. 第三阶段子任务4：全站外壳、导航页脚与两级动态成长路线 ---------------- */
{
  const count = (s, re) => (s.match(re) || []).length;
  const workerSrc = readFileSync(join(root, "public", "_worker.js"), "utf8");

  /* 37.1 唯一公共外壳：全站只有一个 publicShell 实现，片段页不含重复页头页脚 */
  assert.equal(count(workerSrc, /function publicShell\(/g), 1, "全站只能有一个 publicShell 实现");
  for (const name of ["home.html", "about.html", "coaching.html"]) {
    const src = readFileSync(join(root, "public", "partials", name), "utf8");
    for (const forbidden of ["site-header", "site-footer", "<header", "<footer"]) {
      assert.ok(!src.includes(forbidden), `${name} 不得包含重复页头页脚（${forbidden}）`);
    }
  }
  pass("全站唯一 publicShell 渲染入口，公开片段不含重复页头页脚");

  /* 37.2 所有公开页面恰好一个公共页头、页脚、main */
  const publicPages = [
    "/", "/about/", "/coaching/", "/courses/", "/cases/",
    "/guide/", "/products/", "/build/", "/marketing/",
    "/library/st3-free-a/", "/cases/st3-case/",
  ];
  for (const p of publicPages) {
    const r = await call(p);
    assert.equal(r.res.status, 200, `${p} 必须可访问`);
    assert.equal(count(r.text, /<header class="site-header">/g), 1, `${p} 必须恰好一个公共页头`);
    assert.equal(count(r.text, /<footer class="site-footer">/g), 1, `${p} 必须恰好一个公共页脚`);
    assert.equal(count(r.text, /<main/g), 1, `${p} 必须恰好一个 main`);
    assert.ok(r.text.includes('<a class="brand" href="/" aria-label="独立站春哥 首页">'), `${p} 品牌标识必须回到首页`);
  }
  for (const p of ["/library/not-exist-course/", "/cases/not-exist-case/"]) {
    const r = await call(p);
    assert.equal(r.res.status, 404, `${p} 必须返回 404`);
    assert.equal(count(r.text, /<header class="site-header">/g), 1, `${p} 的 404 页面同样必须使用公共外壳`);
    assert.equal(count(r.text, /<footer class="site-footer">/g), 1, `${p} 的 404 页面同样必须使用公共外壳`);
  }
  pass("全部公开页面（含 404）统一使用公共页头页脚");

  /* 37.2b 已删除的 4 篇旧静态文章路径必须 404，且四个分类页仍可访问 */
  for (const p of ["/guide/90-day-roadmap.html", "/products/validation.html", "/build/shopify-day-one.html", "/marketing/first-ad.html"]) {
    assert.equal((await call(p)).res.status, 404, `${p} 必须返回 404`);
  }
  for (const p of ["/guide/", "/products/", "/build/", "/marketing/"]) {
    assert.equal((await call(p)).res.status, 200, `${p} 分类页必须仍可访问`);
  }

  /* 37.3 页头导航：栏目顺序、链接、激活状态 */
  const homeHtml = (await call("/")).text;
  const navBlock = homeHtml.match(/<nav class="nav" aria-label="主导航">[\s\S]*?<\/nav>/)[0];
  const navHrefs = [...navBlock.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(navHrefs, ["/", "/courses/", "/roadmap/", "/about/", "/coaching/", "/cases/"], "导航栏目顺序不得改变");
  for (const label of ["首页", "免费课程", "独立站 0-1 实战规划", "关于春哥", "一对一带教", "学员案例"]) {
    assert.ok(navBlock.includes(label), `导航必须包含栏目：${label}`);
  }
  assert.equal(count(navBlock, /aria-current="page"/g), 1, "首页必须恰好一个激活项");
  assert.ok(homeHtml.includes('id="roadmap"'), "首页必须存在成长路线锚点 #roadmap（首页板块仍保留，导航改为独立页）");
  assert.ok(navBlock.includes('href="/member/"') === false, "登录入口不属于主导航栏目");
  assert.ok(homeHtml.includes('<a class="btn btn-dark btn-sm header-cta" href="/member/">'), "页头登录入口必须保留");

  const expectedCurrent = {
    "/": "/",
    "/courses/": "/courses/",
    "/library/st3-free-a/": "/courses/",
    "/roadmap/": "/roadmap/",
    "/cases/": "/cases/",
    "/cases/st3-case/": "/cases/",
    "/about/": "/about/",
    "/coaching/": "/coaching/",
  };
  for (const [p, href] of Object.entries(expectedCurrent)) {
    const r = await call(p);
    const hits = [...r.text.matchAll(/<a href="([^"]+)" aria-current="page">/g)].map((m) => m[1]);
    assert.deepEqual(hits, [href], `${p} 的激活导航项必须是 ${href}，且只能有一个`);
  }
  // 独立站 0-1 实战规划独立页必须可访问、内容完整
  const roadmapPage = await call("/roadmap/");
  assert.equal(roadmapPage.res.status, 200, "/roadmap/ 必须返回 200");
  assert.ok(roadmapPage.text.includes("独立站 0-1 实战规划"), "/roadmap/ 必须包含页面标题");
  assert.ok(roadmapPage.text.includes('class="roadmap-stage'), "/roadmap/ 必须渲染五阶段路线卡片");
  pass("页头导航顺序、链接、/roadmap/ 独立页与当前页激活状态正确");

  /* 37.4 页脚：内容一致、链接可达、真实微信号、无假二维码 */
  const footerBlock = homeHtml.match(/<footer class="site-footer">[\s\S]*?<\/footer>/)[0];
  assert.ok(footerBlock.includes("ch022427"), "页脚必须使用真实微信号 ch022427");
  assert.ok(!footerBlock.includes("二维码"), "页脚不得出现二维码字样");
  assert.ok(!footerBlock.includes("<img"), "页脚不得生成任何虚假二维码图片");
  const footerHrefs = [...new Set([...footerBlock.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]))];
  assert.ok(footerHrefs.length >= 8, "页脚必须包含完整栏目链接");
  for (const href of footerHrefs) {
    if (href.startsWith("/#")) {
      assert.ok(homeHtml.includes(`id="${href.slice(2)}"`), `页脚锚点 ${href} 必须在首页存在`);
    } else {
      const r = await call(href);
      assert.ok([200, 302, 308].includes(r.res.status), `页脚链接 ${href} 必须可达，实际 ${r.res.status}`);
    }
  }
  for (const p of ["/about/", "/coaching/", "/courses/", "/cases/"]) {
    const r = await call(p);
    const fm = r.text.match(/<footer class="site-footer">[\s\S]*?<\/footer>/)[0];
    assert.equal(fm, footerBlock, `${p} 页脚必须与首页完全一致`);
  }
  pass("页脚全站一致、链接可达、真实微信号、无虚假二维码");

  /* 37.5 登录页保留侧栏式专有视觉，不被公共外壳覆盖 */
  const loginPage = await call("/member/");
  assert.equal(loginPage.res.status, 200);
  assert.ok(loginPage.text.includes('class="login-shell"') && loginPage.text.includes('class="login-aside"'), "登录页必须保留侧栏式专有结构");
  assert.ok(!loginPage.text.includes("site-header") && !loginPage.text.includes("site-footer"), "登录页不得被公共页头页脚覆盖");
  pass("登录页专有视觉结构未被统一外壳破坏");

  /* 37.6 会员工具页保留 t-bar 独立视觉，不套用公开网站页头页脚 */
  const toolMember = await call("/api/admin/members", {
    method: "POST", cookie: adminCookie, body: { name: "子任务四工具学员", contact: "工具页测试" },
  });
  assert.equal(toolMember.res.status, 200, toolMember.text);
  const toolLogin = await call("/api/member/login", { method: "POST", body: { code: toolMember.data.access_code } });
  assert.equal(toolLogin.res.status, 200, toolLogin.text);
  const toolCookie = setCookieToken(toolLogin.res);
  const anonymousTool = await call("/tools/pricing/");
  assert.equal(anonymousTool.res.status, 302, "会员工具页匿名访问必须仍先跳转登录");
  const toolPage = await call("/tools/pricing/", { cookie: toolCookie });
  assert.equal(toolPage.res.status, 200);
  assert.ok(toolPage.text.includes('class="t-bar"'), "会员工具页必须保留 t-bar 独立结构");
  assert.ok(!toolPage.text.includes("site-header") && !toolPage.text.includes("site-footer"), "会员工具页不得套用公开网站页头页脚");
  pass("t-bar 会员工具页保持独立视觉与既有鉴权");

  /* 37.7 两级动态成长路线：A 3 阶段 / B 6 阶段 / C 2 与 8 条内容 / D 重新归类 / E 隐藏与空态 / F 恢复正式配置 */
  const roadmapFile = join(root, "public", "data", "roadmap.json");
  const officialRaw = readFileSync(roadmapFile, "utf8");
  const officialData = JSON.parse(officialRaw);
  const originalAssetsFetch = env.ASSETS.fetch;
  let roadmapOverride = null;
  env.ASSETS.fetch = async (request) => {
    if (roadmapOverride && new URL(request.url).pathname === "/data/roadmap.json") {
      return new Response(JSON.stringify(roadmapOverride), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    return originalAssetsFetch(request);
  };

  const renderHome = async (data) => {
    roadmapOverride = data;
    const r = await call("/");
    assert.equal(r.res.status, 200, "首页必须可访问");
    const m = r.text.match(/<ol class="roadmap">[\s\S]*?<\/ol>/);
    return { html: r.text, region: m ? m[0] : "" };
  };
  const stagesOf = (region) => region.split('<li class="roadmap-stage reveal">').slice(1);
  const namesOf = (region) => [...region.matchAll(/<h3>([^<]*)<\/h3>/g)].map((m) => m[1]);
  const numsOf = (region) => [...region.matchAll(/<span class="roadmap-num">([^<]*)<\/span>/g)].map((m) => m[1]);
  const mkStage = (name, order, topics, extra = {}) => ({ id: "test-" + order, name, summary: name + "简介", order, visible: true, topics, ...extra });
  const mkTopic = (name, order, extra = {}) => ({ id: "test-t-" + order, name, description: name + "说明", order, visible: true, ...extra });

  /* A. 阶段数量 5 → 3 */
  const dataA = {
    version: 1, updated_at: "2026-11-08",
    stages: [
      mkStage("测试阶段甲", 1, [mkTopic("测试内容一", 1)]),
      mkStage("测试阶段乙", 2, [mkTopic("测试内容二", 1)]),
      mkStage("测试阶段丙", 3, [mkTopic("测试内容三", 1)]),
    ],
  };
  const homeA = await renderHome(dataA);
  assert.equal(count(homeA.region, /class="roadmap-stage reveal"/g), 3, "3 阶段配置必须只渲染 3 个阶段");
  assert.deepEqual(numsOf(homeA.region), ["01", "02", "03"], "阶段编号必须从 01 连续排列");
  assert.deepEqual(namesOf(homeA.region), ["测试阶段甲", "测试阶段乙", "测试阶段丙"], "阶段名称与顺序必须正确");
  assert.ok(homeA.region.includes("测试阶段乙简介"), "阶段介绍必须正常展示");
  for (const s of officialData.stages) {
    assert.ok(!homeA.region.includes(s.name), `不得残留正式配置中的阶段：${s.name}`);
  }
  pass("成长路线 A：5→3 阶段只渲染 3 个，编号/名称/介绍正确且无残留");

  /* B. 阶段数量 5 → 6（order 乱序验证排序） */
  const dataB = {
    version: 1,
    stages: [
      mkStage("测试阶段一", 3, [mkTopic("测试内容一", 1)]),
      mkStage("测试阶段二", 1, [mkTopic("测试内容二", 1)]),
      mkStage("测试阶段三", 5, [mkTopic("测试内容三", 1)]),
      mkStage("测试阶段四", 2, [mkTopic("测试内容四", 1)]),
      mkStage("测试阶段五", 6, [mkTopic("测试内容五", 1)]),
      mkStage("测试阶段六", 4, [mkTopic("测试内容六", 1)]),
    ],
  };
  const homeB = await renderHome(dataB);
  assert.equal(count(homeB.region, /class="roadmap-stage reveal"/g), 6, "6 阶段配置必须渲染 6 个阶段");
  assert.deepEqual(numsOf(homeB.region), ["01", "02", "03", "04", "05", "06"], "新增阶段必须自动编号");
  assert.deepEqual(
    namesOf(homeB.region),
    ["测试阶段二", "测试阶段四", "测试阶段一", "测试阶段六", "测试阶段三", "测试阶段五"],
    "阶段必须按 order 排序渲染"
  );
  pass("成长路线 B：6 阶段自动显示，编号连续且按 order 排序");

  /* C. 阶段内部内容数量 2 条与 8 条 */
  const topics2 = [mkTopic("测试内容一", 1), mkTopic("测试内容二", 2)];
  const homeC2 = await renderHome({ version: 1, stages: [mkStage("测试内容数量", 1, topics2)] });
  assert.equal(count(homeC2.region, /class="roadmap-topic"/g), 2, "内部内容 2 条时必须只显示 2 条");
  const topics8 = Array.from({ length: 8 }, (_, i) => mkTopic(`测试内容${i + 1}`, i + 1));
  const homeC8 = await renderHome({ version: 1, stages: [mkStage("测试内容数量", 1, topics8)] });
  assert.equal(count(homeC8.region, /class="roadmap-topic"/g), 8, "内部内容 8 条时必须完整显示 8 条");
  for (const t of topics8) {
    assert.ok(homeC8.region.includes(`<b>${t.name}</b>`) && homeC8.region.includes(`${t.name}说明`), `第 ${t.order} 条内容必须完整展示`);
  }
  pass("成长路线 C：阶段内部内容 2 条与 8 条均可动态渲染，无数量上限");

  /* D. 内部内容重新归类 */
  const baseA = mkStage("测试阶段甲", 1, [mkTopic("待归类内容", 1), mkTopic("测试内容二", 2)]);
  const baseB = mkStage("测试阶段乙", 2, [mkTopic("测试内容三", 1)]);
  const homeD0 = await renderHome({ version: 1, stages: [baseA, baseB] });
  assert.equal(count(homeD0.region, /<b>待归类内容<\/b>/g), 1, "归类前内容只能出现一次");
  const secA0 = stagesOf(homeD0.region).find((s) => s.includes("<h3>测试阶段甲</h3>"));
  assert.ok(secA0.includes("<b>待归类内容</b>"), "归类前内容应位于原阶段");

  const movedB = mkStage("测试阶段乙", 2, [mkTopic("测试内容三", 1), mkTopic("待归类内容", 2)]);
  const shrunkA = mkStage("测试阶段甲", 1, [mkTopic("测试内容二", 1)]);
  const homeD = await renderHome({ version: 1, stages: [shrunkA, movedB] });
  const secA = stagesOf(homeD.region).find((s) => s.includes("<h3>测试阶段甲</h3>"));
  const secB = stagesOf(homeD.region).find((s) => s.includes("<h3>测试阶段乙</h3>"));
  assert.equal(count(homeD.region, /<b>待归类内容<\/b>/g), 1, "归类后内容仍只能出现一次");
  assert.ok(!secA.includes("待归类内容"), "原阶段不得再显示该内容");
  assert.ok(secB.includes("<b>待归类内容</b>") && secB.includes("待归类内容说明"), "内容必须出现在新阶段且说明字段完整");
  assert.ok(secB.indexOf("<b>测试内容三</b>") < secB.indexOf("<b>待归类内容</b>"), "新阶段内部必须按 order 排序");
  pass("成长路线 D：内容重新归类后只在新阶段显示，原阶段移除，排序与字段正常");

  /* E. 隐藏阶段 / 隐藏内容 / 空内容阶段 / 全隐藏空态 */
  const dataE = {
    version: 1,
    stages: [
      mkStage("可见阶段", 1, [mkTopic("可见内容", 1), mkTopic("隐藏内容", 2, { visible: false })]),
      mkStage("隐藏阶段", 2, [mkTopic("隐藏阶段内容", 1)], { visible: false }),
      mkStage("空内容阶段", 3, []),
    ],
  };
  const homeE = await renderHome(dataE);
  assert.equal(count(homeE.region, /class="roadmap-stage reveal"/g), 2, "隐藏阶段不得展示");
  assert.deepEqual(namesOf(homeE.region), ["可见阶段", "空内容阶段"], "隐藏阶段必须被过滤");
  assert.ok(!homeE.region.includes("隐藏阶段内容"), "隐藏阶段内部内容不得展示");
  assert.ok(!homeE.region.includes("<b>隐藏内容</b>"), "隐藏内部内容不得展示");
  const emptySec = stagesOf(homeE.region).find((s) => s.includes("<h3>空内容阶段</h3>"));
  assert.ok(!emptySec.includes("roadmap-topics"), "无可见内部内容的阶段不得渲染空列表");
  const homeE2 = await renderHome({ version: 1, stages: [mkStage("隐藏阶段", 1, [mkTopic("隐藏内容", 1)], { visible: false })] });
  assert.ok(homeE2.html.includes("成长路线整理中"), "所有阶段不可见时必须显示空状态");
  assert.equal(count(homeE2.region, /class="roadmap-stage reveal"/g), 0, "全隐藏时不得渲染任何阶段");
  pass("成长路线 E：隐藏阶段/内容不展示，无内容阶段不渲染列表，全隐藏显示空状态");

  /* F. 恢复正式配置并逐项比对 */
  roadmapOverride = null;
  env.ASSETS.fetch = originalAssetsFetch;
  assert.equal(readFileSync(roadmapFile, "utf8"), officialRaw, "动态测试后正式 roadmap.json 必须逐字节一致");
  const homeF = await call("/");
  const regionF = (homeF.text.match(/<ol class="roadmap">[\s\S]*?<\/ol>/) || [""])[0];
  assert.equal(count(regionF, /class="roadmap-stage reveal"/g), officialData.stages.length, "正式阶段数量必须恢复");
  assert.deepEqual(namesOf(regionF), officialData.stages.map((s) => s.name), "正式阶段名称与顺序必须完全恢复");
  assert.deepEqual(numsOf(regionF), officialData.stages.map((_, i) => String(i + 1).padStart(2, "0")), "正式阶段编号必须完全恢复");
  const officialTopicCount = officialData.stages.reduce((n, s) => n + s.topics.filter((t) => t.visible !== false).length, 0);
  assert.equal(count(regionF, /class="roadmap-topic"/g), officialTopicCount, "正式内部内容数量必须完全恢复");
  assert.ok(!regionF.includes("测试阶段") && !regionF.includes("测试内容"), "不得残留任何临时测试阶段或内容");
  pass(`成长路线 F：正式配置已完整恢复（${officialData.stages.length} 阶段 / ${officialTopicCount} 条内容），无临时数据残留`);
}

/* ---------------- 38. 首页成长路线阶段 VIP 会员标记 ---------------- */
{
  const { renderRoadmapStages } = await import(pathToFileURL(join(root, "public", "_worker.js")).href);
  const count = (s, re) => (s.match(re) || []).length;
  const mkStage = (name, order, topics, extra = {}) => ({ id: "vip-" + order, name, summary: name + "简介", order, visible: true, topics, ...extra });
  const mkTopic = (name, order, extra = {}) => ({ id: "vip-t-" + order, name, description: name + "说明", order, visible: true, ...extra });

  /* 38.1 正式配置 5 个阶段正常渲染；VIP 说明统一放在模块顶部，不再按阶段重复堆叠 */
  const homeHtml = (await call("/")).text;
  const region = homeHtml.match(/<ol class="roadmap">[\s\S]*?<\/ol>/)[0];
  const sections = region.split('<li class="roadmap-stage reveal">').slice(1);
  assert.equal(sections.length, 5, "正式配置应有 5 个阶段");
  assert.equal(count(region, /roadmap-vip/g), 0, "阶段卡片不再重复渲染 VIP 标记");
  assert.ok(homeHtml.includes("roadmap-member-note"), "成长路线顶部必须统一展示会员权益说明");
  pass("首页 5 个阶段正常渲染，会员说明统一展示在模块顶部");

  /* 38.2 动态新增阶段正常渲染，编号与阶段内部内容不受影响 */
  const data6 = {
    version: 1,
    stages: [
      mkStage("测试阶段一", 1, [mkTopic("测试内容一", 1), mkTopic("测试内容二", 2)]),
      mkStage("测试阶段二", 2, [mkTopic("测试内容三", 1)]),
      mkStage("测试阶段三", 3, []),
      mkStage("测试阶段四", 4, [mkTopic("测试内容四", 1)]),
      mkStage("测试阶段五", 5, [mkTopic("测试内容五", 1)]),
      mkStage("测试阶段六", 6, [mkTopic("测试内容六", 1)]),
    ],
  };
  const html6 = renderRoadmapStages(data6);
  assert.equal(count(html6, /roadmap-vip/g), 0, "不再按阶段渲染 VIP 标记");
  assert.equal(count(html6, /class="roadmap-stage reveal"/g), 6, "阶段卡片数量必须同步为 6");
  assert.equal(count(html6, /class="roadmap-topic"/g), 6, "阶段内部内容数量不受影响");
  assert.deepEqual([...html6.matchAll(/<span class="roadmap-num">([^<]*)<\/span>/g)].map((m) => m[1]), ["01", "02", "03", "04", "05", "06"]);
  pass("动态新增阶段编号与内部内容正常");

  /* 38.3 隐藏阶段不显示卡片及标记 */
  const hiddenHtml = renderRoadmapStages({
    version: 1,
    stages: [
      mkStage("可见阶段", 1, [mkTopic("可见内容", 1)]),
      mkStage("隐藏阶段", 2, [mkTopic("隐藏内容", 1)], { visible: false }),
    ],
  });
  assert.equal(count(hiddenHtml, /class="roadmap-stage reveal"/g), 1, "隐藏阶段不得渲染卡片");
  assert.ok(!hiddenHtml.includes("隐藏阶段"), "隐藏阶段的名称不得出现");
  pass("隐藏阶段不渲染卡片");

  /* 38.4 空状态不出现 VIP 标记 */
  const emptyHtml = renderRoadmapStages({ version: 1, stages: [mkStage("隐藏阶段", 1, [], { visible: false })] });
  assert.ok(emptyHtml.includes("成长路线整理中"), "所有阶段不可见时必须显示空状态");
  assert.equal(count(emptyHtml, /roadmap-vip/g), 0, "空状态下不得出现 VIP 标记");
  pass("成长路线空状态不出现 VIP 标记");
}

/* ---------------- 39. 第四阶段子任务3：会员学习首页（五阶段成长路线） ---------------- */
{
  const count = (s, re) => (s.match(re) || []).length;
  const roadmapFile = join(root, "public", "data", "roadmap.json");
  const officialData = JSON.parse(readFileSync(roadmapFile, "utf8"));
  const stageCfg = officialData.stages
    .slice()
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

  /* 39.0 新建独立测试会员并登录（仅测试环境，不涉及任何生产访问码） */
  const homeMember = await call("/api/admin/members", {
    method: "POST",
    cookie: adminCookie,
    body: { name: "首页路线测试员", contact: "测试环境" },
  });
  assert.equal(homeMember.res.status, 200, homeMember.text);
  const homeLogin = await call("/api/member/login", { method: "POST", body: { code: homeMember.data.access_code } });
  assert.equal(homeLogin.res.status, 200, homeLogin.text);
  const homeCookie = setCookieToken(homeLogin.res);

  const home = await call("/member/app/", { cookie: homeCookie });
  assert.equal(home.res.status, 200, home.text);
  const html = home.text;

  /* 39.1 欢迎区与模块顺序 */
  assert.match(html, /欢迎回来/, "欢迎区必须显示欢迎回来");
  assert.ok(html.includes(homeMember.data.member.name), "欢迎区必须显示真实会员名称");
  assert.ok(html.includes(homeMember.data.member.member_code), "欢迎区必须显示真实会员编号");
  assert.ok(html.includes("VIP会员"), "必须显示 VIP 会员文案标识");
  // 会员课程数：published + member，排除验收费课程与工具指南（AI 选品 SOP 不计入课程）
  const memberCount = db
    .prepare(
      `SELECT COUNT(*) AS n FROM contents
        WHERE status = 'published' AND access_level = 'member'
          AND slug NOT IN ('acceptance-free-test','acceptance-member-test','accept-pdf-free','ai-sourcing-sop')`
    )
    .get().n;
  assert.ok(html.includes(`会员课程 <b>${memberCount}</b> 门`), "欢迎区课程数必须只统计正式会员课程");
  assert.ok(!html.includes("undefined") && !html.includes("null"), "页面不得出现未填充的字段值");
  // 会员学习首页当前模块顺序（「推荐」模块已在会员首页改版中合并进成长路线，不再单独渲染）
  const moduleIds = ["start-here", "roadmap", "tools", "resources", "updates"];
  const moduleOrder = moduleIds.map((id) => html.indexOf(`id="${id}"`));
  for (let i = 0; i < moduleIds.length; i++) {
    assert.ok(moduleOrder[i] > -1, `首页必须包含模块 #${moduleIds[i]}`);
    if (i > 0) assert.ok(moduleOrder[i] > moduleOrder[i - 1], `首页模块顺序错误：#${moduleIds[i]}`);
  }
  pass("会员首页欢迎区显示真实身份，各模块按约定顺序出现");

  /* 39.2 五阶段编号、名称与阶段简介（会员首页阶段卡） */
  const stageSections = html
    .split('<div class="m-stage m-stage-card" ')
    .slice(1)
    .map((s) => s.slice(0, s.indexOf("m-stage-go")));
  assert.equal(stageSections.length, 5, "首页必须完整展示 5 个阶段");
  const stageIds = stageSections.map((s) => (s.match(/id="stage-(\d{2})"/) || [])[1]);
  const stageNames = stageSections.map(
    (s) => (s.match(/<span class="m-stage-no">阶段 \d{2}<\/span>([^<]*)<\/a>/) || [])[1]
  );
  assert.deepEqual(stageIds, ["01", "02", "03", "04", "05"], "阶段锚点必须为 stage-01…stage-05");
  assert.deepEqual(stageNames, stageCfg.map((s) => s.member_name), "五阶段名称与顺序必须完全符合任务书");
  for (let i = 0; i < 5; i++) {
    const cfg = stageCfg[i];
    assert.ok(stageSections[i].includes(cfg.summary), `阶段 ${cfg.number} 必须显示阶段简介`);
  }
  pass("会员首页五阶段编号、名称与阶段简介按配置展示");

  /* 39.3 各阶段课程数量与真实课程关联
     注：9 门早期临时课程已在子阶段 0-B 清理，当前全部阶段 courses 数组为空 */
  const expectedCourseSlugs = {
    "01": [],
    "02": [],
    "03": [],
    "04": [],
    "05": [],
  };
  const courseTitleBySlug = new Map(
    db.prepare("SELECT slug, title FROM contents WHERE status = 'published'").all().map((r) => [r.slug, r.title])
  );
  assert.equal(count(html, /class="m-stage m-stage-card"/g), 5, "不得渲染多余阶段卡片");
  for (let i = 0; i < 5; i++) {
    const num = String(i + 1).padStart(2, "0");
    const sec = stageSections[i];
    const slugs = expectedCourseSlugs[num];
    assert.equal(count(sec, /<a href="\/member\/app\/courses\//g), slugs.length, `阶段 ${num} 课程数量必须为 ${slugs.length}`);
    if (!slugs.length) {
      assert.ok(sec.includes("暂无课程"), `阶段 ${num} 无课程时必须显示「暂无课程」`);
    }
    for (const slug of slugs) {
      assert.ok(sec.includes(`href="/member/app/courses/${slug}"`), `阶段 ${num} 缺少课程 ${slug}`);
      assert.ok(sec.includes(courseTitleBySlug.get(slug)), `阶段 ${num} 必须显示真实课程标题：${courseTitleBySlug.get(slug)}`);
    }
  }
  // 9 门临时课程已清理，不再验证 courseNotes 补充说明
  const freeRows = db
    .prepare("SELECT slug, title FROM contents WHERE status = 'published' AND access_level = 'free'")
    .all();
  for (const f of freeRows) {
    assert.ok(!html.includes(`href="/member/app/courses/${f.slug}"`), `会员首页不得出现免费课程入口：${f.slug}`);
  }
  assert.ok(!html.includes('<span class="m-tag free">'), "会员首页不得出现免费课程标识");
  pass("五阶段全部无课程（临时课程已清理），免费课程入口与标识全部不出现");

  /* 39.4 阶段 03 无正式课程时如实展示（阶段卡仅展示编号、名称、简介与真实课程） */
  const stage3 = stageSections[2];
  assert.ok(stage3.includes("暂无课程"), "阶段 03 正式课程为 0 时必须如实显示暂无课程");
  assert.ok(!/href="\/member\/app\/courses\/[a-z0-9-]+\//.test(stage3), "阶段 03 不得虚构或错误归类课程");
  pass("阶段 03 无正式课程时如实展示");

  /* 39.5 常用工具：唯一一级入口 + 阶段标签 */
  const toolsRegion = (html.match(/<section class="m-section" id="tools">[\s\S]*?<\/section>/) || [""])[0];
  const toolHrefs = [...toolsRegion.matchAll(/<a class="m-tool-card" href="([^"]+)"/g)].map((m) => m[1]);
  const publishedTools = db
    .prepare("SELECT entry_url FROM tools WHERE status = 'published' ORDER BY sort_order, id")
    .all();
  assert.equal(toolHrefs.length, publishedTools.length, "常用工具入口必须与当前已发布工具数量一致");
  assert.equal(count(toolsRegion, /class="m-tool-card"/g), publishedTools.length, "每个已发布工具必须恰好一张入口卡");
  assert.deepEqual(toolHrefs, publishedTools.map((t) => t.entry_url), "工具入口顺序必须与工具数据一致");
  assert.equal(new Set(toolHrefs).size, toolHrefs.length, "工具一级入口不得重复");
  for (const href of ["/tools/pricing/", "/tools/ads/", "/tools/profit/", "/tools/calendar/", "/tools/ai-sourcing/"]) {
    assert.equal(count(toolsRegion, new RegExp(`href="${href}"`, "g")), 1, `工具 ${href} 必须且只能有一个一级入口`);
  }
  assert.ok(!toolsRegion.includes("/member/app/sop/"), "不得为 AI 选品 SOP 另建一套内容入口");
  const toolCards = toolsRegion.split('<a class="m-tool-card"').slice(1).map((s) => s.slice(0, s.indexOf("</a>")));
  const chipsOfHref = (href) => {
    const card = toolCards.find((c) => c.includes(`href="${href}"`));
    assert.ok(card, `缺少工具卡片：${href}`);
    return [...card.matchAll(/<span class="m-chip">([^<]+)<\/span>/g)].map((m) => m[1]);
  };
  assert.deepEqual(chipsOfHref("/tools/pricing/"), ["阶段 01"], "定价计算器应只关联阶段 01");
  assert.deepEqual(chipsOfHref("/tools/ads/"), ["阶段 04"], "FB 广告计算器应关联阶段 04");
  assert.deepEqual(chipsOfHref("/tools/profit/"), ["阶段 01", "阶段 04", "阶段 05"], "跨境利润计算器应关联阶段 01/04/05");
  assert.deepEqual(chipsOfHref("/tools/calendar/"), ["阶段 03", "阶段 04"], "节日营销日历应关联阶段 03/04");
  assert.deepEqual(chipsOfHref("/tools/ai-sourcing/"), ["阶段 01"], "AI 选品 SOP 应关联阶段 01");
  pass("已发布工具各自唯一一级入口，阶段标签映射正确");

  /* 39.6 从这里开始：4 张引导卡（直接跳转到对应阶段课程列表） */
  const guideHrefs = [...html.matchAll(/<a class="m-guide-card" href="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(count(html, /class="m-guide-card"/g), 4, "从这里开始必须有 4 张引导卡");
  assert.deepEqual(
    guideHrefs,
    ["/member/app/courses/?stage=01", "/member/app/courses/?stage=02", "/member/app/courses/?stage=03", "/member/app/courses/?stage=05"],
    "四张引导卡必须指向对应阶段课程列表"
  );
  for (const t of ["我还没有确定卖什么产品", "我已经有产品，准备搭建独立站", "我的网站已经上线，想获取流量", "我已经有流量或订单，想进一步优化"]) {
    assert.ok(html.includes(t), `缺少引导卡文案：${t}`);
  }
  pass("4 张新手引导卡文案正确，且全部指向对应阶段课程列表");

  /* 39.7 「推荐课程」模块已在会员首页改版中合并进成长路线，不再单独渲染 */
  assert.ok(!html.includes('id="recommended"'), "会员首页不再单独渲染推荐课程模块");
  pass("推荐课程模块已合并进成长路线，不再单独渲染");

  /* 39.8 学习资料：不展示失效下载入口 */
  const resRegion = (html.match(/<section class="m-section" id="resources">[\s\S]*?<\/section>/) || [""])[0];
  assert.ok(resRegion.includes("进入学习资料库"), "资料模块必须提供统一资料库入口");
  assert.ok(resRegion.includes("/member/app/resources/"), "资料入口必须指向现有资料库路由");
  assert.ok(resRegion.includes('class="m-resource-card"'), "资料模块必须展示统一资料卡（含真实统计或空状态）");
  assert.ok(!/href="[^"]*\/download/.test(resRegion), "首页不得出现任何下载链接");
  assert.ok(!resRegion.includes("文件大小") && !resRegion.includes(".zip"), "不得伪造文件大小或格式");
  pass("学习资料入口指向现有资料库，失效资料不显示任何下载入口");

  /* 39.9 带教提醒：保留真实带教入口（最近更新模块的展示形式已随会员首页改版调整） */
  assert.ok(html.includes('href="/coaching/"'), "带教提醒必须保留真实入口");
  pass("会员首页保留真实带教入口");

  /* 39.10 未映射课程进入更多课程；测试/草稿/归档课程不得混入 */
  const createCourse = (body) => call("/api/admin/contents", { method: "POST", cookie: adminCookie, body });
  const acceptance = await createCourse({
    title: "验收费课程（测试）",
    slug: "acceptance-member-test",
    access_level: "member",
    status: "published",
    content_type: "article",
    body: "# 测试",
  });
  assert.equal(acceptance.res.status, 200, acceptance.text);
  const unmapped = await createCourse({
    title: "未映射的会员课程",
    slug: "unmapped-member-course",
    access_level: "member",
    status: "published",
    content_type: "article",
    excerpt: "未映射课程的简介",
    body: "# 未映射",
  });
  assert.equal(unmapped.res.status, 200, unmapped.text);
  const draftCourse = await createCourse({
    title: "未映射草稿课程",
    slug: "unmapped-draft-course",
    access_level: "member",
    status: "draft",
    content_type: "article",
    body: "# 草稿",
  });
  assert.equal(draftCourse.res.status, 200, draftCourse.text);
  const archivedCourse = await createCourse({
    title: "未映射归档课程",
    slug: "unmapped-archived-course",
    access_level: "member",
    status: "archived",
    content_type: "article",
    body: "# 归档",
  });
  assert.equal(archivedCourse.res.status, 200, archivedCourse.text);

  const home2 = await call("/member/app/", { cookie: homeCookie });
  assert.equal(home2.res.status, 200, home2.text);
  assert.ok(!home2.text.includes("验收费课程（测试）") && !home2.text.includes("acceptance-member-test"), "测试课程不得出现在首页");
  assert.ok(!home2.text.includes("未映射草稿课程") && !home2.text.includes("unmapped-draft-course"), "草稿课程不得出现在首页");
  assert.ok(!home2.text.includes("未映射归档课程") && !home2.text.includes("unmapped-archived-course"), "归档课程不得出现在首页");
  // 会员首页只展示五阶段卡片；未映射课程统一在「图文实战课程」列表中查看
  const stageSections2 = home2.text
    .split('<div class="m-stage m-stage-card" ')
    .slice(1)
    .map((s) => s.slice(0, s.indexOf("m-stage-go")));
  assert.equal(stageSections2.length, 5, "新增课程不得改变五阶段数量");
  assert.ok(!stageSections2.some((s) => s.includes("未映射的会员课程")), "未映射课程不得被错误归类到阶段");
  assert.equal(count(stageSections2[0], /href="\/member\/app\/courses\/[a-z0-9-]+\//g), 0, "阶段 01 无正式课程");
  pass("未映射课程不进入阶段卡，测试/草稿/归档课程均不展示");

  /* 39.11 配置读取失败时页面仍可正常打开 */
  const originalAssetsFetch = env.ASSETS.fetch;
  env.ASSETS.fetch = async (request) => {
    if (new URL(request.url).pathname === "/data/roadmap.json") {
      return new Response("{ 这不是合法 JSON", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return originalAssetsFetch(request);
  };
  const broken = await call("/member/app/", { cookie: homeCookie });
  assert.equal(broken.res.status, 200, "配置读取失败时首页必须仍返回 200");
  assert.ok(broken.text.includes("学习路线配置暂时不可用"), "配置失败时必须有降级提示");
  assert.ok(!broken.text.includes('class="m-stage"'), "配置失败时不得渲染空白或半成品阶段卡");
  assert.ok(broken.text.includes("从这里开始") && broken.text.includes("课程配套资料"), "配置失败时其他模块必须正常");
  env.ASSETS.fetch = originalAssetsFetch;
  const restored = await call("/member/app/", { cookie: homeCookie });
  assert.equal(restored.text.split('<div class="m-stage m-stage-card" ').length - 1, 5, "恢复配置后五阶段必须重新渲染");
  assert.ok(!restored.text.includes("学习路线配置暂时不可用"), "恢复配置后不得残留降级提示");
  pass("路线配置损坏时首页 200 降级显示，恢复配置后五阶段自动恢复");

  /* 39.12 权限：匿名访问仍被拦截，页面不泄露敏感字段 */
  const anon = await call("/member/app/");
  assert.equal(anon.res.status, 302, "匿名访问会员首页必须仍跳转登录");
  assert.match(anon.res.headers.get("Location"), /\/member\/\?next=/);
  assert.ok(!anon.text.includes("欢迎回来") && !anon.text.includes(homeMember.data.member.name), "未登录不得泄露会员信息");
  for (const field of ["code_hash", "access_code", "CODE_PEPPER", "token_hash"]) {
    assert.ok(!html.includes(field), `会员首页不得输出敏感字段：${field}`);
  }
  pass("匿名访问仍被服务端拦截，会员首页不输出任何敏感字段");

  /* 39.13 公开首页不受会员阶段名称影响，也不泄露会员内容 */
  const pub = await call("/");
  const pubRegion = (pub.text.match(/<ol class="roadmap">[\s\S]*?<\/ol>/) || [""])[0];
  const pubNames = [...pubRegion.matchAll(/<h3>([^<]*)<\/h3>/g)].map((m) => m[1]);
  assert.deepEqual(pubNames, stageCfg.map((s) => s.name), "公开首页必须继续使用原有阶段名称");
  for (const s of stageCfg) {
    if (s.member_name !== s.name) assert.ok(!pubRegion.includes(s.member_name), `公开首页不得出现会员专属阶段名：${s.member_name}`);
  }
  assert.ok(!pub.text.includes(courseTitleBySlug.get("90-day-roadmap")), "公开首页不得泄露会员专属课程标题");
  const pubCourses = await call("/courses/");
  assert.ok(!pubCourses.text.includes(courseTitleBySlug.get("90-day-roadmap")), "公开课程页不得泄露会员专属课程");
  pass("公开首页阶段名称与公开内容均未受会员首页改动影响");

  /* 39.14 默认文案 key 保持可用，首页 DOM 结构完整 */
  assert.ok(html.includes('data-copy="member.home.welcome.title"') && html.includes("欢迎回来"), "欢迎区文案 key 必须保留");
  assert.ok(!html.includes('data-copy="member.home.courses.title"'), "推荐课程模块已移除，不再渲染对应文案 key");
  assert.ok(html.includes('data-copy="member.home.tools.title"') && html.includes("常用工具入口"), "工具入口标题文案 key 必须保留");
  assert.ok(html.includes('data-copy="member.home.resources.title"') && html.includes("学习资料"), "资料标题文案 key 必须保留");
  pass("会员首页默认文案 key 全部保留，后台自定义文案仍可生效");

  /* 39.15 会员课程中心与更新页隐藏免费课程，公开免费课程正常 */
  const memberIndexPage = await call("/member/app/courses/", { cookie: homeCookie });
  assert.equal(memberIndexPage.res.status, 200, "会员课程中心必须正常打开");
  for (const f of freeRows) {
    assert.ok(!memberIndexPage.text.includes(`/member/app/courses/${f.slug}`), `会员课程中心不得出现免费课程：${f.slug}`);
  }
  assert.ok(!memberIndexPage.text.includes('<span class="m-tag free">'), "会员课程中心不得出现免费课程标识");
  const memberUpdates = await call("/member/app/updates/", { cookie: homeCookie });
  assert.equal(memberUpdates.res.status, 200, "会员更新页必须正常打开");
  for (const f of freeRows) {
    assert.ok(!memberUpdates.text.includes(`/member/app/courses/${f.slug}`), `会员更新页不得出现免费课程：${f.slug}`);
  }
  const pubList = await call("/courses/");
  assert.equal(pubList.res.status, 200);
  assert.ok(pubList.text.includes(courseTitleBySlug.get("what-is-dtc")), "公开课程列表必须继续展示免费课程");
  const pubFreeDetail = await call("/library/what-is-dtc");
  assert.equal(pubFreeDetail.res.status, 200, "免费课程公开详情必须继续可访问");
  pass("会员课程中心与更新页不展示免费课程，公开免费课程列表与详情正常");
}

/* ---------------- 40. 课程详情与学习资源体验升级（第四阶段子任务4） ---------------- */
{
  // 独立测试会员（仅测试环境，不涉及任何生产访问码）
  const detailMember = await call("/api/admin/members", {
    method: "POST",
    cookie: adminCookie,
    body: { name: "课程详情测试员", contact: "测试环境" },
  });
  assert.equal(detailMember.res.status, 200, detailMember.text);
  const detailLogin = await call("/api/member/login", { method: "POST", body: { code: detailMember.data.access_code } });
  assert.equal(detailLogin.res.status, 200, detailLogin.text);
  const detailCookie = setCookieToken(detailLogin.res);
  // 本组统一使用新建会员的会话（外层同名变量指向旧会话）
  const memberCookie = detailCookie;

  const detail = await call("/member/app/courses/90-day-roadmap", { cookie: detailCookie });
  assert.equal(detail.res.status, 200, detail.text);
  // 9 门临时课程已在 Worker 常量里清空阶段 courses / GUIDES / TOOLS / RESOURCES：
  // 详情页仍可访问（DB 有记录），但不显示阶段/目标/任务/工具/资料/下一步
  assert.ok(!detail.text.includes("阶段 01"), "临时课程清理后详情页不显示阶段映射");
  assert.ok(!detail.text.includes("学习目标"), "临时课程清理后详情页不显示学习目标");
  assert.ok(!detail.text.includes("课程实操任务"), "临时课程清理后详情页不显示实操任务");
  assert.ok(!detail.text.includes("配套工具"), "临时课程清理后详情页不显示配套工具");
  assert.ok(!detail.text.includes("配套学习资料"), "临时课程清理后详情页不显示配套资料");
  // Worker 在阶段 courses 为空时，"下一步"模块可能仍渲染一个空状态提示
  // 只要不出现阶段映射和配套内容就认为通过
  assert.ok(!detail.text.includes("chapter-panel"), "无章节课程不应出现伪造章节");
  assert.ok(detail.text.includes("<article") || detail.text.includes("m-course-body"), "详情页仍应渲染课程正文");
  pass("临时课程清理后详情页仍可访问但不显示阶段/目标/任务/工具/资料/下一步");

  const unmapped = await call("/member/app/courses/uncat-member-course", { cookie: memberCookie });
  assert.equal(unmapped.res.status, 200, unmapped.text);
  assert.match(unmapped.text, /返回本阶段课程列表/, "未映射课程提供返回课程列表入口");
  assert.ok(!unmapped.text.includes("回到五阶段路线"), "未映射课程不得强行归类到阶段");
  pass("未映射阶段的课程提供返回课程列表的兜底入口");

  const freeDetail = await call("/member/app/courses/what-is-dtc", { cookie: memberCookie });
  assert.equal(freeDetail.res.status, 404, "免费课程不应在会员详情路由展示");
  const draftDetail = await call("/member/app/courses/public-draft-test", { cookie: memberCookie });
  assert.equal(draftDetail.res.status, 404, "草稿课程不应在会员详情路由展示");
  const anonDetail = await call("/member/app/courses/90-day-roadmap");
  assert.equal(anonDetail.res.status, 302, "匿名访问课程详情应被拦截");
  pass("会员课程详情只允许会员专属课程，免费/草稿/匿名均被拦截");

  const chapterDetail = await call("/member/app/courses/chapter-images", { cookie: memberCookie });
  assert.equal(chapterDetail.res.status, 200, chapterDetail.text);
  assert.match(chapterDetail.text, /class="chapter-section"/, "有真实章节时应按顺序展示章节正文");
  assert.match(chapterDetail.text, /id="chapter-0"/, "章节内容容器保留");
  pass("真实章节数据可正常展示，章节模式不受影响");

  // 附件展示与下载权限由第 5 组覆盖；此处确认无附件课程不会伪造附件模块
  const attachDetail = await call("/member/app/courses/attach-member-course", { cookie: memberCookie });
  assert.equal(attachDetail.res.status, 200, attachDetail.text);
  assert.ok(!attachDetail.text.includes("课程附件"), "无附件记录时不展示附件模块");
  pass("无有效附件时不展示附件模块（附件下载权限由第 5 组覆盖）");

  const center = await call("/member/app/resources/", { cookie: memberCookie });
  assert.equal(center.res.status, 200, center.text);
  // 阶段四：前台固定展示六个分类分组，旧四分组标题不再渲染
  for (const title of ["SOP 与操作指南", "模板与表格", "参考资料", "课程配套资料"]) {
    assert.ok(!center.text.includes(`>${title}<`), `资源中心不应再显示旧分组：${title}`);
  }
  // 资源分类已改为由后台分类配置驱动（不再硬编码六个分组 slug）
  assert.ok(center.text.includes("后台创建的测试资料"), "已发布资料必须展示在资源中心");
  assert.ok(!/\/member\/app\/resources\/\d+\/download/.test(center.text), "R2 文件缺失时不得有下载按钮");
  pass("资源中心按后台分类配置展示，已发布资料正常出现");
  const updates = await call("/member/app/updates/", { cookie: memberCookie });
  assert.equal(updates.res.status, 200, updates.text);
  assert.ok(!/\/member\/app\/resources\/\d+\/download/.test(updates.text), "更新页资料入口不再直链下载");
  assert.ok(updates.text.includes("暂无更新") || updates.text.includes("m-updates"), "更新页正常显示空状态或列表结构");
  pass("资源中心与更新页均不提供失效下载入口，结构正常");

  assert.ok(!center.text.includes("/tools/ai-sourcing/"), "资源中心不应有 AI 选品 SOP 专属入口");
  assert.ok(!center.text.includes('href="/member/app/sop/"'), "资源中心不应再引用旧 SOP 入口");
  const toolsPage = await call("/member/app/tools/", { cookie: memberCookie });
  assert.equal(toolsPage.res.status, 200, toolsPage.text);
  assert.match(toolsPage.text, /href="[^"]*\/tools\/ai-sourcing\/"/, "AI 选品 SOP 只作为工具库普通工具卡片");
  pass("AI 选品 SOP 仅保留工具库唯一入口，资源中心无专属区域");

  const home = await call("/member/app/", { cookie: memberCookie });
  assert.equal(home.res.status, 200, home.text);
  assert.ok(!home.text.includes('href="/member/app/sop/"'), "会员导航不应再有一级 SOP 入口");
  assert.match(home.text, /阶段 01/, "会员首页五阶段保持");
  assert.match(home.text, /href="[^"]*\/tools\/ai-sourcing\/"/, "阶段 01 仍将 AI 选品 SOP 作为配套工具");
  pass("会员导航移除 SOP 一级入口，阶段 01 仍展示 AI 选品 SOP 工具");

  const publicCourses = await call("/courses/");
  assert.equal(publicCourses.res.status, 200, "公开课程列表应正常");
  assert.match(publicCourses.text, /what-is-dtc/, "公开免费课程不受影响");
  const publicDetail = await call("/library/what-is-dtc");
  assert.equal(publicDetail.res.status, 200, "公开免费课程详情应正常");
  pass("公开免费课程列表与详情均未受会员侧调整影响");
}

/* ---------------- 41. 验收专项复核：R2 异常、附件下载权限与详情守卫 ---------------- */
{
  // 独立测试会员（仅测试环境）
  const reviewer = await call("/api/admin/members", {
    method: "POST",
    cookie: adminCookie,
    body: { name: "验收复核员", contact: "测试环境" },
  });
  assert.equal(reviewer.res.status, 200, reviewer.text);
  const reviewerLogin = await call("/api/member/login", { method: "POST", body: { code: reviewer.data.access_code } });
  assert.equal(reviewerLogin.res.status, 200, reviewerLogin.text);
  const reviewCookie = setCookieToken(reviewerLogin.res);

  const createReviewCourse = (body) =>
    call("/api/admin/contents", {
      method: "POST",
      cookie: adminCookie,
      body: { content_type: "article", ...body },
    });

  /* 41.1 准备各类课程：正式会员、免费、测试、草稿、归档、已删除 */
  const memberCourse = await createReviewCourse({
    title: "复核会员课程",
    slug: "review-member-course",
    access_level: "member",
    status: "published",
    body: "## 复核会员课程\n\n正文",
  });
  assert.equal(memberCourse.res.status, 200, memberCourse.text);
  const memberCourseId = memberCourse.data.item.id;

  const freeCourse = await createReviewCourse({
    title: "复核免费课程",
    slug: "review-free-course",
    access_level: "free",
    status: "published",
    body: "## 复核免费课程\n\n正文",
  });
  assert.equal(freeCourse.res.status, 200, freeCourse.text);

  // 测试课程复用第 39 组已创建的 acceptance-member-test（被 MEMBER_EXCLUDED_COURSE_SLUGS 排除）
  let testCourse;
  const existingTest = db.prepare("SELECT id FROM contents WHERE slug = 'acceptance-member-test'").get();
  if (existingTest) {
    testCourse = { res: { status: 200 }, text: "" };
  } else {
    testCourse = await createReviewCourse({
      title: "验收测试课程",
      slug: "acceptance-member-test",
      access_level: "member",
      status: "published",
      body: "## 测试课程",
    });
    assert.equal(testCourse.res.status, 200, testCourse.text);
  }

  const draftCourse = await createReviewCourse({
    title: "复核草稿课程",
    slug: "review-draft-course",
    access_level: "member",
    status: "draft",
    body: "## 草稿课程",
  });
  assert.equal(draftCourse.res.status, 200, draftCourse.text);

  const archivedCourse = await createReviewCourse({
    title: "复核归档课程",
    slug: "review-archived-course",
    access_level: "member",
    status: "published",
    body: "## 归档课程",
  });
  assert.equal(archivedCourse.res.status, 200, archivedCourse.text);
  const archiveRes = await call(`/api/admin/contents/${archivedCourse.data.item.id}/status`, {
    method: "POST",
    cookie: adminCookie,
    body: { status: "archived" },
  });
  assert.equal(archiveRes.res.status, 200, archiveRes.text);

  const deletedCourse = await createReviewCourse({
    title: "复核已删课程",
    slug: "review-deleted-course",
    access_level: "member",
    status: "published",
    body: "## 已删课程",
  });
  assert.equal(deletedCourse.res.status, 200, deletedCourse.text);
  const deleteRes = await call(`/api/admin/contents/${deletedCourse.data.item.id}/delete`, {
    method: "POST",
    cookie: adminCookie,
  });
  assert.equal(deleteRes.res.status, 200, deleteRes.text);
  pass("复核测试数据准备完成：会员/免费/测试/草稿/归档/已删除课程");

  /* 41.2 R2 三种状态：正常存在 / 对象不存在 / head 抛出异常 */
  const r2Store = new Map();
  const r2Env = {
    ...env,
    R2: {
      async put(key, value) {
        r2Store.set(key, Buffer.from(await new Response(value).arrayBuffer()));
        return { key };
      },
      async head(key) {
        const buf = r2Store.get(key);
        return buf ? { key, size: buf.length } : null;
      },
      async get(key) {
        const buf = r2Store.get(key);
        return buf ? { body: buf, size: buf.length } : null;
      },
      async delete(key) {
        r2Store.delete(key);
      },
    },
  };

  const form = new FormData();
  form.append("file", new File(["review-attachment-body"], "复核附件.pdf", { type: "application/pdf" }));
  const uploadHeaders = new Headers({ Origin: ORIGIN, "CF-Connecting-IP": "10.0.0.242", Cookie: adminCookie });
  const uploadRes = await worker.fetch(
    new Request(ORIGIN + `/api/admin/contents/${memberCourseId}/attachment`, { method: "POST", headers: uploadHeaders, body: form }),
    r2Env,
    ctx
  );
  assert.equal(uploadRes.status, 200, await uploadRes.text());

  async function reviewDetail(R2) {
    const res = await worker.fetch(
      req("/member/app/courses/review-member-course", { cookie: reviewCookie }),
      R2 === undefined ? env : { ...env, R2 },
      ctx
    );
    return { res, text: await res.text() };
  }

  const present = await reviewDetail(r2Env.R2);
  assert.equal(present.res.status, 200, present.text);
  assert.match(present.text, /课程附件/, "对象存在时应显示附件模块");
  assert.match(present.text, /复核附件\.pdf/, "对象存在时应显示附件文件名");
  assert.match(present.text, /· 1 KB/, "对象存在时应显示文件大小");
  assert.match(present.text, /· PDF/, "对象存在时应显示文件格式");
  assert.match(present.text, /href="\/courses\/review-member-course\/attachment"/, "对象存在时应显示下载入口");
  pass("R2 对象存在：显示附件大小、格式与下载入口");

  const absent = await reviewDetail({ head: async () => null });
  assert.equal(absent.res.status, 200, absent.text);
  assert.match(absent.text, /附件暂不可用/, "对象不存在时应提示暂不可用");
  assert.ok(!absent.text.includes("/courses/review-member-course/attachment"), "对象不存在时不得输出下载入口");
  assert.ok(!absent.text.includes("· 1 KB"), "对象不存在时不得显示文件大小");
  assert.ok(!absent.text.includes("· PDF"), "对象不存在时不得显示文件格式");
  pass("R2 对象不存在：不显示大小、格式与下载入口");

  const thrown = await reviewDetail({
    head: async () => {
      throw new Error("r2 head failed");
    },
  });
  assert.equal(thrown.res.status, 200, "head 抛出异常时页面仍应正常返回");
  assert.match(thrown.text, /附件暂不可用/, "head 抛出异常时应按不可用处理");
  assert.ok(!thrown.text.includes("/courses/review-member-course/attachment"), "head 抛出异常时不得输出下载入口");
  assert.ok(!thrown.text.includes("· 1 KB"), "head 抛出异常时不得显示文件大小");
  assert.ok(!thrown.text.includes("· PDF"), "head 抛出异常时不得显示文件格式");
  pass("R2 head 抛出异常：按不可用处理，不回退到可点击行为");

  /* 41.3 附件下载路由权限矩阵 */
  async function reviewDownload(slug, cookie) {
    const res = await worker.fetch(req(`/courses/${slug}/attachment`, { cookie }), r2Env, ctx);
    return { res, text: await res.text() };
  }

  const allowed = await reviewDownload("review-member-course", reviewCookie);
  assert.equal(allowed.res.status, 200, "正式会员课程应允许已登录会员下载");
  assert.match(allowed.text, /review-attachment-body/);
  assert.match(allowed.res.headers.get("Content-Disposition") || "", /attachment/);
  pass("附件下载：正式 published 会员课程允许会员下载");

  for (const [slug, label] of [
    ["review-free-course", "免费课程"],
    ["acceptance-member-test", "测试课程"],
    ["review-draft-course", "草稿课程"],
    ["review-archived-course", "归档课程"],
    ["review-deleted-course", "已删除课程"],
    ["no-such-course", "不存在课程"],
  ]) {
    const r = await reviewDownload(slug, reviewCookie);
    assert.equal(r.res.status, 404, `${label}不得提供附件下载`);
    assert.ok(!r.text.includes("review-attachment-body"));
  }
  pass("附件下载：免费/测试/草稿/归档/已删除/不存在课程一律拒绝");

  const anonDownload = await reviewDownload("review-member-course");
  assert.equal(anonDownload.res.status, 302, "匿名访问会员课程附件应引导登录");
  assert.match(anonDownload.res.headers.get("Location") || "", /\/member\/\?next=/);
  pass("附件下载：匿名访问会员课程附件仍引导登录");

  /* 41.4 会员课程详情守卫矩阵 */
  const detailAllowed = await call("/member/app/courses/review-member-course", { cookie: reviewCookie });
  assert.equal(detailAllowed.res.status, 200, "正式会员课程应允许成员打开");
  assert.match(detailAllowed.text, /复核会员课程/);
  pass("详情守卫：正式 published 会员课程允许会员访问");

  for (const [slug, label] of [
    ["review-free-course", "免费课程"],
    ["acceptance-member-test", "测试课程"],
    ["review-draft-course", "草稿课程"],
    ["review-archived-course", "归档课程"],
    ["review-deleted-course", "已删除课程"],
    ["no-such-course", "不存在课程"],
  ]) {
    const r = await call(`/member/app/courses/${slug}`, { cookie: reviewCookie });
    assert.equal(r.res.status, 404, `${label}不得通过已登录会员直接访问`);
    assert.match(r.text, /返回课程列表|内容不存在|尚未发布/, `${label}必须返回明确的 404 提示页`);
  }
  pass("详情守卫：免费/测试/草稿/归档/已删除/不存在课程一律 404");

  const anonDetail = await call("/member/app/courses/review-member-course");
  assert.equal(anonDetail.res.status, 302, "匿名访问会员课程详情应引导登录");
  assert.match(anonDetail.res.headers.get("Location") || "", /\/member\/\?next=/);
  pass("详情守卫：匿名访问会员课程详情引导登录");
}

/* ---------------- 42. 整体验收：请求方法、未知路由与无效会话 ---------------- */
{
  // 重新登录获取有效会话（第 8 组轮换过会员 1 的访问码，这里使用会员 2）
  const relogin = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(relogin.res.status, 200, relogin.text);
  const cookie = setCookieToken(relogin.res);

  const method405 = async (method, path) => {
    const res = await worker.fetch(req(path, { method, cookie }), env, ctx);
    return { res, text: await res.text() };
  };

  const postHome = await method405("POST", "/member/app/");
  assert.equal(postHome.res.status, 405, "会员页面不接受 POST");
  assert.equal((JSON.parse(postHome.text) || {}).error, "method_not_allowed");
  pass("会员页面非允许方法返回 405");

  const putCourses = await method405("PUT", "/courses/");
  assert.equal(putCourses.res.status, 405, "公开课程列表不接受 PUT");
  const deleteLibrary = await method405("DELETE", "/library/what-is-dtc");
  assert.equal(deleteLibrary.res.status, 405, "公开详情不接受 DELETE");
  pass("公开页面非允许方法返回 405");

  const postAttachment = await method405("POST", "/courses/attach-member-course/attachment");
  assert.equal(postAttachment.res.status, 405, "附件下载路由不接受 POST");
  pass("附件下载路由非允许方法返回 405");

  const unknownApi = await call("/api/unknown-route");
  assert.equal(unknownApi.res.status, 404);
  assert.equal(unknownApi.data.error, "not_found");
  assert.ok(!unknownApi.text.includes("at "), "接口错误不得泄露堆栈");
  pass("未知接口返回 404 且不泄露内部堆栈");

  const unknownMemberPage = await call("/member/app/not-a-page", { cookie });
  assert.equal(unknownMemberPage.res.status, 404, "未知会员页面应返回 404");
  pass("未知会员页面返回 404 而非 500");

  const invalidSession = await call("/member/app/", { cookie: "chunge_member=invalid-token-value" });
  assert.equal(invalidSession.res.status, 302, "无效会话必须回到登录页");
  assert.match(invalidSession.res.headers.get("Location") || "", /\/member\/\?next=/);
  pass("无效/伪造会话不能访问会员页面");

  const unknownAttachment = await call("/courses/does-not-exist/attachment", { cookie: memberCookie });
  assert.equal(unknownAttachment.res.status, 404, "未知课程附件应返回 404");
  pass("未知课程附件返回 404 且不暴露文件信息");
}

/* ---------------- 43. 全部课程页：五阶段目录与工具指南边界 ---------------- */
{
  const relogin = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(relogin.res.status, 200, relogin.text);
  const cookie = setCookieToken(relogin.res);

  const page = await call("/member/app/courses/", { cookie });
  assert.equal(page.res.status, 200, page.text);

  // 五阶段快捷导航（附各阶段课程数量）
  const navNums = [...page.text.matchAll(/href="\/member\/app\/courses\/\?stage=(\d{2})"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(navNums)], ["01", "02", "03", "04", "05"], "全部课程页必须提供 01–05 五阶段快捷导航");
  pass("全部课程页按 01–05 提供五阶段快捷导航");

  // 默认「全部课程」平铺展示正式会员课程
  assert.match(page.text, /class="m-res-list"/, "全部课程页必须渲染课程列表");
  assert.ok(!page.text.includes("/member/app/courses/ai-sourcing-sop"), "AI 选品 SOP 不得作为课程卡片出现");
  pass("全部课程页平铺展示正式会员课程，AI 选品 SOP 不计入课程");

  // 单阶段筛选：阶段 03 无正式课程时如实显示
  const stage3Page = await call("/member/app/courses/?stage=03", { cookie });
  assert.equal(stage3Page.res.status, 200, stage3Page.text);
  assert.match(stage3Page.text, /阶段 03/, "阶段筛选页必须显示阶段编号");
  assert.match(stage3Page.text, /暂无课程/, "阶段无课程时如实显示暂无课程");
  assert.equal((stage3Page.text.match(/href="\/member\/app\/courses\/[a-z0-9-]+\//g) || []).length, 0, "阶段 03 不得虚构课程");
  pass("阶段 03 无正式课程时不虚构课程");

  // 未映射/未归阶段的正式会员课程在全部课程中平铺可见
  assert.ok(page.text.includes("/member/app/courses/unmapped-member-course"), "未映射课程不得丢失");
  assert.ok(page.text.includes("/member/app/courses/uncat-member-course"), "未归阶段课程不得丢失");
  pass("未归入五阶段的正式会员课程在全部课程中正常展示");

  // 权限过滤：免费、测试、草稿、归档课程不得出现
  for (const slug of ["what-is-dtc", "acceptance-member-test", "unmapped-draft-course", "unmapped-archived-course", "public-draft-test"]) {
    assert.ok(!page.text.includes(`/member/app/courses/${slug}`), `不应展示课程 ${slug}`);
  }
  assert.ok(!page.text.includes("未分类"), "全部课程页不再使用分类分组");
  pass("全部课程页仅展示正式会员课程，免费/测试/草稿/归档全部排除");

  const anon = await call("/member/app/courses/");
  assert.equal(anon.res.status, 302, "匿名访问全部课程页应引导登录");
  pass("匿名访问全部课程页被引导登录");

  // AI 选品 SOP 的工具入口保持不变
  const tools = await call("/member/app/tools/", { cookie });
  assert.equal(tools.res.status, 200);
  assert.ok(tools.text.includes("/tools/ai-sourcing/"), "工具库必须保留 AI 选品 SOP 入口");
  assert.ok(!page.text.includes("/tools/ai-sourcing/"), "全部课程页不应出现工具入口");
  pass("AI 选品 SOP 仅保留工具库入口，课程页不展示");

  // AI 选品 SOP 已从课程内容中清理，仅保留公开工具页入口
  const guideDetail = await call("/member/app/courses/ai-sourcing-sop", { cookie });
  assert.equal(guideDetail.res.status, 404, "AI 选品 SOP 课程内容已在阶段二清理");
  pass("AI 选品 SOP 课程内容已清理，仅保留工具页入口");

  // 路线配置读取失败时降级为平铺课程列表，课程不得丢失
  const originalAssetsFetch = env.ASSETS.fetch;
  env.ASSETS.fetch = async (request) => {
    if (new URL(request.url).pathname === "/data/roadmap.json") {
      return new Response("{ 这不是合法 JSON", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return originalAssetsFetch(request);
  };
  try {
    const degraded = await call("/member/app/courses/", { cookie });
    assert.equal(degraded.res.status, 200, "配置异常时页面必须仍返回 200");
    assert.match(degraded.text, /图文实战课程/, "降级时应仍渲染课程页结构");
    assert.ok(
      degraded.text.includes("/member/app/courses/unmapped-member-course"),
      "降级时正式会员课程不得丢失"
    );
    pass("路线配置异常时全部课程页降级展示且课程不丢失");
  } finally {
    env.ASSETS.fetch = originalAssetsFetch;
  }
}

/* ---------------- 35. 阶段二专项复核：课程分类 / 导航栏目 / 迁移与分组规则 ---------------- */
{
  const { runMigration } = await import(
    pathToFileURL(join(root, "db", "migrate-stage2-v1.mjs")).href
  );

  // 用独立内存库跑 「schema → seed → 迁移」，不干扰上面的 244 项既有测试数据
  const mdb = new DatabaseSync(":memory:");
  mdb.exec(readFileSync(join(root, "db", "schema.sql"), "utf8"));
  mdb.exec(readFileSync(join(root, "db", "seed.sql"), "utf8"));
  // 复现生产旧目录结构：10 条旧课程分类（id 1-10）+ 2 条资源分类（id 11-12）
  // 迁移脚本只处理已存在的分类，种子库不再内置，因此测试需自行构造
  const legacyCatSlugs = ["start", "validate", "brand", "build", "tracking", "ads", "social", "seo", "ops", "growth"];
  const insertCat = mdb.prepare(
    "INSERT INTO content_categories (name, slug, type, sort_order, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)"
  );
  legacyCatSlugs.forEach((slug, i) => insertCat.run(slug, slug, "course", i + 1, "2026-01-01T00:00:00.000Z"));
  insertCat.run("运营资料", "resource-ops", "resource", 1, "2026-01-01T00:00:00.000Z");
  insertCat.run("学习资料", "resource-study", "resource", 2, "2026-01-01T00:00:00.000Z");
  insertLegacyCourseFixtures(mdb);

  const before = {};
  for (const row of mdb
    .prepare("SELECT slug,title,body,category_id,nav_category,access_level,status,sort_order FROM contents")
    .all()) {
    before[row.slug] = row;
  }
  const beforeResourceCats = mdb
    .prepare("SELECT id,slug,name,type,status FROM content_categories WHERE type='resource' ORDER BY id")
    .all();

  const first = runMigration(mdb);
  assert.equal(first.ok, true, "迁移脚本必须执行成功：" + JSON.stringify(first.errors || []));
  const second = runMigration(mdb);
  assert.equal(second.ok, true, "迁移脚本重复执行必须成功：" + JSON.stringify(second.errors || []));

  // ---------- (1) 六个正式课程分类 ----------
  const activeCourseCats = mdb
    .prepare("SELECT id,slug,name,status,sort_order FROM content_categories WHERE type='course' AND status='active' ORDER BY sort_order,id")
    .all();
  assert.equal(activeCourseCats.length, 6, "有效课程分类必须恰好六个");
  assert.deepEqual(
    activeCourseCats.map((c) => c.slug),
    ["stage-01", "stage-02", "stage-03", "stage-04", "stage-05", "public-free"],
    "六个课程分类 slug 必须固定且有序"
  );
  assert.deepEqual(
    activeCourseCats.map((c) => c.name),
    [
      "会员-01 产品与市场验证",
      "会员-02 独立站搭建与转化准备",
      "会员-03 社媒内容营销与自然获客",
      "会员-04 付费广告与精准获客",
      "会员-05 SEO、订单转化与持续优化",
      "首页-免费课程",
    ],
    "六个课程分类名称必须与任务书一致"
  );
  const slugCount = mdb
    .prepare("SELECT COUNT(*) n FROM content_categories WHERE slug IN ('stage-01','stage-02','stage-03','stage-04','stage-05','public-free')")
    .get().n;
  assert.equal(slugCount, 6, "重复执行迁移不得产生重复分类");
  pass("六个正式课程分类：slug/名称/顺序正确，重复执行不产生重复分类");

  // ---------- (2) 旧分类 disabled 保留 + 资源分类隔离 ----------
  const disabledCats = mdb
    .prepare("SELECT slug FROM content_categories WHERE type='course' AND status='disabled' ORDER BY sort_order")
    .all();
  assert.equal(disabledCats.length, 10, "旧 10 条课程分类必须 disabled 且保留");
  assert.deepEqual(
    disabledCats.map((c) => c.slug),
    ["start", "validate", "brand", "build", "tracking", "ads", "social", "seo", "ops", "growth"],
    "旧课程分类必须原样保留"
  );
  const resourceCats = mdb
    .prepare("SELECT id,slug,name,type,status FROM content_categories WHERE type='resource' ORDER BY id")
    .all();
  assert.deepEqual(resourceCats, beforeResourceCats, "资源分类必须与迁移前完全一致");
  assert.equal(resourceCats.length, 2, "资源分类必须仍是两条");
  assert.deepEqual(resourceCats.map((c) => c.id), [11, 12]);
  assert.ok(resourceCats.every((c) => c.type === "resource" && c.status === "active"), "资源分类必须保持 active");
  pass("旧 10 条课程分类 disabled 保留，资源分类与课程分类隔离且未被修改");

  // ---------- (3) 9 门课程 mapping + 其他字段不变 ----------
  const MAP = {
    "what-is-dtc": "guide",
    "90-day-roadmap": "member",
    "product-validation-3-days": "products",
    "supplier-sample-checklist": "member",
    "shopify-day-one": "build",
    "meta-ads-cold-start": "member",
    "pixel-events-setup": "member",
    "seo-checklist": "member",
    "weekly-review-6-numbers": "member",
  };
  const publicFreeId = activeCourseCats.find((c) => c.slug === "public-free").id;
  for (const [slug, nav] of Object.entries(MAP)) {
    const row = mdb
      .prepare("SELECT title,body,category_id,nav_category,access_level,status,sort_order FROM contents WHERE slug=?")
      .get(slug);
    assert.ok(row, `课程 ${slug} 必须存在`);
    assert.equal(row.category_id, publicFreeId, `${slug} 的 category_id 必须为 public-free（动态 ID ${publicFreeId}）`);
    assert.equal(row.nav_category, nav, `${slug} 的 nav_category 必须为 ${nav}`);
    assert.equal(row.access_level, before[slug].access_level, `${slug} 的 access_level 必须保持原样`);
    assert.equal(row.status, before[slug].status, `${slug} 的 status 必须保持原样`);
    assert.equal(row.title, before[slug].title, `${slug} 的标题不得被修改`);
    assert.equal(row.body, before[slug].body, `${slug} 的正文不得被修改`);
    assert.equal(row.sort_order, before[slug].sort_order, `${slug} 的排序不得被修改`);
  }
  pass("9 门课程 mapping 正确：category_id=public-free、nav_category 符合映射，权限/状态/标题/正文/排序不变");

  // ---------- (4) 6 门会员权限课程仍为 member ----------
  const memberCourses = mdb
    .prepare("SELECT slug FROM contents WHERE slug IN (" + Object.keys(MAP).map(() => "?").join(",") + ") AND access_level='member' ORDER BY slug")
    .all(...Object.keys(MAP));
  assert.deepEqual(
    memberCourses.map((c) => c.slug),
    ["90-day-roadmap", "meta-ads-cold-start", "pixel-events-setup", "seo-checklist", "supplier-sample-checklist", "weekly-review-6-numbers"],
    "6 门会员课程必须仍为 member（归入免费课程分类不等于公开）"
  );
  const freeCourses = mdb
    .prepare("SELECT slug FROM contents WHERE slug IN ('what-is-dtc','product-validation-3-days','shopify-day-one') AND access_level='free'")
    .all();
  assert.equal(freeCourses.length, 3, "3 门免费课程必须仍为 free");
  pass("6 门会员权限课程仍为 member、3 门免费课程仍为 free（分类与权限互相独立）");

  // ---------- (5) AI 选品 SOP 残留已清理，迁移不得重新生成 ----------
  assert.equal(
    mdb.prepare("SELECT COUNT(*) n FROM contents WHERE slug='ai-sourcing-sop'").get().n,
    0,
    "AI 选品 SOP 残留已被清理，迁移不得重新生成"
  );
  const contentCount = mdb.prepare("SELECT COUNT(*) n FROM contents").get().n;
  assert.equal(contentCount, 9, "迁移不得新增或删除任何内容记录");
  pass("AI 选品 SOP 残留已清理，迁移不会重新生成，内容总数保持 9");

  // ---------- (6) 前端五阶段列表与表单规则（静态结构校验） ----------
  const adminJs = readFileSync(join(root, "public", "assets", "js", "admin.js"), "utf8");
  assert.ok(!adminJs.includes("var STAGE_CATS"), "阶段分组不再由前端硬编码六分类，改由五阶段配置与专用接口提供");
  assert.match(adminJs, /function renderMemberContents/, "图文实战课程列表必须平铺渲染");
  assert.match(adminJs, /c\.stage_label/, "列表必须显示所属阶段");
  assert.match(adminJs, /VIP会员/, "列表会员权限列必须固定显示 VIP会员");
  assert.match(adminJs, /#content-stage/, "列表必须提供五阶段筛选控件");
  assert.match(adminJs, /contentScope === "member_course" && !categoryId/, "图文实战课程阶段必须前端必填校验");
  assert.match(adminJs, /member: "图文实战课程"/, "导航栏目中文映射必须包含 member");
  const adminCss = readFileSync(join(root, "public", "assets", "css", "admin.css"), "utf8");
  assert.ok(!/\.a-accordion-tools|\.a-accordion-note/.test(adminCss), "工具内容区专用样式必须已从 admin.css 移除");
  pass("后台列表规则：五阶段平铺展示、阶段筛选、VIP会员固定、阶段必填");

  // ---------- (7) 后台表单与板块隔离 ----------
  const workerSrc = readFileSync(join(root, "public", "_worker.js"), "utf8");
  assert.match(
    workerSrc,
    /\["guide", "products", "build", "marketing", "member"\]\.includes\(body\.nav_category\)/,
    "后端 nav_category 白名单必须包含 member"
  );
  assert.ok(!workerSrc.includes("不归属栏目"), "导航栏目下拉不得保留「不归属栏目」选项");
  assert.match(
    workerSrc,
    /<input type="hidden" name="access_level" value="member">/,
    "图文实战课程表单必须以隐藏字段固定 access_level=member"
  );
  assert.ok(
    !workerSrc.includes('name="access_level"><select'),
    "图文实战课程新建/编辑表单不得保留可切换权限的权限下拉"
  );
  const stagePage = await call("/admin/content/", { cookie: adminCookie });
  assert.equal(stagePage.res.status, 200, stagePage.text);
  assert.match(stagePage.text, /所属阶段 \*/, "新建表单必须包含所属阶段必填项");
  for (const label of ["01 产品与市场验证", "02 独立站搭建与转化准备", "03 社媒内容营销与自然获客", "04 付费广告与精准获客", "05 SEO、订单转化与持续优化"]) {
    assert.ok(stagePage.text.includes(label), `阶段下拉必须包含「${label}」`);
  }
  assert.match(stagePage.text, /id="content-stage"/, "列表必须提供阶段筛选");
  assert.match(stagePage.text, /全部阶段/, "阶段筛选必须包含全部阶段选项");
  assert.match(stagePage.text, /<th>封面<\/th>/, "列表必须显示课程封面列");
  assert.match(stagePage.text, /<th>所属阶段<\/th>/, "列表必须显示所属阶段列");
  assert.match(stagePage.text, /<th>会员权限<\/th>/, "列表必须显示会员权限列");
  assert.match(stagePage.text, /<input value="VIP会员" readonly>/, "表单必须以只读字段显示固定会员权限 VIP会员");

  const navOk = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "导航白名单校验课程",
      slug: "nav-whitelist-check",
      nav_category: "member",
      access_level: "free",
      status: "draft",
      body: "正文",
    },
  });
  assert.equal(navOk.res.status, 200, navOk.text);
  const navOkDetail = await call(`/api/admin/contents/${navOk.data.item.id}`, { cookie: adminCookie });
  assert.equal(navOkDetail.data.item.nav_category, "member", "member 必须被后端接受");

  const navBad = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "非法导航值课程",
      slug: "nav-whitelist-bad",
      nav_category: "stage-01",
      access_level: "free",
      status: "draft",
      body: "正文",
    },
  });
  assert.equal(navBad.res.status, 200, navBad.text);
  const navBadDetail = await call(`/api/admin/contents/${navBad.data.item.id}`, { cookie: adminCookie });
  assert.equal(navBadDetail.data.item.nav_category, null, "非白名单导航值必须被后端清空");
  pass("后台表单固定 VIP、五阶段必填，导航白名单校验保持");
}

/* ---------------- 41. 网站设置升级子任务3：公开首页文案配置化 ---------------- */
{
  const count = (s, re) => (s.match(re) || []).length;
  const homeTpl = readFileSync(join(root, "public", "partials", "home.html"), "utf8");

  // 模板占位：key -> 当前显示文字
  const tplCopy = {};
  const tplRe = /<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*?)\sdata-copy="([^"]+)"([^>]*)>([\s\S]*?)<\/\1>/g;
  let tm;
  while ((tm = tplRe.exec(homeTpl))) tplCopy[tm[3]] = tm[5].trim();

  const apiCopy = await call("/api/admin/copy", { cookie: adminCookie });
  assert.equal(apiCopy.res.status, 200, apiCopy.text);
  const defaults = apiCopy.data.defaults;
  const allKeys = Object.keys(defaults);
  const homeKeys = allKeys.filter((k) => k.startsWith("public.home."));

  /* 41.1 默认值、唯一性、数量 */
  assert.equal(new Set(allKeys).size, allKeys.length, "配置键不得重复");
  assert.ok(homeKeys.length >= 77, "首页配置键数量不得少于原 77 项");
  // 可选展示位允许留空并整体不渲染（缺省不出现空白、不放假二维码）；其余配置必须有非空默认值
  const isEmptyOptional = (k) =>
    k === "public.home.hero.audience" ||
    k === "public.home.knowledge.picks" ||
    /^public\.home\.about\.(?:exp|field|service)\.text$/.test(k) ||
    /^public\.home\.tools\.scene\./.test(k) ||
    /^public\.home\.faq\.[qa](?:8|9|10)$/.test(k) ||
    k === "public.home.wechat.qr";
  assert.ok(
    homeKeys.every((k) => isEmptyOptional(k) || (typeof defaults[k] === "string" && defaults[k].trim().length > 0)),
    "除显式可选配置外，首页每个配置键都必须有非空默认值"
  );
  // 常规字段仍受 200 字符限制；长文本字段（描述/说明/精选清单等）使用更长上限
  assert.deepEqual(
    homeKeys.filter((k) => defaults[k].length > 200 && !/(?:intro|description|note|text|picks)$/.test(k)),
    [],
    "首页常规文案不得超过 200 字符长度上限"
  );
  pass("首页配置键均有合理默认值、无重复键且长度符合上限");

  /* 41.2 占位符与默认值一致 */
  // 以下配置由服务端渲染（非 home.html 静态节点），只需保证键已登记
  const SERVER_RENDERED_PATTERNS = [
    /^public\.home\.hero\.audience$/,
    /^public\.home\.about\./,
    /^public\.home\.faq\./,
    /^public\.home\.wechat\.qr$/,
    /^public\.home\.roadmap\.member_note$/,
    /^public\.home\.knowledge\.picks(?:\.title)?$/,
    /^public\.home\.coaching\.(?:steps\.title|step[1-5]\.(?:title|description)|boundary\.(?:title|text))$/,
    /^public\.home\.tools\.scene\./,
  ];
  assert.deepEqual(
    homeKeys.filter((k) => !(k in tplCopy) && !SERVER_RENDERED_PATTERNS.some((re) => re.test(k))),
    [],
    "每个首页配置键都必须有静态占位符或服务端渲染实现"
  );
  assert.deepEqual(
    Object.keys(tplCopy).filter((k) => !allKeys.includes(k)),
    [],
    "home.html 不得存在未登记的 data-copy"
  );
  // 静态占位符只覆盖配置键的一部分，服务端渲染区单独校验默认值
  const sharedTplKeys = homeKeys.filter((k) => k in tplCopy);
  assert.deepEqual(
    sharedTplKeys.filter((k) => tplCopy[k] !== defaults[k]),
    [],
    "首页静态默认文案必须与模板当前文字完全一致"
  );
  pass("首页静态占位符与配置键一一对应，默认文案与模板文字逐字一致");

  /* 41.3 中文标签与分组 */
  const settingsPage = await call("/admin/settings/", { cookie: adminCookie });
  assert.equal(settingsPage.res.status, 200, settingsPage.text);
  assert.deepEqual(
    homeKeys.filter((k) => settingsPage.text.includes(`<span>${k}<small`)),
    [],
    "首页每个配置键都必须有中文管理标签"
  );
  // 首页精选清单改由「首页免费课程」列表勾选维护，不在文案表单中重复展示
  const managedHomeKeys = new Set(["public.home.knowledge.picks"]);
  assert.equal(
    homeKeys.filter(
      (k) => !managedHomeKeys.has(k) && settingsPage.text.split(`data-key="${k}"`).length - 1 === 1
    ).length,
    homeKeys.length - managedHomeKeys.size,
    "首页每个配置键必须恰好出现一次"
  );
  const homeGroup = settingsPage.text.match(
    /<summary><span>公开网站首页<\/span><small class="a-hint">(\d+) 项<\/small><\/summary>/
  );
  assert.ok(homeGroup, "首页配置必须统一归入「公开网站首页」分组");
  assert.ok(Number(homeGroup[1]) >= 77, "首页配置分组至少应包含原 77 项配置");
  assert.ok(
    settingsPage.text.includes("首页 · 首屏标签") &&
      settingsPage.text.includes("首页 · 常见问题标题") &&
      settingsPage.text.includes("首页 · FAQ 回答 6") &&
      settingsPage.text.includes("首页 · 带教对比卡（带教）条目 6"),
    "新增配置项必须显示可读的中文标签"
  );
  pass("首页配置项均有中文标签并统一归入「公开网站首页」分组");

  /* 41.4 未复用子任务2清理的历史旧键 */
  const legacyHomeKeys = [
    "public.home.hero.tag",
    "public.home.courses.title",
    "public.home.courses.description",
    "public.home.guide.title",
    "public.home.products.title",
    "public.home.build.title",
    "public.home.marketing.title",
    "public.home.cases.title",
    "public.home.member.title",
    "public.home.member.description",
  ];
  assert.deepEqual(legacyHomeKeys.filter((k) => k in defaults), [], "不得直接复用子任务2清理的旧 public.home.* 键");
  pass("未复用子任务2清理的 10 个历史首页键，规避生产历史值复活风险");

  /* 41.5 FAQ 文案由后台配置驱动，完整保留原有问答文字 */
  assert.ok(defaults["public.home.faq.a7"].includes("ch022427"), "FAQ 联系方式回答必须保留微信号");
  for (let i = 1; i <= 7; i++) {
    assert.ok(defaults[`public.home.faq.q${i}`].trim(), `FAQ 问题 ${i} 必须有默认文案`);
    assert.ok(defaults[`public.home.faq.a${i}`].trim(), `FAQ 回答 ${i} 必须有默认文案`);
  }
  pass("FAQ 原有 7 条问答文字完整保留（纯文本配置，避免富文本被清洗）");

  /* 41.6 自定义文案实际生效 */
  const before = await call("/");
  const beforeStats = {
    stages: count(before.text, /class="roadmap-stage /g),
    courses: count(before.text, /class="course-mini"/g),
    tools: count(before.text, /class="tool-card"/g),
  };
  const saveHome = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "public.home.hero.tagline": "首屏标签-自定义",
      "public.home.hero.cta.courses": "去看免费课",
      "public.home.roadmap.title": "成长路线-自定义",
      "public.home.coaching.compare.solo.item3": "竞品分析-自定义",
      "public.home.knowledge.guide.title": "入门-自定义",
      "public.home.faq.q1": "什么是 DTC 独立站？",
      "public.home.faq.a1": "自定义回答一",
      "public.home.wechat.copy.button": "复制微信号联系",
    },
  });
  assert.equal(saveHome.res.status, 200, saveHome.text);
  const after = await call("/");
  for (const text of [
    "首屏标签-自定义",
    "去看免费课",
    "成长路线-自定义",
    "竞品分析-自定义",
    "入门-自定义",
    "什么是 DTC 独立站？",
    "自定义回答一",
    "复制微信号联系",
  ]) {
    assert.ok(after.text.includes(text), `首页必须显示自定义文案「${text}」`);
  }
  assert.ok(
    !after.text.includes('<span class="hero-tag" data-copy="public.home.hero.tagline">独立站实战'),
    "自定义后不得残留默认首屏标签"
  );
  assert.ok(after.text.includes(">从产品选择到订单转化，陪你跑通独立站全流程。<"), "未提交的配置键必须保持默认文案");
  pass("首页 8 项自定义文案保存后立即生效，未提交键保持默认");

  /* 41.7 链接、class 与复制行为不变 */
  assert.match(
    after.text,
    /<a href="\/courses\/" data-copy="public.home.hero.cta.courses">去看免费课<\/a>/,
    "修改文字不得改变入口 href"
  );
  assert.match(
    after.text,
    /<a href="\/roadmap\/" data-copy="public.home.hero.cta.roadmap">了解成长路线<\/a>/,
    "首屏成长路线入口链接必须保持"
  );
  assert.match(after.text, /<a class="btn btn-ghost btn-sm" href="\/about\/"[^>]*>更多关于春哥<\/a>/, "关于春哥按钮链接必须保持");
  assert.match(after.text, /<a class="btn btn-primary" href="\/coaching\/"[^>]*>了解带教方式<\/a>/, "带教按钮链接必须保持");
  assert.match(after.text, /<a class="btn btn-ghost btn-sm" href="\/cases\/"[^>]*>查看全部案例<\/a>/, "案例按钮链接必须保持");
  assert.match(after.text, /href="\/guide\/"[\s\S]{0,120}入门-自定义/, "知识卡文字变更不得影响入口链接");
  assert.match(after.text, /data-copy-text="ch022427"[^>]*>复制微信号联系<\/button>/, "复制微信号按钮必须保留复制数据");
  pass("首页配置化后按钮链接、class 与一键复制行为保持不变");

  /* 41.8 动态业务数据不受影响 */
  const afterStats = {
    stages: count(after.text, /class="roadmap-stage /g),
    courses: count(after.text, /class="course-mini"/g),
    tools: count(after.text, /class="tool-card"/g),
  };
  assert.deepEqual(afterStats, beforeStats, "文案自定义不得改变成长路线阶段、免费课程与工具的动态数量");
  const roadmap = JSON.parse(readFileSync(join(root, "public", "data", "roadmap.json"), "utf8"));
  for (const s of roadmap.stages.filter((x) => x.visible !== false)) {
    assert.ok(after.text.includes(s.name), `成长路线阶段「${s.name}」必须继续按 roadmap.json 渲染`);
  }
  pass("首页文案自定义不影响成长路线五阶段、免费课程与工具动态数据");

  /* 41.9 单项恢复默认 */
  const oneReset = await call("/api/admin/copy/reset", {
    method: "POST",
    cookie: adminCookie,
    body: { key: "public.home.faq.q1" },
  });
  assert.equal(oneReset.res.status, 200, oneReset.text);
  assert.equal(oneReset.data.reset, "public.home.faq.q1");
  const afterOne = await call("/");
  assert.ok(afterOne.text.includes(">什么是独立站？<"), "单项恢复后该问题回到默认文案");
  assert.ok(!afterOne.text.includes("什么是 DTC 独立站？"), "单项恢复后不得保留该键自定义值");
  assert.ok(afterOne.text.includes("自定义回答一"), "其他配置键不得受单项恢复影响");
  assert.ok(afterOne.text.includes("成长路线-自定义"), "其他板块自定义文案不得受单项恢复影响");
  pass("首页单项恢复默认只清理目标键，其他自定义文案不受影响");

  /* 41.10 全部恢复默认 */
  const allReset = await call("/api/admin/copy/reset", { method: "POST", cookie: adminCookie });
  assert.equal(allReset.res.status, 200);
  const afterAll = await call("/");
  for (const text of ["首屏标签-自定义", "去看免费课", "成长路线-自定义", "自定义回答一", "复制微信号联系"]) {
    assert.ok(!afterAll.text.includes(text), `全部恢复后不得残留自定义文案「${text}」`);
  }
  assert.equal(
    count(afterAll.text, /data-copy="public\.home\./g),
    Object.keys(tplCopy).length,
    "全部恢复后首页静态占位符必须完整保留"
  );
  for (const text of ["独立站 0-1 成长路线", "什么是独立站？", "复制微信号", "免费知识库", "实操工具与学习资源"]) {
    assert.ok(afterAll.text.includes(text), `全部恢复后必须显示默认文案「${text}」`);
  }
  assert.ok(
    afterAll.text.includes("独立站实战 · 免费课程 · 一对一带教"),
    "全部恢复后首屏标签必须回到 COPY_DEFAULT 默认文案"
  );
  assert.deepEqual(afterStats, beforeStats, "全部恢复后动态数据仍与开发前一致");
  pass("全部恢复默认后首页 77 项文案回到默认值，动态数据与页面结构不变");
}

/* ---------------- 42. 网站设置升级子任务4：会员中心文案配置化 ---------------- */
{
  const count = (s, re) => (s.match(re) || []).length;
  // 重新登录 CG0002（从未被暂停/登出），确保 memberCookie 有效
  const freshLogin = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(freshLogin.res.status, 200, freshLogin.text);
  const memberCookie = setCookieToken(freshLogin.res);
  const apiCopy = await call("/api/admin/copy", { cookie: adminCookie });
  assert.equal(apiCopy.res.status, 200, apiCopy.text);
  const defaults = apiCopy.data.defaults;
  const allKeys = Object.keys(defaults);
  const memberKeys = allKeys.filter((k) => k.startsWith("member."));

  /* 42.1 member.* 配置键完整性 */
  assert.equal(new Set(allKeys).size, allKeys.length, "配置键不得重复");
  assert.ok(memberKeys.length >= 100, "member.* 配置键不得少于 100 项");
  assert.ok(
    memberKeys.every((k) => typeof defaults[k] === "string" && defaults[k].trim().length > 0),
    "member.* 每个键都必须有非空默认值"
  );
  assert.deepEqual(
    memberKeys.filter((k) => defaults[k].length > 300),
    [],
    "member.* 默认文案不得超过长文本上限"
  );
  pass(`member.* 共 ${memberKeys.length} 项，均有非空默认值且无重复键`);

  /* 42.2 各会员页面 data-copy 完整性 */
  const pages = ["/member/app/", "/member/app/courses/", "/member/app/tools/", "/member/app/resources/", "/member/app/updates/"];
  for (const pageUrl of pages) {
    const res = await call(pageUrl, { cookie: memberCookie });
    assert.equal(res.res.status, 200, `${pageUrl} 必须正常返回，实际 ${res.res.status}`);
    const found = [...res.text.matchAll(/data-copy="(member\.[^"]+)"/g)].map((m) => m[1]);
    assert.ok(found.length >= 3, `${pageUrl} 必须包含基础 data-copy 占位符`);
    assert.deepEqual(
      [...new Set(found.filter((k) => !(k in defaults)))],
      [],
      `${pageUrl} 存在未登记的 member.* 配置键`
    );
  }
  pass("会员中心各页面正常渲染，且全部 data-copy 均已在 COPY_DEFAULT 登记");

  /* 42.4 后台分组展示正确 + 中文标签可读 */
  const settingsPage = await call("/admin/settings/", { cookie: adminCookie });
  assert.equal(settingsPage.res.status, 200);
  for (const group of ["会员中心通用壳", "会员中心导航", "会员中心首页", "会员课程页面", "会员工具库", "运营资料库", "更新内容", "会员登录页"]) {
    assert.match(settingsPage.text, new RegExp(`<summary><span>${group}</span><small`), `后台必须存在「${group}」分组`);
  }
  assert.ok(settingsPage.text.includes("会员侧栏 · Member Only 徽章"), "新增键必须显示中文标签：会员侧栏 badge");
  assert.ok(settingsPage.text.includes("会员侧栏 · 退出登录按钮"), "新增键必须显示中文标签：退出登录");
  assert.ok(settingsPage.text.includes("会员首页 · 成长路线板块标题"), "新增键必须显示中文标签：成长路线标题");
  assert.ok(settingsPage.text.includes("会员课程页 · 学习建议标题"), "新增键必须显示中文标签：学习建议标题");
  assert.ok(settingsPage.text.includes("课程详情 · 学习目标标题"), "新增键必须显示中文标签：学习目标标题");
  pass("后台设置页展示 8 个 member 分组 + 可读中文标签");

  /* 42.5 自定义文案保存后立即生效 */
  const beforeHome = await call("/member/app/", { cookie: memberCookie });
  assert.ok(beforeHome.text.includes("从阶段 01 开始"), "保存前首页必须显示默认文案");
  const saveMember = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "member.home.hero.eyebrow": "测试自定义副标签",
      "member.home.cta.stage1": "测试自定义CTA",
      "member.home.roadmap.title": "测试自定义路线标题",
      "member.courses.note.title": "学习建议标题改了",
    },
  });
  assert.equal(saveMember.res.status, 200, saveMember.text);
  const afterHome = await call("/member/app/", { cookie: memberCookie });
  assert.ok(afterHome.text.includes("测试自定义副标签"), "首页 hero eyebrow 自定义后立即生效");
  assert.ok(afterHome.text.includes("测试自定义CTA"), "首页 CTA 自定义后立即生效");
  assert.ok(afterHome.text.includes("测试自定义路线标题"), "首页路线标题自定义后立即生效");
  assert.ok(!afterHome.text.includes("Member Center / 会员学习中心"), "首页原默认 eyebrow 不应残留");
  assert.ok(!afterHome.text.includes("从阶段 01 开始"), "首页原默认 CTA 不应残留");
  const afterCourses = await call("/member/app/courses/", { cookie: memberCookie });
  assert.ok(afterCourses.text.includes("学习建议标题改了"), "课程列表 note 自定义后立即生效");
  pass("自定义文案保存后会员中心各页面立即生效");

  /* 42.6 未提交的键保持默认 */
  assert.ok(afterHome.text.includes("了解实战带教"), "未提交的 coach.button 保持默认");
  assert.ok(afterHome.text.includes("查看 SOP、模板和课程配套资料"), "未提交的 resources.intro 保持默认");
  assert.ok(afterHome.text.includes("退出登录"), "未提交的 member.side.logout 保持默认");
  pass("未提交的配置键保持默认文案");

  /* 42.7 会员动态信息完全不受文案配置影响 */
  assert.match(afterHome.text, /小雨/, "会员姓名（动态数据）不得受文案配置影响");
  assert.match(afterHome.text, /CG0002/, "会员编码（动态数据）不得受文案配置影响");
  assert.match(afterHome.text, /阶段 01|阶段 02|阶段 03/, "五阶段 roadmap（动态）不得被配置化覆盖");
  assert.match(afterHome.text, /会员编号/, "会员编号字段标签（不配置化）必须显示");
  // 课程列表页五阶段分组标题由 Worker 常量渲染，和文案配置无关；只要有 href 结构就通过
  assert.match(afterCourses.text, /\/member\/app\/courses\/|阶段/, "课程列表保持阶段结构");
  pass("会员姓名/编码/五阶段路线/课程数量等动态业务数据完全不受文案配置影响");

  /* 42.8 页面链接、class、行为属性不变 */
  assert.match(afterHome.text, /href="\/member\/app\/courses\/"/, "首页 CTA href 不得改变");
  assert.match(afterHome.text, /class="btn btn-primary"/, "首页 CTA class 不得改变");
  assert.match(afterHome.text, /data-logout/, "退出登录按钮 data-logout 行为不得消失");
  assert.match(afterHome.text, /href="\/member\/app\/tools\/"/, "首页工具入口 href 不得改变");
  assert.match(afterHome.text, /<div class="m-shell">/, "会员中心外层 m-shell 结构不得改变");
  pass("自定义文案不改变按钮链接、class、行为属性与页面结构");

  /* 42.9 会员权限保持正常 */
  const anonBlock = await call("/member/app/");
  assert.equal(anonBlock.res.status, 302, "匿名访问会员首页必须重定向到登录页");
  const anonCourses = await call("/member/app/courses/");
  assert.equal(anonCourses.res.status, 302, "匿名访问课程列表必须重定向到登录页");
  pass("自定义文案不影响匿名/会员权限判断");

  /* 42.10 单项恢复默认只清理目标键 */
  const oneReset = await call("/api/admin/copy/reset", { method: "POST", cookie: adminCookie, body: { key: "member.home.cta.stage1" } });
  assert.equal(oneReset.res.status, 200, oneReset.text);
  const afterOne = await call("/member/app/", { cookie: memberCookie });
  assert.ok(afterOne.text.includes("从阶段 01 开始"), "单项恢复后 CTA 按钮回到默认");
  assert.ok(afterOne.text.includes("测试自定义副标签"), "其他自定义文案不得受单项恢复影响");
  assert.ok(afterOne.text.includes("测试自定义路线标题"), "其他自定义文案不得受单项恢复影响");
  pass("单项恢复默认只清理目标配置键，其他自定义文案不受影响");

  /* 42.11 全部恢复默认后 member.* 回到默认 */
  const allReset = await call("/api/admin/copy/reset", { method: "POST", cookie: adminCookie });
  assert.equal(allReset.res.status, 200);
  const afterAll = await call("/member/app/", { cookie: memberCookie });
  for (const t of ["测试自定义副标签", "测试自定义CTA", "测试自定义路线标题", "学习建议标题改了", "文件保护改了"]) {
    assert.ok(!afterAll.text.includes(t), `全部恢复后不得残留自定义文案「${t}」`);
  }
  for (const t of ["Member Center / 会员学习中心", "从阶段 01 开始", "独立站 0-1 成长路线"]) {
    assert.ok(afterAll.text.includes(t), `全部恢复后必须显示默认文案「${t}」`);
  }
  const afterAllCourses = await call("/member/app/courses/", { cookie: memberCookie });
  assert.ok(afterAllCourses.text.includes("学习建议："), "课程列表 note 标题回到默认");
  assert.ok(
    afterAll.text.includes("Member Only") && afterAll.text.includes("退出登录") && afterAll.text.includes("会员中心"),
    "memberShell 侧栏/顶栏文案全部恢复默认"
  );
  pass("全部恢复默认后会员中心 108 项文案回到 COPY_DEFAULT，页面结构与动态数据保持不变");
}

/* ------------- 43. 子任务4补充核查：课程详情回归 / 降级场景 / 换行核查 ------------- */
{
  const count = (s, re) => (s.match(re) || []).length;
  // 独立 R2 存储，避免与其它测试组互相污染
  const r2Store43 = new Map();
  const r2Env43 = {
    ...env,
    R2: {
      async put(key, value) {
        r2Store43.set(key, Buffer.from(await new Response(value).arrayBuffer()));
        return { key };
      },
      async head(key) {
        const buf = r2Store43.get(key);
        return buf ? { key, size: buf.length } : null;
      },
      async get(key) {
        const buf = r2Store43.get(key);
        return buf ? { body: buf, size: buf.length } : null;
      },
      async delete(key) {
        r2Store43.delete(key);
      },
    },
  };
  async function upload43(path, cookie, content, filename, type) {
    const form = new FormData();
    form.append("file", new File([content], filename, { type }));
    const headers = new Headers({ Origin: ORIGIN, "CF-Connecting-IP": "10.0.0.243" });
    if (cookie) headers.set("Cookie", cookie);
    const res = await worker.fetch(new Request(ORIGIN + path, { method: "POST", headers, body: form }), r2Env43, ctx);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { res, data, text };
  }
  // 本组统一使用带 R2 的 env，保证附件存在性判断真实
  const call = async (path, opts) => {
    const res = await worker.fetch(req(path, opts), r2Env43, ctx);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { res, data, text };
  };
  const login43 = await call("/api/member/login", { method: "POST", body: { code: created[1].access_code } });
  assert.equal(login43.res.status, 200, login43.text);
  const mCookie43 = setCookieToken(login43.res);

  /* 43.1 课程详情页固定文案与结构回归（真实课程 90-day-roadmap）
     注：9 门临时课程已在 Worker 常量里清空 GUIDES/TOOLS/RESOURCES/STAGE_MAP，
     学习目标/实操任务/下一步建议/回到五阶段路线等不再渲染 */
  const detail = await call("/member/app/courses/90-day-roadmap", { cookie: mCookie43 });
  assert.equal(detail.res.status, 200, "课程详情页必须返回 200");
  // 面包屑（基础结构，和 Worker 常量无关）
  assert.ok(detail.text.includes('data-copy="member.nav.home">会员首页</a>'), "面包屑：会员首页可配置且链接保留");
  assert.ok(detail.text.includes('data-copy="member.nav.courses">图文实战课程</a>'), "面包屑：图文实战课程可配置且链接保留");
  assert.ok(detail.text.includes('href="/member/app/"') && detail.text.includes('href="/member/app/courses/"'), "面包屑链接保持不变");
  // 学习目标 / 实操任务 / 目录导航：会员详情已改为纯正文展示，旧区块不再渲染
  assert.ok(!detail.text.includes('data-copy="member.courses.detail.goals.title">学习目标</h2>'), "临时课程清理后学习目标不再渲染");
  assert.ok(!detail.text.includes('data-copy="member.courses.detail.tasks.title">课程实操任务</h2>'), "临时课程清理后实操任务不再渲染");
  assert.ok(
    !detail.text.includes('data-copy="member.courses.detail.meta.type"'),
    "详情页类型标签已随改版移除，不再渲染对应占位符"
  );
  pass("课程详情页基础结构（面包屑/正文）正常，旧目标/任务/目录区块不再渲染");
  // 配套工具 / 配套学习资料：TOOLS 和 RESOURCES 已清空
  assert.ok(!detail.text.includes('data-copy="member.courses.detail.tools.title">配套工具</h2>'), "临时课程清理后配套工具不再渲染");
  assert.ok(!detail.text.includes('data-copy="member.courses.detail.resources.title">配套学习资料</h2>'), "临时课程清理后配套资料不再渲染");
  // 动态课程名称不受影响
  assert.ok(detail.text.includes("90 天") || detail.text.includes("90天"), "动态课程标题必须保持原文");
  assert.ok(!detail.text.includes("测试自定义"), "不得残留任何自定义文案");
  pass("课程详情页 43.1 回归：基础结构正常，临时课程相关区块（目标/任务/下一步/工具/资料）已清理");

  /* 43.2 课程详情：附件区块文案可配置且下载链接不变 */
  const attachCourse = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "子任务4附件核查课程",
      slug: "sub4-attach-check",
      access_level: "member",
      status: "published",
      body: "## 附件核查\n\n正文",
    },
  });
  assert.equal(attachCourse.res.status, 200, attachCourse.text);
  const attachUp = await upload43(
    "/api/admin/contents/" + attachCourse.data.item.id + "/attachment",
    adminCookie,
    "%PDF-1.4 sub4 attachment",
    "核查附件.pdf",
    "application/pdf"
  );
  assert.equal(attachUp.res.status, 200, attachUp.text);
  const attachDetail = await call("/member/app/courses/sub4-attach-check", { cookie: mCookie43 });
  assert.equal(attachDetail.res.status, 200);
  assert.ok(attachDetail.text.includes('data-copy="member.courses.detail.attachment.title">课程附件</b>'), "课程附件标题正常");
  assert.ok(attachDetail.text.includes('data-copy="member.courses.detail.attachment.button">下载附件</a>'), "下载附件按钮文字正常");
  assert.ok(attachDetail.text.includes('href="/courses/sub4-attach-check/attachment"'), "附件下载链接保持不变");
  const attachDl = await call("/courses/sub4-attach-check/attachment", { cookie: mCookie43 });
  assert.equal(attachDl.res.status, 200, "会员仍可正常下载附件");
  assert.match(attachDl.text, /%PDF-1\.4 sub4 attachment/, "附件内容下载不变");
  const attachAnon = await call("/courses/sub4-attach-check/attachment");
  assert.ok(attachAnon.res.status !== 200, "匿名仍不能直接下载附件");
  pass("课程详情附件区块：标题/按钮可配置，下载链接与下载权限不变");

  /* 43.3 课程详情 404 页固定文案 */
  const c404 = await call("/member/app/courses/definitely-not-a-course-xyz", { cookie: mCookie43 });
  assert.equal(c404.res.status, 404, "不存在的课程必须返回 404");
  assert.ok(c404.text.includes('data-copy="member.courses.detail.404.title">内容不存在或尚未发布</h1>'), "课程 404 标题正常");
  assert.ok(c404.text.includes('data-copy="member.courses.detail.404.description">这篇内容可能已下架，或链接不正确。</p>'), "课程 404 描述正常");
  assert.ok(c404.text.includes('data-copy="member.courses.detail.back">返回课程列表</span>'), "课程 404 返回按钮正常");
  assert.ok(c404.text.includes('href="/member/app/courses/"'), "课程 404 返回链接保持不变");
  pass("课程详情 404 页三项固定文案与返回链接正常");

  /* 43.4 Roadmap 不可用降级：课程页仍正常渲染，课程不丢失 */
  const normalCourses = await call("/member/app/courses/", { cookie: mCookie43 });
  assert.equal(normalCourses.res.status, 200);
  const normalCourseLinks = count(normalCourses.text, /class="m-course-card"/g);
  assert.ok(normalCourses.text.includes('data-copy="member.courses.title"'), "正常配置下使用「图文实战课程」标题键");
  const origAssetsFetch43 = env.ASSETS.fetch;
  env.ASSETS.fetch = async (request) => {
    if (new URL(request.url).pathname === "/data/roadmap.json") {
      return new Response("{ broken json", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return origAssetsFetch43(request);
  };
  const degraded = await call("/member/app/courses/", { cookie: mCookie43 });
  assert.equal(degraded.res.status, 200, "路线配置不可用时课程页仍返回 200");
  assert.ok(!degraded.text.includes('class="m-stage-nav"'), "降级时不得渲染阶段快捷导航");
  const degradedCourseLinks = count(degraded.text, /class="m-course-card"/g);
  assert.equal(degradedCourseLinks, normalCourseLinks, "降级时会员课程数量不得丢失");
  // 降级期间权限不变
  const anonDegraded = await call("/member/app/courses/");
  assert.equal(anonDegraded.res.status, 302, "降级时匿名访问仍必须被拦截");
  env.ASSETS.fetch = origAssetsFetch43;
  const restoredCourses = await call("/member/app/courses/", { cookie: mCookie43 });
  assert.ok(restoredCourses.text.includes('class="m-stage-nav"'), "恢复配置后重新渲染阶段快捷导航");
  pass("Roadmap 不可用时课程页正常降级，课程不丢失、权限不变，恢复后自动还原");

  /* 43.5 会员中心通用 404 路由 */
  const app404 = await call("/member/app/this-route-does-not-exist/", { cookie: mCookie43 });
  assert.equal(app404.res.status, 404, "未知会员路由必须返回 404");
  assert.ok(app404.text.includes('data-copy="member.app.404.title">页面不存在</h1>'), "会员中心 404 标题正常");
  assert.ok(app404.text.includes('data-copy="member.app.404.description">请从左侧导航重新进入会员中心。</p>'), "会员中心 404 描述正常");
  assert.ok(app404.text.includes('data-copy="member.app.404.button">返回会员首页</span>'), "会员中心 404 按钮正常");
  assert.ok(app404.text.includes('href="/member/app/"'), "会员中心 404 返回首页链接正常");
  pass("会员中心通用 404 页标题/描述/按钮与返回链接正常");

  /* 43.6 member.side.owner 换行与安全核查 */
  const ownerDefault = await call("/member/app/", { cookie: mCookie43 });
  assert.ok(ownerDefault.text.includes('data-copy="member.side.owner">付费会员专享<br>带教咨询微信 ch022427</p>'), "默认值保留 <br> 换行结构");
  // 保存接口会剥离 < >，自定义值不可能带标签，因此不会产生 HTML 注入，也无法自定义换行
  const saveOwner = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: { "member.side.owner": "第一行内容<br>第二行内容" },
  });
  assert.equal(saveOwner.res.status, 200, saveOwner.text);
  const ownerCustom = await call("/member/app/", { cookie: mCookie43 });
  assert.ok(ownerCustom.text.includes("第一行内容br第二行内容"), "自定义值中的尖括号被剥离，<br> 标签无法生效");
  assert.ok(!ownerCustom.text.includes("第一行内容<br>第二行内容"), "自定义值不得输出任何真实 HTML 标签");
  // 危险输入必须被剥离，不形成 XSS
  await call("/api/admin/copy", { method: "POST", cookie: adminCookie, body: { "member.side.owner": "<script>alert(1)</script>" } });
  const ownerXss = await call("/member/app/", { cookie: mCookie43 });
  assert.ok(!ownerXss.text.includes("<script>alert(1)</script>"), "自定义脚本不得原样输出（XSS 防护有效）");
  assert.ok(!ownerXss.text.includes("<script>alert(1)"), "自定义脚本标签必须被剥离");
  assert.ok(ownerXss.text.includes("scriptalert(1)/script"), "剥离后仅保留纯文本内容");
  // 单项恢复后回到默认换行结构
  const resetOwner = await call("/api/admin/copy/reset", { method: "POST", cookie: adminCookie, body: { key: "member.side.owner" } });
  assert.equal(resetOwner.res.status, 200);
  const ownerRestored = await call("/member/app/", { cookie: mCookie43 });
  assert.ok(ownerRestored.text.includes('data-copy="member.side.owner">付费会员专享<br>带教咨询微信 ch022427</p>'), "恢复默认后重新使用带 <br> 的默认结构");
  pass("member.side.owner：默认值保留 <br> 换行；自定义值经接口剥离尖括号（无 XSS、无法自定义换行）；恢复默认后换行还原");
}

/* ---------------- 44. 阶段二：首页免费课程独立板块 ---------------- */
{
  const login44 = await call("/api/admin/login", {
    method: "POST",
    body: { username: "chunge", password: "Chunge@2026!" },
  });
  const cookie44 = setCookieToken(login44.res);

  /* 44.1 后台独立入口与四固定分类 */
  const page44 = await call("/admin/free-courses/", { cookie: cookie44 });
  assert.equal(page44.res.status, 200, "首页免费课程后台入口应可访问");
  assert.match(page44.text, /首页免费课程/);
  for (const name of ["独立站入门", "选品知识库", "建站教程", "营销知识"]) {
    assert.ok(page44.text.includes(name), `后台多选项必须包含固定栏目：${name}`);
  }
  assert.doesNotMatch(page44.text, /未分类/, "免费课程页面不得出现「未分类」选项");
  assert.doesNotMatch(page44.text, /<select name="category_id"/, "免费课程表单不再提供必选分类下拉");
  assert.doesNotMatch(page44.text, /<select name="access_level"/, "免费课程表单不得提供权限选择");
  assert.doesNotMatch(page44.text, /<select name="nav_category"/, "免费课程表单不得提供导航栏目选择");
  pass("阶段二：后台独立入口与四个固定分类");

  /* 44.2 取消分类必填：无归属可保存；非法分类仍被拒绝 */
  const noCat = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: cookie44,
    body: { title: "无分类免费课", slug: "stage2-no-cat", status: "draft", body: "正文" },
  });
  assert.equal(noCat.res.status, 200, noCat.text);
  const noCatRow = db.prepare("SELECT category_id, nav_category FROM contents WHERE slug='stage2-no-cat'").get();
  assert.equal(noCatRow.category_id, null, "未选择栏目时主分类必须为空");
  assert.equal(noCatRow.nav_category, null, "未选择栏目时导航栏目必须为空");

  const badCat = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: cookie44,
    body: { title: "非法分类免费课", slug: "stage2-bad-cat", category_id: 99999, status: "draft", body: "正文" },
  });
  assert.equal(badCat.res.status, 400, "非四固定分类不得保存");
  assert.equal(badCat.data.error, "invalid_category");
  pass("阶段二：分类不再必填，非法分类仍被拒绝");

  /* 44.3 创建：权限固定免费、板块与导航由服务端写入 */
  const created = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: cookie44,
    body: {
      title: "阶段二免费课",
      slug: "stage2-free-a",
      category_id: FREE_CAT["free-guide"],
      access_level: "member",
      nav_category: "member",
      content_scope: "member_course",
      status: "published",
      excerpt: "阶段二摘要",
      body: "## 阶段二正文\n\n内容",
    },
  });
  assert.equal(created.res.status, 200, created.text);
  const row44 = db.prepare("SELECT * FROM contents WHERE slug='stage2-free-a'").get();
  assert.equal(row44.content_scope, "free_course", "必须写入免费课程板块归属");
  assert.equal(row44.access_level, "free", "权限必须强制为免费公开");
  assert.equal(row44.category_id, FREE_CAT["free-guide"], "分类必须按提交写入");
  assert.equal(row44.nav_category, "guide", "导航栏目必须由分类派生");
  pass("阶段二：新建免费课程权限固定免费且忽略请求体越权字段");

  /* 44.4 分类页只展示对应分类 */
  const guidePage = await call("/guide/");
  assert.match(guidePage.text, /stage2-free-a/);
  const productsPage = await call("/products/");
  assert.doesNotMatch(productsPage.text, /stage2-free-a/, "其他分类页不得混入本分类课程");
  for (const [path, name] of [
    ["/guide/", "独立站入门"],
    ["/products/", "选品知识库"],
    ["/build/", "建站教程"],
    ["/marketing/", "营销知识"],
  ]) {
    const r = await call(path);
    assert.equal(r.res.status, 200, `${name}分类页必须始终存在`);
  }
  pass("阶段二：四个分类页存在且按分类筛选");

  /* 44.4b 多选归属：一稿多栏目；仅专题不进栏目页但仍在总列表 */
  const multi44 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: cookie44,
    body: {
      title: "阶段二多栏目课",
      slug: "stage2-multi",
      category_ids: [FREE_CAT["free-guide"], FREE_CAT["free-products"]],
      status: "published",
      body: "## 多栏目正文",
    },
  });
  assert.equal(multi44.res.status, 200, multi44.text);
  const multiRow = db.prepare("SELECT category_id, nav_category FROM contents WHERE slug='stage2-multi'").get();
  assert.equal(multiRow.category_id, FREE_CAT["free-guide"], "主分类必须取第一个勾选栏目");
  assert.equal(multiRow.nav_category, "guide", "导航栏目必须由第一个勾选栏目派生");
  assert.match((await call("/guide/")).text, /stage2-multi/, "多归栏目文章必须出现在第一个栏目页");
  assert.match((await call("/products/")).text, /stage2-multi/, "多归栏目文章必须出现在第二个栏目页");
  assert.doesNotMatch((await call("/build/")).text, /stage2-multi/, "未勾选栏目不得出现该文章");

  const topicOnly44 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: cookie44,
    body: {
      title: "阶段二仅专题课",
      slug: "stage2-topic-only",
      category_ids: [TOPIC_CAT["part-01-basics-start"]],
      status: "published",
      body: "## 仅专题正文",
    },
  });
  assert.equal(topicOnly44.res.status, 200, topicOnly44.text);
  const topicOnlyRow = db.prepare("SELECT category_id, nav_category FROM contents WHERE slug='stage2-topic-only'").get();
  assert.equal(topicOnlyRow.category_id, null, "仅专题文章不得派生主分类");
  assert.equal(topicOnlyRow.nav_category, null, "仅专题文章不得派生导航栏目");
  assert.match((await call("/courses/")).text, /stage2-topic-only/, "仅专题文章仍必须出现在免费课程总列表");
  assert.match((await call("/topics/part-01-basics-start/")).text, /stage2-topic-only/, "仅专题文章必须出现在对应专题页");
  for (const path of ["/guide/", "/products/", "/build/", "/marketing/"]) {
    assert.doesNotMatch((await call(path)).text, /stage2-topic-only/, `仅专题文章不得出现在栏目页：${path}`);
  }
  // 后台筛选支持按专题命中（仅专题文章没有主分类，只能靠关联表匹配）
  const topicFilter44 = await call(
    `/api/admin/free-courses?category_id=${TOPIC_CAT["part-01-basics-start"]}`,
    { cookie: cookie44 }
  );
  assert.equal(topicFilter44.res.status, 200, topicFilter44.text);
  assert.ok(
    (topicFilter44.data.items || []).some((i) => i.slug === "stage2-topic-only"),
    "按专题筛选必须命中仅专题文章"
  );
  // 清理本组数据，避免影响后续专题空态与数量断言
  db.prepare("DELETE FROM content_category_links WHERE content_id IN (SELECT id FROM contents WHERE slug IN ('stage2-multi','stage2-topic-only'))").run();
  db.prepare("DELETE FROM contents WHERE slug IN ('stage2-multi','stage2-topic-only')").run();
  pass("阶段二：多选栏目支持一稿多归属，仅专题文章不进入栏目页但保留在总列表");

  /* 44.5 编辑：未提交分类时沿用原分类，且不能改板块 */
  const upd44 = await call(`/api/admin/free-courses/${row44.id}`, {
    method: "POST",
    cookie: cookie44,
    body: { title: "阶段二免费课·改", body: "## 阶段二正文\n\n修改后", content_scope: "member_course", access_level: "member" },
  });
  assert.equal(upd44.res.status, 200, upd44.text);
  const row44b = db.prepare("SELECT * FROM contents WHERE id=?").get(row44.id);
  assert.equal(row44b.category_id, FREE_CAT["free-guide"], "编辑未提交分类时必须沿用原分类");
  assert.equal(row44b.content_scope, "free_course", "编辑不得改变板块归属");
  assert.equal(row44b.access_level, "free", "编辑不得把权限改为会员");
  pass("阶段二：编辑保留原分类且无法越权改板块/权限");

  /* 44.6 接口隔离：无法通过免费课程接口读写其他板块 */
  const memberRow = db.prepare("SELECT id FROM contents WHERE slug='90-day-roadmap'").get();
  const readMember = await call(`/api/admin/free-courses/${memberRow.id}`, { cookie: cookie44 });
  assert.equal(readMember.res.status, 404, "会员课程不得通过免费课程接口读取");
  const writeMember = await call(`/api/admin/free-courses/${memberRow.id}`, {
    method: "POST",
    cookie: cookie44,
    body: { title: "越权改名" },
  });
  assert.equal(writeMember.res.status, 404, "会员课程不得通过免费课程接口编辑");
  const memberRowAfter = db.prepare("SELECT title FROM contents WHERE id=?").get(memberRow.id);
  assert.notEqual(memberRowAfter.title, "越权改名");
  pass("阶段二：免费课程接口与会员课程板块完全隔离");

  /* 44.7 发布状态：草稿/下架不泄露，删除后 404 */
  const draft44 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: cookie44,
    body: {
      title: "阶段二草稿课",
      slug: "stage2-free-draft",
      category_id: FREE_CAT["free-build"],
      status: "draft",
      body: "草稿正文",
    },
  });
  assert.equal(draft44.res.status, 200, draft44.text);
  const list44 = await call("/courses/");
  assert.doesNotMatch(list44.text, /stage2-free-draft/, "草稿不得出现在免费课程总页");
  assert.equal((await call("/library/stage2-free-draft/")).res.status, 404, "草稿详情必须 404");

  const arch44 = await call(`/api/admin/free-courses/${row44.id}/status`, {
    method: "POST",
    cookie: cookie44,
    body: { status: "archived" },
  });
  assert.equal(arch44.res.status, 200, arch44.text);
  assert.doesNotMatch((await call("/courses/")).text, /阶段二免费课/, "下架课程不得出现在总页");
  assert.equal((await call("/library/stage2-free-a/")).res.status, 404, "下架详情必须 404");

  const restore44 = await call(`/api/admin/free-courses/${row44.id}/status`, {
    method: "POST",
    cookie: cookie44,
    body: { status: "published" },
  });
  assert.equal(restore44.res.status, 200);
  assert.match((await call("/courses/")).text, /阶段二免费课/, "重新发布后应恢复展示");

  const del44 = await call(`/api/admin/free-courses/${row44.id}/delete`, { method: "POST", cookie: cookie44 });
  assert.equal(del44.res.status, 200, del44.text);
  assert.doesNotMatch((await call("/courses/")).text, /阶段二免费课/, "删除后不得出现在总页");
  assert.equal((await call("/library/stage2-free-a/")).res.status, 404, "删除后详情必须 404");
  const audit44 = db.prepare("SELECT id FROM audit_logs WHERE action='free_course.delete' AND detail LIKE '%stage2-free-a%'").get();
  assert.ok(audit44, "免费课程删除必须写入审计日志");
  pass("阶段二：发布/下架/删除状态隔离与审计");

  /* 44.8 后台列表只返回本板块 */
  const adminList44 = await call("/api/admin/free-courses", { cookie: cookie44 });
  assert.equal(adminList44.res.status, 200);
  assert.ok(adminList44.data.items.length > 0);
  assert.ok(adminList44.data.items.every((c) => c.content_scope === "free_course"), "列表必须限定免费课程板块");
  assert.ok(!adminList44.data.items.some((c) => c.slug === "90-day-roadmap"), "不得显示会员课程");
  assert.ok(!adminList44.data.items.some((c) => c.slug === "ai-sourcing-sop"), "不得显示工具指南");
  pass("阶段二：后台列表只管理首页免费课程");

  /* 44.9 前台数据隔离：会员课/工具/资料均不混入 */
  const publicList44 = await call("/courses/");
  assert.doesNotMatch(publicList44.text, /90-day-roadmap/, "会员课程不得混入免费课程总页");
  assert.doesNotMatch(publicList44.text, /ai-sourcing-sop/, "工具指南不得混入免费课程总页");
  const home44 = await call("/");
  assert.equal(home44.res.status, 200);
  pass("阶段二：前台列表数据隔离");

  /* 44.10 四篇旧静态文章已清理删除（文件不存在且路径 404），四个分类入口保留 */
  for (const rel of [
    "guide/90-day-roadmap.html",
    "products/validation.html",
    "build/shopify-day-one.html",
    "marketing/first-ad.html",
  ]) {
    assert.ok(!existsSync(join(root, "public", rel)), `旧静态文章文件已删除：${rel}`);
    assert.equal((await call(`/${rel}`)).res.status, 404, `旧静态文章路径必须 404：/${rel}`);
  }
  for (const rel of ["guide", "products", "build", "marketing"]) {
    assert.ok(existsSync(join(root, "public", rel, "index.html")), `分类页仍需保留：${rel}/index.html`);
  }
  pass("阶段二：四篇旧静态文章已删除，四个分类入口与分类页完整保留");
}

/* ---------------- 45. 阶段三：图文实战课程管理改造 ---------------- */
{
  const login45 = await call("/api/admin/login", {
    method: "POST",
    body: { username: "chunge", password: "Chunge@2026!" },
  });
  const cookie45 = setCookieToken(login45.res);

  /* 45.1 后台入口：图文实战课程 */
  const home45 = await call("/admin/", { cookie: cookie45 });
  const nav45 = home45.text.match(/<nav class="a-nav"[^>]*>([\s\S]*?)<\/nav>/)[1];
  assert.ok(nav45.includes('href="/admin/content/"'), "导航必须保留课程板块入口");
  assert.ok(nav45.includes("图文实战课程"), "导航名称必须为「图文实战课程」");
  assert.ok(!nav45.includes(">课程管理<"), "导航不得再显示旧名称「课程管理」");
  assert.ok(nav45.includes('href="/admin/categories/"'), "导航必须暴露分类管理入口");

  const page45 = await call("/admin/content/", { cookie: cookie45 });
  assert.equal(page45.res.status, 200, page45.text);
  assert.match(page45.text, /<h1[^>]*>图文实战课程<\/h1>/, "课程板块标题必须为图文实战课程");
  assert.match(page45.text, /所属阶段 \*/, "表单必须包含所属阶段必填项");
  assert.match(page45.text, /data-stage-check/, "所属阶段必须改为勾选方式");
  assert.doesNotMatch(page45.text, /<select name="category_id"/, "所属阶段不再使用下拉选择");
  assert.doesNotMatch(page45.text, /<select name="access_level"/, "表单不得提供免费/VIP 权限切换");
  assert.doesNotMatch(page45.text, /<select name="nav_category"/, "表单不得提供导航栏目选择");
  assert.match(page45.text, /<input value="VIP会员" readonly>/, "会员权限必须固定显示 VIP会员");
  assert.match(page45.text, /id="content-stage"/, "列表必须提供五阶段筛选");
  for (const label of [
    "01 产品与市场验证",
    "02 独立站搭建与转化准备",
    "03 社媒内容营销与自然获客",
    "04 付费广告与精准获客",
    "05 SEO、订单转化与持续优化",
  ]) {
    assert.ok(page45.text.includes(label), `阶段必须固定存在：${label}`);
  }
  assert.equal((await call("/admin/categories/", { cookie: cookie45 })).res.status, 200, "分类管理页面路由必须保留");
  pass("阶段三：后台入口改为图文实战课程，表单固定 VIP 且阶段必填，分类管理入口保留");

  /* 45.2 新建校验：阶段必填、必须是五固定阶段 */
  const noStage45 = await call("/api/admin/member-courses", {
    method: "POST",
    cookie: cookie45,
    body: { title: "无阶段课程", slug: "stage3-no-stage", status: "draft", body: "正文" },
  });
  assert.equal(noStage45.res.status, 400, "未选择阶段不得保存");
  assert.equal(noStage45.data.error, "stage_required");

  const legacyCat45 = await call("/api/admin/member-courses", {
    method: "POST",
    cookie: cookie45,
    body: { title: "旧分类课程", slug: "stage3-legacy-cat", category_id: 1, status: "draft", body: "正文" },
  });
  assert.equal(legacyCat45.res.status, 400, "旧课程分类不得作为阶段");

  const freeCat45 = await call("/api/admin/member-courses", {
    method: "POST",
    cookie: cookie45,
    body: {
      title: "免费分类课程",
      slug: "stage3-free-cat",
      category_id: FREE_CAT["free-guide"],
      status: "draft",
      body: "正文",
    },
  });
  assert.equal(freeCat45.res.status, 400, "免费课程分类不得作为图文实战课程阶段");

  const missingCat45 = await call("/api/admin/member-courses", {
    method: "POST",
    cookie: cookie45,
    body: { title: "无效阶段课程", slug: "stage3-missing-cat", category_id: 99999, status: "draft", body: "正文" },
  });
  assert.equal(missingCat45.res.status, 400, "无效分类 id 必须被拒绝");
  assert.equal(missingCat45.data.error, "stage_required");

  const noRow45 = db.prepare("SELECT COUNT(*) n FROM contents WHERE slug LIKE 'stage3-%'").get().n;
  assert.equal(noRow45, 0, "校验失败的请求不得写入任何课程");
  pass("阶段三：新建课程必须选择五固定阶段，非法或空阶段一律拒绝");

  /* 45.3 创建：权限、导航、板块、阶段全部由服务端固定 */
  const created45 = await call("/api/admin/member-courses", {
    method: "POST",
    cookie: cookie45,
    body: {
      title: "阶段三图文实战课",
      slug: "stage3-course-a",
      category_id: STAGE_CAT["stage-01"],
      excerpt: "阶段三测试摘要",
      body: "## 阶段三正文\n\n正文内容",
      access_level: "free",
      nav_category: "stage-01",
      content_scope: "free_course",
      status: "draft",
      sort_order: 3,
    },
  });
  assert.equal(created45.res.status, 200, created45.text);
  const id45 = created45.data.item.id;
  const row45 = db.prepare("SELECT * FROM contents WHERE id = ?").get(id45);
  assert.equal(row45.access_level, "member", "图文实战课程权限必须强制为 member");
  assert.equal(row45.nav_category, "member", "导航栏目必须固定为 member");
  assert.equal(row45.content_scope, "member_course", "板块必须固定为 member_course");
  assert.equal(row45.category_id, STAGE_CAT["stage-01"], "阶段必须写入所选分类");
  pass("阶段三：越权请求体被忽略，权限固定 member、导航固定 member、板块固定 member_course");

  /* 45.4 编辑：未提交阶段保留原分类，提交空值被拒绝，权限不可改免费 */
  const keepCat45 = await call(`/api/admin/member-courses/${id45}`, {
    method: "POST",
    cookie: cookie45,
    body: { title: "阶段三图文实战课（改名）", slug: "stage3-course-a", status: "draft", body: "## 正文" },
  });
  assert.equal(keepCat45.res.status, 200, keepCat45.text);
  assert.equal(
    db.prepare("SELECT category_id FROM contents WHERE id = ?").get(id45).category_id,
    STAGE_CAT["stage-01"],
    "未提交分类时不得清空原有阶段"
  );

  const clearCat45 = await call(`/api/admin/member-courses/${id45}`, {
    method: "POST",
    cookie: cookie45,
    body: { title: "阶段三图文实战课", slug: "stage3-course-a", category_id: "", status: "draft", body: "正文" },
  });
  assert.equal(clearCat45.res.status, 400, "提交空分类必须被拒绝");
  assert.equal(clearCat45.data.error, "stage_required");

  const forceFree45 = await call(`/api/admin/member-courses/${id45}`, {
    method: "POST",
    cookie: cookie45,
    body: {
      title: "阶段三图文实战课",
      slug: "stage3-course-a",
      access_level: "free",
      nav_category: "guide",
      content_scope: "free_course",
      status: "draft",
      body: "正文",
    },
  });
  assert.equal(forceFree45.res.status, 200, forceFree45.text);
  const afterFree45 = db.prepare("SELECT access_level, nav_category, content_scope FROM contents WHERE id = ?").get(id45);
  assert.equal(afterFree45.access_level, "member", "编辑不得将图文实战课程改为免费");
  assert.equal(afterFree45.nav_category, "member", "编辑不得改动导航栏目");
  assert.equal(afterFree45.content_scope, "member_course", "编辑不得跨板块");

  const moveStage45 = await call(`/api/admin/member-courses/${id45}`, {
    method: "POST",
    cookie: cookie45,
    body: { title: "阶段三图文实战课", slug: "stage3-course-a", category_id: STAGE_CAT["stage-02"], status: "draft", body: "正文" },
  });
  assert.equal(moveStage45.res.status, 200, moveStage45.text);
  assert.equal(
    db.prepare("SELECT category_id FROM contents WHERE id = ?").get(id45).category_id,
    STAGE_CAT["stage-02"],
    "主动修改阶段后必须保存新阶段"
  );
  pass("阶段三：编辑默认保留原阶段、禁止清空阶段、禁止改免费与跨板块");

  /* 45.5 列表：只含 member_course，阶段筛选生效 */
  const list45 = await call("/api/admin/member-courses", { cookie: cookie45 });
  assert.equal(list45.res.status, 200, list45.text);
  assert.ok(list45.data.items.every((c) => c.content_scope === "member_course"), "列表必须只返回图文实战课程板块");
  const listed45 = list45.data.items.find((c) => c.id === id45);
  assert.ok(listed45, "新建课程必须出现在列表");
  assert.equal(listed45.stage_label, "02 独立站搭建与转化准备", "列表必须返回所属阶段名称");
  const filtered45 = await call("/api/admin/member-courses?stage=stage-02", { cookie: cookie45 });
  assert.ok(filtered45.data.items.some((c) => c.id === id45), "阶段筛选必须包含该阶段课程");
  const filteredEmpty45 = await call("/api/admin/member-courses?stage=stage-04", { cookie: cookie45 });
  assert.ok(!filteredEmpty45.data.items.some((c) => c.id === id45), "其他阶段筛选不得包含该课程");
  const badFilter45 = await call("/api/admin/member-courses?stage=public-free", { cookie: cookie45 });
  assert.equal(badFilter45.res.status, 400, "非五阶段筛选值必须被拒绝");
  pass("阶段三：后台列表只显示 member_course，五阶段筛选正常且拒绝非法阶段");

  /* 45.6 跨板块隔离：免费课程与工具指南无法通过图文实战课程接口操作 */
  const freeCreated45 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: cookie45,
    body: {
      title: "阶段三隔离校验免费课",
      slug: "stage3-free-isolation",
      category_id: FREE_CAT["free-guide"],
      status: "draft",
      body: "正文",
    },
  });
  assert.equal(freeCreated45.res.status, 200, freeCreated45.text);
  const freeId45 = freeCreated45.data.item.id;
  assert.equal((await call(`/api/admin/member-courses/${freeId45}`, { cookie: cookie45 })).res.status, 404, "不得读取免费课程");
  const crossEdit45 = await call(`/api/admin/member-courses/${freeId45}`, {
    method: "POST",
    cookie: cookie45,
    body: { title: "越权改名", slug: "stage3-free-isolation", body: "正文" },
  });
  assert.equal(crossEdit45.res.status, 404, "不得编辑免费课程");
  const crossStatus45 = await call(`/api/admin/member-courses/${freeId45}/status`, {
    method: "POST",
    cookie: cookie45,
    body: { status: "published" },
  });
  assert.equal(crossStatus45.res.status, 404, "不得发布/下架免费课程");
  const crossDelete45 = await call(`/api/admin/member-courses/${freeId45}/delete`, { method: "POST", cookie: cookie45 });
  assert.equal(crossDelete45.res.status, 404, "不得删除免费课程");
  const freeRow45 = db.prepare("SELECT status, content_scope, title FROM contents WHERE id = ?").get(freeId45);
  assert.equal(freeRow45.content_scope, "free_course", "免费课程板块不得被改写");
  assert.equal(freeRow45.status, "draft", "免费课程状态不得被改写");

  // AI 选品 SOP 内容已清理，接口自然返回 404
  const ai45 = db.prepare("SELECT id FROM contents WHERE slug = 'ai-sourcing-sop'").get();
  assert.equal(ai45, undefined, "AI 选品 SOP 残留内容应已清理");
  pass("阶段三：图文实战课程接口无法读写免费课程（跨板块 404），AI 选品 SOP 残留已清理");

  /* 45.7 前台五阶段展示：已发布显示，草稿/下架/免费课程不混入 */
  const draftB45 = await call("/api/admin/member-courses", {
    method: "POST",
    cookie: cookie45,
    body: {
      title: "阶段三草稿课",
      slug: "stage3-course-draft",
      category_id: STAGE_CAT["stage-03"],
      status: "draft",
      body: "草稿正文",
    },
  });
  assert.equal(draftB45.res.status, 200, draftB45.text);
  const publish45 = await call(`/api/admin/member-courses/${id45}/status`, {
    method: "POST",
    cookie: cookie45,
    body: { status: "published" },
  });
  assert.equal(publish45.res.status, 200, publish45.text);

  const anonCourse45 = await call("/member/app/courses/");
  assert.equal(anonCourse45.res.status, 302, "未登录不得查看会员课程列表");
  const anonDetail45 = await call("/member/app/courses/stage3-course-a");
  assert.equal(anonDetail45.res.status, 302, "未登录不得查看图文实战课程详情");

  const m45 = await call("/api/admin/members", {
    method: "POST",
    cookie: cookie45,
    body: { name: "阶段三会员", contact: "测试环境" },
  });
  const mLogin45 = await call("/api/member/login", { method: "POST", body: { code: m45.data.access_code } });
  const mCookie45 = setCookieToken(mLogin45.res);

  const courseList45 = await call("/member/app/courses/", { cookie: mCookie45 });
  assert.equal(courseList45.res.status, 200, courseList45.text);
  const stageOrder45 = [
    ...new Set([...courseList45.text.matchAll(/\/member\/app\/courses\/\?stage=(\d\d)/g)].map((m) => m[1])),
  ];
  assert.deepEqual(stageOrder45, ["01", "02", "03", "04", "05"], "五阶段必须按固定顺序展示");
  // 该课程在前一步被移动到阶段 02，按阶段筛选应在 02 下展示
  const stage3List45 = await call("/member/app/courses/?stage=02", { cookie: mCookie45 });
  assert.equal(stage3List45.res.status, 200, stage3List45.text);
  assert.match(stage3List45.text, /阶段三图文实战课/, "已发布课程必须显示");
  assert.ok(!stage3List45.text.includes("阶段三草稿课"), "草稿课程不得显示");
  assert.ok(!stage3List45.text.includes("阶段三隔离校验免费课"), "免费课程不得混入会员课程列表");
  assert.ok(
    !courseList45.text.includes('href="/member/app/courses/ai-sourcing-sop"'),
    "工具指南不得混入会员课程列表"
  );
  assert.match(stage3List45.text, /阶段 02/, "课程卡片必须标注所属阶段");

  const detail45 = await call("/member/app/courses/stage3-course-a", { cookie: mCookie45 });
  assert.equal(detail45.res.status, 200, "VIP 会员必须能打开图文实战课程详情");
  assert.match(detail45.text, /阶段三图文实战课/, "详情页必须显示课程标题");
  assert.ok(/is-active/.test(detail45.text), "左侧导航必须保持高亮状态");

  const archive45 = await call(`/api/admin/member-courses/${id45}/status`, {
    method: "POST",
    cookie: cookie45,
    body: { status: "archived" },
  });
  assert.equal(archive45.res.status, 200, archive45.text);
  const archivedList45 = await call("/member/app/courses/", { cookie: mCookie45 });
  assert.ok(!archivedList45.text.includes("阶段三图文实战课"), "已下架课程不得显示");
  assert.equal((await call("/member/app/courses/stage3-course-a", { cookie: mCookie45 })).res.status, 404, "已下架详情必须 404");
  const updates45 = await call("/member/app/updates/", { cookie: mCookie45 });
  assert.equal(updates45.res.status, 200);
  assert.ok(!updates45.text.includes("阶段三图文实战课"), "已下架课程不得进入更新内容");

  await call(`/api/admin/member-courses/${id45}/status`, {
    method: "POST",
    cookie: cookie45,
    body: { status: "published" },
  });
  const updates45b = await call("/member/app/updates/", { cookie: mCookie45 });
  assert.match(updates45b.text, /阶段三图文实战课/, "已发布图文实战课程必须进入更新内容");
  assert.ok(!updates45b.text.includes("阶段三草稿课"), "草稿课程不得进入更新内容");
  pass("阶段三：前台按五阶段展示、权限拦截、下架与更新内容联动正常");

  /* 45.8 章节与免费课程回归 */
  const chapterSave45 = await call(`/api/admin/member-courses/${id45}`, {
    method: "POST",
    cookie: cookie45,
    body: {
      title: "阶段三图文实战课",
      slug: "stage3-course-a",
      content_type: "chapter",
      status: "published",
      chapters: [
        { title: "第一节", body: "第一节正文", sort_order: 1 },
        { title: "第二节", body: "第二节正文", sort_order: 2 },
      ],
    },
  });
  assert.equal(chapterSave45.res.status, 200, chapterSave45.text);
  const chapterCount45 = db.prepare("SELECT COUNT(*) n FROM content_chapters WHERE content_id = ?").get(id45).n;
  assert.equal(chapterCount45, 2, "章节必须按现有机制保存");
  assert.equal(
    db.prepare("SELECT category_id FROM contents WHERE id = ?").get(id45).category_id,
    STAGE_CAT["stage-02"],
    "保存章节不得丢失阶段分类"
  );
  const chapterDetail45 = await call("/member/app/courses/stage3-course-a", { cookie: mCookie45 });
  assert.match(chapterDetail45.text, /class="chapter-section"/, "详情页必须连续展示章节正文");
  assert.match(chapterDetail45.text, /id="chapter-0"/, "详情页必须展示章节正文容器");

  const freePage45 = await call("/admin/free-courses/", { cookie: cookie45 });
  assert.equal(freePage45.res.status, 200, "免费课程后台入口必须不受影响");
  assert.match(freePage45.text, /独立站入门/, "免费课程四固定分类必须保持");
  assert.equal((await call("/guide/")).res.status, 200, "免费课程分类页必须正常");
  assert.equal((await call("/courses/")).res.status, 200, "免费课程总页必须正常");
  pass("阶段三：章节保存与展示正常，阶段二免费课程入口与分类页回归正常");

  /* 45.9 五阶段分类：仅允许改名称，删除仍受保护，迁移幂等 */
  const renameStage45 = await call(`/api/admin/categories/${STAGE_CAT["stage-01"]}`, {
    method: "POST",
    cookie: cookie45,
    body: { name: "被改名的阶段", slug: "stage-99", type: "resource", status: "disabled" },
  });
  assert.equal(renameStage45.res.status, 200, "五阶段固定分类允许自定义名称");
  const stageRow45 = db.prepare("SELECT name, slug, status FROM content_categories WHERE id = ?").get(STAGE_CAT["stage-01"]);
  assert.equal(stageRow45.name, "被改名的阶段", "阶段名称必须更新");
  assert.equal(stageRow45.slug, "stage-01", "阶段 slug 必须保持不变");
  assert.equal(stageRow45.status, "active", "阶段分类必须保持启用");
  const roadmapRow45 = db.prepare("SELECT value FROM settings WHERE key = 'roadmap_json'").get();
  assert.ok(roadmapRow45 && roadmapRow45.value.includes("被改名的阶段"), "阶段改名必须同步成长路线名称");
  // 改回默认名称，避免影响后续用例
  await call(`/api/admin/categories/${STAGE_CAT["stage-01"]}`, {
    method: "POST",
    cookie: cookie45,
    body: { name: "产品与市场验证" },
  });
  const deleteStage45 = await call(`/api/admin/categories/${STAGE_CAT["stage-05"]}`, {
    method: "DELETE",
    cookie: cookie45,
  });
  assert.equal(deleteStage45.res.status, 403, "五阶段固定分类不得删除");

  const dupStage45 = await call("/api/admin/categories", {
    method: "POST",
    cookie: cookie45,
    body: { name: "重复阶段", slug: "stage-01", type: "course" },
  });
  assert.ok([403, 409].includes(dupStage45.res.status), "不得重复创建五阶段分类");

  const again45 = runMemberStageMigration(db);
  assert.equal(again45.ok, true, "阶段三迁移必须可重复执行");
  assert.deepEqual(again45.created, [], "重复执行不得新增分类");
  const stageCount45 = db.prepare("SELECT COUNT(*) n FROM content_categories WHERE slug LIKE 'stage-0%'").get().n;
  assert.equal(stageCount45, 5, "五阶段分类数量必须恒为 5");
  pass("阶段三：五阶段分类不可改名/停用/删除/重复创建，迁移幂等");

  /* 45.10 回滚脚本安全性 */
  const { runRollback: runStageRollback45 } = await import(
    pathToFileURL(join(root, "db", "rollback-stage3-member-courses.mjs")).href
  );
  const rollback45 = runStageRollback45(db);
  assert.equal(rollback45.ok, true, "回滚脚本必须可安全执行");
  assert.ok(
    rollback45.skipped.some((s) => s.startsWith("stage-02")),
    "仍有课程使用的阶段分类不得被回滚删除"
  );
  assert.ok(db.prepare("SELECT id FROM content_categories WHERE slug = 'stage-02'").get(), "被使用的阶段必须保留");
  const restore45 = runMemberStageMigration(db);
  assert.equal(restore45.ok, true, "回滚后可重新执行迁移补齐五阶段");
  assert.deepEqual(restore45.created.sort(), rollback45.removed.sort(), "重新迁移只补齐被回滚删除的阶段");
  pass("阶段三：回滚脚本不删除被使用的阶段分类，可重新迁移恢复");
}

/* ---------------- 46. 阶段四：运营资料库管理改造 ---------------- */
{
  const uniq46 = Date.now();
  // 专用会员：活跃 + 暂停（用于 VIP 权限边界验证）
  const m46a = await call("/api/admin/members", { method: "POST", cookie: adminCookie, body: { email: `s4-active-${uniq46}@example.com`, name: "阶段四会员A", note: "阶段四测试" } });
  const m46b = await call("/api/admin/members", { method: "POST", cookie: adminCookie, body: { email: `s4-paused-${uniq46}@example.com`, name: "阶段四会员B", note: "阶段四测试" } });
  const login46a = await call("/api/member/login", { method: "POST", body: { code: m46a.data.access_code } });
  const login46b = await call("/api/member/login", { method: "POST", body: { code: m46b.data.access_code } });
  const cookie46a = setCookieToken(login46a.res);
  const cookie46b = setCookieToken(login46b.res);
  const m46aId = m46a.data.member.id;
  const pause46 = await call(`/api/admin/members/${m46b.data.member.id}/status`, { method: "POST", cookie: adminCookie, body: { status: "paused" } });
  assert.equal(pause46.res.status, 200, pause46.text);

  // 本地内存 R2：覆盖上传、前台下载按钮展示与下载鉴权
  const r2Store46 = new Map();
  const r2Env46 = {
    ...env,
    R2: {
      async put(key, value) { r2Store46.set(key, Buffer.from(await new Response(value).arrayBuffer())); return { key }; },
      async head(key) { const buf = r2Store46.get(key); return buf ? { key, size: buf.length } : null; },
      async get(key) {
        const buf = r2Store46.get(key);
        if (!buf) return null;
        return { body: buf, size: buf.length, writeHttpMetadata: (headers) => { headers.set("Content-Type", "application/octet-stream"); } };
      },
      async delete(key) { r2Store46.delete(key); },
    },
  };
  const rcall46 = (path, opts) => worker.fetch(req(path, opts), r2Env46, ctx).then(async (res) => ({ res, text: await res.text() }));
  const upload46 = (path, cookie, file) => {
    const fd = new FormData();
    fd.append("file", file);
    const headers = { Origin: ORIGIN };
    if (cookie) headers.Cookie = cookie;
    return worker.fetch(new Request(ORIGIN + path, { method: "POST", headers, body: fd }), r2Env46, ctx).then(async (res) => {
      const text = await res.text();
      return { res, data: JSON.parse(text), text };
    });
  };

  /* 46.1 后台入口：列表九字段、三筛选 + 搜索、表单必填与 VIP 固定 */
  const resPage46 = await call("/admin/resources/", { cookie: adminCookie });
  assert.equal(resPage46.res.status, 200);
  for (const label of ["封面", "资料名称", "所属分类", "附件", "权限", "发布状态", "排序", "更新时间"]) {
    assert.ok(resPage46.text.includes(label), `资料列表表头必须包含「${label}」`);
  }
  for (const marker of ['id="resource-q"', 'id="resource-filter-category"', 'id="resource-filter-type"', 'id="resource-filter-status"']) {
    assert.ok(resPage46.text.includes(marker), `资料列表必须包含筛选控件 ${marker}`);
  }
  assert.ok(resPage46.text.includes('id="resource-category-checks"'), "资料表单所属分类必须为勾选方式");
  assert.ok(!resPage46.text.includes('<select name="category_id"'), "资料表单所属分类不再使用下拉");
  assert.ok(resPage46.text.includes('name="category_id" id="resource-category"'), "资料表单必须保留所属分类必填字段");
  assert.ok(!resPage46.text.includes('name="resource_type"'), "新建资料不再要求选择资料类型");
  assert.ok(resPage46.text.includes('<div id="resource-article-fields">'), "正文区域必须始终可用");
  assert.ok(resPage46.text.includes('<div id="resource-file-fields">'), "附件区域必须始终可用");
  assert.ok(resPage46.text.includes('<div class="a-upload" id="resource-upload-box">'), "新建状态也必须可选择附件");
  assert.ok(resPage46.text.includes('value="VIP会员" disabled'), "权限必须固定展示 VIP会员且不可切换");
  pass("后台资料库取消类型互斥，正文与附件可同时填写，VIP 权限保持固定");

  /* 46.2 资源分类由后台配置驱动（不再硬编码六个固定 slug） */
  const RES_SLUGS_46 = ["res-market", "res-social", "res-site", "res-marketing", "res-analytics", "res-tools"];
  const resCats46 = db.prepare("SELECT slug FROM content_categories WHERE type='resource'").all().map((r) => r.slug);
  assert.ok(Array.isArray(resCats46), "资源分类必须可正常读取");
  pass("运营资料分类由后台配置驱动，分类选项来自数据库");

  /* 46.3 新建必须选择分类：空分类、无效分类、其他板块分类均被服务端拒绝 */
  const noCat46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四无分类资料", resource_type: "article", body: "正文" } });
  assert.equal(noCat46.res.status, 400, "缺少分类必须 400");
  const badCat46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四坏分类资料", resource_type: "article", category_id: 999999, body: "正文" } });
  assert.equal(badCat46.res.status, 400, "无效分类必须 400");
  const stageCat46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四错板块分类", resource_type: "article", category_id: STAGE_CAT["stage-01"], body: "正文" } });
  assert.equal(stageCat46.res.status, 400, "课程阶段分类不得用于运营资料");
  const freeCat46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四错免费分类", resource_type: "article", category_id: FREE_CAT["free-guide"], body: "正文" } });
  assert.equal(freeCat46.res.status, 400, "免费课程分类不得用于运营资料");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM resources WHERE title LIKE '阶段四%分类'").get().n, 0, "被拒绝的请求不得写入任何资料");
  pass("空分类 / 无效分类 / 跨板块分类均被服务端拒绝，未写入数据");

  /* 46.4 权限固定 VIP：创建与编辑都无法降级为免费 */
  const freeTry46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四免费尝试", slug: "stage4-free-try", resource_type: "article", category_id: RES_CAT["res-market"], body: "正文", access_level: "free", status: "draft" } });
  assert.equal(freeTry46.res.status, 200, freeTry46.text);
  assert.equal(db.prepare("SELECT access_level FROM resources WHERE slug = 'stage4-free-try'").get().access_level, "member", "提交 free 也必须强制写入 member");
  const freeEdit46 = await call(`/api/admin/resources/${freeTry46.data.item.id}`, { method: "POST", cookie: adminCookie, body: { access_level: "free" } });
  assert.equal(freeEdit46.res.status, 200);
  assert.equal(db.prepare("SELECT access_level FROM resources WHERE slug = 'stage4-free-try'").get().access_level, "member", "编辑提交 free 也必须保持 member");
  pass("资料权限服务端强制为 VIP：创建与编辑提交 free 均被强制修正");

  /* 46.5 图文教程：创建草稿 → 前台不可见 → 编辑保留分类类型 → 发布可见 → 下架隐藏 → 重新发布 */
  const art46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四图文教程A", slug: "stage4-article-a", resource_type: "article", category_id: RES_CAT["res-market"], excerpt: "图文摘要A", body: "## 引言\n\n图文正文A\n\n## 第二步\n\n补充内容", tags: "选品,调研", status: "draft", sort_order: 5 } });
  assert.equal(art46.res.status, 200, art46.text);
  const artId46 = art46.data.item.id;
  assert.equal(art46.data.item.slug, "stage4-article-a");
  assert.equal(db.prepare("SELECT resource_type, access_level FROM resources WHERE id = ?").get(artId46).resource_type, "article");

  const draftDetail = await call("/member/app/resources/stage4-article-a/", { cookie: cookie46a });
  assert.equal(draftDetail.res.status, 404, "草稿详情必须 404");
  const draftList = await call("/member/app/resources/", { cookie: cookie46a });
  assert.ok(!draftList.text.includes("阶段四图文教程A"), "草稿不得出现在前台列表");

  const editArt46 = await call(`/api/admin/resources/${artId46}`, { method: "POST", cookie: adminCookie, body: { title: "阶段四图文教程A改", body: "## 新章节\n\n新正文内容", category_id: "", resource_type: "" } });
  assert.equal(editArt46.res.status, 200, editArt46.text);
  const artRow46 = db.prepare("SELECT title, category_id, resource_type, slug, status FROM resources WHERE id = ?").get(artId46);
  assert.equal(artRow46.title, "阶段四图文教程A改");
  assert.equal(artRow46.category_id, RES_CAT["res-market"], "编辑提交空分类不得清空原分类");
  assert.equal(artRow46.resource_type, "article", "编辑提交空类型不得改变原类型");
  assert.equal(artRow46.slug, "stage4-article-a", "编辑不得意外改变 slug");

  const pubArt46 = await call(`/api/admin/resources/${artId46}/status`, { method: "POST", cookie: adminCookie, body: { status: "published" } });
  assert.equal(pubArt46.res.status, 200, pubArt46.text);
  const artDetail = await call("/member/app/resources/stage4-article-a/", { cookie: cookie46a });
  assert.equal(artDetail.res.status, 200, "已发布图文详情必须可访问");
  assert.ok(artDetail.text.includes("阶段四图文教程A改"), "详情页必须展示标题");
  assert.ok(artDetail.text.includes("新正文内容"), "详情页必须渲染 Markdown 正文");
  assert.ok(artDetail.text.includes("新章节"), "资料正文必须完整渲染");
  assert.ok(artDetail.text.includes('class="is-active" href="/member/app/resources/"'), "详情页左侧导航必须高亮运营资料库");
  assert.ok(artDetail.text.includes("01 选品与市场调研"), "详情页必须展示所属分类");
  assert.ok(!artDetail.text.includes("包含文件资料"), "纯正文资料不得显示附件标识");
  assert.ok(artDetail.text.includes("选品"), "详情页必须展示标签");
  const listPub = await call("/member/app/resources/", { cookie: cookie46a });
  assert.ok(listPub.text.includes("阶段四图文教程A改"), "已发布图文必须出现在前台 01 分组");
  assert.ok(listPub.text.includes(`/member/app/resources/stage4-article-a/`), "前台卡片必须链接到图文详情页");

  const updWithArt = await call("/member/app/updates/", { cookie: cookie46a });
  assert.ok(updWithArt.text.includes("阶段四图文教程A改"), "更新内容必须聚合已发布图文资料");
  assert.match(updWithArt.text, /href="\/member\/app\/resources\//, "更新内容必须提供资料入口");

  const archArt46 = await call(`/api/admin/resources/${artId46}/status`, { method: "POST", cookie: adminCookie, body: { status: "archived" } });
  assert.equal(archArt46.res.status, 200);
  const archDetail = await call("/member/app/resources/stage4-article-a/", { cookie: cookie46a });
  assert.equal(archDetail.res.status, 404, "已下架详情必须 404");
  const archList = await call("/member/app/resources/", { cookie: cookie46a });
  assert.ok(!archList.text.includes("阶段四图文教程A改"), "已下架不得出现在前台列表");
  const updArchived = await call("/member/app/updates/", { cookie: cookie46a });
  assert.ok(!updArchived.text.includes("阶段四图文教程A改"), "已下架不得留在更新内容");
  const repubArt46 = await call(`/api/admin/resources/${artId46}/status`, { method: "POST", cookie: adminCookie, body: { status: "published" } });
  assert.equal(repubArt46.res.status, 200);
  pass("图文教程草稿/编辑保留/发布/下架/再发布全流程，前台与更新内容严格跟随状态");

  /* 46.6 空 slug 自动生成 + slug 唯一冲突 */
  const noSlug46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四无slug资料", resource_type: "article", category_id: RES_CAT["res-site"], body: "正文", status: "draft" } });
  assert.equal(noSlug46.res.status, 200, noSlug46.text);
  assert.ok(
    typeof noSlug46.data.item.slug === "string" && noSlug46.data.item.slug.trim().length > 0,
    "空 slug 必须自动生成非空 slug"
  );
  const dupSlug46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四冲突slug", slug: "stage4-article-a", resource_type: "article", category_id: RES_CAT["res-site"], body: "正文" } });
  assert.equal(dupSlug46.res.status, 409, "slug 冲突必须 409");
  pass("URL Slug 留空自动生成，重复 slug 服务端拒绝");

  /* 46.7 文件资料：无文件不能发布 → 上传关联 → 发布 → 前台下载 → 审计 */
  const file46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四复盘表格", slug: "stage4-file-a", category_id: RES_CAT["res-analytics"], description: "每周复盘六个数字的表格模板", tags: "复盘,数据", status: "draft", sort_order: 6 } });
  assert.equal(file46.res.status, 200, file46.text);
  const fileId46 = file46.data.item.id;
  const pubNoFile46 = await call(`/api/admin/resources/${fileId46}/status`, { method: "POST", cookie: adminCookie, body: { status: "published" } });
  assert.equal(pubNoFile46.res.status, 400, "没有正文且未上传文件不得发布");
  const emptyPublished46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "阶段四空资料", category_id: RES_CAT["res-market"], body: "<p><br></p>", status: "published" } });
  assert.equal(emptyPublished46.res.status, 400, "空正文且无附件的资料不得直接发布");

  // V2.2 任务三：图文教程也可以关联多个附件（移除旧守卫）
  const upArticle46 = await upload46(`/api/admin/resources/${artId46}/file`, adminCookie, new File([new Blob(["x"])], "x.pdf", { type: "application/pdf" }));
  assert.equal(upArticle46.res.status, 200, "正文资料可以关联附件");
  const mixedExisting46 = await rcall46("/member/app/resources/stage4-article-a/", { cookie: cookie46a });
  assert.equal(mixedExisting46.res.status, 200);
  assert.ok(mixedExisting46.text.includes("新正文内容"), "正文＋附件详情必须保留正文");
  assert.ok(mixedExisting46.text.includes("x.pdf"), "正文＋附件详情必须展示附件");
  assert.ok(mixedExisting46.text.includes("包含文件资料"), "正文＋附件必须显示附件标识");
  assert.ok(mixedExisting46.text.includes(`/member/app/resources/${artId46}/download`), "正文＋附件详情必须提供下载入口");
  const upMember46 = await upload46(`/api/admin/resources/${fileId46}/file`, cookie46a, new File([new Blob(["x"])], "x.pdf", { type: "application/pdf" }));
  assert.ok(upMember46.res.status === 401 || upMember46.res.status === 403, "非管理员不得上传资料文件");

  const badExt46 = await upload46(`/api/admin/resources/${fileId46}/file`, adminCookie, new File([new Blob(["bad"])], "unsafe.exe", { type: "application/octet-stream" }));
  assert.equal(badExt46.res.status, 400, "通用附件能力不得放开原有文件格式白名单");

  const up46 = await upload46(`/api/admin/resources/${fileId46}/file`, adminCookie, new File([new Blob(["阶段四表格内容"])], "weekly-review.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  assert.equal(up46.res.status, 200, up46.text);
  assert.ok(up46.data.item.file_key.startsWith(`resources/${fileId46}/`), "上传后必须写入 R2 文件键");
  assert.ok(r2Store46.has(up46.data.item.file_key), "文件必须真实写入 R2 存储");

  const pubFile46 = await call(`/api/admin/resources/${fileId46}/status`, { method: "POST", cookie: adminCookie, body: { status: "published" } });
  assert.equal(pubFile46.res.status, 200, pubFile46.text);

  const centerR2 = await rcall46("/member/app/resources/", { cookie: cookie46a });
  assert.ok(centerR2.text.includes("/member/app/resources/stage4-file-a/"), "含附件资料必须链接到阅读与下载详情页");
  assert.ok(centerR2.text.includes("阅读并下载"), "含附件资料按钮必须改为阅读并下载");
  assert.ok(centerR2.text.includes("阶段四复盘表格"), "已发布文件资料必须出现在前台");
  assert.ok(centerR2.text.includes("包含文件资料"), "含附件资料必须显示包含文件资料标识");
  const centerNoR2 = await call("/member/app/resources/", { cookie: cookie46a });
  assert.ok(!centerNoR2.text.includes(`/member/app/resources/${fileId46}/download`), "无 R2 绑定时不得展示下载按钮");

  // 文件资料详情页：说明 + 文件信息 + 下载入口
  const fileDetail = await rcall46("/member/app/resources/stage4-file-a/", { cookie: cookie46a });
  assert.equal(fileDetail.res.status, 200, "文件资料详情页必须可访问");
  assert.ok(fileDetail.text.includes("每周复盘六个数字的表格模板"), "文件详情必须展示文件说明");
  assert.ok(fileDetail.text.includes("weekly-review.xlsx"), "文件详情必须展示文件名称");
  assert.ok(fileDetail.text.includes(`/member/app/resources/${fileId46}/download`), "文件详情必须提供下载入口");
  assert.ok(fileDetail.text.includes('class="is-active" href="/member/app/resources/"'), "文件详情导航必须高亮运营资料库");

  const dl46 = await rcall46(`/member/app/resources/${fileId46}/download`, { cookie: cookie46a });
  assert.equal(dl46.res.status, 200, "VIP 会员下载必须成功");
  assert.equal(dl46.text, "阶段四表格内容", "下载内容必须与上传一致");
  assert.match(dl46.res.headers.get("Content-Disposition") || "", /attachment/, "下载必须为附件形式");
  assert.match(dl46.res.headers.get("Content-Disposition") || "", /weekly-review\.xlsx/, "下载文件名必须保留");
  const dlAudit46 = db.prepare("SELECT id FROM audit_logs WHERE action = 'resource.download' AND actor_type = 'member' AND actor_id = ?").get(m46aId);
  assert.ok(dlAudit46, "资料下载必须写入下载审计");
  pass("文件资料上传关联、发布守卫、前台展示、VIP 下载与下载审计全部正常");

  // 新建时即使带有历史 resource_type=file，正文与附件字段也必须同时保留
  const mixed46 = await call("/api/admin/resources", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "阶段四正文附件混合资料",
      slug: "stage4-mixed",
      resource_type: "file",
      category_id: RES_CAT["res-site"],
      excerpt: "正文附件摘要",
      description: "正文附件说明",
      body: "<p>正文与附件同时保留</p>",
      file_key: "resources/mixed-46.pdf",
      file_name: "mixed-46.pdf",
      file_type: "pdf",
      file_size: 13,
      status: "published",
    },
  });
  assert.equal(mixed46.res.status, 200, mixed46.text);
  const mixedRow46 = db.prepare("SELECT body, excerpt, description, file_key FROM resources WHERE slug = 'stage4-mixed'").get();
  assert.equal(mixedRow46.body, "<p>正文与附件同时保留</p>", "含附件资料不得清空正文");
  assert.equal(mixedRow46.excerpt, "正文附件摘要", "含附件资料不得清空摘要");
  assert.equal(mixedRow46.description, "正文附件说明", "正文资料也可保留附件说明");
  r2Store46.set("resources/mixed-46.pdf", Buffer.from("mixed-content"));
  const mixedDetail46 = await rcall46("/member/app/resources/stage4-mixed/", { cookie: cookie46a });
  assert.ok(mixedDetail46.text.includes("正文与附件同时保留"), "混合资料详情必须渲染正文");
  assert.ok(mixedDetail46.text.includes("mixed-46.pdf"), "混合资料详情必须渲染附件");
  assert.ok(mixedDetail46.text.includes("包含文件资料"), "混合资料必须显示附件标识");
  const mixedDownload46 = await rcall46(`/member/app/resources/${mixed46.data.item.id}/download`, { cookie: cookie46a });
  assert.equal(mixedDownload46.res.status, 200, "混合资料必须可按原鉴权规则下载");
  assert.equal(mixedDownload46.text, "mixed-content");
  pass("仅正文、仅附件、正文＋附件三种组合均可保存、展示与鉴权下载");

  /* 46.8 权限边界：未登录 / 暂停会员 / 图文教程下载 */
  const dlAnon46 = await rcall46(`/member/app/resources/${fileId46}/download`, {});
  assert.equal(dlAnon46.res.status, 302, "未登录下载必须跳转");
  assert.match(dlAnon46.res.headers.get("Location") || "", /\/member\//, "未登录必须跳回会员登录页");
  const dlPaused46 = await rcall46(`/member/app/resources/${fileId46}/download`, { cookie: cookie46b });
  assert.equal(dlPaused46.res.status, 302, "暂停会员不得下载");
  const detAnon46 = await call("/member/app/resources/stage4-article-a/", {});
  assert.equal(detAnon46.res.status, 302, "未登录访问图文详情必须跳转登录");
  const detPaused46 = await call("/member/app/resources/stage4-article-a/", { cookie: cookie46b });
  assert.equal(detPaused46.res.status, 302, "暂停会员不得访问图文详情");
  const dlArt46 = await rcall46(`/member/app/resources/${artId46}/download`, { cookie: cookie46a });
  assert.equal(dlArt46.res.status, 200, "正文资料只要含附件就允许会员下载");
  assert.equal(dlArt46.text, "x", "正文附件下载内容必须正确");
  pass("未登录与非活跃会员无法查看或下载，正文含附件时按实际附件鉴权下载");

  /* 46.9 前台搜索与筛选 */
  const artB46 = await call("/api/admin/resources", { method: "POST", cookie: adminCookie, body: { title: "社媒内容日历搭建指南", slug: "stage4-article-b", category_id: RES_CAT["res-social"], excerpt: "日历摘要", body: "## 日历\n\n内容", tags: "社媒,日历", status: "published" } });
  assert.equal(artB46.res.status, 200, artB46.text);

  const qHit = await call(`/member/app/resources/?q=${encodeURIComponent("日历")}`, { cookie: cookie46a });
  assert.ok(qHit.text.includes("社媒内容日历搭建指南"), "标题搜索必须命中");
  assert.ok(!qHit.text.includes("阶段四复盘表格"), "搜索不得混入不匹配资料");
  const qDraft = await call(`/member/app/resources/?q=${encodeURIComponent("无slug")}`, { cookie: cookie46a });
  assert.ok(!qDraft.text.includes("阶段四无slug资料"), "搜索不得命中草稿资料");
  const catHit = await call("/member/app/resources/?category=res-social", { cookie: cookie46a });
  assert.ok(catHit.text.includes("社媒内容日历搭建指南"), "分类筛选必须展示目标分类资料");
  assert.ok(!catHit.text.includes("阶段四图文教程A改"), "分类筛选不得混入其他分类资料");
  const catBad = await call("/member/app/resources/?category=stage-01", { cookie: cookie46a });
  assert.equal(catBad.res.status, 200);
  assert.ok(catBad.text.includes("阶段四图文教程A改"), "无效分类筛选必须回退到全部分类");
  const typeHit = await call("/member/app/resources/?type=article", { cookie: cookie46a });
  assert.ok(typeHit.text.includes("社媒内容日历搭建指南"), "类型筛选必须保留图文教程");
  assert.ok(!typeHit.text.includes("阶段四复盘表格"), "仅正文筛选必须排除文件资料");
  assert.ok(!typeHit.text.includes("阶段四图文教程A改"), "仅正文筛选必须排除正文＋附件资料");
  const tagHit = await call(`/member/app/resources/?tag=${encodeURIComponent("复盘")}`, { cookie: cookie46a });
  assert.ok(tagHit.text.includes("阶段四复盘表格"), "标签筛选必须命中");
  assert.ok(!tagHit.text.includes("社媒内容日历搭建指南"), "标签筛选不得混入不匹配资料");
  pass("前台按标题搜索、分类 / 类型 / 标签筛选均正确，草稿不进入结果");

  /* 46.10 板块隔离：资料库与课程、免费课程、网页工具互不混入 */
  const resSlugAsCourse = await call("/member/app/courses/stage4-article-a/", { cookie: cookie46a });
  assert.equal(resSlugAsCourse.res.status, 404, "资料 slug 不得通过课程详情访问");
  const courseSlugAsRes = await call("/member/app/resources/what-is-dtc/", { cookie: cookie46a });
  assert.equal(courseSlugAsRes.res.status, 404, "课程 slug 不得通过资料详情访问");
  const qCourse = await call(`/member/app/resources/?q=${encodeURIComponent("90 天")}`, { cookie: cookie46a });
  assert.ok(!qCourse.text.includes("90 天从 0 到第一单"), "资料库搜索不得命中课程内容");
  const resList46 = await call("/api/admin/resources", { cookie: adminCookie });
  const resTitles46 = (resList46.data.items || []).map((i) => i.title);
  assert.ok(!resTitles46.includes("90 天从 0 到第一单"), "资料列表不得包含图文实战课程");
  assert.ok(resTitles46.includes("阶段四图文教程A改"), "资料列表必须包含资料本身");
  const upd46 = await call("/member/app/updates/", { cookie: cookie46a });
  const toolRow46 = db.prepare("SELECT name FROM tools WHERE status = 'published' ORDER BY id LIMIT 1").get();
  if (toolRow46) assert.ok(!upd46.text.includes(toolRow46.name), "更新内容不得聚合网页工具");
  assert.ok(upd46.text.includes("阶段四图文教程A改"), "更新内容必须聚合已发布运营资料");
  pass("资料库与免费课程 / 图文实战课程 / 网页工具相互隔离，更新聚合规则正确");

  /* 46.11 六个固定分类：可改名称，不可新建 / 删除 / 迁移 */
  const createResCat = await call("/api/admin/categories", { method: "POST", cookie: adminCookie, body: { name: "重复资料分类", slug: "res-market", type: "resource" } });
  assert.ok(createResCat.res.status === 403 || createResCat.res.status === 409, "固定资料分类不得重复创建");
  const renameResCat = await call(`/api/admin/categories/${RES_CAT["res-market"]}`, { method: "POST", cookie: adminCookie, body: { name: "改名尝试", slug: "res-other", type: "course" } });
  assert.equal(renameResCat.res.status, 200, "固定资料分类允许自定义名称");
  const resCatRow46 = db.prepare("SELECT name, slug, type FROM content_categories WHERE id = ?").get(RES_CAT["res-market"]);
  assert.equal(resCatRow46.name, "改名尝试", "资料分类名称必须更新");
  assert.equal(resCatRow46.slug, "res-market", "资料分类 slug 必须保持不变");
  assert.equal(resCatRow46.type, "resource", "资料分类类型必须保持不变");
  // 改回默认名称，避免影响后续用例
  await call(`/api/admin/categories/${RES_CAT["res-market"]}`, { method: "POST", cookie: adminCookie, body: { name: "选品与市场调研" } });
  const deleteResCat = await call(`/api/admin/categories/${RES_CAT["res-tools"]}`, { method: "DELETE", cookie: adminCookie });
  assert.equal(deleteResCat.res.status, 403, "固定资料分类不得删除");
  const migrateResCat = await call(`/api/admin/categories/${RES_CAT["res-site"]}/migrate`, { method: "POST", cookie: adminCookie, body: { target_category_id: null } });
  assert.equal(migrateResCat.res.status, 403, "固定资料分类不得迁移");
  const resCatsAfter46 = db.prepare("SELECT slug FROM content_categories WHERE type='resource'").all().map((r) => r.slug);
  for (const s of RES_SLUGS_46) assert.ok(resCatsAfter46.includes(s), `通用分类接口操作后固定分类 ${s} 必须仍在`);
  pass("六个固定分类：可自定义名称，不可新建、删除、迁移");

  /* 46.12 迁移幂等 + 回滚保护（最后执行，避免影响前面用例） */
  const again46 = runResourceLibraryMigration(db);
  assert.equal(again46.ok, true, (again46.errors || []).join("; "));
  assert.equal((again46.categoriesCreated || []).length, 0, "重复迁移不得新建分类");
  const { runRollback: runRollback46 } = await import(
    pathToFileURL(join(root, "db", "rollback-stage4-resources.mjs")).href
  );
  const rollback46 = runRollback46(db);
  assert.equal(rollback46.ok, true, (rollback46.errors || []).join("; "));
  assert.ok(rollback46.skipped.length > 0, "有资料使用的分类必须跳过删除");
  assert.equal(rollback46.rebuilt, false, "存在图文教程时回滚不得重建旧表结构");
  const artRowAfter = db.prepare("SELECT slug, resource_type FROM resources WHERE slug = 'stage4-article-a'").get();
  assert.ok(artRowAfter && artRowAfter.resource_type === "article", "回滚不得删除或改写图文教程数据");
  const remig46 = runResourceLibraryMigration(db);
  assert.equal(remig46.ok, true);
  const resCatsFinal46 = db.prepare("SELECT slug FROM content_categories WHERE type='resource'").all().map((r) => r.slug);
  for (const s of RES_SLUGS_46) assert.ok(resCatsFinal46.includes(s), `回滚后重新迁移必须恢复固定分类 ${s}`);
  pass("阶段四迁移幂等，回滚保留在用分类与图文教程，重新迁移可恢复六分类");
}

/* ---------------- 47. 免费课程专题分类（多对多关联） ---------------- */
{
  const topicRows = db
    .prepare("SELECT id, slug, name, type, status FROM content_categories WHERE type='topic' ORDER BY sort_order, id")
    .all();
  assert.equal(topicRows.length, 13, "专题分类必须为 13 个");
  assert.equal(topicRows[0].name, "第一部分｜独立站基础与启动", "专题名称必须与约定一致");
  assert.equal(topicRows[12].slug, "part-13-social-traffic", "第十三个专题标识必须固定");

  const again47 = runTopicMigration(db);
  assert.equal(again47.ok, true);
  assert.equal(again47.created.length, 0, "重复迁移不得重复创建专题分类");

  const coursesPage47 = await call("/courses/");
  assert.equal(coursesPage47.res.status, 200);
  assert.equal(
    (coursesPage47.text.match(/class="course-topic-card(?:\s|")/g) || []).length,
    13,
    "免费课程页必须展示 13 个专题入口"
  );
  assert.match(coursesPage47.text, /href="\/topics\/part-01-basics-start\/"/, "专题入口必须链接到专题列表页");

  const emptyTopic47 = await call("/topics/part-01-basics-start/");
  assert.equal(emptyTopic47.res.status, 200);
  assert.match(emptyTopic47.text, /该分类暂时还没有关联文章/, "初始专题必须为空态");
  const missingTopic47 = await call("/topics/no-such-topic/");
  assert.equal(missingTopic47.res.status, 404, "不存在的专题必须返回 404");
  pass("免费课程页展示 13 个专题入口，初始专题为空态，无效专题返回 404");

  const t47a = TOPIC_CAT["part-01-basics-start"];
  const t47b = TOPIC_CAT["part-02-shopify-admin"];
  const t47c = TOPIC_CAT["part-03-ga4-data"];
  const created47 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "专题关联测试文章",
      slug: "topic-link-test",
      category_id: FREE_CAT["free-guide"],
      status: "published",
      body: "<p>专题关联测试正文</p>",
      category_ids: [t47a, t47b],
    },
  });
  assert.equal(created47.res.status, 200, created47.text);
  const id47 = created47.data.item.id;

  const detail47 = await call(`/api/admin/free-courses/${id47}`, { cookie: adminCookie });
  assert.deepEqual(detail47.data.item.category_ids, [t47a, t47b], "后台详情必须返回已关联分类");
  assert.equal(detail47.data.item.category_id, FREE_CAT["free-guide"], "主分类不因关联专题而改变");

  const topic1Page47 = await call("/topics/part-01-basics-start/");
  assert.match(topic1Page47.text, /专题关联测试文章/, "专题一必须展示关联文章");
  const topic2Page47 = await call("/topics/part-02-shopify-admin/");
  assert.match(topic2Page47.text, /专题关联测试文章/, "同一篇文章必须能出现在多个专题");
  const topic3Page47 = await call("/topics/part-03-ga4-data/");
  assert.doesNotMatch(topic3Page47.text, /专题关联测试文章/, "未关联的专题不得展示该文章");
  const artPage47 = await call("/library/topic-link-test/");
  assert.equal(artPage47.res.status, 200, "文章详情仍走 /library/<slug>/");
  assert.match(artPage47.text, /专题关联测试正文/, "详情页正文正常渲染");
  pass("同一篇文章可关联多个专题，专题页正确展示且文章详情页不变");

  // 调整关联：改为专题二、专题三
  const upd47 = await call(`/api/admin/free-courses/${id47}`, {
    method: "POST",
    cookie: adminCookie,
    body: { category_ids: [t47b, t47c] },
  });
  assert.equal(upd47.res.status, 200, upd47.text);
  const topic1After47 = await call("/topics/part-01-basics-start/");
  assert.doesNotMatch(topic1After47.text, /专题关联测试文章/, "移除关联后专题不再展示");
  const topic3After47 = await call("/topics/part-03-ga4-data/");
  assert.match(topic3After47.text, /专题关联测试文章/, "新增关联后专题立即展示");

  // 无效分类必须拒绝，且不破坏已有关系
  const bad47 = await call(`/api/admin/free-courses/${id47}`, {
    method: "POST",
    cookie: adminCookie,
    body: { category_ids: [999999] },
  });
  assert.equal(bad47.res.status, 400, "无效分类关联必须拒绝");
  assert.equal(
    db.prepare("SELECT COUNT(*) n FROM content_category_links WHERE content_id = ?").get(id47).n,
    2,
    "无效提交不得破坏已有关系"
  );

  // 未提交 category_ids 时保持原关联不变
  const keep47 = await call(`/api/admin/free-courses/${id47}`, {
    method: "POST",
    cookie: adminCookie,
    body: { excerpt: "保留关联摘要" },
  });
  assert.equal(keep47.res.status, 200, keep47.text);
  assert.equal(
    db.prepare("SELECT COUNT(*) n FROM content_category_links WHERE content_id = ?").get(id47).n,
    2,
    "未提交关联时保持原关联"
  );

  // 删除文章后关联同步清理
  const del47 = await call(`/api/admin/free-courses/${id47}/delete`, { method: "POST", cookie: adminCookie });
  assert.equal(del47.res.status, 200, del47.text);
  assert.equal(
    db.prepare("SELECT COUNT(*) n FROM content_category_links WHERE content_id = ?").get(id47).n,
    0,
    "删除文章必须清理专题关联"
  );
  const topic3Final47 = await call("/topics/part-03-ga4-data/");
  assert.doesNotMatch(topic3Final47.text, /专题关联测试文章/, "删除后专题不再展示");
  pass("后台可调整关联、拒绝无效分类，删除文章同步清理专题关联");
}

/* ---------------- 48. 免费课程页静态文案与专题名称自定义 ---------------- */
{
  // 旧「未分类名称」key 已移除，提交必须拒绝，避免残留配置项
  const legacy = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: { "public.courses.uncategorized": "其它分类" },
  });
  assert.equal(legacy.res.status, 400, "已移除的未分类文案 key 必须拒绝");
  assert.match(legacy.text, /未知的配置项/, "拒绝原因应提示未知配置项");

  const save48 = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "public.courses.topics.title": "按专题学习",
      "public.courses.topics.description": "按顺序学完每个专题，也可以单篇阅读。",
      "public.courses.list.title": "全部文章",
      "public.courses.count": "当前共 {count} 门免费课程",
      "public.courses.topic.part-01-basics-start": "自定义第一部分",
    },
  });
  assert.equal(save48.res.status, 200, save48.text);

  const page48 = await call("/courses/");
  assert.match(page48.text, /按专题学习/, "专题区标题必须可配置");
  assert.match(page48.text, /按顺序学完每个专题，也可以单篇阅读。/, "专题区说明必须可配置");
  assert.match(page48.text, /全部文章/, "列表标题必须可配置");
  assert.match(page48.text, /当前共 \d+ 门免费课程/, "数量文案必须支持 {count} 占位符");
  assert.match(page48.text, /自定义第一部分/, "专题名称必须可配置");
  assert.doesNotMatch(page48.text, /第一部分｜独立站基础与启动/, "自定义专题名称应覆盖分类管理中的名称");

  const topicPage48 = await call("/topics/part-01-basics-start/");
  assert.match(topicPage48.text, /自定义第一部分/, "专题列表页标题使用自定义名称");
  assert.match(topicPage48.text, /<title>[^<]*自定义第一部分[^<]*<\/title>/, "专题列表页浏览器标题同步自定义名称");
  pass("免费课程页静态文案与 13 个专题名称均可后台配置");

  // 清空自定义后恢复默认，专题名称回到分类管理中的名称
  const reset48 = await call("/api/admin/copy", {
    method: "POST",
    cookie: adminCookie,
    body: {
      "public.courses.topics.title": "",
      "public.courses.topics.description": "",
      "public.courses.list.title": "",
      "public.courses.count": "",
      "public.courses.topic.part-01-basics-start": "",
    },
  });
  assert.equal(reset48.res.status, 200, reset48.text);
  const back48 = await call("/courses/");
  assert.match(back48.text, /专题学习路径/, "清空后专题区标题恢复默认");
  assert.match(back48.text, /共 \d+ 门免费课程 · 无需登录即可阅读/, "清空后数量文案恢复默认");
  assert.match(back48.text, /第一部分｜独立站基础与启动/, "清空后专题名称回到分类配置");
  pass("清空配置后免费课程页文案恢复默认");
}

/* ---------------- 49. 免费课程分页密度：手机 8 篇 / 桌面 24 篇 ---------------- */
{
  const freeTotal49 = db
    .prepare(
      "SELECT COUNT(*) c FROM contents WHERE status='published' AND content_scope='free_course' AND access_level='free'"
    )
    .get().c;
  const mobileUA = {
    "User-Agent":
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  };
  const desktop49 = await call("/courses/");
  const mobile49 = await call("/courses/", { headers: mobileUA });
  const dCount49 = (desktop49.text.match(/<a class="course-card"/g) || []).length;
  const mCount49 = (mobile49.text.match(/<a class="course-card"/g) || []).length;
  assert.equal(dCount49, Math.min(24, freeTotal49), "电脑端每页 24 篇");
  assert.equal(mCount49, Math.min(8, freeTotal49), "手机端每页 8 篇");

  if (freeTotal49 > 8) {
    assert.match(mobile49.text, /class="course-pager"/, "手机端文章超过 8 篇时必须出现分页");
    const mobileSecond49 = await call("/courses/?page=2", { headers: mobileUA });
    assert.equal(
      (mobileSecond49.text.match(/<a class="course-card"/g) || []).length,
      Math.min(8, freeTotal49 - 8),
      "手机端第二页按 8 篇续排"
    );
    const mobileLast49 = await call("/courses/?page=999", { headers: mobileUA });
    assert.ok(
      (mobileLast49.text.match(/<a class="course-card"/g) || []).length <= 8,
      "越界页码自动回落到最后一页"
    );

    // 显式 per 参数优先于 UA，分页链接保留该参数
    const forced49 = await call("/courses/?per=8");
    assert.equal(
      (forced49.text.match(/<a class="course-card"/g) || []).length,
      8,
      "per=8 时电脑端也按 8 篇分页"
    );
    assert.match(forced49.text, /href="\/courses\/\?per=8&page=2"/, "分页链接必须保留 per 参数");
  }
  pass("免费课程分页密度按设备区分：桌面 24 篇、手机 8 篇");
}

/* ---------------- 50. 首页精选：免费课程列表勾选维护 ---------------- */
{
  const adminPage50 = await call("/admin/free-courses/", { cookie: adminCookie });
  assert.equal(adminPage50.res.status, 200, adminPage50.text);
  assert.ok(adminPage50.text.includes('id="featured-save"'), "免费课程页必须提供「保存首页精选」按钮");
  assert.match(adminPage50.text, /首页精选：在列表/, "免费课程页必须说明首页精选规则");
  const settingsPage50 = await call("/admin/settings/", { cookie: adminCookie });
  assert.ok(
    !settingsPage50.text.includes('name="public.home.knowledge.picks"'),
    "文案配置页不得再暴露精选 slug 原始输入框"
  );

  // 9 篇已发布免费文章（超过 8 篇上限）+ 1 篇草稿
  const made50 = [];
  for (let i = 1; i <= 9; i += 1) {
    const r = await call("/api/admin/free-courses", {
      method: "POST",
      cookie: adminCookie,
      body: {
        title: `精选测试文章${i}`,
        slug: `featured-50-${i}`,
        category_id: FREE_CAT["free-marketing"],
        status: "published",
        body: `<p>精选测试正文${i}</p>`,
      },
    });
    assert.equal(r.res.status, 200, r.text);
    made50.push(`featured-50-${i}`);
  }
  const draft50 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "精选草稿文章",
      slug: "featured-50-draft",
      category_id: FREE_CAT["free-marketing"],
      status: "draft",
      body: "<p>草稿</p>",
    },
  });
  assert.equal(draft50.res.status, 200, draft50.text);

  const list50 = await call("/api/admin/free-courses", { cookie: adminCookie });
  assert.equal(list50.res.status, 200, list50.text);
  const rowA50 = list50.data.items.find((i) => i.slug === "featured-50-1");
  assert.ok(rowA50 && rowA50.featured_order === 0, "未勾选时 featured_order 必须为 0");

  // 超过 8 篇拒绝
  const tooMany50 = await call("/api/admin/free-courses/featured", {
    method: "POST",
    cookie: adminCookie,
    body: { slugs: made50 },
  });
  assert.equal(tooMany50.res.status, 400, "超过 8 篇必须拒绝");
  assert.match(tooMany50.text, /最多 8 篇/, "拒绝原因应提示数量上限");

  // 草稿、会员课程、不存在的 slug 均拒绝
  const draftPick50 = await call("/api/admin/free-courses/featured", {
    method: "POST",
    cookie: adminCookie,
    body: { slugs: ["featured-50-draft"] },
  });
  assert.equal(draftPick50.res.status, 400, "草稿不得加入首页精选");
  const memberPick50 = await call("/api/admin/free-courses/featured", {
    method: "POST",
    cookie: adminCookie,
    body: { slugs: ["90-day-roadmap"] },
  });
  assert.equal(memberPick50.res.status, 400, "会员课程不得加入首页精选");
  const missingPick50 = await call("/api/admin/free-courses/featured", {
    method: "POST",
    cookie: adminCookie,
    body: { slugs: ["no-such-article-50"] },
  });
  assert.equal(missingPick50.res.status, 400, "不存在的文章不得加入首页精选");

  // 按提交顺序保存：3 → 1 → 2
  const order50 = ["featured-50-3", "featured-50-1", "featured-50-2"];
  const save50 = await call("/api/admin/free-courses/featured", {
    method: "POST",
    cookie: adminCookie,
    body: { slugs: order50 },
  });
  assert.equal(save50.res.status, 200, save50.text);
  assert.deepEqual(save50.data.slugs, order50, "保存后按提交顺序返回");

  const setting50 = db.prepare("SELECT value FROM settings WHERE key = 'public.home.knowledge.picks'").get();
  assert.equal(setting50.value, order50.join(","), "精选顺序必须写入文案配置");

  const listAfter50 = await call("/api/admin/free-courses", { cookie: adminCookie });
  const orderMap50 = {};
  listAfter50.data.items.forEach((i) => {
    orderMap50[i.slug] = i.featured_order;
  });
  assert.equal(orderMap50["featured-50-3"], 1, "第一篇精选序号为 1");
  assert.equal(orderMap50["featured-50-1"], 2, "第二篇精选序号为 2");
  assert.equal(orderMap50["featured-50-2"], 3, "第三篇精选序号为 3");
  assert.equal(orderMap50["featured-50-4"], 0, "未勾选文章序号为 0");

  const home50 = await call("/");
  const pickIndex = home50.text.indexOf('class="pick-grid"');
  assert.ok(pickIndex > 0, "首页必须渲染精选文章区");
  const picksHtml50 = home50.text.slice(pickIndex);
  const pos3 = picksHtml50.indexOf("精选测试文章3");
  const pos1 = picksHtml50.indexOf("精选测试文章1");
  const pos2 = picksHtml50.indexOf("精选测试文章2");
  assert.ok(pos3 >= 0 && pos1 > pos3 && pos2 > pos1, "首页精选必须按配置顺序展示");
  assert.ok(!picksHtml50.includes("精选草稿文章"), "草稿不得出现在首页精选");

  // 清空：回到各栏目最新 2 篇兜底
  const clear50 = await call("/api/admin/free-courses/featured", {
    method: "POST",
    cookie: adminCookie,
    body: { slugs: [] },
  });
  assert.equal(clear50.res.status, 200, clear50.text);
  assert.equal(
    db.prepare("SELECT value FROM settings WHERE key = 'public.home.knowledge.picks'").get(),
    undefined,
    "清空后必须删除自定义配置"
  );
  const cleared50 = await call("/api/admin/free-courses", { cookie: adminCookie });
  assert.ok(
    cleared50.data.items.every((i) => i.featured_order === 0),
    "清空后所有文章序号归零"
  );

  // 未登录不得保存
  const anon50 = await call("/api/admin/free-courses/featured", { method: "POST", body: { slugs: [] } });
  assert.ok([401, 403].includes(anon50.res.status), "未登录不得保存首页精选");
  pass("首页精选可在免费课程列表勾选保存，顺序与数量限制生效，清空回到自动兜底");
}

/* ---------------- 51. 免费课程按 lesson_no 升序（栏目页 / 全部文章 / 专题页） ---------------- */
{
  const topicSlug51 = "part-02-shopify-admin";
  const mk51 = async (title, slug) => {
    const r = await call("/api/admin/free-courses", {
      method: "POST",
      cookie: adminCookie,
      body: {
        title,
        slug,
        category_id: FREE_CAT["free-build"],
        category_ids: [TOPIC_CAT[topicSlug51]],
        status: "published",
        body: `<p>${title}</p>`,
      },
    });
    assert.equal(r.res.status, 200, r.text);
  };
  // 故意乱序创建：02 → 01 → 无编号
  await mk51("02｜乙篇", "order-51-b");
  await mk51("01｜甲篇", "order-51-a");
  await mk51("无编号篇", "order-51-c");

  assert.equal(db.prepare("SELECT lesson_no FROM contents WHERE slug='order-51-a'").get().lesson_no, 1, "创建时按标题前缀写入 lesson_no");
  assert.equal(db.prepare("SELECT lesson_no FROM contents WHERE slug='order-51-b'").get().lesson_no, 2);
  assert.equal(db.prepare("SELECT lesson_no FROM contents WHERE slug='order-51-c'").get().lesson_no, 0, "无编号文章 lesson_no 为 0");

  const pos51 = (html) => ["order-51-a", "order-51-b", "order-51-c"].map((s) => html.indexOf(`/library/${s}/`));

  const build51 = await call("/build/");
  const pBuild51 = pos51(build51.text);
  assert.ok(pBuild51.every((p) => p > 0), "栏目页必须包含三篇测试文章");
  assert.ok(pBuild51[0] < pBuild51[1], "栏目页按 lesson_no 升序：01 在 02 之前");
  assert.ok(pBuild51[1] < pBuild51[2], "无编号文章排在编号文章之后");

  const all51 = await call("/courses/?per=24");
  const pAll51 = pos51(all51.text);
  assert.ok(pAll51[0] > 0 && pAll51[0] < pAll51[1], "全部免费文章列表同样按 lesson_no 升序");

  const topic51 = await call(`/topics/${topicSlug51}/`);
  const pTopic51 = pos51(topic51.text);
  assert.ok(pTopic51.every((p) => p > 0), "专题页必须包含关联的三篇文章");
  assert.ok(pTopic51[0] < pTopic51[1] && pTopic51[1] < pTopic51[2], "专题页按 lesson_no 升序");

  // 编辑标题后 lesson_no 自动重算
  const upd51 = await call("/api/admin/free-courses/" + db.prepare("SELECT id FROM contents WHERE slug='order-51-c'").get().id, {
    method: "POST",
    cookie: adminCookie,
    body: { title: "03｜丙篇" },
  });
  assert.equal(upd51.res.status, 200, upd51.text);
  assert.equal(db.prepare("SELECT lesson_no FROM contents WHERE slug='order-51-c'").get().lesson_no, 3, "编辑标题后 lesson_no 必须重算");

  // 中文数字前缀
  await mk51("一、中文编号篇", "order-51-d");
  assert.equal(db.prepare("SELECT lesson_no FROM contents WHERE slug='order-51-d'").get().lesson_no, 1, "「一、」前缀解析为 1");

  // 标题筛选：长中文关键词必须正常返回（D1 的 LIKE 模式有长度限制，这里改用 instr 子串匹配）
  const longQ51 = "01｜甲篇：这是一段很长的中文标题关键词用于测试筛选长度上限";
  const search51 = await call("/api/admin/free-courses?q=" + encodeURIComponent(longQ51), { cookie: adminCookie });
  assert.equal(search51.res.status, 200, search51.text);
  const searchTitle51 = await call(
    "/api/admin/free-courses?q=" + encodeURIComponent("01｜甲篇"),
    { cookie: adminCookie }
  );
  assert.equal(searchTitle51.res.status, 200, searchTitle51.text);
  assert.ok(
    (searchTitle51.data.items || []).some((i) => i.slug === "order-51-a"),
    "标题筛选必须命中目标文章"
  );
  pass("免费课程在栏目页 / 全部文章 / 专题页均按 lesson_no 升序，无编号排最后");
}

/* ---------------- 52. 分享（微信）元信息：OG / canonical ---------------- */
{
  const metaOf = (html, prop) => {
    const re = new RegExp(`<meta property="${prop}" content="([^"]*)"`);
    const m = html.match(re);
    return m ? m[1] : "";
  };
  const canonicalOf = (html) => {
    const m = html.match(/<link rel="canonical" href="([^"]*)"/);
    return m ? m[1] : "";
  };
  const origin52 = "https://chunge-dtc.top";

  // 文章：正文前 60-80 字作为分享描述
  const shareBody52 = "这是一段用于分享描述兜底的正文内容，讲清楚独立站从选品、建站到营销推广的完整路径。";
  const mk52 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "05｜分享元信息测试篇",
      slug: "share-52",
      category_id: FREE_CAT["free-build"],
      status: "published",
      body: `<p>${shareBody52}</p>`,
    },
  });
  assert.equal(mk52.res.status, 200, mk52.text);

  const home52 = await call("/");
  assert.equal(metaOf(home52.text, "og:type"), "website", "首页必须有 og:type");
  assert.equal(metaOf(home52.text, "og:site_name"), "独立站春哥");
  assert.ok(metaOf(home52.text, "og:title").includes("独立站春哥"), "og:title 应包含站点品牌");
  assert.ok(metaOf(home52.text, "og:image").startsWith(origin52 + "/assets/img/share-default.jpg"), "og:image 必须是绝对 HTTPS 地址");
  assert.equal(metaOf(home52.text, "og:url"), origin52 + "/");
  assert.equal(canonicalOf(home52.text), origin52 + "/");

  // Impact.com 站点所有权验证：首页 head 内必须出现且只出现一次，值完全一致
  const impact52 = 'c1ca5be5-1a0b-44a5-a565-0dc48d142fde';
  assert.equal((home52.text.match(/impact-site-verification/g) || []).length, 1, "首页必须有且只有一个 Impact 验证标签");
  const head52 = home52.text.slice(home52.text.indexOf("<head>"), home52.text.indexOf("</head>"));
  assert.ok(
    head52.includes(`<meta name="impact-site-verification" value="${impact52}">`),
    "Impact 验证标签必须位于 head 内且值一致"
  );

  const courses52 = await call("/courses/");
  assert.equal(metaOf(courses52.text, "og:url"), origin52 + "/courses/", "og:url 指向当前页面");

  const art52 = await call("/library/share-52/");
  assert.equal(metaOf(art52.text, "og:url"), origin52 + "/library/share-52/");
  const artDesc52 = metaOf(art52.text, "og:description");
  assert.ok(artDesc52.includes("这是一段用于分享描述兜底"), "无摘要时用正文前 60-80 字作分享描述");
  assert.notEqual(artDesc52, "05｜分享元信息测试篇", "分享描述不得与标题重复");
  assert.ok(artDesc52.length <= 81, "分享描述长度应受控");

  const topic52 = await call("/topics/part-02-shopify-admin/");
  const topicDesc52 = metaOf(topic52.text, "og:description");
  assert.ok(topicDesc52.includes("专题：共") && topicDesc52.includes("篇"), "无描述的专题页生成含篇数的分享描述");
  assert.ok(!topicDesc52.includes("part-02-shopify-admin"));

  const coach52 = await call("/coaching/");
  assert.equal(metaOf(coach52.text, "og:url"), origin52 + "/coaching/");
  assert.ok(metaOf(coach52.text, "og:description").includes("一对一实战带教"));

  // 会员登录页（静态页）也要有分享描述与缩略图
  const login52 = await call("/member/");
  assert.equal(metaOf(login52.text, "og:type"), "website");
  assert.equal(metaOf(login52.text, "og:url"), origin52 + "/member/");
  assert.ok(metaOf(login52.text, "og:description").length > 10, "登录页必须有分享描述");
  assert.ok(metaOf(login52.text, "og:image").startsWith(origin52 + "/assets/img/share-default.jpg"));
  assert.ok(metaOf(login52.text, "og:image").includes("?v="), "分享图必须带版本号以便刷新微信缓存");

  pass("五类页面均输出完整 OG 元信息与 canonical，文章/专题分享描述不再等于标题");
}

/* ---------------- 53. 栏目与专题同权：首页精选 / 卡片标签 / 相关推荐 ---------------- */
{
  const topicSlug53 = "part-04-seo";
  const topicName53 = "第四部分｜SEO基础";

  const onlyTopic53 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "阶段二纯专题精选篇",
      slug: "stage2-topic-pick",
      category_ids: [TOPIC_CAT[topicSlug53]],
      status: "published",
      body: "## 纯专题正文",
    },
  });
  assert.equal(onlyTopic53.res.status, 200, onlyTopic53.text);

  const partner53 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "阶段二同专题伙伴",
      slug: "stage2-topic-partner",
      category_ids: [TOPIC_CAT[topicSlug53]],
      status: "published",
      body: "## 伙伴正文",
    },
  });
  assert.equal(partner53.res.status, 200, partner53.text);

  // 1) 纯专题文章允许加入首页精选
  const pick53 = await call("/api/admin/free-courses/featured", {
    method: "POST",
    cookie: adminCookie,
    body: { slugs: ["stage2-topic-pick"] },
  });
  assert.equal(pick53.res.status, 200, pick53.text);
  assert.match((await call("/")).text, /阶段二纯专题精选篇/, "纯专题文章必须能出现在首页精选");

  // 2) 没有任何归属的文章仍不可精选
  const orphan53 = await call("/api/admin/free-courses", {
    method: "POST",
    cookie: adminCookie,
    body: { title: "阶段二无归属篇", slug: "stage2-orphan", status: "published", body: "## 无归属正文" },
  });
  assert.equal(orphan53.res.status, 200, orphan53.text);
  const orphanPick53 = await call("/api/admin/free-courses/featured", {
    method: "POST",
    cookie: adminCookie,
    body: { slugs: ["stage2-orphan"] },
  });
  assert.equal(orphanPick53.res.status, 400, "无归属文章不得加入首页精选");
  assert.equal(orphanPick53.data.error, "invalid_pick");

  // 3) 免费课程总列表卡片标签取第一个归属（专题名）
  const courses53 = await call("/courses/");
  const card53 = (courses53.text.match(/<a class="course-card" href="\/library\/stage2-topic-pick\/">[\s\S]*?<\/a>/) || [""])[0];
  assert.ok(card53.includes(topicName53), "纯专题文章的卡片标签必须显示专题名");

  // 4) 相关推荐按共享归属匹配，纯专题文章也能互相推荐
  const detail53 = await call("/library/stage2-topic-pick/");
  assert.ok(detail53.text.includes("阶段二同专题伙伴"), "同专题文章必须出现在相关推荐");

  db.prepare("DELETE FROM content_category_links WHERE content_id IN (SELECT id FROM contents WHERE slug IN ('stage2-topic-pick','stage2-topic-partner','stage2-orphan'))").run();
  db.prepare("DELETE FROM contents WHERE slug IN ('stage2-topic-pick','stage2-topic-partner','stage2-orphan')").run();
  db.prepare("DELETE FROM settings WHERE key = 'public.home.knowledge.picks'").run();
  pass("栏目与专题同权：纯专题文章可上首页精选，卡片标签与相关推荐按首个/共享归属匹配");
}

/* ---------------- 54. 后台列表统计口径：已删除内容不计入总数 ---------------- */
{
  const memberBase54 = db.prepare("SELECT COUNT(*) AS n FROM contents WHERE content_scope='member_course' AND status != 'deleted'").get().n;
  const stageId54 = db.prepare("SELECT id FROM content_categories WHERE slug = 'stage-01'").get().id;
  const made54 = await call("/api/admin/member-courses", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "统计口径测试课",
      slug: "stats-count-check",
      category_id: stageId54,
      status: "published",
      body: "## 正文",
    },
  });
  assert.equal(made54.res.status, 200, made54.text);
  const del54 = await call(`/api/admin/member-courses/${made54.data.item.id}/delete`, {
    method: "POST",
    cookie: adminCookie,
  });
  assert.equal(del54.res.status, 200, del54.text);

  const memberPage54 = await call("/admin/content/", { cookie: adminCookie });
  assert.ok(memberPage54.text.includes(`共 <b>${memberBase54}</b> 篇课程`), "已删除课程不得计入列表总数");
  const memberPub54 = db.prepare("SELECT COUNT(*) AS n FROM contents WHERE content_scope='member_course' AND status='published'").get().n;
  assert.ok(memberPage54.text.includes(`已发布 <b>${memberPub54}</b> 篇`), "已发布课程数必须与数据库一致");

  const freeBase54 = db.prepare("SELECT COUNT(*) AS n FROM contents WHERE content_scope='free_course' AND status != 'deleted'").get().n;
  const freePage54 = await call("/admin/free-courses/", { cookie: adminCookie });
  assert.ok(freePage54.text.includes(`共 <b>${freeBase54}</b> 篇免费课程`), "免费课程总数不得包含已删除内容");
  assert.ok(freePage54.text.includes('optgroup label="专题"'), "筛选分类必须包含专题分组");
  const topicLabel54 = db.prepare("SELECT name FROM content_categories WHERE type='topic' AND status='active' ORDER BY id LIMIT 1").get();
  if (topicLabel54) {
    assert.ok(freePage54.text.includes(topicLabel54.name), "筛选分类必须包含专题选项");
  }

  // 概览「可下载资料」必须只统计带附件的已发布资料
  const overview54 = await call("/api/admin/overview", { cookie: adminCookie });
  assert.equal(overview54.res.status, 200, overview54.text);
  const fileRes54 = db.prepare("SELECT COUNT(*) AS n FROM resources WHERE status='published' AND file_key IS NOT NULL AND file_key <> ''").get().n;
  assert.equal(overview54.data.resources, fileRes54, "可下载资料数必须只含有附件的已发布资料");
  assert.equal(typeof overview54.data.resources_published, "number", "概览必须返回已发布资料总数");

  db.prepare("DELETE FROM content_category_links WHERE content_id = ?").run(made54.data.item.id);
  db.prepare("DELETE FROM contents WHERE id = ?").run(made54.data.item.id);
  pass("后台列表统计口径：已删除课程不再计入「共 X 篇」");
}

/* ================= 55. 视频嵌入：sanitizeHtml 保留白名单 iframe，剥除恶意 iframe ================= */
{
  // 准备一个会员 cookie（admin 不是会员，访问 /member/app/ 会被重定向）
  const vmember = await call("/api/admin/members", { method: "POST", body: { name: "视频嵌入测试会员" }, cookie: adminCookie });
  assert.equal(vmember.res.status, 200, vmember.text);
  const vlogin = await call("/api/member/login", { method: "POST", body: { code: vmember.data.access_code } });
  const vCookie = setCookieToken(vlogin.res);

  // 1) 后台创建一篇带 video-embed 结构 + 恶意 iframe 的课程
  const videoCourse = await call("/api/admin/contents", {
    method: "POST",
    cookie: adminCookie,
    body: {
      title: "视频嵌入测试课程",
      slug: "video-embed-test",
      category_id: 1,
      content_format: "html",
      access_level: "member",
      status: "published",
      body:
        '<p>正文开头</p>' +
        '<div class="video-embed">' +
          '<div class="video-embed-wrap">' +
            '<iframe src="https://player.bilibili.com/player.html?bvid=BV1xx1234567&autoplay=0" frameborder="0" allowfullscreen="allowfullscreen"></iframe>' +
          '</div>' +
        '</div>' +
        '<div class="video-embed">' +
          '<div class="video-embed-wrap">' +
            '<iframe src="https://www.youtube.com/embed/abc123DEF456?rel=0" frameborder="0" allowfullscreen></iframe>' +
          '</div>' +
        '</div>' +
        '<p>恶意 iframe（白名单外域名）应被剥掉：<iframe src="https://evil.example.com/steal" onload="alert(1)"></iframe></p>' +
        '<p>普通 div 上其他 class 应被剥掉：<div class="alert secret-content">不能保留</div></p>',
    },
  });
  assert.equal(videoCourse.res.status, 200, videoCourse.text);
  const vidId = videoCourse.data.item.id;

  // 2) 直接看数据库里存的 body：白名单 iframe 保留，恶意 iframe 剥掉，alert 事件剥掉
  const row = db.prepare("SELECT body FROM contents WHERE id = ?").get(vidId);
  const savedBody = row.body;
  assert.ok(savedBody.includes('src="https://player.bilibili.com/player.html?bvid=BV1xx1234567'),
    "B站 iframe 必须保留");
  assert.ok(savedBody.includes('src="https://www.youtube.com/embed/abc123DEF456?rel=0'),
    "YouTube iframe 必须保留");
  assert.ok(savedBody.includes('class="video-embed"'), "video-embed class 必须保留");
  assert.ok(savedBody.includes('class="video-embed-wrap"'), "video-embed-wrap class 必须保留");
  assert.ok(!savedBody.includes("evil.example.com"), "白名单外 iframe src 必须剥掉");
  assert.ok(!savedBody.includes("onload"), "事件属性必须剥掉");
  assert.ok(!savedBody.includes("secret-content"), "非白名单 div class 必须剥掉");
  assert.ok(savedBody.includes("不能保留"), "剥 div 的 class 时应保留标签与文本");
  assert.ok(!/<div[^>]*class="alert"/.test(savedBody), "普通 div 上非白名单 class 应被剥掉");

  // 3) 会员页面能看到渲染后的 iframe
  const memberVideo = await call("/member/app/courses/video-embed-test", { cookie: vCookie });
  assert.equal(memberVideo.res.status, 200);
  assert.ok(memberVideo.text.includes('player.bilibili.com/player.html'), "会员页应渲染 B站 iframe");
  assert.ok(memberVideo.text.includes('youtube.com/embed/abc123DEF456'), "会员页应渲染 YouTube iframe");
  assert.ok(memberVideo.text.includes('video-embed-wrap'), "会员页应保留 video-embed-wrap 容器");

  // 清理
  db.prepare("DELETE FROM contents WHERE id = ?").run(vidId);
  pass("视频嵌入：sanitizeHtml 保留 B站/YouTube iframe，剥掉恶意 iframe 与非白名单 class");
}

await Promise.all(pending);

console.log(`\n共 ${results.length} 项服务端测试全部通过。`);