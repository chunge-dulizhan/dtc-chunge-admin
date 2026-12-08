/**
 * 图片 / 视频创作资料整理测试
 * 运行：node tests/social-creative-brief.test.mjs
 *
 * 覆盖：
 *   1. 品牌档案 V2、产品、选题、平台文案自动关联
 *   2. confirmed / ai_suggested / pending / not_applicable 标记
 *   3. 三款产品逐一整理图片与视频资料，不混用材料与配件
 *   4. 产品切换、品牌隔离、多会员隔离
 *   5. 缺失资料提示与不写死测试品牌
 *   6. 旧提示词表已移除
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
const { runMigrationBrandV1: runBrandV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-v1.mjs")).href);
const { runMigrationBrandDnaV1: runBrandDnaV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v1.mjs")).href);
const { runMigrationBrandDnaV2: runBrandDnaV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v2.mjs")).href);
const { runMigrationProductFactsV1: runProductFactsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-products-facts-v1.mjs")).href);
const { runMigrationSocialPromptsCleanupV1: runPromptsCleanupV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-prompts-cleanup-v1.mjs")).href);
const worker = (await import(pathToFileURL(join(root, "public", "_worker.js")).href)).default;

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
assert.equal(runV1(rawDb).ok, true);
assert.equal(runV2(rawDb).ok, true);
assert.equal(runV3(rawDb).ok, true);
assert.equal(runBrandV1(rawDb).ok, true);
assert.equal(runBrandDnaV1(rawDb).ok, true);
assert.equal(runBrandDnaV2(rawDb).ok, true);
assert.equal(runProductFactsV1(rawDb).ok, true);
assert.equal(runPromptsCleanupV1(rawDb).ok, true);

const db = makeD1(rawDb);
const env = { DB: db, CODE_PEPPER: PEPPER };
const ctx = { waitUntil() {} };

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function createMember(code, name) {
  const now = new Date().toISOString();
  return rawDb
    .prepare("INSERT INTO members (member_code, name, status, member_type, created_at, updated_at) VALUES (?, ?, 'active', 'lifetime', ?, ?) RETURNING id")
    .get(code, name, now, now).id;
}
function createSession(memberId) {
  const token = randomBytes(24).toString("hex");
  const now = new Date().toISOString();
  rawDb.prepare("INSERT INTO sessions (member_id, token_hash, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
    .run(memberId, sha256(token), new Date(Date.now() + 86400000).toISOString(), now, now);
  return token;
}
async function call(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers.Cookie = `chunge_member=${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await worker.fetch(
    new Request("https://example.com" + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined }),
    env,
    ctx
  );
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
}

let passed = 0;
function ok(name) { passed++; console.log("  ✓ " + name); }

const memberA = createMember("CB9201", "创作资料学员 A");
const memberB = createMember("CB9202", "创作资料学员 B");
const tokenA = createSession(memberA);
const tokenB = createSession(memberB);
const now = new Date().toISOString();

const SOURCE_USER = "src-user-9201";
const SOURCE_AI = "src-ai-9201";
const SOURCE_USER_B = "src-user-9202";
const sources = [
  { id: SOURCE_USER, source_type: "brand_input", source_name: "品牌方确认资料", source_url: "", source_description: "品牌方确认信息", collected_at: now.slice(0, 10), verified_at: now.slice(0, 10), verified_by: "品牌方" },
  { id: SOURCE_AI, source_type: "ai_analysis", source_name: "AI 分析", source_url: "", source_description: "AI 建议", collected_at: now.slice(0, 10), verified_at: "", verified_by: "" },
];
const sourcesB = [
  { id: SOURCE_USER_B, source_type: "brand_input", source_name: "OTHER STUDIO 品牌方资料", source_url: "", source_description: "品牌方确认信息", collected_at: now.slice(0, 10), verified_at: now.slice(0, 10), verified_by: "品牌方" },
];
function confirmed(value) {
  return { value, status: "confirmed", source_ids: [SOURCE_USER], notes: "", verified_by: "品牌方确认（测试）", verified_at: now };
}
function confirmedB(value) {
  return { value, status: "confirmed", source_ids: [SOURCE_USER_B], notes: "", verified_by: "品牌方确认（测试）", verified_at: now };
}

console.log("\n=== 1. 准备品牌、产品与选题 ===");
let brandA, brandB, brandC;
let product1, product2, product3, productOther, productC;
let topicId, postId;
{
  const created = await call("/api/member/social/brands", {
    method: "POST", token: tokenA,
    body: {
      name: "VERDELIA",
      official_url: "https://www.verdeliajewelry.com/",
      industry: "珠宝首饰",
      status: "active",
      dna: {
        fields: {
          "basic.name_en": confirmed("VERDELIA"),
          "positioning.positioning": confirmed("植物艺术珠宝"),
          "visual.style": { value: "自然、柔和、留白、手作质感", status: "ai_suggested", source_ids: [SOURCE_AI], notes: "AI 建议", verified_by: "", verified_at: "" },
          "visual.primary_colors": confirmed(["#F4EFE6", "#7A8B6F"]),
          "voice.tone": confirmed("温柔、克制、有诗意"),
          "visual.photography": { value: "自然光、浅色背景、低对比", status: "pending", source_ids: [], notes: "", verified_by: "", verified_at: "" },
          "compliance.no_fabrication": confirmed("不得编造品牌历史、销量和用户评价"),
          "compliance.sensitive": { value: "避免宗教与政治表达", status: "not_applicable", source_ids: [], notes: "", verified_by: "", verified_at: "" },
        },
      },
      sources,
    },
  });
  assert.equal(created.status, 201, created.text);
  brandA = created.json.item;

  const other = await call("/api/member/social/brands", {
    method: "POST", token: tokenA,
    body: {
      name: "OTHER STUDIO",
      industry: "银饰",
      status: "active",
      dna: {
        fields: {
          "basic.name_en": confirmedB("OTHER STUDIO"),
          "positioning.positioning": confirmedB("极简银饰"),
          "visual.style": confirmedB("黑白极简、硬光"),
          "voice.tone": confirmedB("冷静、直接"),
        },
      },
      sources: sourcesB,
    },
  });
  assert.equal(other.status, 201, other.text);
  brandB = other.json.item;

  const third = await call("/api/member/social/brands", {
    method: "POST", token: tokenA,
    body: { name: "青禾手作", industry: "手作饰品", status: "active" },
  });
  assert.equal(third.status, 201, third.text);
  brandC = third.json.item;

  async function createProduct(body) {
    const res = await call("/api/member/social/products", { method: "POST", token: tokenA, body });
    assert.equal(res.status, 201, res.text);
    return res.json.item;
  }
  product1 = await createProduct({
    title: "Paulownia Flower Earrings", brand_id: brandA.id, category: "耳环", series: "花卉系列",
    materials: "桑蚕丝、铜线、925纯银耳钩", crafts: "手工缠绕", price: "158",
    selling_points: "手工花卉造型；轻盈佩戴", description: "以泡桐花为灵感的植物艺术耳饰",
  });
  product2 = await createProduct({
    title: "Cherry Blossom Brooche", brand_id: brandA.id, category: "胸针", series: "花卉系列",
    materials: "桑蚕丝、铜线、镀金合金胸针配件", crafts: "手工塑形", price: "139",
    selling_points: "樱花造型；适合作为礼品", description: "手工樱花胸针",
  });
  product3 = await createProduct({
    title: "Lily Flower Hair Clip", brand_id: brandA.id, category: "发夹", series: "花卉系列",
    materials: "桑蚕丝、铜线、电镀黄铜发夹", crafts: "手工组装", price: "139",
    selling_points: "百合造型；日常与礼服搭配", description: "手工百合发夹",
  });
  productOther = await createProduct({ title: "Minimal Silver Ring", brand_id: brandB.id, materials: "990 银", crafts: "抛光", price: "88", selling_points: "极简" });
  productC = await createProduct({ title: "青禾手作耳饰", brand_id: brandC.id, materials: "棉线", crafts: "手工编织", price: "59", selling_points: "轻巧" });

  const topic = await call("/api/member/social/topics", {
    method: "POST", token: tokenA,
    body: {
      product_id: product1.id, title: "春日花园耳饰", direction: "以春季花园为场景展示植物艺术耳饰",
      platforms: ["instagram"], content_type: "post", goal: "awareness", audience: "注重自然审美的女性",
    },
  });
  assert.equal(topic.status, 201, topic.text);
  topicId = topic.json.item.id;

  const posts = await call(`/api/member/social/topics/${topicId}/generate-posts`, { method: "POST", token: tokenA, body: { platforms: ["instagram"] } });
  assert.equal(posts.status, 200);
  const list = await call(`/api/member/social/posts?topic_id=${topicId}`, { token: tokenA });
  postId = list.json.items[0].id;
  ok("品牌、三款产品、选题与平台文案准备完成");
}

console.log("\n=== 2. 三款产品图片资料 ===");
{
  const cases = [
    { product: product1, unique: "925纯银耳钩", others: ["镀金合金胸针配件", "电镀黄铜发夹"] },
    { product: product2, unique: "镀金合金胸针配件", others: ["925纯银耳钩", "电镀黄铜发夹"] },
    { product: product3, unique: "电镀黄铜发夹", others: ["925纯银耳钩", "镀金合金胸针配件"] },
  ];
  for (const item of cases) {
    const res = await call("/api/member/social/creative-brief", {
      method: "POST", token: tokenA,
      body: { kind: "image", product_id: item.product.id, topic_id: topicId, post_id: postId, requirements: { purpose: "产品主图" } },
    });
    assert.equal(res.status, 200, res.text);
    const brief = res.json.brief;
    assert.equal(brief.context.brand_name, "VERDELIA");
    assert.equal(brief.context.product_title, item.product.title);
    assert.match(brief.text, /品牌定位：植物艺术珠宝/);
    assert.match(brief.text, /图片用途：产品主图［学员补充］/);
    assert.ok(brief.text.includes(item.unique), brief.text);
    for (const other of item.others) {
      assert.equal(brief.text.includes(other), false, item.product.title + " 不应包含其他产品材料 " + other);
    }
    assert.match(brief.text, /产品尺寸（资料未提供，不得推断）/);
    assert.match(brief.text, /产品重量（资料未提供，不得推断）/);
    const keys = brief.sections.map((section) => section.key);
    for (const key of ["brand", "product", "content", "platform", "requirements", "missing"]) {
      assert.ok(keys.includes(key), "缺少分段：" + key);
    }
  }
  ok("三款产品图片资料正确关联品牌、材料、价格与内容主题，且不混用配件");
}

console.log("\n=== 3. 三款产品视频资料 ===");
{
  for (const product of [product1, product2, product3]) {
    const res = await call("/api/member/social/creative-brief", {
      method: "POST", token: tokenA,
      body: { kind: "video", product_id: product.id, post_id: postId, requirements: { duration: "15 秒", shooting_scene: "室内自然光桌面", format: "产品展示" } },
    });
    assert.equal(res.status, 200, res.text);
    const brief = res.json.brief;
    assert.match(brief.text, /视频创作资料/);
    assert.match(brief.text, /视频时长：15 秒［学员补充］/);
    assert.match(brief.text, /拍摄场景：室内自然光桌面［学员补充］/);
    assert.match(brief.text, /画面内容安排/);
    assert.ok(brief.text.includes(product.materials));
    assert.match(brief.text, new RegExp("产品价格：USD " + product.price));
  }
  ok("三款产品视频资料包含时长、场景、画面安排与产品事实");
}

console.log("\n=== 4. 字段状态与可信度 ===");
{
  const res = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA,
    body: { kind: "image", product_id: product1.id },
  });
  const text = res.json.brief.text;
  assert.match(text, /品牌视觉风格：自然、柔和、留白、手作质感［AI 建议］/);
  assert.match(text, /品牌摄影风格：自然光、浅色背景、低对比［待确认］/);
  assert.match(text, /不允许虚构的信息：不得编造品牌历史、销量和用户评价［已确认］/);
  assert.equal(text.includes("避免宗教与政治表达"), false);
  assert.ok(res.json.brief.warnings.some((item) => item.includes("AI 建议或待确认")));
  ok("confirmed / ai_suggested / pending / not_applicable 标记正确");
}

console.log("\n=== 5. 产品与品牌隔离 ===");
{
  const switched = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA,
    body: { kind: "image", product_id: product2.id },
  });
  assert.equal(switched.status, 200);
  assert.ok(switched.json.brief.text.includes("镀金合金胸针配件"));
  assert.equal(switched.json.brief.text.includes("Paulownia Flower Earrings"), false);
  assert.equal(switched.json.brief.text.includes("925纯银耳钩"), false);
  ok("切换产品后只读取当前产品资料");

  const otherBrand = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA,
    body: { kind: "image", product_id: productOther.id },
  });
  assert.equal(otherBrand.status, 200);
  assert.match(otherBrand.json.brief.text, /OTHER STUDIO/);
  assert.match(otherBrand.json.brief.text, /极简银饰/);
  assert.equal(otherBrand.json.brief.text.includes("植物艺术珠宝"), false);
  assert.equal(otherBrand.json.brief.text.includes("VERDELIA"), false);
  ok("切换品牌后不出现原品牌资料");

  const mismatch = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA,
    body: { kind: "image", product_id: product1.id, brand_id: brandB.id },
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.json.error, "brand_mismatch");
  ok("产品与品牌不匹配时拒绝整理");
}

console.log("\n=== 6. 缺失资料与不写死品牌 ===");
{
  const empty = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA, body: { kind: "image" },
  });
  assert.equal(empty.status, 200);
  assert.match(empty.json.brief.text, /品牌档案（未关联品牌，品牌视觉与语言规范待补充）/);
  assert.match(empty.json.brief.text, /产品资料（未选择产品）/);
  assert.ok(empty.json.brief.warnings.some((item) => item.includes("未关联品牌档案")));
  assert.ok(empty.json.brief.warnings.some((item) => item.includes("未选择产品")));

  const other = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA,
    body: { kind: "image", product_id: productC.id },
  });
  assert.equal(other.status, 200);
  assert.match(other.json.brief.text, /青禾手作/);
  assert.equal(other.json.brief.text.includes("VERDELIA"), false);
  assert.equal(other.json.brief.text.includes("植物艺术珠宝"), false);
  ok("缺失资料正常提示，未写死测试品牌");
}

console.log("\n=== 7. 多会员隔离与旧表清理 ===");
{
  const byPost = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenB, body: { kind: "image", post_id: postId },
  });
  assert.equal(byPost.status, 404);
  const byProduct = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenB, body: { kind: "video", product_id: product1.id },
  });
  assert.equal(byProduct.status, 404);
  const byBrand = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenB, body: { kind: "image", brand_id: brandA.id },
  });
  assert.equal(byBrand.status, 404);
  const own = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenB, body: { kind: "image" },
  });
  assert.equal(own.status, 200);
  assert.equal(own.json.brief.context.brand_name, "");

  const prompts = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'social_prompts'").get();
  assert.equal(prompts, undefined);
  const legacy = await call("/api/member/social/prompts/context", { token: tokenA });
  assert.equal(legacy.status, 404);
  ok("会员之间创作资料隔离，旧提示词接口与数据表已移除");
}

console.log("\n=== 8. 页面入口 ===");
{
  for (const path of ["/member/app/social/topics/", "/member/app/social/posts/", "/member/app/social/products/"]) {
    const page = await call(path, { token: tokenA });
    assert.equal(page.status, 200);
    assert.match(page.text, /social\/brief\.js/);
    assert.match(page.text, /整理图片资料/);
    assert.match(page.text, /整理视频资料/);
  }
  const promptsPage = await call("/member/app/social/prompts/", { token: tokenA });
  assert.equal(promptsPage.status, 404);
  ok("选题、文案、产品页均有资料整理入口，旧提示词页面已移除");
}

console.log(`\n全部通过：${passed} 项\n`);
