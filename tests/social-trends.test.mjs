/**
 * 市场趋势情报测试
 * 运行：node tests/social-trends.test.mjs
 *
 * 覆盖任务书 8.1：
 *   1. 不同品牌采集条件独立、可调整、可重新生成
 *   2. 不同品牌自动采集数据隔离
 *   3. 学员提交案例默认共享
 *   4. 学员可主动设置私有
 *   5. 私有案例无法被其他学员访问
 *   6. 共享案例可被其他学员查看（且不暴露原品牌私有资料）
 *   7. 其他学员不能修改或删除他人案例
 *   8. 提交者可撤销共享，撤销后其他人无法访问
 *   9. 重复链接检测（含 tracking 参数归一化）
 *  10. 无法读取公开内容时允许手动补充
 *  11. 不同会员权限隔离
 *  12. 趋势数据来源与时间字段正确
 *  13. 不存在虚构的互动数据
 *  14. 迁移幂等与回滚
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const PEPPER = "trend-test-pepper";

const { runMigration: runV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v1.mjs")).href);
const { runMigrationV2: runV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v2.mjs")).href);
const { runMigrationV3: runV3 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v3.mjs")).href);
const { runMigrationBrandV1: runBrandV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-v1.mjs")).href);
const { runMigrationBrandDnaV1: runBrandDnaV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v1.mjs")).href);
const { runMigrationBrandDnaV2: runBrandDnaV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v2.mjs")).href);
const { runMigrationProductFactsV1: runProductFactsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-products-facts-v1.mjs")).href);
const { runMigrationSocialPromptsCleanupV1: runPromptsCleanupV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-prompts-cleanup-v1.mjs")).href);
const { runMigrationSocialTrendsV1: runTrendsV1, SOCIAL_TRENDS_SCHEMA } = await import(pathToFileURL(join(root, "db", "migrate-social-trends-v1.mjs")).href);
const { runRollbackSocialTrendsV1: rollbackTrendsV1 } = await import(pathToFileURL(join(root, "db", "rollback-social-trends-v1.mjs")).href);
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
assert.equal(runTrendsV1(rawDb).ok, true);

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

const memberA = createMember("TR9301", "趋势学员 A");
const memberB = createMember("TR9302", "趋势学员 B");
const tokenA = createSession(memberA);
const tokenB = createSession(memberB);
const stamp = new Date().toISOString();

function makeSources(sourceId, ownerName) {
  return [{
    id: sourceId,
    source_type: "brand_input",
    source_name: `${ownerName} 品牌方确认资料`,
    source_url: "",
    source_description: "品牌方确认信息",
    collected_at: stamp.slice(0, 10),
    verified_at: stamp.slice(0, 10),
    verified_by: "品牌方",
  }];
}
function confirmed(sourceId, value) {
  return { value, status: "confirmed", source_ids: [sourceId], notes: "", verified_by: "品牌方确认（测试）", verified_at: stamp };
}

const SOURCE_A = "tr-src-a";
const SOURCE_A2 = "tr-src-a2";
const SOURCE_B = "tr-src-b";

async function createBrand(token, body) {
  const res = await call("/api/member/social/brands", { method: "POST", token, body });
  assert.equal(res.status, 201, res.text);
  return res.json.item;
}

console.log("\n=== 0. 准备两个会员、三个品牌 ===");
const brandA1 = await createBrand(tokenA, {
  name: "VERDELIA",
  industry: "珠宝首饰",
  status: "active",
  dna: {
    fields: {
      "basic.name_en": confirmed(SOURCE_A, "VERDELIA"),
      "basic.industry": confirmed(SOURCE_A, "珠宝首饰"),
      "positioning.niche": confirmed(SOURCE_A, "植物艺术珠宝"),
      "market.core_markets": confirmed(SOURCE_A, ["美国", "加拿大"]),
      "basic.social_platforms": confirmed(SOURCE_A, ["Instagram", "TikTok"]),
      "market.scenarios": confirmed(SOURCE_A, ["日常佩戴", "婚礼送礼"]),
      "positioning.keywords": confirmed(SOURCE_A, ["植物", "手工", "自然"]),
      "audience.personas": confirmed(SOURCE_A, [{ name: "注重自然审美的都市女性" }]),
    },
  },
  sources: makeSources(SOURCE_A, "VERDELIA"),
});
const brandA2 = await createBrand(tokenA, {
  name: "OTHER STUDIO",
  industry: "银饰",
  status: "active",
  dna: {
    fields: {
      "basic.name_en": confirmed(SOURCE_A2, "OTHER STUDIO"),
      "basic.industry": confirmed(SOURCE_A2, "银饰"),
      "positioning.niche": confirmed(SOURCE_A2, "极简银饰"),
      "market.core_markets": confirmed(SOURCE_A2, ["英国"]),
      "basic.social_platforms": confirmed(SOURCE_A2, ["Facebook"]),
      "positioning.keywords": confirmed(SOURCE_A2, ["极简", "黑白"]),
    },
  },
  sources: makeSources(SOURCE_A2, "OTHER STUDIO"),
});
const brandB1 = await createBrand(tokenB, {
  name: "BREEZE HOME",
  industry: "家居香氛",
  status: "active",
  dna: {
    fields: {
      "basic.name_en": confirmed(SOURCE_B, "BREEZE HOME"),
      "basic.industry": confirmed(SOURCE_B, "家居香氛"),
      "market.core_markets": confirmed(SOURCE_B, ["德国"]),
      "basic.social_platforms": confirmed(SOURCE_B, ["Instagram"]),
    },
  },
  sources: makeSources(SOURCE_B, "BREEZE HOME"),
});
assert.notEqual(brandA1.id, brandA2.id);
ok("两个会员、三个品牌准备完成");

console.log("\n=== 1. 每个品牌采集条件独立 ===");
{
  const cA1 = await call(`/api/member/social/trends/conditions?brand_id=${brandA1.id}`, { token: tokenA });
  assert.equal(cA1.status, 200, cA1.text);
  assert.equal(cA1.json.brand.id, brandA1.id);
  assert.equal(cA1.json.conditions.industry, "珠宝首饰");
  assert.deepEqual([...cA1.json.conditions.countries].sort(), ["加拿大", "美国"].sort());
  assert.ok(cA1.json.conditions.platforms.includes("instagram"));
  assert.ok(cA1.json.conditions.platforms.includes("tiktok"));
  assert.ok(cA1.json.conditions.keywords.includes("手工"));
  assert.ok(cA1.json.conditions.topics.includes("日常佩戴"));

  const cA2 = await call(`/api/member/social/trends/conditions?brand_id=${brandA2.id}`, { token: tokenA });
  assert.equal(cA2.status, 200, cA2.text);
  assert.equal(cA2.json.conditions.industry, "银饰");
  assert.deepEqual(cA2.json.conditions.countries, ["英国"]);
  assert.ok(cA2.json.conditions.platforms.includes("facebook"));
  assert.ok(!cA2.json.conditions.platforms.includes("instagram"));
  ok("不同品牌生成的条件互不相同");

  const put = await call("/api/member/social/trends/conditions", {
    method: "PUT", token: tokenA,
    body: { brand_id: brandA1.id, keywords: ["自定义关键词A1"], countries: ["日本"], platforms: ["instagram", "youtube"] },
  });
  assert.equal(put.status, 200, put.text);
  assert.deepEqual(put.json.conditions.keywords, ["自定义关键词A1"]);
  assert.deepEqual(put.json.conditions.countries, ["日本"]);
  assert.deepEqual(put.json.conditions.platforms, ["instagram", "youtube"]);

  const cA2Again = await call(`/api/member/social/trends/conditions?brand_id=${brandA2.id}`, { token: tokenA });
  assert.ok(!cA2Again.json.conditions.keywords.includes("自定义关键词A1"));
  assert.equal(cA2Again.json.conditions.industry, "银饰");

  const cA1Again = await call(`/api/member/social/trends/conditions?brand_id=${brandA1.id}`, { token: tokenA });
  assert.deepEqual(cA1Again.json.conditions.keywords, ["自定义关键词A1"]);
  assert.equal(cA1Again.json.saved, true);
  ok("学员调整条件只影响当前品牌，且可持久保存");

  const regen = await call("/api/member/social/trends/conditions/regenerate", {
    method: "POST", token: tokenA, body: { brand_id: brandA1.id },
  });
  assert.equal(regen.status, 200, regen.text);
  assert.ok(regen.json.conditions.keywords.includes("手工"));
  assert.ok(!regen.json.conditions.keywords.includes("自定义关键词A1"));
  ok("品牌资料变化后可重新生成条件");

  const cross = await call(`/api/member/social/trends/conditions?brand_id=${brandB1.id}`, { token: tokenA });
  assert.equal(cross.status, 200, cross.text);
  assert.notEqual(cross.json.brand.id, brandB1.id);
  const crossPut = await call("/api/member/social/trends/conditions", {
    method: "PUT", token: tokenA, body: { brand_id: brandB1.id, keywords: ["越权"] },
  });
  assert.equal(crossPut.status, 404);
  ok("会员无法读写其他会员品牌的条件");
}

console.log("\n=== 2. 自动采集：真实管道、品牌隔离、不伪造指标 ===");
{
  const recentDate = new Date(Date.now() - 2 * 86400000).toISOString();
  const oldDate = new Date(Date.now() - 40 * 86400000).toISOString();
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>珠宝趋势订阅</title>
<item><title>春季珠宝流行趋势</title><link>https://example.com/trends/jewelry-spring?utm_source=feed</link><description>柔和的植物元素与手作工艺 #jewelry #floral</description><pubDate>${recentDate}</pubDate><guid>jewelry-spring</guid></item>
<item><title>可持续珠宝手作观察</title><link>https://example.com/trends/handmade</link><description>可持续材料与珠宝手作叙事</description><pubDate>${oldDate}</pubDate><guid>handmade</guid></item>
</channel></rss>`;
  env.TREND_RSS_FEEDS = "https://feeds.example.com/jewelry.xml";
  env.TREND_FETCH = async () => new Response(rssXml, { status: 200, headers: { "content-type": "application/rss+xml" } });

  const sourcesRes = await call("/api/member/social/trends/sources", { token: tokenA });
  assert.equal(sourcesRes.status, 200);
  const rssSource = sourcesRes.json.sources.find((s) => s.key === "rss_public");
  assert.equal(rssSource.status, "available");
  const tiktokSource = sourcesRes.json.sources.find((s) => s.key === "tiktok_creative_center");
  assert.equal(tiktokSource.status, "unavailable");
  ok("数据源注册表正确反映可用状态");

  const run1 = await call("/api/member/social/trends/collect", { method: "POST", token: tokenA, body: { brand_id: brandA1.id } });
  assert.equal(run1.status, 200, run1.text);
  assert.equal(run1.json.items_created, 2);
  assert.equal(run1.json.run.status, "success");
  assert.ok(run1.json.run.sources.some((s) => s.key === "rss_public" && s.status === "success"));

  const list1 = await call(`/api/member/social/trends?brand_id=${brandA1.id}`, { token: tokenA });
  assert.equal(list1.status, 200, list1.text);
  assert.equal(list1.json.total, 2);
  assert.equal(list1.json.brand.id, brandA1.id);
  for (const item of list1.json.items) {
    assert.equal(item.source_type, "automatic");
    assert.ok(item.source_url.startsWith("https://example.com/trends/"));
    assert.ok(item.collected_at);
    assert.equal(item.views, null);
    assert.equal(item.likes, null);
    assert.equal(item.comments, null);
    assert.equal(item.country, "美国"); // 条件重新生成后回到品牌档案中的首个核心市场
    assert.equal(item.industry, "珠宝首饰");
  }
  const spring = list1.json.items.find((item) => item.source_url.endsWith("jewelry-spring"));
  const handmade = list1.json.items.find((item) => item.source_url.endsWith("handmade"));
  assert.equal(spring.source_name, "珠宝趋势订阅");
  assert.equal(spring.freshness_status, "recent");
  assert.equal(handmade.freshness_status, "history");
  assert.ok(!spring.source_url.includes("utm_source"));
  assert.ok(spring.hashtags.includes("#jewelry"));
  assert.ok(Array.isArray(spring.match_terms) && spring.match_terms.includes("珠宝"));
  assert.ok(spring.relevance_score >= 1);
  ok("自动采集写入真实来源、原始链接、采集时间，且互动指标为空");

  const filtered = await call(`/api/member/social/trends?brand_id=${brandA1.id}&date_field=published&freshness=recent`, { token: tokenA });
  assert.equal(filtered.json.total, 1);
  assert.equal(filtered.json.items[0].source_url, spring.source_url);
  const searched = await call(`/api/member/social/trends?brand_id=${brandA1.id}&q=${encodeURIComponent("可持续")}`, { token: tokenA });
  assert.equal(searched.json.total, 1);
  ok("品牌趋势支持时效与关键词筛选");

  const run2 = await call("/api/member/social/trends/collect", { method: "POST", token: tokenA, body: { brand_id: brandA1.id } });
  assert.equal(run2.json.items_created, 0);
  assert.equal(run2.json.items_updated, 2);
  const list1Again = await call(`/api/member/social/trends?brand_id=${brandA1.id}`, { token: tokenA });
  assert.equal(list1Again.json.total, 2);
  ok("自动采集按品牌与链接去重，重复采集只更新不新增");

  const crossFeed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>综合趋势订阅</title>
<item><title>极简银饰搭配趋势</title><link>https://example.com/trends/silver-minimal</link><description>极简线条与黑白配色受到关注 #silver</description><pubDate>${recentDate}</pubDate><guid>silver-minimal</guid></item>
<item><title>家居香氛氛围营造</title><link>https://example.com/trends/home-fragrance</link><description>香氛与家居空间氛围感内容增长 #fragrance</description><pubDate>${recentDate}</pubDate><guid>home-fragrance</guid></item>
<item><title>夏日沙拉食谱</title><link>https://example.com/trends/salad-recipe</link><description>简单沙拉做法与食材搭配</description><pubDate>${recentDate}</pubDate><guid>salad-recipe</guid></item>
</channel></rss>`;
  env.TREND_RSS_FEEDS = "https://feeds.example.com/mixed.xml";
  env.TREND_FETCH = async () => new Response(crossFeed, { status: 200, headers: { "content-type": "application/rss+xml" } });

  const runA2 = await call("/api/member/social/trends/collect", { method: "POST", token: tokenA, body: { brand_id: brandA2.id } });
  assert.equal(runA2.status, 200, runA2.text);
  assert.equal(runA2.json.items_created, 1);
  const rssA2 = runA2.json.run.sources.find((item) => item.key === "rss_public");
  assert.equal(rssA2.fetched_count, 3);
  assert.equal(rssA2.filtered_count, 2);
  const listA2 = await call(`/api/member/social/trends?brand_id=${brandA2.id}`, { token: tokenA });
  assert.equal(listA2.json.total, 1);
  const silverItem = listA2.json.items[0];
  assert.ok(silverItem.source_url.endsWith("silver-minimal"));
  assert.equal(silverItem.country, "英国");
  assert.equal(silverItem.industry, "银饰");
  assert.ok(silverItem.match_terms.includes("银饰"));
  assert.ok(!listA2.json.items.some((item) => item.source_url.endsWith("home-fragrance")));
  assert.ok(!listA2.json.items.some((item) => item.source_url.endsWith("salad-recipe")));

  const runB1 = await call("/api/member/social/trends/collect", { method: "POST", token: tokenB, body: { brand_id: brandB1.id } });
  assert.equal(runB1.status, 200, runB1.text);
  assert.equal(runB1.json.items_created, 1);
  const rssB1 = runB1.json.run.sources.find((item) => item.key === "rss_public");
  assert.equal(rssB1.filtered_count, 2);
  const listB1 = await call(`/api/member/social/trends?brand_id=${brandB1.id}`, { token: tokenB });
  assert.equal(listB1.json.total, 1);
  const fragranceItem = listB1.json.items[0];
  assert.ok(fragranceItem.source_url.endsWith("home-fragrance"));
  assert.ok(fragranceItem.match_terms.includes("香氛"));
  assert.ok(!listB1.json.items.some((item) => item.source_url.endsWith("silver-minimal")));
  assert.ok(!listB1.json.items.some((item) => item.source_url.endsWith("salad-recipe")));
  ok("同一 RSS 订阅源按各自品牌条件筛选，无关内容被过滤");

  const listA1Still = await call(`/api/member/social/trends?brand_id=${brandA1.id}`, { token: tokenA });
  assert.equal(listA1Still.json.total, 2);
  assert.ok(!listA1Still.json.items.some((item) => item.source_url.endsWith("salad-recipe")));
  ok("不同品牌自动采集数据相互隔离");

  const noMatchFeed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>无关订阅</title>
<item><title>夏日沙拉食谱</title><link>https://example.com/trends/salad-recipe-2</link><description>简单沙拉做法与食材搭配</description><pubDate>${recentDate}</pubDate><guid>salad-recipe-2</guid></item>
</channel></rss>`;
  env.TREND_FETCH = async () => new Response(noMatchFeed, { status: 200, headers: { "content-type": "application/rss+xml" } });
  const runNoMatch = await call("/api/member/social/trends/collect", { method: "POST", token: tokenB, body: { brand_id: brandB1.id } });
  assert.equal(runNoMatch.status, 200, runNoMatch.text);
  assert.equal(runNoMatch.json.items_created, 0);
  assert.equal(runNoMatch.json.run.status, "success");
  assert.ok(runNoMatch.json.run.message.includes("没有匹配"));
  const rssNoMatch = runNoMatch.json.run.sources.find((item) => item.key === "rss_public");
  assert.equal(rssNoMatch.item_count, 0);
  assert.equal(rssNoMatch.filtered_count, 1);
  const listB1Again = await call(`/api/member/social/trends?brand_id=${brandB1.id}`, { token: tokenB });
  assert.equal(listB1Again.json.total, 1);
  ok("没有匹配内容时返回空结果并正确记录采集状态");

  const bView = await call(`/api/member/social/trends?brand_id=${brandA1.id}`, { token: tokenB });
  assert.equal(bView.status, 200, bView.text);
  assert.equal(bView.json.brand.id, brandB1.id);
  assert.equal(bView.json.total, 1);
  assert.ok(!bView.json.items.some((item) => item.source_url.endsWith("jewelry-spring")));
  ok("会员 B 无法查看到会员 A 品牌的自动采集数据");
}

console.log("\n=== 3. 学员提交案例：默认共享、只读与权限 ===");
{
  env.TREND_FETCH = async () => { throw new Error("offline"); };
  const baseUrl = "https://www.instagram.com/p/TRENDCASE1/";
  const noisyUrl = baseUrl + "?utm_source=ig_web&igshid=abc123";

  const created = await call("/api/member/social/trends/cases", {
    method: "POST", token: tokenA, body: { brand_id: brandA1.id, source_url: noisyUrl },
  });
  assert.equal(created.status, 201, created.text);
  const caseId = created.json.item.id;
  assert.equal(created.json.item.visibility, "shared");
  assert.equal(created.json.item.platform, "instagram");
  assert.equal(created.json.item.source_url, "https://www.instagram.com/p/TRENDCASE1");
  assert.notEqual(created.json.metadata_status, "ok");
  assert.equal(created.json.item.title, "");
  ok("链接可识别平台，公开页读取失败时仍能保存");

  const patched = await call(`/api/member/social/trends/cases/${caseId}`, {
    method: "PATCH", token: tokenA,
    body: {
      title: "春季花卉耳饰爆款案例",
      summary: "以柔和自然光展示植物耳饰，构图留白",
      industry: "珠宝首饰",
      content_format: "carousel",
      hashtags: ["#jewelry", "#floral"],
      note: "参考其配色与构图",
    },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.item.title, "春季花卉耳饰爆款案例");
  assert.equal(patched.json.item.visibility, "shared");
  ok("无法读取公开内容时允许手动补充标题与摘要");

  const mineA = await call(`/api/member/social/trends/mine?brand_id=${brandA1.id}`, { token: tokenA });
  assert.equal(mineA.status, 200);
  assert.ok(mineA.json.items.some((item) => item.id === caseId));
  const mineItem = mineA.json.items.find((item) => item.id === caseId);
  assert.equal(mineItem.visibility, "shared");
  assert.equal(mineItem.submitted_by, memberA);
  assert.equal(mineItem.brand_name, "VERDELIA");
  ok("我的案例展示提交者、所属品牌与共享状态");

  const sharedB = await call("/api/member/social/trends/shared", { token: tokenB });
  assert.equal(sharedB.status, 200, sharedB.text);
  const sharedItem = sharedB.json.items.find((item) => item.id === caseId);
  assert.ok(sharedItem, "共享案例应能被会员 B 查看");
  assert.equal(sharedItem.visibility, "shared");
  assert.equal(sharedItem.title, "春季花卉耳饰爆款案例");
  assert.equal(sharedItem.views, null);
  assert.equal(sharedItem.likes, null);
  assert.equal(sharedItem.comments, null);
  assert.equal(sharedItem.submitted_by_label, "社区学员");
  assert.equal(sharedItem.industry, "珠宝首饰");
  assert.equal(sharedItem.platform, "instagram");
  assert.ok(sharedItem.submitted_at);
  for (const key of ["member_id", "brand_id", "brand_name", "submitted_by"]) {
    assert.ok(!(key in sharedItem), `共享 DTO 不应包含 ${key}`);
  }
  assert.ok(!sharedB.text.includes("VERDELIA"), "共享列表不应暴露原品牌名称");
  ok("共享案例可被其他会员查看，且不暴露原品牌私有资料");

  const otherPatch = await call(`/api/member/social/trends/cases/${caseId}`, {
    method: "PATCH", token: tokenB, body: { title: "他人篡改" },
  });
  assert.equal(otherPatch.status, 404);
  const otherDelete = await call(`/api/member/social/trends/cases/${caseId}`, { method: "DELETE", token: tokenB });
  assert.equal(otherDelete.status, 404);
  const mineB = await call("/api/member/social/trends/mine", { token: tokenB });
  assert.ok(!mineB.json.items.some((item) => item.id === caseId));
  ok("其他会员不能修改、删除他人案例，也不会出现在其我的案例");

  const dupA = await call("/api/member/social/trends/cases", {
    method: "POST", token: tokenA, body: { brand_id: brandA1.id, source_url: baseUrl + "?utm_content=x" },
  });
  assert.equal(dupA.status, 409);
  assert.equal(dupA.json.error, "duplicate");
  const dupB = await call("/api/member/social/trends/cases", {
    method: "POST", token: tokenB, body: { brand_id: brandB1.id, source_url: baseUrl },
  });
  assert.equal(dupB.status, 409);
  assert.equal(dupB.json.error, "duplicate_shared");
  ok("重复链接检测包含 tracking 参数归一化与共享链接检查");

  const toPrivate = await call(`/api/member/social/trends/cases/${caseId}`, {
    method: "PATCH", token: tokenA, body: { visibility: "private" },
  });
  assert.equal(toPrivate.status, 200, toPrivate.text);
  assert.equal(toPrivate.json.item.visibility, "private");
  const sharedAfter = await call("/api/member/social/trends/shared", { token: tokenB });
  assert.ok(!sharedAfter.json.items.some((item) => item.id === caseId));
  const sharedSelf = await call("/api/member/social/trends/shared", { token: tokenA });
  assert.ok(!sharedSelf.json.items.some((item) => item.id === caseId));
  const mineAfterPrivate = await call(`/api/member/social/trends/mine?brand_id=${brandA1.id}`, { token: tokenA });
  assert.equal(mineAfterPrivate.json.items.find((item) => item.id === caseId).visibility, "private");
  const mineBAfter = await call("/api/member/social/trends/mine", { token: tokenB });
  assert.ok(!mineBAfter.json.items.some((item) => item.id === caseId));
  ok("设为私有后，其他会员立即失去访问权限");

  const resubmitB = await call("/api/member/social/trends/cases", {
    method: "POST", token: tokenB, body: { brand_id: brandB1.id, source_url: baseUrl, title: "B 学员参考案例" },
  });
  assert.equal(resubmitB.status, 201, resubmitB.text);
  assert.equal(resubmitB.json.item.visibility, "shared");
  ok("原提交者设为私有后，其他会员可独立提交同链接");

  const deleted = await call(`/api/member/social/trends/cases/${caseId}`, { method: "DELETE", token: tokenA });
  assert.equal(deleted.status, 200, deleted.text);
  const mineAfterDelete = await call(`/api/member/social/trends/mine?brand_id=${brandA1.id}`, { token: tokenA });
  assert.ok(!mineAfterDelete.json.items.some((item) => item.id === caseId));
  ok("提交者可以删除本人案例");
}

console.log("\n=== 4. 未登录与参数校验 ===");
{
  const anon = await call("/api/member/social/trends/shared");
  assert.equal(anon.status, 401);
  const badUrl = await call("/api/member/social/trends/cases", {
    method: "POST", token: tokenA, body: { brand_id: brandA1.id, source_url: "not-a-url" },
  });
  assert.equal(badUrl.status, 400);
  assert.equal(badUrl.json.error, "invalid_url");
  const missingBrand = await call("/api/member/social/trends/cases", {
    method: "POST", token: tokenA, body: { brand_id: 999999, source_url: "https://example.com/x" },
  });
  assert.equal(missingBrand.status, 404);
  ok("未登录、非法链接与非本人品牌均被拒绝");
}

console.log("\n=== 5. 迁移幂等与回滚 ===");
{
  const tmp = new DatabaseSync(":memory:");
  tmp.exec(readFileSync(join(root, "db", "schema.sql"), "utf8"));
  assert.equal(runTrendsV1(tmp).ok, true);
  assert.equal(runTrendsV1(tmp).ok, true);
  const tables = tmp.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'social_trend%'").all();
  assert.deepEqual(tables.map((t) => t.name).sort(), ["social_trend_conditions", "social_trend_runs", "social_trends"]);
  const rollback = rollbackTrendsV1(tmp);
  assert.equal(rollback.ok, true);
  const after = tmp.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'social_trend%'").all();
  assert.equal(after.length, 0);
  assert.equal(runTrendsV1(tmp).ok, true);
  ok("趋势迁移可幂等执行，回滚可完整删除并重新建立");
}

console.log("\n=== 6. 正式迁移结构与 --print-sql 一致 ===");
{
  // 建表 DDL 必须直接包含两列，--print-sql 输出即完整结构
  assert.match(SOCIAL_TRENDS_SCHEMA, /match_terms\s+TEXT/);
  assert.match(SOCIAL_TRENDS_SCHEMA, /relevance_score\s+INTEGER/);

  const fresh = new DatabaseSync(":memory:");
  fresh.exec(readFileSync(join(root, "db", "schema.sql"), "utf8"));
  assert.equal(runTrendsV1(fresh).ok, true);
  const freshCols = fresh.prepare("PRAGMA table_info(social_trends)").all().map((c) => c.name);
  ["match_terms", "relevance_score"].forEach((col) => assert.ok(freshCols.includes(col), col));
  // 已包含在 DDL 中时不得再走 ALTER，重复执行不报错
  const again = runTrendsV1(fresh);
  assert.equal(again.ok, true);
  assert.ok(!again.applied.includes("social_trends.match_terms"));
  assert.ok(!again.applied.includes("social_trends.relevance_score"));

  // 历史库（建表时缺两列）仍能被补齐
  const legacy = new DatabaseSync(":memory:");
  legacy.exec("CREATE TABLE social_trends (id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL, brand_id INTEGER NOT NULL, source_type TEXT NOT NULL DEFAULT 'manual', source_url TEXT NOT NULL, url_hash TEXT NOT NULL, collected_at TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'private', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
  assert.equal(runTrendsV1(legacy).ok, true);
  const legacyCols = legacy.prepare("PRAGMA table_info(social_trends)").all().map((c) => c.name);
  ["match_terms", "relevance_score"].forEach((col) => assert.ok(legacyCols.includes(col), col));
  ok("--print-sql 与正式迁移一致，新库直接含列，历史库可幂等补列");
}

console.log(`\n全部通过：${passed} 项\n`);
