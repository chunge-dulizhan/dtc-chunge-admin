/**
 * 社媒内容策划工作台 · 第二阶段测试
 * 运行：node tests/social-studio-phase2.test.mjs
 *
 * 覆盖：
 *   1. v2 迁移幂等、字段与唯一索引
 *   2. 选题批量生成三平台文案、防重复（接口层 + 数据库层）
 *   3. 三平台文案独立编辑、状态、删除
 *   4. 软删除后允许重新生成
 *   5. 手动新建平台文案
 *   6. AI 结果回填二次确认
 *   7. 图片/视频提示词 CRUD、复制、归档、上下文带入
 *   8. 双会员隔离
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
const { runMigrationSocialTrendsV1: runTrendsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-trends-v1.mjs")).href);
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
const v2 = runV2(rawDb);
assert.equal(v2.ok, true, "v2 迁移应成功");
const v2again = runV2(rawDb);
assert.equal(v2again.ok, true);
assert.equal(v2again.applied.length, 0);
assert.equal(v2again.deduped, 0);
assert.equal(runV3(rawDb).ok, true, "v3 迁移应成功");
assert.equal(runV4(rawDb).ok, true, "v4 迁移应成功");
assert.equal(runBrandV1(rawDb).ok, true, "品牌迁移应成功");
assert.equal(runBrandDnaV1(rawDb).ok, true, "Brand DNA 迁移应成功");
assert.equal(runProductFactsV1(rawDb).ok, true, "产品事实迁移应成功");
assert.equal(runBrandDnaV2(rawDb).ok, true, "Brand DNA V2 迁移应成功");
assert.equal(runTrendsV1(rawDb).ok, true, "趋势/收藏迁移应成功");
const cleanup = runPromptsCleanupV1(rawDb);
assert.equal(cleanup.ok, true, "提示词表清理迁移应成功");
assert.equal(cleanup.skipped, false, "提示词表应被实际清理");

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

const memberA = createMember("CG9101", "学员 A");
const memberB = createMember("CG9102", "学员 B");
const tokenA = createSession(memberA);
const tokenB = createSession(memberB);

console.log("\n=== 1. 迁移与索引 ===");
{
  const postCols = rawDb.prepare("PRAGMA table_info(social_posts)").all().map((c) => c.name);
  assert.ok(postCols.includes("prompt_text") && postCols.includes("ai_result"));
  const promptTable = rawDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'social_prompts'")
    .get();
  assert.equal(promptTable, undefined, "提示词表应已删除");
  const promptIndexes = rawDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_social_prompts%'")
    .all();
  assert.equal(promptIndexes.length, 0, "提示词索引应已删除");
  const indexes = rawDb.prepare("PRAGMA index_list(social_posts)").all();
  assert.ok(indexes.some((i) => i.name === "uq_social_posts_active_platform" && i.unique === 1));
  ok("v2 字段与部分唯一索引存在，旧提示词表已清理");
}

console.log("\n=== 2. 批量生成与防重复 ===");
let productId, topicId;
{
  const p = await call("/api/member/social/products", {
    method: "POST", token: tokenA,
    body: { title: "便携宠物饮水杯", category: "宠物用品", selling_points: "双重防漏；单手开合", target_audience: "养宠女性", price: "29.9", keywords: "宠物,便携" },
  });
  assert.equal(p.status, 201);
  productId = p.json.item.id;

  const t = await call("/api/member/social/topics", {
    method: "POST", token: tokenA,
    body: { product_id: productId, title: "带宠物出门不洒水", direction: "围绕便携和防漏做痛点场景", platforms: ["instagram", "facebook", "tiktok"], content_type: "reel", goal: "conversion", audience: "养宠女性" },
  });
  assert.equal(t.status, 201);
  topicId = t.json.item.id;

  const gen = await call(`/api/member/social/topics/${topicId}/generate-posts`, { method: "POST", token: tokenA, body: {} });
  assert.equal(gen.status, 200);
  assert.equal(gen.json.created.length, 3);
  assert.equal(gen.json.skipped.length, 0);

  const again = await call(`/api/member/social/topics/${topicId}/generate-posts`, { method: "POST", token: tokenA, body: { platforms: ["instagram", "facebook", "tiktok"] } });
  assert.equal(again.json.created.length, 0);
  assert.equal(again.json.skipped.length, 3);

  const list = await call(`/api/member/social/posts?topic_id=${topicId}`, { token: tokenA });
  assert.equal(list.json.total, 3);
  const drafts = {};
  list.json.items.forEach((p) => (drafts[p.platform] = p));
  assert.match(drafts.instagram.caption, /#/);
  assert.match(drafts.facebook.caption, /评论区/);
  assert.match(drafts.tiktok.caption, /前 3 秒/);
  assert.match(drafts.instagram.prompt_text, /Instagram/);
  assert.match(drafts.tiktok.prompt_text, /TikTok/);
  ok("三平台各生成一条平台化初稿与提示词，重复请求全部跳过");

  // 已有记录正文为空时，再次生成自动补齐初稿（不覆盖已填写内容）
  await call(`/api/member/social/posts/${drafts.instagram.id}`, { method: "PATCH", token: tokenA, body: { caption: "" } });
  const refill = await call(`/api/member/social/topics/${topicId}/generate-posts`, {
    method: "POST", token: tokenA, body: { platforms: ["instagram"] },
  });
  assert.equal(refill.json.created.length, 0);
  assert.equal(refill.json.filled.length, 1);
  const refilled = await call(`/api/member/social/posts/${drafts.instagram.id}`, { token: tokenA });
  assert.match(refilled.json.item.caption, /#/);
  ok("已有空正文文案再次生成时自动补齐平台初稿");

  await call(`/api/member/social/posts/${drafts.instagram.id}`, { method: "PATCH", token: tokenA, body: { caption: "手工草稿正文" } });
  const refresh = await call(`/api/member/social/topics/${topicId}/generate-posts`, {
    method: "POST", token: tokenA, body: { platforms: ["instagram"], refresh_drafts: true },
  });
  assert.equal(refresh.json.refreshed.length, 1);
  const refreshed = await call(`/api/member/social/posts/${drafts.instagram.id}`, { token: tokenA });
  assert.notEqual(refreshed.json.item.caption, "手工草稿正文");
  assert.match(refreshed.json.item.caption, /#/);
  ok("勾选重新生成可覆盖草稿正文");

  assert.throws(() => {
    rawDb.prepare(
      "INSERT INTO social_posts (member_id, topic_id, product_id, platform, content_type, title, status, created_at, updated_at) VALUES (?, ?, ?, 'instagram', 'post', '数据库层重复', 'draft', ?, ?)"
    ).run(memberA, topicId, productId, new Date().toISOString(), new Date().toISOString());
  }, /UNIQUE/);
  ok("数据库唯一索引阻止同选题同平台重复插入");
}

console.log("\n=== 3. 三平台独立编辑 ===");
let igId, fbId, ttId;
{
  const list = await call(`/api/member/social/posts?topic_id=${topicId}`, { token: tokenA });
  const before = {};
  list.json.items.forEach((p) => {
    before[p.platform] = p;
    if (p.platform === "instagram") igId = p.id;
    if (p.platform === "facebook") fbId = p.id;
    if (p.platform === "tiktok") ttId = p.id;
  });
  assert.ok(igId && fbId && ttId);

  const patch = await call(`/api/member/social/posts/${igId}`, {
    method: "PATCH", token: tokenA,
    body: { platform: "instagram", content_type: "reel", title: "IG 专属标题", caption: "IG 正文：视觉 + 生活方式", hashtags: "#pet #outdoor", status: "draft" },
  });
  assert.equal(patch.status, 200);

  const [ig, fb, tt] = await Promise.all([
    call(`/api/member/social/posts/${igId}`, { token: tokenA }),
    call(`/api/member/social/posts/${fbId}`, { token: tokenA }),
    call(`/api/member/social/posts/${ttId}`, { token: tokenA }),
  ]);
  assert.equal(ig.json.item.caption, "IG 正文：视觉 + 生活方式");
  assert.equal(fb.json.item.caption, before.facebook.caption);
  assert.equal(tt.json.item.caption, before.tiktok.caption);
  ok("编辑 Instagram 不影响 Facebook / TikTok");

  await call(`/api/member/social/posts/${fbId}`, {
    method: "PATCH", token: tokenA,
    body: { platform: "facebook", content_type: "post", title: "FB 专属标题", caption: "FB 故事化正文", status: "review" },
  });
  const ig2 = await call(`/api/member/social/posts/${igId}`, { token: tokenA });
  assert.equal(ig2.json.item.caption, "IG 正文：视觉 + 生活方式");
  assert.equal(ig2.json.item.status, "draft");
  ok("编辑 Facebook 不影响 Instagram，状态也独立");

  const st = await call(`/api/member/social/posts/${ttId}/status`, { method: "POST", token: tokenA, body: { status: "published" } });
  assert.equal(st.status, 200);
  const tt2 = await call(`/api/member/social/posts/${ttId}`, { token: tokenA });
  assert.equal(tt2.json.item.status, "published");
  ok("TikTok 文案状态独立调整");
}

console.log("\n=== 4. 提示词与 AI 回填 ===");
{
  const prompt = await call(`/api/member/social/posts/${igId}/prompt`, { method: "POST", token: tokenA, body: { tone: "口语化" } });
  assert.equal(prompt.status, 200);
  assert.match(prompt.json.prompt, /Instagram/);
  assert.match(prompt.json.prompt, /便携宠物饮水杯/);
  assert.match(prompt.json.prompt, /口语化/);
  assert.match(prompt.json.prompt, /标签/);
  ok("文案提示词包含平台规则、产品资料与语气");

  // 初始草稿非空，先清空正文以验证“正文为空可直接回填”
  await call(`/api/member/social/posts/${ttId}`, { method: "PATCH", token: tokenA, body: { caption: "" } });
  const emptyApply = await call(`/api/member/social/posts/${ttId}/apply-result`, {
    method: "POST", token: tokenA, body: { ai_result: "TikTok 口播：前三秒先摔一次杯子" },
  });
  assert.equal(emptyApply.status, 200);
  const tt = await call(`/api/member/social/posts/${ttId}`, { token: tokenA });
  assert.equal(tt.json.item.caption, "TikTok 口播：前三秒先摔一次杯子");
  ok("正文为空时可直接回填 AI 结果");

  const conflict = await call(`/api/member/social/posts/${ttId}/apply-result`, {
    method: "POST", token: tokenA, body: { ai_result: "新的 AI 文案" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error, "confirm_required");
  const still = await call(`/api/member/social/posts/${ttId}`, { token: tokenA });
  assert.equal(still.json.item.caption, "TikTok 口播：前三秒先摔一次杯子");
  ok("正文已有内容时未确认不覆盖");

  const forced = await call(`/api/member/social/posts/${ttId}/apply-result`, {
    method: "POST", token: tokenA, body: { ai_result: "确认后的新文案", force: true },
  });
  assert.equal(forced.status, 200);
  const ig = await call(`/api/member/social/posts/${igId}`, { token: tokenA });
  assert.equal(ig.json.item.caption, "IG 正文：视觉 + 生活方式");
  ok("确认后覆盖仅影响当前平台文案");
}

console.log("\n=== 5. 软删除与重新生成 ===");
{
  await call(`/api/member/social/posts/${ttId}`, { method: "DELETE", token: tokenA });
  const list = await call(`/api/member/social/posts?topic_id=${topicId}`, { token: tokenA });
  assert.equal(list.json.total, 2);

  const regen = await call(`/api/member/social/topics/${topicId}/generate-posts`, {
    method: "POST", token: tokenA, body: { platforms: ["tiktok"] },
  });
  assert.equal(regen.json.created.length, 1);
  assert.equal(regen.json.skipped.length, 0);
  ok("软删除后允许重新生成同平台文案");
}

console.log("\n=== 6. 手动新建平台文案 ===");
{
  const dup = await call("/api/member/social/posts", {
    method: "POST", token: tokenA,
    body: { topic_id: topicId, platform: "instagram", title: "重复 IG", caption: "x" },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error, "duplicate_post");
  ok("同选题同平台手动新建被拒绝");

  const manual = await call("/api/member/social/posts", {
    method: "POST", token: tokenA,
    body: { platform: "facebook", title: "手动补录 FB 文案", caption: "手动新建的正文", status: "draft" },
  });
  assert.equal(manual.status, 201);
  assert.equal(manual.json.item.topic_id, null);
  const list = await call("/api/member/social/posts?q=" + encodeURIComponent("手动补录"), { token: tokenA });
  assert.equal(list.json.total, 1);
  ok("可手动新建不关联选题的平台文案");
}

console.log("\n=== 7. 图片 / 视频创作资料 ===");
{
  const img = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA,
    body: {
      kind: "image", post_id: igId, platform: "instagram",
      requirements: { purpose: "产品主图", subject: "便携宠物饮水杯", composition: "产品居右", scene: "户外徒步", lighting: "清晨自然光" },
    },
  });
  assert.equal(img.status, 200);
  assert.equal(img.json.brief.context.post_id, igId);
  assert.equal(img.json.brief.context.product_title, "便携宠物饮水杯");
  assert.match(img.json.brief.text, /图片创作资料/);
  assert.match(img.json.brief.text, /图片主体：便携宠物饮水杯/);
  assert.match(img.json.brief.text, /产品卖点/);
  assert.match(img.json.brief.text, /Instagram/);
  assert.match(img.json.brief.text, /产品重量（资料未提供，不得推断）/);
  assert.ok(img.json.brief.sections.length >= 4);
  ok("图片创作资料自动继承产品、选题、平台文案与补充要求");

  const video = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA,
    body: {
      kind: "video", post_id: igId,
      requirements: { duration: "10s", shooting_scene: "公园", shot_plan: "0-3 秒产品特写" },
    },
  });
  assert.equal(video.status, 200);
  assert.match(video.json.brief.text, /视频创作资料/);
  assert.match(video.json.brief.text, /视频时长：10s/);
  assert.match(video.json.brief.text, /画面内容安排：0-3 秒产品特写/);
  ok("视频创作资料包含时长、场景与画面安排");

  const second = await call("/api/member/social/products", {
    method: "POST", token: tokenA,
    body: { title: "便携宠物饮水杯 Pro", materials: "Tritan", crafts: "一体成型", selling_points: "更强防漏", price: "39.9" },
  });
  assert.equal(second.status, 201);
  const switched = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA,
    body: { kind: "image", post_id: igId, product_id: second.json.item.id },
  });
  assert.equal(switched.status, 200);
  assert.equal(switched.json.brief.context.product_title, "便携宠物饮水杯 Pro");
  assert.match(switched.json.brief.text, /产品材料：Tritan/);
  assert.match(switched.json.brief.text, /产品工艺：一体成型/);
  ok("切换产品后创作资料同步更新");

  const badKind = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA, body: { kind: "audio" },
  });
  assert.equal(badKind.status, 400);
  const missingProduct = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenA, body: { kind: "image", product_id: 999999 },
  });
  assert.equal(missingProduct.status, 404);
  ok("非法创作类型与不存在产品被拒绝");
}

console.log("\n=== 8. 删除选题与数据保留 ===");
{
  const del = await call(`/api/member/social/topics/${topicId}`, { method: "DELETE", token: tokenA });
  assert.equal(del.status, 200);
  const posts = await call(`/api/member/social/posts?topic_id=${topicId}`, { token: tokenA });
  assert.equal(posts.json.total, 3);
  assert.equal(posts.json.items[0].topic_title, "");
  ok("删除选题后平台文案保留，不级联删除");
}

console.log("\n=== 9. 双会员隔离 ===");
{
  const listB = await call("/api/member/social/posts", { token: tokenB });
  assert.equal(listB.json.total, 0);
  const getB = await call(`/api/member/social/posts/${igId}`, { token: tokenB });
  assert.equal(getB.status, 404);
  const patchB = await call(`/api/member/social/posts/${igId}`, {
    method: "PATCH", token: tokenB,
    body: { platform: "instagram", title: "篡改", caption: "x", status: "draft" },
  });
  assert.equal(patchB.status, 404);
  const delB = await call(`/api/member/social/posts/${igId}`, { method: "DELETE", token: tokenB });
  assert.equal(delB.status, 404);
  const briefB = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenB, body: { kind: "image", post_id: igId },
  });
  assert.equal(briefB.status, 404);
  const briefProductB = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenB, body: { kind: "image", product_id: productId },
  });
  assert.equal(briefProductB.status, 404);
  const briefEmptyB = await call("/api/member/social/creative-brief", {
    method: "POST", token: tokenB, body: { kind: "image" },
  });
  assert.equal(briefEmptyB.status, 200);
  assert.match(briefEmptyB.json.brief.text, /产品资料（未选择产品）/);
  const genB = await call(`/api/member/social/topics/${topicId}/generate-posts`, { method: "POST", token: tokenB, body: {} });
  assert.equal(genB.status, 404);
  ok("会员 B 无法读取会员 A 的文案、产品或创作资料");
}

console.log("\n=== 10. 统计与页面 ===");
{
  const summary = await call("/api/member/social/summary", { token: tokenA });
  assert.equal(typeof summary.json.stats.planned, "number");
  assert.equal(Array.isArray(summary.json.upcoming), true);
  assert.equal(Array.isArray(summary.json.recent_cases), true);
  assert.equal("prompts" in summary.json.stats, false);
  ok("工作台统计改为品牌/收藏/排期口径，不再包含提示词统计");

  const page = await call("/member/app/social/posts/", { token: tokenA });
  assert.equal(page.status, 308);
  const topicsPage = await call("/member/app/social/topics/", { token: tokenA });
  assert.equal(topicsPage.status, 308);
  const promptsPage = await call("/member/app/social/prompts/", { token: tokenA });
  assert.equal(promptsPage.status, 404);
  const legacyApi = await call("/api/member/social/prompts?kind=image", { token: tokenA });
  assert.equal(legacyApi.status, 404);
  ok("旧文案/选题入口重定向到工作台，旧提示词页面与接口已移除");
}

console.log(`\n全部通过：${passed} 项\n`);
