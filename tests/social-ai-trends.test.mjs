/**
 * 第四阶段第三部分：AI 趋势分析与 AI 选题联动测试
 * 运行：node tests/social-ai-trends.test.mjs
 *
 * 覆盖：
 *   1. Granite / Mistral 调用与模型切换
 *   2. 真实 usage.neurons 记录与用量日志
 *   3. 会员配额与全站预算保护
 *   4. AI 调用失败降级，不影响原始趋势
 *   5. 两会员两品牌隔离、私有案例隔离、共享案例可参考
 *   6. 相同输入复用分析结果
 *   7. 单条 / 多条趋势生成选题并持久关联来源
 *   8. 趋势撤销共享后历史选题仍保留来源快照
 *   9. 平台文案提示词读取选题趋势参考
 *  10. 迁移幂等与回滚
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const PEPPER = "ai-trends-test-pepper";

const { runMigration: runV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v1.mjs")).href);
const { runMigrationV2: runV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v2.mjs")).href);
const { runMigrationV3: runV3 } = await import(pathToFileURL(join(root, "db", "migrate-social-studio-v3.mjs")).href);
const { runMigrationBrandV1: runBrandV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-v1.mjs")).href);
const { runMigrationBrandDnaV1: runBrandDnaV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v1.mjs")).href);
const { runMigrationBrandDnaV2: runBrandDnaV2 } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v2.mjs")).href);
const { runMigrationProductFactsV1: runProductFactsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-products-facts-v1.mjs")).href);
const { runMigrationSocialPromptsCleanupV1: runPromptsCleanupV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-prompts-cleanup-v1.mjs")).href);
const { runMigrationSocialTrendsV1: runTrendsV1 } = await import(pathToFileURL(join(root, "db", "migrate-social-trends-v1.mjs")).href);
const { runMigrationAiTrendsV1: runAiTrendsV1 } = await import(pathToFileURL(join(root, "db", "migrate-ai-trends-v1.mjs")).href);
const { runRollbackAiTrendsV1: rollbackAiTrendsV1 } = await import(pathToFileURL(join(root, "db", "rollback-ai-trends-v1.mjs")).href);
const worker = (await import(pathToFileURL(join(root, "public", "_worker.js")).href)).default;
const { estimateNeurons, estimateRequestNeurons, estimatePromptTokens, callWorkersAi } = await import(
  pathToFileURL(join(root, "public", "_server", "ai.mjs")).href
);
const {
  AI_RESERVATION_TTL_SECONDS,
  AI_RUNNING_LEASE_SECONDS,
  AI_HEARTBEAT_INTERVAL_MS,
  getAiUsageSummary,
  reserveAiQuota,
  markAiReservationRunning,
  heartbeatAiReservation,
  reapStaleAiReservations,
  settleAiReservation,
  releaseAiReservationForMember,
  listSuspectedStaleReservations,
  releaseSuspectedStaleReservation,
} = await import(pathToFileURL(join(root, "public", "_server", "social-api.mjs")).href);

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
for (const [name, fn] of [
  ["v1", runV1],
  ["v2", runV2],
  ["v3", runV3],
  ["brand-v1", runBrandV1],
  ["brand-dna-v1", runBrandDnaV1],
  ["brand-dna-v2", runBrandDnaV2],
  ["product-facts-v1", runProductFactsV1],
  ["prompts-cleanup-v1", runPromptsCleanupV1],
  ["trends-v1", runTrendsV1],
  ["ai-trends-v1", runAiTrendsV1],
]) {
  const result = fn(rawDb);
  assert.equal(result.ok, true, `${name} migration failed: ${(result.errors || []).join("; ")}`);
}

const db = makeD1(rawDb);

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function createAiMock() {
  const state = { calls: [], fail: false, omitNeurons: false, delayMs: 0 };
  return {
    calls: state.calls,
    setFail(value) {
      state.fail = value;
    },
    setOmitNeurons(value) {
      state.omitNeurons = value;
    },
    setDelay(value) {
      state.delayMs = Number(value) || 0;
    },
    async run(model, payload) {
      if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      if (state.fail) throw new Error("mock model unavailable");
      const messages = (payload && payload.messages) || [];
      const user = messages.filter((item) => item.role === "user").map((item) => item.content).join("\n");
      state.calls.push({ model, payload, user });
      const ids = [];
      const regex = /trend_id=(\d+)/g;
      let match;
      while ((match = regex.exec(user)) && ids.length < 10) {
        const id = Number(match[1]);
        if (!ids.includes(id)) ids.push(id);
      }
      let response;
      if (user.includes("【分析任务】")) {
        response = {
          overall_summary: "所选趋势与品牌内容方向存在可执行机会。",
          brand_match: "high",
          brand_match_reason: "主题与目标受众相关（AI 判断）。",
          items: ids.map((id) => ({
            trend_id: id,
            theme: "场景化内容表达",
            summary: "趋势摘要",
            brand_relevance: { level: "high", reason: "与品牌定位相关（AI 判断）。" },
            content_opportunity: "可制作系列短视频。",
            recommended_platforms: ["instagram", "facebook"],
            recommended_formats: ["reels", "carousel"],
            related_products: [],
            recommendation: "先做一条验证内容。",
            confidence: "ai_judgment",
            views: 999999,
            likes: 88888,
          })),
          caveats: ["暂无真实互动数据"],
        };
      } else {
        const refs = ids.slice(0, 2).map((id) => ({ trend_id: id, title: "模型自拟标题" }));
        response = {
          topics: [
            {
              title: "AI 选题一：真实使用场景",
              angle: "第一视角记录使用过程",
              audience: "目标客户",
              platforms: ["instagram"],
              content_format: "reels",
              related_products: [],
              trend_refs: refs,
              why_brand: "与品牌调性一致。",
              creation_tips: "前三秒展示痛点。",
            },
            {
              title: "AI 选题二：材质细节",
              angle: "微距展示材质与工艺",
              audience: "重视品质的客户",
              platforms: ["facebook"],
              content_format: "carousel",
              related_products: [],
              trend_refs: ids.slice(1, 2).map((id) => ({ trend_id: id, title: "模型自拟标题" })),
              why_brand: "强化品牌可信度。",
              creation_tips: "用 3-5 张细节图。",
            },
          ],
        };
      }
      const usage = { prompt_tokens: 900, completion_tokens: 400 };
      if (!state.omitNeurons) usage.neurons = 12.345;
      return {
        response: JSON.stringify(response),
        usage,
      };
    },
  };
}

const ai = createAiMock();
const env = {
  DB: db,
  CODE_PEPPER: PEPPER,
  AI: ai,
  AI_MEMBER_DAILY_NEURONS: "1000",
  AI_SITE_DAILY_NEURONS: "7000",
};
const ctx = { waitUntil() {} };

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
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* html */
  }
  return { status: res.status, json: parsed, text };
}

async function aiUsageSummaryForTest(token) {
  const res = await call("/api/member/social/ai/status", { token });
  return res.json.quota;
}

let passed = 0;
function ok(name) {
  passed += 1;
  console.log("  ✓ " + name);
}

const memberA = createMember("AI9301", "AI 学员 A");
const memberB = createMember("AI9302", "AI 学员 B");
const tokenA = createSession(memberA);
const tokenB = createSession(memberB);
const now = new Date().toISOString();

function createBrand(memberId, name, industry, positioning) {
  return rawDb
    .prepare(
      `INSERT INTO social_brands (member_id, name, industry, positioning, target_audience, tone, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?) RETURNING id`
    )
    .get(memberId, name, industry, positioning, "目标受众", "专业可信", now, now).id;
}

function createProduct(memberId, brandId, title, selling) {
  return rawDb
    .prepare(
      `INSERT INTO social_products (member_id, brand_id, title, category, selling_points, target_audience, currency, status, created_at, updated_at)
       VALUES (?, ?, ?, '测试分类', ?, '目标受众', 'USD', 'active', ?, ?) RETURNING id`
    )
    .get(memberId, brandId, title, selling, now, now).id;
}

function createTrend({ memberId, brandId, sourceType = "automatic", visibility = "private", title, summary, url, platform = "instagram" }) {
  return rawDb
    .prepare(
      `INSERT INTO social_trends
        (member_id, brand_id, source_type, source_name, source_adapter, platform, source_url, url_hash,
         external_id, title, summary, country, industry, hashtags, content_format, published_at, collected_at,
         note, visibility, submitted_by, collection_status, status, created_at, updated_at)
       VALUES (?, ?, ?, '示例来源', 'test', ?, ?, ?, '', ?, ?, 'US', '珠宝首饰', '["#trend"]', 'reels', ?, ?,
         '', ?, ?, 'success', 'active', ?, ?) RETURNING id`
    )
    .get(
      memberId,
      brandId,
      sourceType,
      platform,
      url,
      sha256(url),
      title,
      summary,
      now,
      now,
      visibility,
      memberId,
      now,
      now
    ).id;
}

const brandA = createBrand(memberA, "AlphaBrand", "珠宝首饰", "植物艺术珠宝");
const brandB = createBrand(memberB, "BetaOutdoor", "户外装备", "轻量露营装备");
createProduct(memberA, brandA, "植物耳环", "手工植物艺术");
createProduct(memberB, brandB, "露营灯", "轻量便携");

const trendA1 = createTrend({ memberId: memberA, brandId: brandA, title: "植物艺术珠宝趋势 A1", summary: "植物元素在珠宝中的表达", url: "https://example.com/a1" });
const trendA2 = createTrend({ memberId: memberA, brandId: brandA, title: "手工饰品内容趋势 A2", summary: "手工工艺短视频", url: "https://example.com/a2" });
const trendB1 = createTrend({ memberId: memberB, brandId: brandB, title: "轻量露营装备趋势 B1", summary: "户外露营内容", url: "https://example.com/b1" });
const privateA = createTrend({ memberId: memberA, brandId: brandA, sourceType: "manual", title: "A 的私有案例", summary: "仅自己可见", url: "https://example.com/pa" });
const sharedA = createTrend({ memberId: memberA, brandId: brandA, sourceType: "manual", visibility: "shared", title: "A 的共享案例", summary: "公开参考案例", url: "https://example.com/sa" });
const privateB = createTrend({ memberId: memberB, brandId: brandB, sourceType: "manual", title: "B 的私有案例", summary: "B 品牌私有资料", url: "https://example.com/pb" });

/* ---------------- 1. AI 状态与模型配置 ---------------- */
{
  const res = await call("/api/member/social/ai/status", { token: tokenA });
  assert.equal(res.status, 200);
  assert.equal(res.json.available, true);
  const ids = res.json.models.map((m) => m.id);
  assert.ok(ids.includes("@cf/ibm-granite/granite-4.0-h-micro"));
  assert.ok(ids.includes("@cf/mistralai/mistral-small-3.1-24b-instruct"));
  assert.equal(res.json.quota.member_limit, 1000);
  assert.equal(res.json.quota.site_limit, 7000);
  assert.equal(res.json.day_reset, "00:00 UTC");
  ok("AI 状态接口返回两个模型、可用状态与配额上限");
}

/* ---------------- 2. Granite 单条趋势分析 ---------------- */
let graniteAnalysis = null;
{
  const before = ai.calls.length;
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenA,
    body: { brand_id: brandA, items: [{ scope: "brand", id: trendA1 }], mode: "standard" },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.cached, false);
  assert.equal(res.json.analysis.model, "granite");
  assert.equal(ai.calls.length, before + 1);
  assert.equal(ai.calls[ai.calls.length - 1].model, "@cf/ibm-granite/granite-4.0-h-micro");
  assert.equal(res.json.usage.neurons, 12.345);
  assert.equal(res.json.usage.neuron_source, "usage.neurons");
  assert.equal(res.json.analysis.trend_ids.length, 1);
  assert.equal(res.json.analysis.result.items[0].trend_id, trendA1);
  assert.equal(res.json.analysis.result.items[0].views, null, "不得保留模型编造的浏览量");
  assert.equal(res.json.analysis.result.items[0].likes, null);
  assert.ok(res.json.analysis.result.caveats.length >= 1);
  assert.ok(res.json.analysis.sources[0].source_url.includes("example.com/a1"));
  const usageRow = rawDb
    .prepare("SELECT * FROM social_ai_usage WHERE member_id = ? AND feature = 'trend_analysis' ORDER BY id DESC LIMIT 1")
    .get(memberA);
  assert.equal(Number(usageRow.neurons), 12.345);
  assert.equal(usageRow.neuron_source, "usage.neurons");
  graniteAnalysis = res.json.analysis;
  ok("Granite 分析成功并记录真实 usage.neurons，过滤虚构互动数据");
}

/* ---------------- 3. 相同输入复用缓存 ---------------- */
{
  const before = ai.calls.length;
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenA,
    body: { brand_id: brandA, items: [{ scope: "brand", id: trendA1 }], mode: "standard" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.cached, true);
  assert.equal(ai.calls.length, before, "相同输入不应重复调用 AI");
  ok("相同数据与配置复用已有分析结果，不重复消耗 Neurons");
}

/* ---------------- 4. Mistral 深度分析 ---------------- */
{
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenA,
    body: { brand_id: brandA, items: [{ scope: "brand", id: trendA1 }], mode: "deep" },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.analysis.model, "mistral");
  assert.equal(ai.calls[ai.calls.length - 1].model, "@cf/mistralai/mistral-small-3.1-24b-instruct");
  ok("深度分析正确切换到 Mistral Small 3.1 24B");
}

/* ---------------- 5. 多条趋势综合分析 ---------------- */
{
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenA,
    body: {
      brand_id: brandA,
      items: [
        { scope: "brand", id: trendA1 },
        { scope: "brand", id: trendA2 },
      ],
      mode: "standard",
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.analysis.trend_ids.length, 2);
  assert.equal(res.json.analysis.result.items.length, 2);
  const key = res.json.analysis.trend_ids;
  assert.deepEqual(key, [trendA1, trendA2]);
  ok("多条趋势综合分析返回逐条结果并记录引用趋势 ID");
}

/* ---------------- 6. 会员 / 品牌 / 私有案例隔离 ---------------- */
{
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenA,
    body: { brand_id: brandA, items: [{ scope: "brand", id: trendB1 }], mode: "standard" },
  });
  assert.equal(res.status, 404, "不能分析其他品牌的自动趋势");
  ok("其他品牌的自动趋势不可用于当前品牌分析");
}
{
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenB,
    body: { brand_id: brandB, items: [{ scope: "mine", id: privateA }], mode: "standard" },
  });
  assert.equal(res.status, 404, "不能读取其他会员私有案例");
  ok("私有案例不进入其他会员的分析上下文");
}
{
  const beforeCalls = ai.calls.length;
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenB,
    body: { brand_id: brandB, items: [{ scope: "shared", id: sharedA }], mode: "standard" },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(ai.calls.length, beforeCalls + 1);
  const prompt = ai.calls[ai.calls.length - 1].user;
  assert.ok(prompt.includes("A 的共享案例"));
  assert.ok(!prompt.includes("AlphaBrand"), "共享案例上下文不应包含原品牌名称");
  assert.ok(!prompt.includes("A 的私有案例"), "共享案例上下文不应包含原品牌私有案例");
  assert.ok(!prompt.includes("B 的私有案例"));
  ok("共享案例可被其他会员参考，且不泄露原品牌与私有资料");
}
{
  const res = await call("/api/member/social/trends/ai/analysis?brand_id=" + brandB + "&scope=brand&trend_id=" + trendA1, { token: tokenB });
  assert.equal(res.status, 404);
  ok("跨品牌读取已有分析结果被拒绝");
}
{
  const before = ai.calls.length;
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenB,
    body: { brand_id: brandB, items: [{ scope: "brand", id: trendB1 }], mode: "standard" },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(ai.calls.length, before + 1);
  const prompt = ai.calls[ai.calls.length - 1].user;
  assert.ok(prompt.includes("BetaOutdoor"));
  assert.ok(prompt.includes("轻量露营装备趋势 B1"));
  assert.ok(!prompt.includes("AlphaBrand"));
  assert.ok(!prompt.includes("植物艺术珠宝趋势 A1"));
  assert.ok(!prompt.includes("A 的私有案例"));
  ok("会员 B 使用品牌 B 趋势独立分析，上下文不含品牌 A 数据");
}

/* ---------------- 7. AI 调用失败降级 ---------------- */
{
  ai.setFail(true);
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenA,
    body: { brand_id: brandA, items: [{ scope: "brand", id: trendA2 }], mode: "standard" },
  });
  assert.equal(res.status, 502);
  assert.equal(res.json.error, "ai_failed");
  ai.setFail(false);
  const trendRow = rawDb.prepare("SELECT title FROM social_trends WHERE id = ?").get(trendA2);
  assert.equal(trendRow.title, "手工饰品内容趋势 A2", "AI 失败不得影响原始趋势");
  const failedUsage = rawDb
    .prepare("SELECT * FROM social_ai_usage WHERE member_id = ? AND status = 'failed' ORDER BY id DESC LIMIT 1")
    .get(memberA);
  assert.ok(failedUsage, "失败调用也应记录用量日志");
  ok("AI 调用失败返回明确提示，原始趋势保留并记录失败日志");
}

/* ---------------- 8. 会员配额与全站预算 ---------------- */
{
  env.AI_MEMBER_DAILY_NEURONS = "1";
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenA,
    body: { brand_id: brandA, items: [{ scope: "brand", id: trendA2 }], mode: "standard", refresh: true },
  });
  assert.equal(res.status, 429);
  assert.equal(res.json.error, "member_quota_exceeded");
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  ok("会员每日 Neurons 配额生效");
}
{
  env.AI_SITE_DAILY_NEURONS = "1";
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenB,
    body: { brand_id: brandB, items: [{ scope: "brand", id: trendB1 }], mode: "standard", refresh: true },
  });
  assert.equal(res.status, 429);
  assert.equal(res.json.error, "site_budget_exceeded");
  env.AI_SITE_DAILY_NEURONS = "7000";
  ok("全站每日预算保护生效");
}
{
  const saved = env.AI;
  delete env.AI;
  const status = await call("/api/member/social/ai/status", { token: tokenA });
  assert.equal(status.json.available, false);
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenA,
    body: { brand_id: brandA, items: [{ scope: "brand", id: trendA2 }], mode: "standard" },
  });
  assert.equal(res.status, 503);
  assert.equal(res.json.error, "ai_not_configured");
  env.AI = saved;
  ok("未配置 Workers AI 时返回明确提示，不写入分析结果");
}

/* ---------------- 9. 单条趋势生成选题并保存来源 ---------------- */
let savedTopicWithShared = null;
{
  const res = await call("/api/member/social/topics/ai/generate", {
    method: "POST",
    token: tokenA,
    body: {
      brand_id: brandA,
      direction: "围绕植物艺术珠宝做春季上新内容",
      platforms: ["instagram", "facebook"],
      items: [{ scope: "brand", id: trendA1 }],
      mode: "standard",
    },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.saved, true);
  assert.equal(res.json.items.length, 2);
  assert.equal(res.json.model, "granite");
  const first = res.json.items[0];
  assert.ok(first.id);
  assert.ok(Array.isArray(first.trend_refs) && first.trend_refs.length >= 1);
  assert.equal(first.trend_refs[0].trend_id, trendA1);
  const links = rawDb.prepare("SELECT * FROM social_topic_trends WHERE member_id = ? AND topic_id = ?").all(memberA, first.id);
  assert.ok(links.length >= 1);
  assert.ok(String(links[0].snapshot_json).includes("植物艺术珠宝趋势 A1"));
  savedTopicWithShared = res.json.items[0];
  ok("单条趋势生成选题并写入持久来源关联与来源快照");
}

/* ---------------- 10. 多条趋势生成选题 ---------------- */
{
  const res = await call("/api/member/social/topics/ai/generate", {
    method: "POST",
    token: tokenA,
    body: {
      brand_id: brandA,
      direction: "结合多条趋势做系列内容",
      platforms: ["instagram"],
      items: [
        { scope: "brand", id: trendA1 },
        { scope: "brand", id: trendA2 },
      ],
      mode: "standard",
    },
  });
  assert.equal(res.status, 200, res.text);
  const multi = res.json.items[0];
  const links = rawDb.prepare("SELECT * FROM social_topic_trends WHERE member_id = ? AND topic_id = ?").all(memberA, multi.id);
  assert.equal(links.length, 2, "一条选题可以关联多条趋势");
  ok("多条趋势生成选题并保留多条来源关联");
}

/* ---------------- 11. 选题接口返回趋势来源 ---------------- */
{
  const list = await call("/api/member/social/topics?page_size=50", { token: tokenA });
  assert.equal(list.status, 200);
  const item = list.json.items.find((row) => row.id === savedTopicWithShared.id);
  assert.ok(item, "选题应出现在列表中");
  assert.ok(item.trend_refs.length >= 1);
  const detail = await call("/api/member/social/topics/" + savedTopicWithShared.id, { token: tokenA });
  assert.ok(detail.json.item.trend_refs.length >= 1);
  ok("选题列表与详情均展示趋势来源关联");
}

/* ---------------- 12. 撤销共享后历史选题仍可展示来源 ---------------- */
let sharedTopicId = null;
{
  // B 使用 A 的共享案例创建选题
  const created = await call("/api/member/social/topics", {
    method: "POST",
    token: tokenB,
    body: {
      brand_id: brandB,
      direction: "参考共享案例做户外内容",
      platforms: ["instagram"],
      trend_links: [{ scope: "shared", id: sharedA }],
    },
  });
  assert.equal(created.status, 201, created.text);
  assert.ok(created.json.item.trend_refs.length === 1);
  sharedTopicId = created.json.item.id;

  // A 撤销共享
  const revoke = await call("/api/member/social/trends/cases/" + sharedA, {
    method: "PATCH",
    token: tokenA,
    body: { visibility: "private" },
  });
  assert.equal(revoke.status, 200, revoke.text);
  const sharedList = await call("/api/member/social/trends/shared?page_size=50", { token: tokenB });
  assert.ok(!sharedList.json.items.some((row) => row.id === sharedA), "撤销共享后其他人不能再看到该案例");

  const detail = await call("/api/member/social/topics/" + sharedTopicId, { token: tokenB });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.item.trend_refs.length, 1);
  assert.equal(detail.json.item.trend_refs[0].title, "A 的共享案例");
  ok("撤销共享后历史选题仍展示来源快照，且共享列表立即移除");
}

/* ---------------- 13. 平台文案提示词读取选题趋势参考 ---------------- */
{
  const post = await call("/api/member/social/posts", {
    method: "POST",
    token: tokenB,
    body: { platform: "instagram", content_type: "post", topic_id: sharedTopicId, title: "文案联动测试" },
  });
  assert.equal(post.status, 201, post.text);
  const prompt = await call("/api/member/social/posts/" + post.json.item.id + "/prompt", {
    method: "POST",
    token: tokenB,
    body: {},
  });
  assert.equal(prompt.status, 200);
  assert.ok(prompt.json.prompt.includes("选题关联的趋势参考"));
  assert.ok(prompt.json.prompt.includes("A 的共享案例"));
  assert.ok(prompt.json.prompt.includes("不得抄袭案例原文"));
  ok("平台文案提示词自动读取选题关联的趋势参考");
}

/* ---------------- 14. 生成选题失败不影响现有选题 ---------------- */
{
  const beforeCount = rawDb.prepare("SELECT COUNT(*) AS n FROM social_topics WHERE member_id = ? AND status != 'deleted'").get(memberA).n;
  ai.setFail(true);
  const res = await call("/api/member/social/topics/ai/generate", {
    method: "POST",
    token: tokenA,
    body: { brand_id: brandA, direction: "失败测试", platforms: ["instagram"], items: [] },
  });
  assert.equal(res.status, 502);
  ai.setFail(false);
  const afterCount = rawDb.prepare("SELECT COUNT(*) AS n FROM social_topics WHERE member_id = ? AND status != 'deleted'").get(memberA).n;
  assert.equal(afterCount, beforeCount, "AI 失败不得新增选题");
  ok("AI 选题生成失败时保留现有选题与趋势数据");
}

/* ---------------- 15. 调用前预估与单价核算 ---------------- */
{
  const shortMessages = [
    { role: "system", content: "s" },
    { role: "user", content: "x".repeat(200) },
  ];
  const graniteEstimate = estimateRequestNeurons({ modelKey: "granite", messages: shortMessages, maxTokens: 1400 });
  const mistralEstimate = estimateRequestNeurons({ modelKey: "mistral", messages: shortMessages, maxTokens: 1600 });
  assert.ok(graniteEstimate >= 40, "Granite 预留不得低于 40");
  assert.ok(mistralEstimate >= 320, "Mistral 预留不得低于 320");
  assert.ok(mistralEstimate > graniteEstimate, "Mistral 预留应高于 Granite");
  const longEstimate = estimateRequestNeurons({
    modelKey: "granite",
    messages: [{ role: "user", content: "中".repeat(40000) }],
    maxTokens: 1600,
  });
  assert.ok(longEstimate > 40, "长输入应提高 Granite 预留值");
  assert.equal(estimateNeurons("granite", { prompt_tokens: 1000, completion_tokens: 1000 }), 11.7);
  assert.equal(estimateNeurons("mistral", { prompt_tokens: 1000, completion_tokens: 1000 }), 82.364);
  ok("Granite / Mistral 调用前预估与 Token 单价核算正确");
}

/* ---------------- 16. 真实用量与估算用量分别记录 ---------------- */
{
  ai.setOmitNeurons(true);
  const res = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenA,
    body: { brand_id: brandA, items: [{ scope: "brand", id: trendA2 }], mode: "standard", refresh: true },
  });
  ai.setOmitNeurons(false);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.usage.neuron_source, "estimated");
  assert.equal(res.json.usage.neurons, 5.451);
  const usageRow = rawDb
    .prepare("SELECT * FROM social_ai_usage WHERE member_id = ? AND neuron_source = 'estimated' ORDER BY id DESC LIMIT 1")
    .get(memberA);
  assert.ok(usageRow, "应写入估算用量日志");
  assert.equal(Number(usageRow.neurons), 5.451);
  const status = await call("/api/member/social/ai/status", { token: tokenA });
  assert.ok(status.json.quota.member_estimated_neurons >= 5.451);
  const realRows = rawDb
    .prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ? AND neuron_source = 'usage.neurons'")
    .get(memberA).n;
  assert.ok(realRows >= 1, "真实用量与估算用量应分别记录");
  ok("真实 usage.neurons 与 Token 估算分别记录，不混淆来源");
}

/* ---------------- 17. 会员额度并发保护 ---------------- */
let memberC = null;
let tokenC = null;
let brandC = null;
let trendC = null;
{
  const code = "AICONC000001";
  memberC = createMember(code, "并发会员 C");
  tokenC = createSession(memberC);
  brandC = createBrand(memberC, "ConcurrentBrand", "珠宝首饰", "并发测试品牌");
  trendC = createTrend({
    memberId: memberC,
    brandId: brandC,
    title: "并发测试趋势 C",
    summary: "用于并发额度保护测试",
    url: "https://example.com/concurrent-c",
  });
  env.AI_MEMBER_DAILY_NEURONS = "80";
  ai.setDelay(60);
  const attempts = await Promise.all(
    Array.from({ length: 4 }, () =>
      call("/api/member/social/trends/ai/analyze", {
        method: "POST",
        token: tokenC,
        body: { brand_id: brandC, items: [{ scope: "brand", id: trendC }], mode: "standard", refresh: true },
      })
    )
  );
  ai.setDelay(0);
  const successes = attempts.filter((item) => item.status === 200).length;
  const blocked = attempts.filter((item) => item.status === 429).length;
  assert.equal(successes, 2, "80 Neurons 额度下最多允许 2 个 40 预留并发通过");
  assert.equal(blocked, 2);
  assert.ok(attempts.filter((item) => item.status === 429).every((item) => item.json.error === "member_quota_exceeded"));
  const summary = await aiUsageSummaryForTest(tokenC);
  assert.ok(summary.member_used <= 80, "实际用量不得超过会员预算");
  assert.equal(summary.member_reserved_neurons, 0, "结算后不应残留预留");
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  ok("会员额度并发请求不会突破上限，结算后无残留预留");
}

/* ---------------- 18. 全站额度并发保护 ---------------- */
{
  const memberD = createMember("AICONC000002", "并发会员 D");
  const tokenD = createSession(memberD);
  const brandD = createBrand(memberD, "SiteBudgetBrand", "户外装备", "全站预算测试品牌");
  const trendD = createTrend({
    memberId: memberD,
    brandId: brandD,
    title: "并发测试趋势 D",
    summary: "用于全站并发预算测试",
    url: "https://example.com/concurrent-d",
  });
  const statusBefore = await call("/api/member/social/ai/status", { token: tokenD });
  const siteUsed = Number(statusBefore.json.quota.site_used || 0);
  env.AI_SITE_DAILY_NEURONS = String(Math.ceil(siteUsed + 80));
  ai.setDelay(60);
  const attempts = await Promise.all(
    Array.from({ length: 4 }, () =>
      call("/api/member/social/trends/ai/analyze", {
        method: "POST",
        token: tokenD,
        body: { brand_id: brandD, items: [{ scope: "brand", id: trendD }], mode: "standard", refresh: true },
      })
    )
  );
  ai.setDelay(0);
  const successes = attempts.filter((item) => item.status === 200).length;
  const blocked = attempts.filter((item) => item.status === 429).length;
  assert.equal(successes, 2);
  assert.equal(blocked, 2);
  assert.ok(attempts.filter((item) => item.status === 429).every((item) => item.json.error === "site_budget_exceeded"));
  const statusAfter = await call("/api/member/social/ai/status", { token: tokenD });
  assert.ok(statusAfter.json.quota.site_used <= Math.ceil(siteUsed + 80), "实际全站用量不得超过预算");
  env.AI_SITE_DAILY_NEURONS = "7000";
  ok("全站预算并发请求不会突破上限");
}

/* ---------------- 19. 调用失败释放预留额度 ---------------- */
{
  const memberE = createMember("AICONC000003", "释放会员 E");
  const tokenE = createSession(memberE);
  const brandE = createBrand(memberE, "ReleaseBrand", "家居用品", "释放预留测试品牌");
  const trendE = createTrend({
    memberId: memberE,
    brandId: brandE,
    title: "释放测试趋势 E",
    summary: "用于失败释放测试",
    url: "https://example.com/release-e",
  });
  env.AI_MEMBER_DAILY_NEURONS = "65";
  ai.setFail(true);
  const failed = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenE,
    body: { brand_id: brandE, items: [{ scope: "brand", id: trendE }], mode: "standard", refresh: true },
  });
  ai.setFail(false);
  assert.equal(failed.status, 502);
  const released = rawDb
    .prepare("SELECT * FROM social_ai_reservations WHERE member_id = ? AND status = 'released'")
    .get(memberE);
  assert.ok(released, "失败调用应释放预留");
  const success = await call("/api/member/social/trends/ai/analyze", {
    method: "POST",
    token: tokenE,
    body: { brand_id: brandE, items: [{ scope: "brand", id: trendE }], mode: "standard", refresh: true },
  });
  assert.equal(success.status, 200, success.text);
  const summary = await aiUsageSummaryForTest(tokenE);
  assert.equal(summary.member_used, 12.345, "释放后仅结算成功调用的真实用量");
  assert.equal(summary.member_reserved_neurons, 0);
  const settled = rawDb
    .prepare("SELECT COUNT(*) AS n FROM social_ai_reservations WHERE member_id = ? AND status = 'settled'")
    .get(memberE).n;
  assert.equal(settled, 1);
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  ok("AI 调用失败正确释放预留，成功后按真实用量结算且不重复计入");
}

/* ---------------- 20. 迁移幂等与回滚 ---------------- */
{
  const again = runAiTrendsV1(rawDb);
  assert.equal(again.ok, true);
  const checkDb = new DatabaseSync(":memory:");
  checkDb.exec(readFileSync(join(root, "db", "schema.sql"), "utf8"));
  for (const fn of [runV1, runV2, runV3, runBrandV1, runBrandDnaV1, runBrandDnaV2, runProductFactsV1, runPromptsCleanupV1, runTrendsV1, runAiTrendsV1]) {
    assert.equal(fn(checkDb).ok, true);
  }
  assert.equal(runAiTrendsV1(checkDb).ok, true, "迁移应可重复执行");
  const rollback = rollbackAiTrendsV1(checkDb);
  assert.equal(rollback.ok, true);
  for (const table of ["social_ai_usage", "social_ai_reservations", "social_trend_analyses", "social_topic_trends"]) {
    const exists = checkDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    assert.equal(exists, undefined, `${table} 应已回滚`);
  }
  assert.equal(runAiTrendsV1(checkDb).ok, true, "回滚后应可重新迁移");
  ok("AI 趋势迁移幂等，回滚脚本可安全执行并重新迁移");
}

/* ---------------- 21. Token 预估 vs 真实英文调用 ---------------- */
{
  const runsPath = join(root, "tools", "workers-ai-test", "results", "runs.jsonl");
  assert.ok(existsSync(runsPath), "缺少 76 次真实 Workers AI 调用记录");
  const rows = readFileSync(runsPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 76, "真实调用记录应为 76 条");
  let minRatio = Infinity;
  let maxRatio = 0;
  for (const row of rows) {
    const estimate = estimatePromptTokens(row.prompt_messages);
    const actual = Number(row.usage && row.usage.prompt_tokens);
    assert.ok(actual > 0, `${row.run_id} 缺少真实 prompt_tokens`);
    assert.ok(estimate >= actual, `${row.run_id} 预估 ${estimate} < 实际 ${actual}`);
    const ratio = estimate / actual;
    if (ratio < minRatio) minRatio = ratio;
    if (ratio > maxRatio) maxRatio = ratio;
  }
  console.log(
    `  · 真实英文样本 ${rows.length} 条：预估/实际最小 ${minRatio.toFixed(3)}，最大 ${maxRatio.toFixed(3)}`
  );
  ok("76 次真实英文调用中，输入 Token 预估全部不低于实际值");
}

/* ---------------- 22. 中文 / 混合 / 英文 / 符号样本 ---------------- */
{
  const fixturePath = join(root, "tests", "fixtures", "token-samples.json");
  assert.ok(existsSync(fixturePath), "缺少 Token 样本 fixture");
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
  assert.equal(fixture.samples.length, 5);
  const pureChinese = new Set(["zh_short", "zh_long", "zh_symbols"]);
  const rows = [];
  for (const sample of fixture.samples) {
    const estimate = estimatePromptTokens([{ role: "user", content: sample.text }]);
    const reference = Number(sample.reference_tokens);
    assert.ok(estimate >= reference, `${sample.name} 预估 ${estimate} < 参考 ${reference}`);
    assert.ok(estimate <= reference * 3, `${sample.name} 预估过度偏离参考值`);
    if (pureChinese.has(sample.name)) {
      const oldEstimate = Math.ceil(sample.chars / 2);
      assert.ok(oldEstimate < reference, `${sample.name} 用于证明旧算法低估，但旧值未低于参考值`);
    }
    rows.push({
      name: sample.name,
      chars: sample.chars,
      reference,
      old: Math.ceil(sample.chars / 2),
      estimate,
      ratio: Number((estimate / reference).toFixed(2)),
    });
  }
  console.log(
    "  · " +
      rows
        .map((row) => `${row.name} 旧${row.old}/参考${row.reference}/新${row.estimate}（${row.ratio}x）`)
        .join("；")
  );
  ok("五类中英文样本的保守预估均不低于参考 Token 数，旧字符/2 算法对中文确实低估");
}

/* ---------------- 23. 长请求：心跳续租，180s / 900s 均不释放 ---------------- */
{
  const memberF = createMember("AITTL000001", "长请求会员 F");
  const brandF = createBrand(memberF, "LongRunningBrand", "珠宝首饰", "长请求预留测试品牌");
  env.AI_MEMBER_DAILY_NEURONS = "40";
  env.AI_SITE_DAILY_NEURONS = "7000";
  assert.equal(AI_RESERVATION_TTL_SECONDS, 180);
  assert.equal(AI_RUNNING_LEASE_SECONDS, 300);
  assert.equal(AI_HEARTBEAT_INTERVAL_MS, 30000);
  const t0 = new Date("2026-12-08T02:00:00.000Z");
  const t0Iso = t0.toISOString();
  const reserved = await reserveAiQuota({
    env,
    memberId: memberF,
    brandId: brandF,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: t0Iso,
  });
  assert.equal(reserved.ok, true);
  const running = await markAiReservationRunning({ env, reservationId: reserved.id, now: t0Iso });
  assert.equal(running.ok, true);
  const runningRow = rawDb
    .prepare("SELECT * FROM social_ai_reservations WHERE id = ?")
    .get(reserved.id);
  assert.equal(runningRow.status, "running");
  assert.equal(
    (new Date(runningRow.expires_at).getTime() - new Date(runningRow.created_at).getTime()) / 1000,
    AI_RUNNING_LEASE_SECONDS
  );

  // 模拟执行期心跳：每 60 秒续租一次，持续到 900 秒之后
  for (let seconds = 60; seconds <= 900; seconds += 60) {
    const beat = await heartbeatAiReservation({
      env,
      reservationId: reserved.id,
      now: new Date(t0.getTime() + seconds * 1000).toISOString(),
    });
    assert.equal(beat.ok, true, `第 ${seconds} 秒心跳续租失败`);
  }

  // 181 秒与 901 秒两个时点，其他请求都不能复用这 40 Neurons
  for (const offset of [181000, 901000]) {
    const probe = await reserveAiQuota({
      env,
      memberId: memberF,
      brandId: brandF,
      feature: "trend_analysis",
      model: "granite",
      estimate: 40,
      now: new Date(t0.getTime() + offset).toISOString(),
    });
    assert.equal(probe.ok, false, `${offset / 1000} 秒时执行中的额度被重复使用`);
    assert.equal(probe.error, "member_quota_exceeded");
    assert.equal(
      rawDb.prepare("SELECT status FROM social_ai_reservations WHERE id = ?").get(reserved.id).status,
      "running"
    );
  }

  const payload = {
    env,
    memberId: memberF,
    reservationId: reserved.id,
    brandId: brandF,
    feature: "trend_analysis",
    result: {
      model: "granite",
      model_id: "@cf/ibm-granite/granite-4.0-h-micro",
      usage: { prompt_tokens: 120, completion_tokens: 60 },
      neurons: 2.5,
      neuron_source: "usage.neurons",
    },
    status: "success",
    meta: { mode: "standard" },
    now: new Date(t0.getTime() + 902000).toISOString(),
  };
  const settled = await settleAiReservation(payload);
  assert.equal(settled.ok, true);
  const summary = await getAiUsageSummary({ env, memberId: memberF, now: payload.now });
  assert.equal(summary.member_used, 2.5);
  assert.equal(summary.member_reserved_neurons, 0);
  const duplicate = await settleAiReservation(payload);
  assert.equal(duplicate.duplicate, true, "重复结算必须被识别");
  const usageCount = rawDb
    .prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ?")
    .get(memberF).n;
  assert.equal(usageCount, 1, "重复结算不得重复写用量日志");
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  ok("执行超过 180 / 900 秒的请求持续占用额度，长请求成功结算且重复结算幂等");
}

/* ---------------- 23b. Worker 异常终止后的预留恢复 ---------------- */
{
  const memberH = createMember("AITTL000003", "异常终止会员 H");
  const brandH = createBrand(memberH, "AbandonedBrand", "家居用品", "异常终止恢复测试品牌");
  env.AI_MEMBER_DAILY_NEURONS = "40";
  const t0 = new Date("2026-12-08T02:30:00.000Z");
  const reserved = await reserveAiQuota({
    env,
    memberId: memberH,
    brandId: brandH,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: t0.toISOString(),
  });
  assert.equal(reserved.ok, true);
  await markAiReservationRunning({ env, reservationId: reserved.id, now: t0.toISOString() });

  // 租约内（299 秒）仍视为执行中，不允许复用
  const withinLease = await reserveAiQuota({
    env,
    memberId: memberH,
    brandId: brandH,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: new Date(t0.getTime() + 299000).toISOString(),
  });
  assert.equal(withinLease.ok, false);

  // 超过租约且无心跳：只标记 suspected_stale，继续占用额度
  const t1Iso = new Date(t0.getTime() + 301000).toISOString();
  const reap = await reapStaleAiReservations({ env, now: t1Iso });
  assert.equal(reap.suspected, 1);
  assert.equal(
    rawDb.prepare("SELECT status FROM social_ai_reservations WHERE id = ?").get(reserved.id).status,
    "suspected_stale"
  );
  const blockedWhileStale = await reserveAiQuota({
    env,
    memberId: memberH,
    brandId: brandH,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: t1Iso,
  });
  assert.equal(blockedWhileStale.ok, false, "疑似失联期间额度不得被复用");
  assert.equal(blockedWhileStale.error, "member_quota_exceeded");

  // 普通过期清理不会释放疑似失联
  const reapAgain = await reapStaleAiReservations({
    env,
    now: new Date(t0.getTime() + 401000).toISOString(),
  });
  assert.equal(reapAgain.suspected, 0);
  assert.equal(
    rawDb.prepare("SELECT status FROM social_ai_reservations WHERE id = ?").get(reserved.id).status,
    "suspected_stale"
  );

  // 原请求恢复心跳：回到 running，额度继续占用
  const revived = await heartbeatAiReservation({ env, reservationId: reserved.id, now: t1Iso });
  assert.equal(revived.ok, true);
  assert.equal(
    rawDb.prepare("SELECT status FROM social_ai_reservations WHERE id = ?").get(reserved.id).status,
    "running"
  );
  const stillBlocked = await reserveAiQuota({
    env,
    memberId: memberH,
    brandId: brandH,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: new Date(t0.getTime() + 302000).toISOString(),
  });
  assert.equal(stillBlocked.ok, false);

  const settled = await settleAiReservation({
    env,
    memberId: memberH,
    reservationId: reserved.id,
    brandId: brandH,
    feature: "trend_analysis",
    result: {
      model: "granite",
      model_id: "",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
      neurons: 1.75,
      neuron_source: "usage.neurons",
    },
    status: "success",
    meta: {},
    now: new Date(t0.getTime() + 303000).toISOString(),
  });
  assert.equal(settled.ok, true);
  const summary = await getAiUsageSummary({
    env,
    memberId: memberH,
    now: new Date(t0.getTime() + 303000).toISOString(),
  });
  assert.equal(summary.member_used, 1.75);
  assert.equal(summary.member_reserved_neurons, 0);
  assert.equal(summary.member_suspected_count, 0);
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  ok("心跳超时只标记 suspected_stale 并继续占用额度，原请求恢复后正常结算");
}

/* ---------------- 23b2. 疑似失联：查看与确认终止后释放 ---------------- */
{
  const memberK = createMember("AITTL000006", "异常预留会员 K");
  const brandK = createBrand(memberK, "StaleReleaseBrand", "母婴用品", "异常预留释放测试品牌");
  env.AI_MEMBER_DAILY_NEURONS = "40";
  const t0 = new Date("2026-12-08T02:35:00.000Z");
  const reserved = await reserveAiQuota({
    env,
    memberId: memberK,
    brandId: brandK,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: t0.toISOString(),
  });
  await markAiReservationRunning({ env, reservationId: reserved.id, now: t0.toISOString() });
  await reapStaleAiReservations({ env, now: new Date(t0.getTime() + 301000).toISOString() });

  const listed = await listSuspectedStaleReservations({ env });
  assert.ok(listed.count >= 1, "管理端应能查看疑似失联预留");
  assert.ok(listed.total_neurons >= 40);

  // 其他会员不能复用疑似失联占用的全站额度
  const memberM = createMember("AITTL000008", "全站额度会员 M");
  const brandM = createBrand(memberM, "SiteBudgetBrand", "数码配件", "全站额度测试品牌");
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  env.AI_SITE_DAILY_NEURONS = "40";
  const siteBlocked = await reserveAiQuota({
    env,
    memberId: memberM,
    brandId: brandM,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: new Date(t0.getTime() + 301000).toISOString(),
  });
  assert.equal(siteBlocked.ok, false, "疑似失联必须继续占用全站预算");
  assert.equal(siteBlocked.error, "site_budget_exceeded");
  env.AI_SITE_DAILY_NEURONS = "7000";
  env.AI_MEMBER_DAILY_NEURONS = "40";

  // running 状态不允许被管理端释放
  const memberL = createMember("AITTL000007", "运行中保护会员 L");
  const brandL = createBrand(memberL, "RunningReleaseBrand", "运动户外", "运行中保护测试品牌");
  env.AI_MEMBER_DAILY_NEURONS = "40";
  const activeSeat = await reserveAiQuota({
    env,
    memberId: memberL,
    brandId: brandL,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: t0.toISOString(),
  });
  await markAiReservationRunning({ env, reservationId: activeSeat.id, now: t0.toISOString() });
  const wrongState = await releaseSuspectedStaleReservation({
    env,
    reservationId: activeSeat.id,
    confirmTerminated: true,
    now: new Date(t0.getTime() + 302000).toISOString(),
  });
  assert.equal(wrongState.error, "invalid_status");
  assert.equal(
    rawDb.prepare("SELECT status FROM social_ai_reservations WHERE id = ?").get(activeSeat.id).status,
    "running"
  );
  env.AI_MEMBER_DAILY_NEURONS = "40";
  const runningSeat = await reserveAiQuota({
    env,
    memberId: memberK,
    brandId: brandK,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: new Date(t0.getTime() + 302000).toISOString(),
  });
  assert.equal(runningSeat.ok, false, "疑似失联仍占用额度");

  // 未确认终止：拒绝释放
  const unconfirmed = await releaseSuspectedStaleReservation({
    env,
    reservationId: reserved.id,
    confirmTerminated: false,
    now: new Date(t0.getTime() + 303000).toISOString(),
  });
  assert.equal(unconfirmed.error, "confirmation_required");
  assert.equal(
    rawDb.prepare("SELECT status FROM social_ai_reservations WHERE id = ?").get(reserved.id).status,
    "suspected_stale"
  );

  // 确认终止：释放并记录一次日志
  const released = await releaseSuspectedStaleReservation({
    env,
    reservationId: reserved.id,
    confirmTerminated: true,
    now: new Date(t0.getTime() + 304000).toISOString(),
  });
  assert.equal(released.ok, true);
  assert.equal(released.released_neurons, 40);
  const repeated = await releaseSuspectedStaleReservation({
    env,
    reservationId: reserved.id,
    confirmTerminated: true,
    now: new Date(t0.getTime() + 305000).toISOString(),
  });
  assert.equal(repeated.ok, false, "已释放预留不得重复释放");
  const logs = rawDb
    .prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ?")
    .get(memberK).n;
  assert.equal(logs, 1, "释放只记录一次日志");

  const afterRelease = await reserveAiQuota({
    env,
    memberId: memberK,
    brandId: brandK,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: new Date(t0.getTime() + 306000).toISOString(),
  });
  assert.equal(afterRelease.ok, true, "确认终止并释放后额度应恢复");
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  ok("疑似失联可查看；仅确认终止后释放；running 不会被误释放，重复释放不重复记账");
}

/* ---------------- 23b3. 管理员释放后原请求迟到返回 ---------------- */
{
  const memberN = createMember("AITTL000009", "迟返会员 N");
  const brandN = createBrand(memberN, "LateReturnBrand", "宠物用品", "迟到返回测试品牌");
  env.AI_MEMBER_DAILY_NEURONS = "40";
  env.AI_SITE_DAILY_NEURONS = "7000";
  const t0 = new Date("2026-12-08T03:10:00.000Z");
  const reserved = await reserveAiQuota({
    env,
    memberId: memberN,
    brandId: brandN,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: t0.toISOString(),
  });
  await markAiReservationRunning({ env, reservationId: reserved.id, now: t0.toISOString() });
  await reapStaleAiReservations({ env, now: new Date(t0.getTime() + 301000).toISOString() });

  // 管理员确认终止后释放
  const adminReleased = await releaseSuspectedStaleReservation({
    env,
    reservationId: reserved.id,
    confirmTerminated: true,
    now: new Date(t0.getTime() + 302000).toISOString(),
  });
  assert.equal(adminReleased.ok, true);
  const afterReleaseLogs = rawDb
    .prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ?")
    .get(memberN).n;
  assert.equal(afterReleaseLogs, 1, "释放应记录一条 0 Neurons 日志");

  // 释放后再次尝试释放：不得重复记账
  const releaseAgain = await releaseAiReservationForMember({
    env,
    memberId: memberN,
    reservationId: reserved.id,
    brandId: brandN,
    feature: "trend_analysis",
    result: { model: "granite", model_id: "", usage: {}, neurons: 0, neuron_source: "none" },
    status: "failed",
    errorMessage: "late_failure",
    meta: {},
    now: new Date(t0.getTime() + 303000).toISOString(),
  });
  assert.equal(releaseAgain.duplicate, true);
  assert.equal(
    rawDb.prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ?").get(memberN).n,
    1
  );

  // 原请求迟到成功：补记真实用量，预留收敛为 settled
  const lateSettle = await settleAiReservation({
    env,
    memberId: memberN,
    reservationId: reserved.id,
    brandId: brandN,
    feature: "trend_analysis",
    result: {
      model: "granite",
      model_id: "",
      usage: { prompt_tokens: 200, completion_tokens: 100 },
      neurons: 3.5,
      neuron_source: "usage.neurons",
    },
    status: "success",
    meta: {},
    now: new Date(t0.getTime() + 400000).toISOString(),
  });
  assert.equal(lateSettle.ok, true);
  assert.equal(lateSettle.late, true);
  assert.equal(
    rawDb.prepare("SELECT status FROM social_ai_reservations WHERE id = ?").get(reserved.id).status,
    "settled"
  );
  const logsAfterLate = rawDb
    .prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ?")
    .get(memberN).n;
  assert.equal(logsAfterLate, 2, "0 Neurons 释放日志 + 1 条真实用量日志");
  const summary = await getAiUsageSummary({
    env,
    memberId: memberN,
    now: new Date(t0.getTime() + 400000).toISOString(),
  });
  assert.equal(summary.member_used, 3.5, "不得遗漏迟到返回的真实用量");
  assert.equal(summary.member_reserved_neurons, 0);

  const duplicateLate = await settleAiReservation({
    env,
    memberId: memberN,
    reservationId: reserved.id,
    brandId: brandN,
    feature: "trend_analysis",
    result: { model: "granite", model_id: "", usage: {}, neurons: 3.5, neuron_source: "usage.neurons" },
    status: "success",
    meta: {},
    now: new Date(t0.getTime() + 401000).toISOString(),
  });
  assert.equal(duplicateLate.duplicate, true);
  assert.equal(
    rawDb.prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ?").get(memberN).n,
    2,
    "重复迟到结算不得重复记账"
  );

  // 并发迟到结算：只允许一笔真实用量
  const memberO = createMember("AITTL000010", "并发迟返会员 O");
  const brandO = createBrand(memberO, "ConcurrentLateBrand", "办公用品", "并发迟返测试品牌");
  const t1 = new Date("2026-12-08T03:20:00.000Z");
  const seat = await reserveAiQuota({
    env,
    memberId: memberO,
    brandId: brandO,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: t1.toISOString(),
  });
  await markAiReservationRunning({ env, reservationId: seat.id, now: t1.toISOString() });
  await reapStaleAiReservations({ env, now: new Date(t1.getTime() + 301000).toISOString() });
  await releaseSuspectedStaleReservation({
    env,
    reservationId: seat.id,
    confirmTerminated: true,
    now: new Date(t1.getTime() + 302000).toISOString(),
  });
  const latePayload = {
    env,
    memberId: memberO,
    reservationId: seat.id,
    brandId: brandO,
    feature: "trend_analysis",
    result: {
      model: "granite",
      model_id: "",
      usage: { prompt_tokens: 100, completion_tokens: 50 },
      neurons: 2.75,
      neuron_source: "usage.neurons",
    },
    status: "success",
    meta: {},
    now: new Date(t1.getTime() + 400000).toISOString(),
  };
  const lateResults = await Promise.all([
    settleAiReservation(latePayload),
    settleAiReservation(latePayload),
  ]);
  assert.equal(lateResults.filter((item) => item.ok).length, 1);
  assert.equal(lateResults.filter((item) => item.duplicate).length, 1);
  const concurrentLogs = rawDb
    .prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ?")
    .get(memberO).n;
  assert.equal(concurrentLogs, 2, "释放日志 + 单条真实用量");
  const concurrentSummary = await getAiUsageSummary({
    env,
    memberId: memberO,
    now: latePayload.now,
  });
  assert.equal(concurrentSummary.member_used, 2.75);
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  ok("管理员释放后迟到返回：补记真实用量、状态收敛 settled、重复/并发结算均不重复记账");
}

/* ---------------- 23c. 长请求失败释放与并发结算 ---------------- */
{
  const memberI = createMember("AITTL000004", "长请求失败会员 I");
  const brandI = createBrand(memberI, "LongFailBrand", "美妆个护", "长请求失败测试品牌");
  env.AI_MEMBER_DAILY_NEURONS = "40";
  const t0 = new Date("2026-12-08T02:40:00.000Z");
  const reserved = await reserveAiQuota({
    env,
    memberId: memberI,
    brandId: brandI,
    feature: "topic_generate",
    model: "granite",
    estimate: 40,
    now: t0.toISOString(),
  });
  await markAiReservationRunning({ env, reservationId: reserved.id, now: t0.toISOString() });
  await heartbeatAiReservation({
    env,
    reservationId: reserved.id,
    now: new Date(t0.getTime() + 600000).toISOString(),
  });
  const releasePayload = {
    env,
    memberId: memberI,
    reservationId: reserved.id,
    brandId: brandI,
    feature: "topic_generate",
    result: {
      model: "granite",
      model_id: "",
      usage: { prompt_tokens: 10, completion_tokens: 0 },
      neurons: 0,
      neuron_source: "none",
    },
    status: "failed",
    errorMessage: "ai_timeout",
    meta: {},
    now: new Date(t0.getTime() + 901000).toISOString(),
  };
  const released = await releaseAiReservationForMember(releasePayload);
  assert.equal(released.ok, true);
  const dupRelease = await releaseAiReservationForMember(releasePayload);
  assert.equal(dupRelease.duplicate, true);
  const summary = await getAiUsageSummary({
    env,
    memberId: memberI,
    now: releasePayload.now,
  });
  assert.equal(summary.member_reserved_neurons, 0);
  assert.equal(summary.member_used, 0);

  // 并发重复结算：只允许一笔成功、一笔 duplicate，日志只有 1 条
  const memberJ = createMember("AITTL000005", "并发结算会员 J");
  const brandJ = createBrand(memberJ, "ConcurrentBrand", "食品饮料", "并发结算测试品牌");
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  const t1 = new Date("2026-12-08T02:50:00.000Z");
  const seat = await reserveAiQuota({
    env,
    memberId: memberJ,
    brandId: brandJ,
    feature: "trend_analysis",
    model: "granite",
    estimate: 40,
    now: t1.toISOString(),
  });
  await markAiReservationRunning({ env, reservationId: seat.id, now: t1.toISOString() });
  const settlePayload = {
    env,
    memberId: memberJ,
    reservationId: seat.id,
    brandId: brandJ,
    feature: "trend_analysis",
    result: {
      model: "granite",
      model_id: "",
      usage: { prompt_tokens: 100, completion_tokens: 20 },
      neurons: 1.25,
      neuron_source: "usage.neurons",
    },
    status: "success",
    meta: {},
    now: new Date(t1.getTime() + 30000).toISOString(),
  };
  const results = await Promise.all([
    settleAiReservation(settlePayload),
    settleAiReservation(settlePayload),
  ]);
  assert.equal(results.filter((item) => item.ok).length, 1);
  assert.equal(results.filter((item) => item.duplicate).length, 1);
  const count = rawDb
    .prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ?")
    .get(memberJ).n;
  assert.equal(count, 1);
  ok("长请求失败正确释放额度，重复释放与并发结算不会重复记账");
}

/* ---------------- 24. 过期清理与重复释放 ---------------- */
{
  const memberG = createMember("AITTL000002", "过期释放会员 G");
  const brandG = createBrand(memberG, "ExpireReleaseBrand", "家居用品", "过期释放测试品牌");
  env.AI_MEMBER_DAILY_NEURONS = "40";
  const t0 = new Date("2026-12-08T03:00:00.000Z");
  const first = await reserveAiQuota({
    env,
    memberId: memberG,
    brandId: brandG,
    feature: "topic_generate",
    model: "granite",
    estimate: 40,
    now: t0.toISOString(),
  });
  assert.equal(first.ok, true);
  // 未开始执行（仍为 reserved）且超过 180 秒：下一次预留应先把它标记为 expired
  const t1Iso = new Date(t0.getTime() + 181000).toISOString();
  const second = await reserveAiQuota({
    env,
    memberId: memberG,
    brandId: brandG,
    feature: "topic_generate",
    model: "granite",
    estimate: 40,
    now: t1Iso,
  });
  assert.equal(second.ok, true, "过期预留应释放额度");
  assert.equal(
    rawDb.prepare("SELECT status FROM social_ai_reservations WHERE id = ?").get(first.id).status,
    "expired"
  );

  const releasePayload = {
    env,
    memberId: memberG,
    reservationId: second.id,
    brandId: brandG,
    feature: "topic_generate",
    result: {
      model: "granite",
      model_id: "",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      neurons: 0,
      neuron_source: "none",
    },
    status: "failed",
    errorMessage: "mock failure",
    meta: {},
    now: t1Iso,
  };
  const released = await releaseAiReservationForMember(releasePayload);
  assert.equal(released.ok, true);
  const duplicateRelease = await releaseAiReservationForMember(releasePayload);
  assert.equal(duplicateRelease.duplicate, true, "重复释放必须被识别");
  const usageCount = rawDb
    .prepare("SELECT COUNT(*) AS n FROM social_ai_usage WHERE member_id = ?")
    .get(memberG).n;
  assert.equal(usageCount, 1, "重复释放不得重复写失败日志");
  env.AI_MEMBER_DAILY_NEURONS = "1000";
  ok("过期未执行预留会被清理释放，重复释放不会重复记账");
}

/* ---------------- 25. Neurons 返回字段来源识别 ---------------- */
{
  const base = { env: { AI: { run: async () => ({}) } }, modelKey: "granite", messages: [{ role: "user", content: "测试" }] };
  const topLevel = await callWorkersAi({
    ...base,
    env: { AI: { run: async () => ({ response: "{}", neurons: 7.5, usage: { prompt_tokens: 10, completion_tokens: 5 } }) } },
  });
  assert.equal(topLevel.neuron_source, "result.neurons");
  assert.equal(topLevel.neurons, 7.5);
  const usageLevel = await callWorkersAi({
    ...base,
    env: { AI: { run: async () => ({ response: "{}", usage: { prompt_tokens: 1000, completion_tokens: 1000, neurons: 3.25 } }) } },
  });
  assert.equal(usageLevel.neuron_source, "usage.neurons");
  assert.equal(usageLevel.neurons, 3.25);
  const estimated = await callWorkersAi({
    ...base,
    env: { AI: { run: async () => ({ response: "{}", usage: { prompt_tokens: 1000, completion_tokens: 1000 } }) } },
  });
  assert.equal(estimated.neuron_source, "estimated");
  assert.equal(estimated.neurons, 11.7);
  const missing = await callWorkersAi({
    ...base,
    env: { AI: { run: async () => ({ response: "{}", usage: {} }) } },
  });
  assert.equal(missing.neuron_source, "none");
  assert.equal(missing.neurons, 0);
  ok("result.neurons / usage.neurons / estimated / none 四种来源准确区分");
}

console.log(`\nAI 趋势分析与选题联动测试完成：${passed} 项通过`);
