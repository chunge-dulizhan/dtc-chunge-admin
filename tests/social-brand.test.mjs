/**
 * 品牌全案（P1 + P2）自动化测试
 * 运行：node tests/social-brand.test.mjs
 *
 * 覆盖：
 *   1. 品牌迁移幂等、回滚（品牌表删除、brand_id 列保留）
 *   2. 品牌 CRUD、搜索、状态筛选、双会员隔离
 *   3. 产品关联品牌、列表返回 brand_title、跨会员品牌拒绝
 *   4. 品牌背景注入选题 / 文案提示词
 *   5. 品牌被产品引用时禁止删除
 *   6. 官网提取的 URL 安全校验（localhost / IP / 非 http 协议）
 *   7. 页面可访问并加载 brands.js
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
const { runRollbackBrandV1: rollbackBrandV1 } = await import(pathToFileURL(join(root, "db", "rollback-social-brand-v1.mjs")).href);
const { runMigrationBrandDnaV1: runBrandDnaV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v1.mjs")).href);
const { runMigrationBrandDnaV2: runBrandDnaV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v2.mjs")).href);
const { runMigrationProductFactsV1: runProductFactsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-products-facts-v1.mjs")).href);
const { runMigrationSocialTrendsV1: runTrendsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-trends-v1.mjs")).href);
const { rollbackProductFactsV1 } = await import(pathToFileURL(join(root, "db", "rollback-social-products-facts-v1.mjs")).href);
const worker = (await import(pathToFileURL(join(root, "public", "_worker.js")).href)).default;
const schemaSql = readFileSync(join(root, "db", "schema.sql"), "utf8");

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

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/* ---------------- 迁移与回滚 ---------------- */
console.log("\n=== 0. 迁移与回滚 ===");
{
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  assert.equal(runV1(db).ok, true);
  assert.equal(runV2(db).ok, true);
  assert.equal(runV3(db).ok, true);
  assert.equal(runV4(db).ok, true);
  const first = runBrandV1(db);
  assert.equal(first.ok, true);
  assert.deepEqual(first.applied, ["social_products.brand_id"]);
  const second = runBrandV1(db);
  assert.equal(second.ok, true, "品牌迁移应可重复执行");
  assert.deepEqual(second.applied, [], "重复执行不应重复加列");
  assert.equal(runBrandDnaV1(db).ok, true);
  assert.equal(runBrandDnaV1(db).ok, true, "DNA 迁移应可重复执行");
  assert.equal(runProductFactsV1(db).ok, true);
  assert.equal(runBrandDnaV2(db).ok, true);
  assert.equal(runBrandDnaV2(db).ok, true, "DNA V2 迁移应可重复执行");
  assert.equal(runTrendsV1(db).ok, true, "趋势/收藏迁移应成功");
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='social_brands'").all();
  assert.equal(tables.length, 1, "应创建 social_brands 表");
  const cols = db.prepare("PRAGMA table_info(social_products)").all().map((c) => c.name);
  assert.ok(cols.includes("brand_id"), "产品表应新增 brand_id");

  const now = new Date().toISOString();
  const mid = db.prepare(
    "INSERT INTO members (member_code,name,status,member_type,created_at,updated_at) VALUES ('CGB001','回滚会员','active','lifetime',?,?) RETURNING id"
  ).get(now, now).id;
  const bid = db.prepare(
    "INSERT INTO social_brands (member_id,name,status,created_at,updated_at) VALUES (?,?,'active',?,?) RETURNING id"
  ).get(mid, "回滚品牌", now, now).id;
  db.prepare(
    "INSERT INTO social_products (member_id,brand_id,title,status,created_at,updated_at) VALUES (?,?,?,'active',?,?)"
  ).run(mid, bid, "回滚产品", now, now);

  const rollback = rollbackBrandV1(db);
  assert.equal(rollback.ok, true);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='social_brands'").all().length, 0);
  assert.ok(db.prepare("PRAGMA table_info(social_products)").all().some((c) => c.name === "brand_id"), "brand_id 列应保留");
  assert.equal(db.prepare("SELECT brand_id FROM social_products WHERE title='回滚产品'").get().brand_id, null);
  console.log("  ✓ 迁移幂等、回滚清理正确");
}

/* ---------------- 0b. 产品事实字段迁移与回滚 ---------------- */
{
  // 空产品表：迁移与回滚都应成功，且可重复执行
  const emptyDb = new DatabaseSync(":memory:");
  emptyDb.exec(schemaSql);
  assert.equal(runV1(emptyDb).ok, true);
  assert.equal(runProductFactsV1(emptyDb).ok, true, "空库迁移应成功");
  assert.equal(runProductFactsV1(emptyDb).ok, true, "空库迁移应可重复执行");
  assert.equal(rollbackProductFactsV1(emptyDb).ok, true, "空库回滚应成功");
  assert.equal(rollbackProductFactsV1(emptyDb).ok, true, "空库回滚应可重复执行");
  assert.equal(runProductFactsV1(emptyDb).ok, true, "回滚后可重新迁移");

  // 已有产品数据：迁移保留数据，回滚保留原字段与记录
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  assert.equal(runV1(db).ok, true);
  assert.equal(runV2(db).ok, true);
  assert.equal(runV3(db).ok, true);
  assert.equal(runV4(db).ok, true);
  assert.equal(runBrandV1(db).ok, true);
  const now = new Date().toISOString();
  const memberId = db
    .prepare(
      "INSERT INTO members (member_code,name,status,member_type,created_at,updated_at) VALUES ('CGPF001','产品事实会员','active','lifetime',?,?) RETURNING id"
    )
    .get(now, now).id;
  const brandId = db
    .prepare(
      "INSERT INTO social_brands (member_id,name,status,created_at,updated_at) VALUES (?,?,'active',?,?) RETURNING id"
    )
    .get(memberId, "产品事实品牌", now, now).id;
  db.prepare(
    `INSERT INTO social_products
      (member_id, brand_id, title, category, description, selling_points, target_customer, target_market,
       target_audience, keywords, price, currency, product_url, notes, status, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?)`
  ).run(
    memberId,
    brandId,
    "植物标本耳环",
    "珠宝首饰",
    "黄铜底托与天然树脂",
    "手工封装",
    "城市女性",
    "美国",
    "25-38 岁",
    "植物,耳环",
    48.5,
    "USD",
    "https://example.com/p/1",
    "原有备注",
    now,
    now
  );
  const productId = db.prepare("SELECT id FROM social_products WHERE title = '植物标本耳环'").get().id;
  const columnsBefore = new Set(
    db.prepare("PRAGMA table_info(social_products)").all().map((row) => row.name)
  );
  const rowBefore = db.prepare("SELECT * FROM social_products WHERE id = ?").get(productId);

  const migrated = runProductFactsV1(db);
  assert.equal(migrated.ok, true);
  assert.deepEqual(migrated.applied, ["series", "materials", "crafts", "dimensions", "weight"]);
  db.prepare(
    "UPDATE social_products SET series=?, materials=?, crafts=?, dimensions=?, weight=? WHERE id = ?"
  ).run("春日系列", "黄铜/树脂", "手工封装", "18mm×24mm", "4.2g", productId);
  const withFacts = db.prepare("SELECT * FROM social_products WHERE id = ?").get(productId);
  assert.equal(withFacts.series, "春日系列");
  assert.equal(withFacts.weight, "4.2g");
  assert.equal(withFacts.title, rowBefore.title, "迁移后原有字段不应变化");

  const rolledBack = rollbackProductFactsV1(db);
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.removed.length, 5);
  const columnsAfter = new Set(
    db.prepare("PRAGMA table_info(social_products)").all().map((row) => row.name)
  );
  assert.deepEqual([...columnsAfter].sort(), [...columnsBefore].sort(), "回滚后列结构应恢复");
  const rowAfter = db.prepare("SELECT * FROM social_products WHERE id = ?").get(productId);
  for (const key of Object.keys(rowBefore)) {
    assert.deepEqual(rowAfter[key], rowBefore[key], `回滚后字段 ${key} 数据应保留`);
  }
  assert.equal("series" in rowAfter, false, "回滚后不应保留 series 列");
  const indexNames = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='social_products'")
    .all()
    .map((row) => row.name);
  assert.ok(indexNames.includes("idx_social_products_brand"), "回滚不应删除 brand_id 索引");

  assert.equal(rollbackProductFactsV1(db).ok, true, "重复回滚应成功");
  assert.equal(rollbackProductFactsV1(db).removed.length, 0, "重复回滚不应重复删列");
  assert.equal(runProductFactsV1(db).ok, true, "回滚后重新迁移应成功");
  assert.equal(runProductFactsV1(db).ok, true, "重新迁移后仍应幂等");
  console.log("  ✓ 产品事实字段迁移/回滚：空库、已有数据、重复执行与再迁移均正确");
}

/* ---------------- 主库与请求工具 ---------------- */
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
assert.equal(runTrendsV1(rawDb).ok, true);

const env = { DB: makeD1(rawDb), CODE_PEPPER: PEPPER };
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

const memberA = createMember("CGB101", "品牌会员 A");
const memberB = createMember("CGB102", "品牌会员 B");
const tokenA = createSession(memberA);
const tokenB = createSession(memberB);

/* ---------------- 鉴权与页面 ---------------- */
console.log("\n=== 1. 鉴权与页面 ===");
{
  const anon = await call("/api/member/social/brands");
  assert.equal(anon.status, 401);
  ok("匿名访问品牌接口返回 401");

  const page = await call("/member/app/social/brands/", { token: tokenA });
  assert.equal(page.status, 200);
  assert.match(page.text, /品牌信息/);
  assert.match(page.text, /\/assets\/js\/social\/brands\.js/);
  assert.doesNotMatch(page.text, /mammoth\.browser\.min\.js/);
  assert.match(page.text, /s-brand-logo-preview/);
  assert.match(page.text, /s-brand-dialog/);
  ok("会员访问品牌页 200，加载简化版品牌资料表单");

  const noSlash = await call("/member/app/social/brands", { token: tokenA });
  assert.equal(noSlash.status, 308);
  ok("缺少末尾斜杠时 308 跳转");

  const home = await call("/member/app/social/", { token: tokenA });
  assert.equal(home.status, 200);
  assert.match(home.text, /data-kpi="cases"/);
  assert.match(home.text, /cases\/\?new=1/);
  assert.match(home.text, /schedule\/\?new=1/);
  ok("工作台已加入收藏统计与新建计划/收藏快捷入口");
}

/* ---------------- 品牌 CRUD 与隔离 ---------------- */
console.log("\n=== 2. 品牌 CRUD 与隔离 ===");
let brandA;
{
  const empty = await call("/api/member/social/brands", { method: "POST", token: tokenA, body: { name: "" } });
  assert.equal(empty.status, 400);
  ok("品牌名称为空时拒绝创建");

  const badUrl = await call("/api/member/social/brands", {
    method: "POST",
    token: tokenA,
    body: { name: "测试品牌", official_url: "ftp://x" },
  });
  assert.equal(badUrl.status, 400);
  ok("非法官网链接被拒绝");

  const created = await call("/api/member/social/brands", {
    method: "POST",
    token: tokenA,
    body: {
      name: "Pawls & Trails",
      official_url: "https://pawlsletrails.com/",
      industry: "宠物户外用品",
      positioning: "为城市养宠人群提供轻量耐用的户外装备",
      brand_story: "品牌起源于一次带狗狗徒步的旅行，希望让每一次出发都更轻松。",
      target_audience: "25-40 岁城市养宠人群",
      tone: "温和、专业、克制",
      keywords: "户外,陪伴,轻量",
      banned_words: "最便宜,第一,100%",
      brand_colors: "#1F3D2B, #E8D9C5",
      social_accounts: "https://instagram.com/pawlsletrails",
      notes: "测试品牌",
      status: "active",
    },
  });
  assert.equal(created.status, 201);
  brandA = created.json.item;
  assert.equal(brandA.name, "Pawls & Trails");
  assert.equal(brandA.status, "active");
  ok("会员 A 创建品牌成功");

  const summary = await call("/api/member/social/summary", { token: tokenA });
  assert.equal(summary.json.stats.brands, 1);
  ok("工作台统计包含品牌数量");

  const list = await call("/api/member/social/brands", { token: tokenA });
  assert.equal(list.json.total, 1);
  assert.equal(list.json.items[0].product_count, 0);
  ok("品牌列表返回正确");

  const search = await call("/api/member/social/brands?q=轻量", { token: tokenA });
  assert.equal(search.json.total, 1);
  ok("品牌搜索命中定位内容");

  const detail = await call(`/api/member/social/brands/${brandA.id}`, { token: tokenA });
  assert.equal(detail.json.item.brand_colors, "#1F3D2B, #E8D9C5");
  ok("品牌详情字段完整");

  const updated = await call(`/api/member/social/brands/${brandA.id}`, {
    method: "PATCH",
    token: tokenA,
    body: { tone: "温和、专业、有户外感" },
  });
  assert.equal(updated.json.item.tone, "温和、专业、有户外感");
  assert.equal(updated.json.item.positioning, "为城市养宠人群提供轻量耐用的户外装备");
  ok("品牌局部更新不清空其他字段");

  const listB = await call("/api/member/social/brands", { token: tokenB });
  assert.equal(listB.json.total, 0);
  const crossGet = await call(`/api/member/social/brands/${brandA.id}`, { token: tokenB });
  assert.equal(crossGet.status, 404);
  ok("会员 B 看不到也无法读取会员 A 的品牌");
}

/* ---------------- 产品关联品牌 ---------------- */
console.log("\n=== 3. 产品关联品牌 ===");
let productA;
{
  const brandB = await call("/api/member/social/brands", {
    method: "POST",
    token: tokenB,
    body: { name: "B 品牌", official_url: "https://example.com/" },
  });
  const crossBrand = await call("/api/member/social/products", {
    method: "POST",
    token: tokenA,
    body: { title: "跨会员产品", brand_id: brandB.json.item.id },
  });
  assert.equal(crossBrand.status, 404);
  ok("产品不能关联其他会员的品牌");

  const created = await call("/api/member/social/products", {
    method: "POST",
    token: tokenA,
    body: {
      title: "便携宠物饮水杯",
      category: "宠物用品",
      brand_id: brandA.id,
      selling_points: "防漏；轻量；易清洗",
      keywords: "宠物饮水,便携",
    },
  });
  assert.equal(created.status, 201);
  productA = created.json.item;
  assert.equal(productA.brand_id, brandA.id);
  ok("产品创建时保存 brand_id");

  const list = await call("/api/member/social/products", { token: tokenA });
  assert.equal(list.json.items[0].brand_title, "Pawls & Trails");
  ok("产品列表返回 brand_title");

  const detail = await call(`/api/member/social/products/${productA.id}`, { token: tokenA });
  assert.equal(detail.json.item.brand_title, "Pawls & Trails");
  ok("产品详情返回 brand_title");

  const brandDetail = await call(`/api/member/social/brands/${brandA.id}`, { token: tokenA });
  assert.equal(brandDetail.json.item.product_count, 1);
  ok("品牌详情统计关联产品数");
}

/* ---------------- 提示词注入品牌背景 ---------------- */
console.log("\n=== 4. 品牌背景注入 ===");
{
  const prompt = await call("/api/member/social/topics/prompt", {
    method: "POST",
    token: tokenA,
    body: {
      product_id: productA.id,
      direction: "围绕便携与防漏做一组户外场景内容",
      platforms: ["instagram", "tiktok"],
      content_type: "post",
    },
  });
  assert.equal(prompt.status, 200);
  assert.match(prompt.json.prompt, /【品牌背景】/);
  assert.match(prompt.json.prompt, /Pawls & Trails/);
  assert.match(prompt.json.prompt, /为城市养宠人群提供轻量耐用的户外装备/);
  assert.match(prompt.json.prompt, /最便宜,第一,100%/);
  assert.match(prompt.json.prompt, /不得编造品牌历史/);
  ok("选题提示词包含品牌背景与禁用词");

  const topic = await call("/api/member/social/topics", {
    method: "POST",
    token: tokenA,
    body: {
      product_id: productA.id,
      direction: "户外便携场景",
      platforms: ["instagram"],
      content_type: "post",
      title: "户外便携场景",
    },
  });
  assert.equal(topic.status, 201);
  const generated = await call(`/api/member/social/topics/${topic.json.item.id}/generate-posts`, {
    method: "POST",
    token: tokenA,
    body: { platforms: ["instagram"] },
  });
  assert.equal(generated.status, 200);
  assert.equal(generated.json.created.length, 1);
  const posts = await call(`/api/member/social/posts?topic_id=${topic.json.item.id}`, { token: tokenA });
  assert.match(posts.json.items[0].prompt_text, /【品牌背景】/);
  assert.match(posts.json.items[0].prompt_text, /Pawls & Trails/);
  ok("批量生成文案的提示词包含品牌背景");

  const imageBrief = await call("/api/member/social/creative-brief", {
    method: "POST",
    token: tokenA,
    body: { kind: "image", product_id: productA.id, requirements: { subject: "便携宠物饮水杯" } },
  });
  assert.equal(imageBrief.status, 200);
  assert.match(imageBrief.json.brief.text, /品牌主色/);
  assert.match(imageBrief.json.brief.text, /#1F3D2B/);
  assert.match(imageBrief.json.brief.text, /产品卖点/);
  ok("图片创作资料自动关联品牌视觉与产品资料");
}

/* ---------------- 品牌删除保护 ---------------- */
console.log("\n=== 5. 品牌删除保护 ===");
{
  const blocked = await call(`/api/member/social/brands/${brandA.id}`, { method: "DELETE", token: tokenA });
  assert.equal(blocked.status, 409);
  ok("品牌被产品引用时禁止删除");

  const cleared = await call(`/api/member/social/products/${productA.id}`, {
    method: "PATCH",
    token: tokenA,
    body: { brand_id: "" },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.item.brand_id, null);
  ok("解除产品与品牌关联");

  const deleted = await call(`/api/member/social/brands/${brandA.id}`, { method: "DELETE", token: tokenA });
  assert.equal(deleted.status, 200);
  const after = await call("/api/member/social/brands", { token: tokenA });
  assert.equal(after.json.total, 0);
  ok("解除关联后品牌可删除");
}

/* ---------------- 官网提取正文解析 ---------------- */
console.log("\n=== 6. 官网提取正文解析 ===");
{
  const realFetch = globalThis.fetch;
  const homeHtml = `<!doctype html><html><head>
<title>Acme | Lightweight Gear</title>
<meta name="description" content="为城市养宠人群设计轻量户外装备">
</head><body>
<a href="/assets/about.js">About us</a>
<a href="/pages/about">About</a>
<script>var tpl = "<p>function(){return document.write('x')}</p>";</script>
</body></html>`;
  const longParagraph = "我们相信好的设计应该陪伴很久，也愿意把每一件产品做到可以长期使用。".repeat(120);
  const aboutHtml = `<html><head><title>About Acme</title></head><body>
<script>document.write("<p>var x = function(){ return 1; }</p>");</script>
<p>Acme 成立于 2018 年，我们为城市养宠人群设计轻量耐用的户外装备，希望让每一次出发都更轻松。</p>
<p>我们坚持使用可回收材料，并与小型工坊长期合作。</p>
<p>${longParagraph}</p>
<p>Have an account? Log in to check out faster.</p>
<p>Black Peony Brooche $169.00</p>
</body></html>`;
  const htmlResponse = (body) =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "content-length": String(Buffer.byteLength(body)) },
    });

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/pages/about")) return htmlResponse(aboutHtml);
    return htmlResponse(homeHtml);
  };
  try {
    const res = await call("/api/member/social/brands/extract", {
      method: "POST",
      token: tokenA,
      body: { url: "https://acme.example/" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.candidates.name, "Acme");
    assert.match(res.json.candidates.positioning, /轻量户外装备/);
    assert.match(res.json.candidates.brand_story, /Acme 成立于 2018 年/);
    assert.ok(res.json.candidates.brand_story.length > 3000, "长品牌故事不应被截断");
    assert.doesNotMatch(res.json.candidates.brand_story, /function|document\.write|Log in|\$169/);
    assert.ok(
      res.json.sources.some((s) => String(s.url).includes("/pages/about")),
      "应忽略 about.js 并抓取真正的 About 页面"
    );
    ok("官网提取只保留正文，忽略脚本噪音与 about.js");

    globalThis.fetch = async () =>
      new Response("Too Many Requests", { status: 429, headers: { "content-type": "text/plain" } });
    const blocked = await call("/api/member/social/brands/extract", {
      method: "POST",
      token: tokenA,
      body: { url: "https://acme.example/" },
    });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.json.blocked, true);
    assert.equal(blocked.json.candidates.source_status, "blocked");
    assert.match(blocked.json.warnings.join(" "), /429/);
    ok("官网 429 时友好降级，不写入错误文案");
  } finally {
    globalThis.fetch = realFetch;
  }
}

/* ---------------- 官网提取 URL 安全校验 ---------------- */
console.log("\n=== 7. 官网提取安全校验 ===");
{
  const cases = [
    { url: "", label: "空链接" },
    { url: "ftp://example.com", label: "非 http 协议" },
    { url: "http://localhost:3000", label: "localhost" },
    { url: "http://127.0.0.1/", label: "IPv4 字面量" },
    { url: "http://192.168.1.10/", label: "内网地址" },
    { url: "http://[::1]/", label: "IPv6 字面量" },
  ];
  for (const item of cases) {
    const res = await call("/api/member/social/brands/extract", {
      method: "POST",
      token: tokenA,
      body: { url: item.url },
    });
    assert.equal(res.status, 400, item.label + " 应被拒绝");
  }
  ok("官网提取拒绝空链接、非 http、localhost 与 IP 地址");
}

console.log("\n全部品牌测试通过：" + passed + " 项\n");
