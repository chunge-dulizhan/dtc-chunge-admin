/**
 * 社媒内容策划工作台（第一阶段）自动化测试
 * 运行：node tests/social-studio.test.mjs
 *
 * 覆盖：
 *   1. 数据库迁移幂等
 *   2. 会员登录 / 会话
 *   3. 产品资料 CRUD、搜索、分类筛选
 *   4. 选题 CRUD、状态、提示词生成
 *   5. 双会员数据隔离（跨会员读写全部 404）
 *   6. 页面鉴权（匿名跳登录）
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

const { runMigration } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v1.mjs")).href);
const { runMigrationV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v2.mjs")).href);
const { runMigrationV3 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v3.mjs")).href);
const { runMigrationV4 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v4.mjs")).href);
const { runMigrationBrandV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-v1.mjs")).href);
const { runMigrationBrandDnaV1: runBrandDnaV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v1.mjs")).href);
const { runMigrationBrandDnaV2: runBrandDnaV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v2.mjs")).href);
const { runMigrationProductFactsV1: runProductFactsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-products-facts-v1.mjs")).href);
const { runMigrationSocialTrendsV1: runTrendsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-trends-v1.mjs")).href);
const worker = (await import(pathToFileURL(join(root, "public", "_worker.js")).href)).default;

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

const rawDb = new DatabaseSync(":memory:");
rawDb.exec(readFileSync(join(root, "db", "schema.sql"), "utf8"));
const migration = runMigration(rawDb);
assert.equal(migration.ok, true, "迁移应成功");
const secondRun = runMigration(rawDb);
assert.equal(secondRun.ok, true, "迁移应可重复执行");
assert.equal(runMigrationV2(rawDb).ok, true, "V2 迁移应成功");
assert.equal(runMigrationV3(rawDb).ok, true, "V3 迁移应成功");
assert.equal(runMigrationV4(rawDb).ok, true, "V4 迁移应成功");
assert.equal(runMigrationBrandV1(rawDb).ok, true, "品牌迁移应成功");
assert.equal(runBrandDnaV1(rawDb).ok, true, "Brand DNA 迁移应成功");
assert.equal(runProductFactsV1(rawDb).ok, true, "产品事实迁移应成功");
assert.equal(runBrandDnaV2(rawDb).ok, true, "Brand DNA V2 迁移应成功");
assert.equal(runTrendsV1(rawDb).ok, true, "趋势/收藏迁移应成功");
assert.equal(secondRun.created.length, 0, "重复迁移不应新建表");

const db = makeD1(rawDb);
const env = { DB: db, CODE_PEPPER: PEPPER };
const ctx = { waitUntil() {} };

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeCode(input) {
  return String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function createMember(code, name) {
  const now = new Date().toISOString();
  const row = rawDb
    .prepare("INSERT INTO members (member_code, name, status, member_type, created_at, updated_at) VALUES (?, ?, 'active', 'lifetime', ?, ?) RETURNING id")
    .get(code, name, now, now);
  return row.id;
}

function createSession(memberId) {
  const token = randomBytes(24).toString("hex");
  const now = new Date().toISOString();
  rawDb
    .prepare(
      "INSERT INTO sessions (member_id, token_hash, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)"
    )
    .run(memberId, sha256(token), new Date(Date.now() + 86400000).toISOString(), now, now);
  return token;
}

async function call(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers.Cookie = `chunge_member=${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const req = new Request("https://example.com" + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(req, env, ctx);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* html */
  }
  return { status: res.status, headers: res.headers, json, text };
}

let passed = 0;
function ok(name) {
  passed++;
  console.log("  ✓ " + name);
}

/* ---------------- 准备两个会员 ---------------- */
const memberA = createMember("CG9001", "学员 A");
const memberB = createMember("CG9002", "学员 B");
const memberC = createMember("CG9003", "学员 C");
const tokenA = createSession(memberA);
const tokenB = createSession(memberB);

console.log("\n=== 1. 鉴权 ===");
{
  const anon = await call("/api/member/social/products");
  assert.equal(anon.status, 401);
  ok("匿名访问接口返回 401");

  const pageAnon = await call("/member/app/social/");
  assert.equal(pageAnon.status, 302);
  assert.match(pageAnon.headers.get("Location") || "", /\/member\/\?next=/);
  ok("匿名访问页面跳转登录页");

  const page = await call("/member/app/social/", { token: tokenA });
  assert.equal(page.status, 200);
  assert.match(page.text, /社媒运营/);
  assert.match(page.text, /\/assets\/css\/social\.css/);
  ok("会员访问工作台页面 200 且加载 social.css");

  const loginCode = "ABCD-EFGH-JKLM";
  rawDb
    .prepare(
      "INSERT INTO access_codes (member_id, code_hash, code_hint, status, created_at) VALUES (?, ?, ?, 'active', ?)"
    )
    .run(memberC, sha256(`chunge:${PEPPER}:${normalizeCode(loginCode)}`), "ABCD-••••-••••", new Date().toISOString());
  const login = await call("/api/member/login", { method: "POST", body: { code: loginCode } });
  assert.equal(login.status, 200, "登录应成功");
  assert.equal(login.json.ok, true);
  assert.match(login.headers.get("Set-Cookie") || "", /chunge_member=/);
  ok("访问码登录成功并写入会话 Cookie");
}

console.log("\n=== 2. 产品资料 CRUD ===");
let productA1;
{
  const missing = await call("/api/member/social/products", { method: "POST", token: tokenA, body: { title: "" } });
  assert.equal(missing.status, 400);
  ok("产品名称为空时拒绝创建");

  const badUrl = await call("/api/member/social/products", {
    method: "POST",
    token: tokenA,
    body: { title: "测试产品", product_url: "ftp://x" },
  });
  assert.equal(badUrl.status, 400);
  ok("非法产品链接被拒绝");

  const created = await call("/api/member/social/products", {
    method: "POST",
    token: tokenA,
    body: {
      title: "便携宠物饮水杯",
      category: "宠物用品",
      description: "户外便携，防漏设计",
      selling_points: "防漏；轻量；易清洗",
      target_customer: "养宠上班族",
      target_market: "美国",
      target_audience: "25-40 岁女性",
      keywords: "宠物饮水,便携,防漏",
      price: "29.9",
      currency: "USD",
      product_url: "https://example.com/p/1",
      notes: "测试备注",
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.item.title, "便携宠物饮水杯");
  assert.equal(created.json.item.price, 29.9);
  productA1 = created.json.item;
  ok("会员 A 创建产品成功");

  const listA = await call("/api/member/social/products", { token: tokenA });
  assert.equal(listA.json.total, 1);
  assert.equal(listA.json.categories[0], "宠物用品");
  ok("会员 A 产品列表与分类正确");

  const listB = await call("/api/member/social/products", { token: tokenB });
  assert.equal(listB.json.total, 0);
  ok("会员 B 看不到会员 A 的产品");

  const crossGet = await call(`/api/member/social/products/${productA1.id}`, { token: tokenB });
  assert.equal(crossGet.status, 404);
  const crossPatch = await call(`/api/member/social/products/${productA1.id}`, {
    method: "PATCH",
    token: tokenB,
    body: { title: "篡改" },
  });
  assert.equal(crossPatch.status, 404);
  const crossDelete = await call(`/api/member/social/products/${productA1.id}`, { method: "DELETE", token: tokenB });
  assert.equal(crossDelete.status, 404);
  ok("会员 B 跨会员读取/修改/删除产品均 404");

  const updated = await call(`/api/member/social/products/${productA1.id}`, {
    method: "PATCH",
    token: tokenA,
    body: {
      title: "便携宠物饮水杯（升级款）",
      category: "宠物用品",
      description: "户外便携，二代防漏",
      selling_points: "防漏；轻量；易清洗",
      keywords: "宠物饮水,便携,防漏",
      price: "32",
      currency: "USD",
    },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.item.title, "便携宠物饮水杯（升级款）");
  assert.equal(updated.json.item.price, 32);
  ok("会员 A 编辑产品成功");

  const search = await call("/api/member/social/products?q=" + encodeURIComponent("防漏"), { token: tokenA });
  assert.equal(search.json.total, 1);
  const category = await call("/api/member/social/products?category=" + encodeURIComponent("宠物用品"), { token: tokenA });
  assert.equal(category.json.total, 1);
  const categoryMiss = await call("/api/member/social/products?category=" + encodeURIComponent("服装"), { token: tokenA });
  assert.equal(categoryMiss.json.total, 0);
  ok("关键词搜索与分类筛选正确");
}

console.log("\n=== 3. AI 选题规划 ===");
let topicA1;
{
  const noPlatform = await call("/api/member/social/topics", {
    method: "POST",
    token: tokenA,
    body: { direction: "围绕便携做一组内容", platforms: [] },
  });
  assert.equal(noPlatform.status, 400);
  ok("未选择平台时拒绝保存选题");

  const prompt = await call("/api/member/social/topics/prompt", {
    method: "POST",
    token: tokenA,
    body: {
      product_id: productA1.id,
      direction: "围绕「便携」和「防漏」做痛点场景内容",
      platforms: ["instagram", "tiktok"],
      content_type: "reel",
      audience: "经常带宠物外出的年轻女性",
      goal: "conversion",
    },
  });
  assert.equal(prompt.status, 200);
  assert.match(prompt.json.prompt, /便携宠物饮水杯（升级款）/);
  assert.match(prompt.json.prompt, /Instagram、TikTok/);
  assert.match(prompt.json.prompt, /促进转化/);
  ok("提示词包含产品资料、平台与目标，且无需外部 AI");

  const created = await call("/api/member/social/topics", {
    method: "POST",
    token: tokenA,
    body: {
      product_id: productA1.id,
      title: "带宠物出门不洒水",
      direction: "围绕便携与防漏做痛点场景",
      platforms: ["instagram", "tiktok"],
      content_type: "reel",
      audience: "养宠年轻女性",
      goal: "conversion",
      prompt_text: prompt.json.prompt,
      ai_result: "1. 遛狗时打翻水杯的尴尬\n2. 车载场景演示防漏",
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.item.product_id, productA1.id);
  assert.equal(created.json.item.product_title, "便携宠物饮水杯（升级款）");
  assert.deepEqual(created.json.item.platforms, ["instagram", "tiktok"]);
  assert.equal(created.json.item.status, "planned");
  topicA1 = created.json.item;
  ok("会员 A 保存选题，产品关联与平台数组正确");

  const listA = await call("/api/member/social/topics", { token: tokenA });
  assert.equal(listA.json.total, 1);
  const listB = await call("/api/member/social/topics", { token: tokenB });
  assert.equal(listB.json.total, 0);
  ok("会员 B 看不到会员 A 的选题");

  const crossGet = await call(`/api/member/social/topics/${topicA1.id}`, { token: tokenB });
  assert.equal(crossGet.status, 404);
  const crossStatus = await call(`/api/member/social/topics/${topicA1.id}/status`, {
    method: "POST",
    token: tokenB,
    body: { status: "used" },
  });
  assert.equal(crossStatus.status, 404);
  ok("会员 B 跨会员读取/改状态均 404");

  const byPlatform = await call("/api/member/social/topics?platform=instagram", { token: tokenA });
  assert.equal(byPlatform.json.total, 1);
  const byPlatformMiss = await call("/api/member/social/topics?platform=facebook", { token: tokenA });
  assert.equal(byPlatformMiss.json.total, 0);
  ok("按平台筛选正确");

  const status = await call(`/api/member/social/topics/${topicA1.id}/status`, {
    method: "POST",
    token: tokenA,
    body: { status: "in_progress" },
  });
  assert.equal(status.status, 200);
  const afterStatus = await call(`/api/member/social/topics/${topicA1.id}`, { token: tokenA });
  assert.equal(afterStatus.json.item.status, "in_progress");
  ok("选题状态可更新");

  const edited = await call(`/api/member/social/topics/${topicA1.id}`, {
    method: "PATCH",
    token: tokenA,
    body: {
      product_id: productA1.id,
      title: "带宠物出门不洒水（改）",
      direction: "围绕便携与防漏做痛点场景",
      platforms: ["instagram", "facebook"],
      content_type: "post",
      audience: "养宠年轻女性",
      goal: "engagement",
      prompt_text: prompt.json.prompt,
      ai_result: "更新后的 AI 结果",
      status: "in_progress",
    },
  });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.json.item.platforms, ["instagram", "facebook"]);
  assert.equal(edited.json.item.title, "带宠物出门不洒水（改）");
  ok("选题可编辑");

  const summary = await call("/api/member/social/summary", { token: tokenA });
  assert.equal(typeof summary.json.stats.brands, "number");
  assert.equal(summary.json.stats.cases, 0);
  assert.equal(summary.json.stats.planned, 0);
  assert.equal(summary.json.stats.published, 0);
  assert.equal(Array.isArray(summary.json.upcoming), true);
  assert.equal(summary.json.recent_cases.length, 0);
  ok("工作台统计改为品牌/收藏/排期口径");
}

console.log("\n=== 4. 关联与删除约束 ===");
{
  const blocked = await call(`/api/member/social/products/${productA1.id}`, { method: "DELETE", token: tokenA });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.error, "product_in_use");
  ok("产品被选题引用时禁止删除并返回 409");

  const delTopic = await call(`/api/member/social/topics/${topicA1.id}`, { method: "DELETE", token: tokenA });
  assert.equal(delTopic.status, 200);
  const afterTopic = await call("/api/member/social/topics", { token: tokenA });
  assert.equal(afterTopic.json.total, 0);
  ok("选题软删除后列表不再显示");

  const delProduct = await call(`/api/member/social/products/${productA1.id}`, { method: "DELETE", token: tokenA });
  assert.equal(delProduct.status, 200);
  const afterProduct = await call("/api/member/social/products", { token: tokenA });
  assert.equal(afterProduct.json.total, 0);
  ok("引用解除后产品可删除");

  const ghost = await call(`/api/member/social/products/${productA1.id}`, { token: tokenA });
  assert.equal(ghost.status, 404);
  ok("删除后的产品详情返回 404");
}

console.log("\n=== 5. 安全与越权补充 ===");
{
  const badOrigin = await call("/api/member/social/products", {
    method: "POST",
    token: tokenA,
    body: { title: "跨站请求" },
  });
  // 无 Origin 视为同源（与现有接口一致），此处仅验证带错误 Origin 被拒绝
  const forged = new Request("https://example.com/api/member/social/products", {
    method: "POST",
    headers: {
      Cookie: `chunge_member=${tokenA}`,
      "Content-Type": "application/json",
      Origin: "https://evil.example",
    },
    body: JSON.stringify({ title: "跨站请求" }),
  });
  const forgedRes = await worker.fetch(forged, env, ctx);
  assert.equal(forgedRes.status, 403);
  ok("跨站 Origin 的写请求被拒绝");

  const ghostId = await call("/api/member/social/products/999999", { token: tokenA });
  assert.equal(ghostId.status, 404);
  ok("不存在的资源返回 404（不泄露存在性）");
}

console.log(`\n全部通过：${passed} 项\n`);
