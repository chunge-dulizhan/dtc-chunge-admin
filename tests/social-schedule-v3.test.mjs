/**
 * 社媒内容策划工作台 · 第三阶段测试
 * 运行：node tests/social-schedule-v3.test.mjs
 *
 * 覆盖：V3 迁移/回填/回滚、排期 CRUD、暂存区、防重、取消/软删除后重建、
 *       多排期、发布记录、并发防重、双会员隔离、分类与制作形式字段。
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const PEPPER = "test-pepper";

const { runMigration: runV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v1.mjs")).href);
const { runMigrationV2: runV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v2.mjs")).href);
const { runMigrationV3: runV3 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v3.mjs")).href);
const { runMigrationV4: runV4 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v4.mjs")).href);
const { runMigrationBrandV1: runBrandV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-v1.mjs")).href);
const { runMigrationBrandDnaV1: runBrandDnaV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v1.mjs")).href);
const { runMigrationBrandDnaV2: runBrandDnaV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v2.mjs")).href);
const { runMigrationProductFactsV1: runProductFactsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-products-facts-v1.mjs")).href);
const { runRollbackV3: rollbackV3 } = await import(pathToFileURL(join(root, "db", "rollback-social-studio-v3.mjs")).href);
const worker = (await import(pathToFileURL(join(root, "public", "_worker.js")).href)).default;
const schemaSql = readFileSync(join(root, "db", "schema.sql"), "utf8");

function makeD1(db) {
  return {
    prepare(sql) {
      const attach = (args) => ({
        sql, args,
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
          return { success: true, meta: { changes: r.changes } };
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

function sha256(text) { return createHash("sha256").update(text, "utf8").digest("hex"); }

/* ---------------- 独立库：历史回填 ---------------- */
const histDb = new DatabaseSync(":memory:");
histDb.exec(schemaSql);
assert.equal(runV1(histDb).ok, true);
assert.equal(runV2(histDb).ok, true);
const nowHist = new Date().toISOString();
const histMember = histDb.prepare("INSERT INTO members (member_code,name,status,member_type,created_at,updated_at) VALUES ('CG9201','回填会员','active','lifetime',?,?) RETURNING id").get(nowHist, nowHist).id;
histDb.prepare(
  "INSERT INTO social_posts (member_id,topic_id,product_id,platform,content_type,title,caption,status,publish_date,publish_time,timezone,created_at,updated_at) VALUES (?,NULL,NULL,'instagram','carousel','历史图文','历史正文','draft','2026-11-20','09:30','Asia/Shanghai',?,?)"
).run(histMember, nowHist, nowHist);
histDb.prepare(
  "INSERT INTO social_posts (member_id,topic_id,product_id,platform,content_type,title,caption,status,created_at,updated_at) VALUES (?,NULL,NULL,'tiktok','video','无日期文案','正文','draft',?,?)"
).run(histMember, nowHist, nowHist);
histDb.prepare(
  "INSERT INTO social_posts (member_id,topic_id,product_id,platform,content_type,title,caption,status,publish_date,created_at,updated_at) VALUES (?,NULL,NULL,'facebook','post','已删除文案','正文','deleted','2026-11-21',?,?)"
).run(histMember, nowHist, nowHist);
histDb.prepare(
  "INSERT INTO social_posts (member_id,topic_id,product_id,platform,content_type,title,caption,status,publish_date,created_at,updated_at) VALUES (?,NULL,NULL,'tiktok','post','非法日期文案','正文','draft','2026-13-40',?,?)"
).run(histMember, nowHist, nowHist);

const v3Hist = runV3(histDb);
assert.equal(v3Hist.ok, true);
assert.equal(v3Hist.schedulesBackfilled, 1);
const v3HistAgain = runV3(histDb);
assert.equal(v3HistAgain.ok, true);
assert.equal(v3HistAgain.schedulesBackfilled, 0);
assert.equal(histDb.prepare("SELECT COUNT(*) AS n FROM social_post_schedules").get().n, 1);
const backfilled = histDb.prepare("SELECT * FROM social_post_schedules").get();
assert.equal(backfilled.scheduled_date, "2026-11-20");
assert.equal(backfilled.scheduled_time, "09:30");
assert.equal(backfilled.status, "planned");
assert.equal(histDb.prepare("SELECT content_format FROM social_posts WHERE title='历史图文'").get().content_format, "carousel");
assert.equal(histDb.prepare("SELECT content_format FROM social_posts WHERE title='无日期文案'").get().content_format, "product_video");

/* ---------------- 主库 ---------------- */
const rawDb = new DatabaseSync(":memory:");
rawDb.exec(schemaSql);
assert.equal(runV1(rawDb).ok, true);
assert.equal(runV2(rawDb).ok, true);
assert.equal(runV3(rawDb).ok, true);
assert.equal(runV4(rawDb).ok, true);
assert.equal(runBrandV1(rawDb).ok, true);
assert.equal(runBrandDnaV1(rawDb).ok, true);
assert.equal(runProductFactsV1(rawDb).ok, true);
assert.equal(runBrandDnaV2(rawDb).ok, true);

const db = makeD1(rawDb);
const env = { DB: db, CODE_PEPPER: PEPPER };
const ctx = { waitUntil() {} };

function createMember(code, name) {
  const now = new Date().toISOString();
  return rawDb.prepare(
    "INSERT INTO members (member_code,name,status,member_type,created_at,updated_at) VALUES (?,?,'active','lifetime',?,?) RETURNING id"
  ).get(code, name, now, now).id;
}
function createSession(memberId) {
  const token = randomBytes(24).toString("hex");
  const now = new Date().toISOString();
  rawDb.prepare("INSERT INTO sessions (member_id,token_hash,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)")
    .run(memberId, sha256(token), new Date(Date.now() + 86400000).toISOString(), now, now);
  return token;
}
async function call(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers.Cookie = `chunge_member=${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await worker.fetch(
    new Request("https://example.com" + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined }),
    env, ctx
  );
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

let passed = 0;
function ok(name) { passed++; console.log("  ✓ " + name); }

console.log("\n=== 1. V3 迁移结构 ===");
{
  const tables = rawDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  assert.ok(tables.includes("social_post_schedules"));
  const scheduleCols = rawDb.prepare("PRAGMA table_info(social_post_schedules)").all().map((c) => c.name);
  ["member_id", "post_id", "scheduled_date", "scheduled_time", "timezone", "status", "published_at", "published_url", "external_post_id", "note", "publish_note", "deleted_at"].forEach((c) => assert.ok(scheduleCols.includes(c), c));
  const topicCols = rawDb.prepare("PRAGMA table_info(social_topics)").all().map((c) => c.name);
  const postCols = rawDb.prepare("PRAGMA table_info(social_posts)").all().map((c) => c.name);
  ["content_category", "content_format"].forEach((c) => assert.ok(topicCols.includes(c) && postCols.includes(c)));
  const indexes = rawDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
  ["uq_social_schedules_slot", "idx_social_schedules_calendar", "idx_social_schedules_post"].forEach((i) => assert.ok(indexes.includes(i), i));
  ok("V3 表、字段与索引完整");
  const again = runV3(rawDb);
  assert.equal(again.ok, true);
  assert.equal(again.applied.length, 0);
  ok("V3 迁移可重复执行");
}

console.log("\n=== 2. 分类/制作形式与文案生成 ===");
const memberA = createMember("CG9101", "排期会员 A");
const memberB = createMember("CG9102", "排期会员 B");
const tokenA = createSession(memberA);
const tokenB = createSession(memberB);
let productId, topicId, postIds = {};
{
  const p = await call("/api/member/social/products", { method: "POST", token: tokenA, body: { title: "排期测试产品", selling_points: "轻量,防漏" } });
  assert.equal(p.status, 201);
  productId = p.json.item.id;
  const t = await call("/api/member/social/topics", {
    method: "POST", token: tokenA,
    body: { product_id: productId, title: "排期测试选题", direction: "节日场景", platforms: ["instagram", "facebook", "tiktok"], content_type: "carousel", content_category: "promotion", content_format: "carousel", audience: "养宠人群" },
  });
  assert.equal(t.status, 201);
  topicId = t.json.item.id;
  assert.equal(t.json.item.content_category, "promotion");
  assert.equal(t.json.item.content_format, "carousel");
  await call(`/api/member/social/topics/${topicId}/generate-posts`, { method: "POST", token: tokenA, body: {} });
  const list = await call(`/api/member/social/posts?topic_id=${topicId}&page_size=50`, { token: tokenA });
  list.json.items.forEach((p2) => (postIds[p2.platform] = p2));
  assert.equal(list.json.total, 3);
  assert.equal(postIds.instagram.content_category, "promotion");
  assert.equal(postIds.tiktok.content_format, "carousel");
  ok("选题分类/形式写入并生成到三平台文案");

  const p2 = await call(`/api/member/social/posts/${postIds.facebook.id}`, { method: "PATCH", token: tokenA, body: { content_category: "engagement", content_format: "reels" } });
  assert.equal(p2.json.item.content_category, "engagement");
  assert.equal(p2.json.item.content_format, "reels");
  ok("平台文案可独立修改分类与形式");
}

console.log("\n=== 3. 暂存区 ===");
{
  const stash = await call("/api/member/social/schedules/stash?page_size=50", { token: tokenA });
  assert.equal(stash.json.total, 3);
  ok("无排期文案进入暂存区");
  const filtered = await call("/api/member/social/schedules/stash?platform=instagram&content_category=promotion&page_size=50", { token: tokenA });
  assert.equal(filtered.json.total, 1);
  ok("暂存区支持平台与分类筛选");
}

console.log("\n=== 4. 创建排期与防重 ===");
let igS1, igS2, igS3;
{
  const s1 = await call("/api/member/social/schedules", { method: "POST", token: tokenA, body: { post_id: postIds.instagram.id, scheduled_date: "2026-12-08", scheduled_time: "10:00", timezone: "Asia/Shanghai", note: "首条" } });
  assert.equal(s1.status, 201);
  igS1 = s1.json.item.id;
  const dup = await call("/api/member/social/schedules", { method: "POST", token: tokenA, body: { post_id: postIds.instagram.id, scheduled_date: "2026-12-08", scheduled_time: "10:00", timezone: "Asia/Shanghai" } });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error, "duplicate_schedule");
  ok("同文案同日期同时间被拦截");

  const s2 = await call("/api/member/social/schedules", { method: "POST", token: tokenA, body: { post_id: postIds.instagram.id, scheduled_date: "2026-12-15", scheduled_time: "10:00", timezone: "Asia/Shanghai" } });
  assert.equal(s2.status, 201);
  igS2 = s2.json.item.id;
  const s3 = await call("/api/member/social/schedules", { method: "POST", token: tokenA, body: { post_id: postIds.instagram.id, scheduled_date: "2026-12-08", scheduled_time: "18:00", timezone: "Asia/Shanghai" } });
  assert.equal(s3.status, 201);
  igS3 = s3.json.item.id;
  ok("同一文案支持多日期、多时间排期");

  const stash = await call("/api/member/social/schedules/stash?page_size=50", { token: tokenA });
  assert.equal(stash.json.total, 2);
  assert.ok(!stash.json.items.some((x) => x.id === postIds.instagram.id));
  ok("已有有效排期的文案移出暂存区");

  const range = await call("/api/member/social/schedules?from=2026-12-01&to=2026-12-31", { token: tokenA });
  assert.equal(range.json.items.length, 3);
  assert.equal(range.json.items[0].platform, "instagram");
  const stats = await call("/api/member/social/schedules/stats?from=2026-12-01&to=2026-12-31", { token: tokenA });
  assert.equal(stats.json.items.find((x) => x.date === "2026-12-08").planned, 2);
  ok("日期范围查询与统计正确");
}

console.log("\n=== 5. 并发防重 ===");
{
  const results = await Promise.all(Array.from({ length: 5 }, () =>
    call("/api/member/social/schedules", { method: "POST", token: tokenA, body: { post_id: postIds.facebook.id, scheduled_date: "2026-12-20", scheduled_time: "12:00", timezone: "Asia/Shanghai" } })
  ));
  const created = results.filter((r) => r.status === 201);
  const conflicts = results.filter((r) => r.status === 409);
  assert.equal(created.length, 1);
  assert.equal(conflicts.length, 4);
  const rows = rawDb.prepare("SELECT COUNT(*) AS n FROM social_post_schedules WHERE member_id=? AND post_id=? AND scheduled_date='2026-12-20' AND deleted_at IS NULL").get(memberA, postIds.facebook.id);
  assert.equal(rows.n, 1);
  ok("并发创建同档期仅保留一条");
}

console.log("\n=== 6. 取消/软删除后重新排期 ===");
{
  const c1 = await call(`/api/member/social/schedules/${igS1}/cancel`, { method: "POST", token: tokenA });
  assert.equal(c1.status, 200);
  assert.equal(c1.json.item.status, "canceled");
  const c2 = await call(`/api/member/social/schedules/${igS2}/cancel`, { method: "POST", token: tokenA });
  assert.equal(c2.status, 200);
  const c3 = await call(`/api/member/social/schedules/${igS3}/cancel`, { method: "POST", token: tokenA });
  assert.equal(c3.status, 200);
  const stash = await call("/api/member/social/schedules/stash?page_size=50", { token: tokenA });
  assert.ok(stash.json.items.some((x) => x.id === postIds.instagram.id), "取消后应回到暂存区");
  ok("取消最后一个有效排期后文案回到暂存区");

  const again = await call("/api/member/social/schedules", { method: "POST", token: tokenA, body: { post_id: postIds.instagram.id, scheduled_date: "2026-12-08", scheduled_time: "10:00", timezone: "Asia/Shanghai" } });
  assert.equal(again.status, 201);
  ok("取消后允许重新创建同档期");

  const del = await call(`/api/member/social/schedules/${again.json.item.id}`, { method: "DELETE", token: tokenA });
  assert.equal(del.status, 200);
  const delAgain = await call("/api/member/social/schedules", { method: "POST", token: tokenA, body: { post_id: postIds.instagram.id, scheduled_date: "2026-12-08", scheduled_time: "10:00", timezone: "Asia/Shanghai" } });
  assert.equal(delAgain.status, 201);
  ok("软删除后允许重新创建同档期");
}

console.log("\n=== 7. 修改与发布记录 ===");
{
  const s = await call("/api/member/social/schedules", { method: "POST", token: tokenA, body: { post_id: postIds.tiktok.id, scheduled_date: "2026-12-22", scheduled_time: "20:00", timezone: "Asia/Shanghai" } });
  const id = s.json.item.id;
  const patch = await call(`/api/member/social/schedules/${id}`, { method: "PATCH", token: tokenA, body: { scheduled_date: "2026-12-23", scheduled_time: "21:00", note: "改期" } });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.item.scheduled_date, "2026-12-23");
  assert.equal(patch.json.item.note, "改期");

  const pub = await call(`/api/member/social/schedules/${id}/publish`, { method: "POST", token: tokenA, body: { published_at: "2026-12-23T21:05", published_url: "https://tiktok.com/@demo/video/1", external_post_id: "tt_123", publish_note: "已发布" } });
  assert.equal(pub.status, 200);
  assert.equal(pub.json.item.status, "published");
  assert.equal(pub.json.item.published_url, "https://tiktok.com/@demo/video/1");
  assert.equal(pub.json.item.external_post_id, "tt_123");
  assert.equal(pub.json.item.publish_note, "已发布");
  const patchPub = await call(`/api/member/social/schedules/${id}`, { method: "PATCH", token: tokenA, body: { published_url: "https://tiktok.com/@demo/video/2" } });
  assert.equal(patchPub.status, 200);
  assert.equal(patchPub.json.item.published_url, "https://tiktok.com/@demo/video/2");
  const cancelPub = await call(`/api/member/social/schedules/${id}/cancel`, { method: "POST", token: tokenA });
  assert.equal(cancelPub.status, 409);
  ok("修改排期、标记发布、修改发布记录，已发布不可取消");

  const byPost = await call(`/api/member/social/posts/${postIds.instagram.id}/schedules`, { token: tokenA });
  assert.ok(byPost.json.items.length >= 3);
  ok("可查询文案关联的全部排期");
}

console.log("\n=== 8. 会员隔离 ===");
{
  const crossCreate = await call("/api/member/social/schedules", { method: "POST", token: tokenB, body: { post_id: postIds.instagram.id, scheduled_date: "2026-12-10", scheduled_time: "10:00" } });
  assert.equal(crossCreate.status, 404);
  const crossGet = await call(`/api/member/social/schedules/${igS1}`, { token: tokenB });
  assert.equal(crossGet.status, 404);
  const crossPatch = await call(`/api/member/social/schedules/${igS1}`, { method: "PATCH", token: tokenB, body: { note: "越权" } });
  assert.equal(crossPatch.status, 404);
  const crossStash = await call("/api/member/social/schedules/stash", { token: tokenB });
  assert.equal(crossStash.json.total, 0);
  ok("跨会员创建/读取/修改/暂存区均被拒绝");
}

console.log("\n=== 9. 删除文案关闭排期 ===");
{
  const before = rawDb.prepare("SELECT COUNT(*) AS n FROM social_post_schedules WHERE member_id=? AND post_id=? AND deleted_at IS NULL").get(memberA, postIds.facebook.id).n;
  assert.ok(before >= 1);
  const del = await call(`/api/member/social/posts/${postIds.facebook.id}`, { method: "DELETE", token: tokenA });
  assert.equal(del.status, 200);
  const after = rawDb.prepare("SELECT COUNT(*) AS n FROM social_post_schedules WHERE member_id=? AND post_id=? AND deleted_at IS NULL").get(memberA, postIds.facebook.id).n;
  assert.equal(after, 0);
  ok("删除平台文案会关闭关联排期");
}

console.log("\n=== 10. 回滚 ===");
{
  const rbDb = new DatabaseSync(":memory:");
  rbDb.exec(schemaSql);
  runV1(rbDb); runV2(rbDb); runV3(rbDb);
  const rb = rollbackV3(rbDb);
  assert.equal(rb.ok, true);
  const tables = rbDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  assert.ok(!tables.includes("social_post_schedules"));
  const cols = rbDb.prepare("PRAGMA table_info(social_posts)").all().map((c) => c.name);
  assert.ok(cols.includes("content_category") && cols.includes("content_format"));
  ok("回滚删除排期表与索引，保留新增列与文案数据");
}

assert.equal(passed, 19);
console.log(`\n第三阶段测试全部通过：${passed} 项\n`);
