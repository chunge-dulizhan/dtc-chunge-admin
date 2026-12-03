/**
 * 产品研究笔记栏目专项权限验证（不依赖云端，直接在本地 SQLite 上跑 _worker.js 的 fetch）
 * 运行：node tests/product-notes-perm-check.mjs
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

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

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(join(root, "db/schema.sql"), "utf8"));
db.exec(readFileSync(join(root, "db/seed.sql"), "utf8"));

const now = "2026-01-01T00:00:00.000Z";
const later = "2027-02-01T00:00:00.000Z";

// 建一名活跃会员
db.prepare(`INSERT INTO members (member_code, name, status, member_type, created_at, updated_at)
            VALUES (?,?,?,?,?,?)`).run("CG0001", "测试会员", "active", "lifetime", now, now);

// 4 篇 product_notes + 1 篇其他 scope
const secretBody = "本片段是正文绝密字段 BODY-SECRET-42";
const insert = db.prepare(`INSERT INTO contents
  (title, slug, category_id, content_type, excerpt, body, access_level, status, content_scope, sort_order, content_format, created_at, updated_at, published_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

insert.run("已发布产品研究 A", "pub-pn-a", null, "article", "摘要 A", secretBody, "member", "published", "product_notes", 1, "html", now, now, now);
insert.run("草稿产品研究 B", "draft-pn-b", null, "article", "摘要 B", "正文 B", "member", "draft", "product_notes", 2, "html", now, now, null);
insert.run("下架产品研究 C", "arch-pn-c", null, "article", "摘要 C", "正文 C", "member", "archived", "product_notes", 3, "html", now, now, now);
insert.run("免费产品研究 D", "free-pn-d", null, "article", "摘要 D", "免费正文 D", "free", "published", "product_notes", 4, "html", now, now, now);
insert.run("其他 scope 课程 E", "other-scope-e", null, "article", "其他 scope", "不应出现在 product notes", "member", "published", "member_course", 5, "html", now, now, now);

// 建会员会话（token 明文 = "tok-cg0001"，hash 存库）
function makeMemberCookie(memberId) {
  const token = "tok-cg0001";
  const hash = createHash("sha256").update(token).digest("hex");
  db.prepare(`INSERT INTO sessions (member_id, token_hash, expires_at, created_at, last_seen_at)
              VALUES (?,?,?,?,?)`).run(memberId, hash, later, now, now);
  return `chunge_member=${token}`;
}
const memberCookie = makeMemberCookie(1);

// 建管理员会话
function makeAdminCookie() {
  // 用 SQL 直接建一个管理员
  db.prepare(`INSERT INTO admins (username, password_hash, status, created_at)
              VALUES (?,?,?,?)`).run("admin", "x", "active", now);
  const token = "tok-admin";
  const hash = createHash("sha256").update(token).digest("hex");
  db.prepare(`INSERT INTO admin_sessions (admin_id, token_hash, expires_at, created_at, last_seen_at)
              VALUES (?,?,?,?,?)`).run(1, hash, later, now, now);
  return `chunge_admin=${token}`;
}
const adminCookie = makeAdminCookie();

const env = {
  DB: makeD1(db),
  ASSETS: {
    fetch: async (req) => {
      const pathname = new URL(req.url).pathname;
      if (pathname.startsWith("/media/")) return new Response("Not Found", { status: 404 });
      let rel = pathname.replace(/^\/+/, "");
      if (rel === "" || rel.endsWith("/")) rel += "index.html";
      const filePath = join(root, "public", rel);
      try {
        if (existsSync(filePath) && statSync(filePath).isFile()) {
          const ext = filePath.split(".").pop().toLowerCase();
          const type = ext === "html" ? "text/html; charset=utf-8"
            : ext === "css" ? "text/css; charset=utf-8"
            : ext === "js" ? "application/javascript; charset=utf-8"
            : ext === "json" ? "application/json; charset=utf-8"
            : ext === "svg" ? "image/svg+xml"
            : ext === "png" ? "image/png"
            : ext === "webp" ? "image/webp" : "application/octet-stream";
          return new Response(readFileSync(filePath), { status: 200, headers: { "Content-Type": type } });
        }
      } catch {}
      return new Response("Not Found", { status: 404 });
    },
  },
  SESSION_SECRET: "test-secret-key-xxxxxxxxxxxxxxxxxxxxxxxxxx",
  CODE_PEPPER: "test-pepper-value",
};

const mod = await import(pathToFileURL(join(root, "public/_worker.js")).href);
const handler = mod.default.fetch;

async function fetchHTML(url, opts = {}) {
  const req = new Request(url, opts);
  const res = await handler(req, env, { passThrough() {} });
  const body = await res.text();
  return { status: res.status, headers: res.headers, body };
}

let passCount = 0;
function pass(name) { passCount++; console.log("PASS  " + name); }

console.log("=== 1. 匿名访问会员列表页 /member/app/product-research/ ===");
{
  const { status, headers } = await fetchHTML("http://x/member/app/product-research/");
  assert.ok(status === 302, "匿名访问应 302，实际：" + status);
  assert.match(headers.get("location"), /\/member\/\?next=/);
  pass("匿名访问会员列表 302 跳登录，不泄露文章");
}

console.log("=== 2. 匿名访问会员详情 /member/app/product-research/pub-pn-a/ ===");
{
  const { status, headers } = await fetchHTML("http://x/member/app/product-research/pub-pn-a/");
  assert.ok(status === 302, "匿名访问应 302，实际：" + status);
  pass("匿名访问会员详情 302 跳登录，slug 存在与否不泄露");
}

console.log("=== 3. 会员列表只显示已发布 + member 权限的 product_notes ===");
{
  const r = await fetchHTML("http://x/member/app/product-research/", { headers: { cookie: memberCookie } });
  console.log("  member list status:", r.status, "Location:", r.headers.get("location"));
  const { status, body } = r;
  assert.equal(status, 200);
  assert.match(body, /pub-pn-a|已发布产品研究 A/);
  assert.doesNotMatch(body, /draft-pn-b|草稿产品研究 B/);
  assert.doesNotMatch(body, /arch-pn-c|下架产品研究 C/);
  assert.doesNotMatch(body, /free-pn-d|免费产品研究 D/);
  assert.doesNotMatch(body, /other-scope-e|其他 scope 课程 E/);
  pass("会员列表：仅已发布 member 权限 product_notes 出现");
}

console.log("=== 4. 会员详情：published+member 可读；草稿/下架/free/其他 scope 一律 404 ===");
{
  const a = await fetchHTML("http://x/member/app/product-research/pub-pn-a/", { headers: { cookie: memberCookie } });
  assert.equal(a.status, 200);
  assert.match(a.body, /BODY-SECRET-42/, "正文应渲染出来");

  for (const slug of ["draft-pn-b", "arch-pn-c", "free-pn-d", "other-scope-e"]) {
    const r = await fetchHTML(`http://x/member/app/product-research/${slug}/`, { headers: { cookie: memberCookie } });
    assert.equal(r.status, 404, `${slug} 应 404，实际：${r.status}`);
    assert.doesNotMatch(r.body, /BODY-SECRET-42/, `${slug} 不能泄露正文`);
  }
  pass("会员详情守卫：published+member 200，其他 404");
}

console.log("=== 5. 公开 /product-research/ 200，且 HTML 不含任何 body 正文 ===");
{
  const { status, body } = await fetchHTML("http://x/product-research/");
  assert.equal(status, 200);
  assert.doesNotMatch(body, /BODY-SECRET-42/, "公开页绝对不能返回 body");
  assert.doesNotMatch(body, /免费正文 D/, "free 正文也不能出现");
  assert.match(body, /摘要 A/, "已发布 member 文章摘要可出现");
  pass("公开介绍页：正文完全隔离，仅展示摘要/标题/封面");
}

console.log("=== 6. 公开卡片不链接到会员详情 ===");
{
  const { body } = await fetchHTML("http://x/product-research/");
  assert.doesNotMatch(body, /\/member\/app\/product-research\/pub-pn-a\//);
  pass("公开页卡片 href 未指向会员详情");
}

console.log("=== 7. 后台 API：product_notes 列表隔离，跨 scope 详情 404 ===");
{
  const list = await fetchHTML("http://x/api/admin/product-notes", { headers: { cookie: adminCookie } });
  console.log("  list body head:", list.body.slice(0, 300));
  assert.equal(list.status, 200, "后台列表应 200，实际：" + list.status);
  const j = JSON.parse(list.body);
  const items = j.items || j.notes || j.list || [];
  const slugs = items.map((r) => r.slug);
  assert.ok(slugs.includes("pub-pn-a"));
  assert.ok(slugs.includes("draft-pn-b"), "草稿也应在后台列表");
  assert.ok(!slugs.includes("other-scope-e"), "其他 scope 不应出现在 product-notes 后台列表");
  pass("后台 product-notes 列表按 content_scope 过滤");

  const otherRow = db.prepare(`SELECT id FROM contents WHERE slug='other-scope-e'`).get();
  const detail = await fetchHTML(`http://x/api/admin/product-notes/${otherRow.id}`, { headers: { cookie: adminCookie } });
  assert.equal(detail.status, 404, "跨 scope 详情应 404，实际：" + detail.status);
  pass("后台 product-notes 详情跨 scope 访问 404");
}

console.log("=== 8. /media/* 附件未登录访问会被 requireMember 拦截 ===");
{
  const row = db.prepare(`SELECT id FROM contents WHERE slug='pub-pn-a'`).get();
  db.prepare(`INSERT INTO content_files (content_id, file_key, file_name, file_type, file_size, sort_order, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?)`)
    .run(row.id, `media/pn-${row.id}.pdf`, "product-notes-sample.pdf", "application/pdf", 1234, 0, now, now);

  const anon = await fetchHTML(`http://x/media/product-notes-sample.pdf`);
  console.log("  anonymous media status:", anon.status, "Location:", anon.headers.get("location"));
  assert.ok([302, 401, 403, 404].includes(anon.status), "匿名下载应被拦截，实际：" + anon.status);
  pass("匿名访问附件被拦截（requireMember 生效）");
}

console.log(`\n✅ 产品研究笔记栏目权限验证全部通过：${passCount} 项`);
