/**
 * Brand DNA V2（12 模块品牌档案）自动化测试
 * 运行：node tests/social-brand-dna.test.mjs
 *
 * 覆盖：
 *   1. V1/V2/产品事实迁移幂等
 *   2. 四状态、确认记录、来源关联
 *   3. confirmed 追溯校验与来源删除引用检查
 *   4. AI knowledge 模块/任务/状态过滤与 prompt
 *   5. JSON 导出、导入预览、合并/覆盖、往返
 *   6. 旧品牌兼容与多会员/多品牌隔离
 *   7. VERDELIA 12 模块档案与三款产品事实
 *   8. L1-L4 完整度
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
const { runMigrationBrandDnaV2Init: runBrandDnaV2Init, BRAND_DNA_V2_INIT_SCHEMA } = await import(pathToFileURL(join(root, "db", "migrate-social-brand-dna-v2-init.mjs")).href);
const { rollbackBrandDnaV2Init } = await import(pathToFileURL(join(root, "db", "rollback-social-brand-dna-v2-init.mjs")).href);
const { ensureAllDnaFields, dnaStats, BRAND_DNA_FIELD_MAP } = await import(pathToFileURL(join(root, "public", "_server", "brand-dna.mjs")).href);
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

let passed = 0;
function ok(name) {
  passed++;
  console.log("  ✓ " + name);
}

/* ---------------- 迁移 ---------------- */
console.log("\n=== 0. 迁移与幂等 ===");
{
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  assert.equal(runV1(db).ok, true);
  assert.equal(runV2(db).ok, true);
  assert.equal(runV3(db).ok, true);
  assert.equal(runBrandV1(db).ok, true);
  assert.equal(runBrandDnaV1(db).ok, true);
  assert.equal(runBrandDnaV1(db).ok, true, "DNA 迁移应可重复执行");
  assert.equal(runProductFactsV1(db).ok, true);
  assert.equal(runProductFactsV1(db).ok, true, "产品事实迁移应可重复执行");
  assert.equal(runBrandDnaV2(db).ok, true);
  assert.equal(runBrandDnaV2(db).ok, true, "DNA V2 迁移应可重复执行");
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('social_brand_dna','social_brand_sources')"
  ).all().map((r) => r.name).sort();
  assert.deepEqual(tables, ["social_brand_dna", "social_brand_sources"]);
  const productCols = db.prepare("PRAGMA table_info(social_products)").all().map((r) => r.name);
  ["series", "materials", "crafts", "dimensions", "weight"].forEach((col) => assert.ok(productCols.includes(col), col));
  ok("DNA / 来源表 / 产品事实列创建且可重复执行");
}

/* ---------------- V2 全新初始化 ---------------- */
console.log("\n=== 0b. V2 全新初始化迁移 ===");
{
  const fresh = new DatabaseSync(":memory:");
  fresh.exec(schemaSql);
  assert.equal(runBrandDnaV2Init(fresh).ok, true);
  assert.equal(runBrandDnaV2Init(fresh).ok, true, "V2 初始化应可重复执行");
  assert.equal(fresh.prepare("SELECT COUNT(*) AS c FROM social_brand_dna").get().c, 0, "全新初始化不产生 V1 档案数据");
  assert.equal(fresh.prepare("SELECT COUNT(*) AS c FROM social_brand_sources").get().c, 0);

  // 与 V1 表结构逐列一致，证明既有 V2 读写/导入导出流程可直接复用
  const legacyDb = new DatabaseSync(":memory:");
  legacyDb.exec(schemaSql);
  assert.equal(runBrandDnaV1(legacyDb).ok, true);
  const columnsOf = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => `${c.name}:${c.type}:${c.notnull}`);
  assert.deepEqual(columnsOf(fresh, "social_brand_dna"), columnsOf(legacyDb, "social_brand_dna"));
  assert.deepEqual(columnsOf(fresh, "social_brand_sources"), columnsOf(legacyDb, "social_brand_sources"));
  assert.match(BRAND_DNA_V2_INIT_SCHEMA, /CREATE TABLE IF NOT EXISTS social_brand_dna/);

  const rollback = rollbackBrandDnaV2Init(fresh);
  assert.equal(rollback.ok, true);
  assert.equal(rollback.data_restored, false);
  const left = fresh.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('social_brand_dna','social_brand_sources')"
  ).all();
  assert.equal(left.length, 0);
  assert.equal(runBrandDnaV2Init(fresh).ok, true, "回滚后应可重新初始化");
  ok("V2 全新初始化建表、幂等、与 V1 结构一致、回滚可重建");
}

/* ---------------- 主库与请求工具 ---------------- */
const rawDb = new DatabaseSync(":memory:");
rawDb.exec(schemaSql);
assert.equal(runV1(rawDb).ok, true);
assert.equal(runV2(rawDb).ok, true);
assert.equal(runV3(rawDb).ok, true);
assert.equal(runBrandV1(rawDb).ok, true);
assert.equal(runBrandDnaV1(rawDb).ok, true);
assert.equal(runProductFactsV1(rawDb).ok, true);
assert.equal(runBrandDnaV2(rawDb).ok, true);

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

const memberA = createMember("CGDNAA", "Brand DNA 会员 A");
const memberB = createMember("CGDNAB", "Brand DNA 会员 B");
const tokenA = createSession(memberA);
const tokenB = createSession(memberB);
const now = new Date().toISOString();
const sourceWeb = "src-official-0001";
const sourceUser = "src-user-0001";
const sourceAi = "src-ai-0001";
let brandId;
let createdSources = [];

/* ---------------- 字段、状态、来源 ---------------- */
console.log("\n=== 1. 字段状态、确认记录与来源 ===");
{
  const fields = {
    "basic.name_cn": {
      value: "VERDELIA Test",
      status: "confirmed",
      source_ids: [sourceWeb, sourceUser],
      notes: "",
      verified_by: "品牌方确认（测试）",
      verified_at: now,
    },
    "basic.official_url": {
      value: "https://www.verdeliajewelry.com/",
      status: "confirmed",
      source_ids: [sourceWeb],
      notes: "",
      verified_by: "品牌方确认（测试）",
      verified_at: now,
    },
    "positioning.positioning": {
      value: "以自然花卉形态和手工质感为核心的植物艺术珠宝品牌。",
      status: "confirmed",
      source_ids: [sourceUser],
      notes: "",
      verified_by: "品牌方确认（测试）",
      verified_at: now,
    },
    "audience.personas": {
      value: [
        {
          name: "自然审美与艺术设计爱好者",
          age: "25-40",
          interests: ["自然美学", "艺术设计"],
          motivation: ["寻找独特设计"],
        },
      ],
      status: "confirmed",
      source_ids: [sourceUser],
      notes: "画像名称由品牌方确认，细节待补充",
      verified_by: "品牌方确认（测试）",
      verified_at: now,
    },
    "voice.tone": {
      value: "温柔、克制、有诗意。",
      status: "ai_suggested",
      source_ids: [sourceAi],
      notes: "AI 建议，待品牌方确认",
      verified_by: "",
      verified_at: "",
    },
    "product_system.notes": {
      value: "重量、尺寸未提供时不得推断。",
      status: "pending",
      source_ids: [],
      notes: "",
      verified_by: "",
      verified_at: "",
    },
  };
  const sources = [
    {
      id: sourceWeb,
      source_type: "official_website",
      source_name: "VERDELIA 品牌官网",
      source_url: "https://www.verdeliajewelry.com/",
      source_description: "官网首页与品牌介绍",
      collected_at: now.slice(0, 10),
      verified_at: now.slice(0, 10),
      verified_by: "运营核对",
    },
    {
      id: sourceUser,
      source_type: "brand_input",
      source_name: "品牌方确认信息",
      source_url: "",
      source_description: "品牌方确认的定位、市场与客户画像",
      collected_at: now.slice(0, 10),
      verified_at: now.slice(0, 10),
      verified_by: "品牌方",
    },
    {
      id: sourceAi,
      source_type: "ai_analysis",
      source_name: "Brand DNA 分析",
      source_url: "",
      source_description: "AI 建议的品牌语气，未确认",
      collected_at: now.slice(0, 10),
      verified_at: "",
      verified_by: "",
    },
  ];
  const created = await call("/api/member/social/brands", {
    method: "POST",
    token: tokenA,
    body: {
      name: "VERDELIA Test",
      official_url: "https://www.verdeliajewelry.com/",
      industry: "珠宝首饰",
      status: "active",
      dna: { fields },
      sources,
    },
  });
  assert.equal(created.status, 201, created.text);
  brandId = created.json.item.id;
  createdSources = created.json.sources;
  assert.equal(created.json.dna.version, 2);
  assert.equal(created.json.dna.fields["basic.name_cn"].status, "confirmed");
  assert.equal(created.json.dna.fields["audience.personas"].value.length, 1);
  assert.equal(created.json.dna.fields["voice.tone"].status, "ai_suggested");
  assert.equal(createdSources.length, 3);
  assert.equal(typeof created.json.dna.stats.level, "number");
  ok("12 模块字段、四状态、多画像与多来源保存成功");

  const list = await call("/api/member/social/brands", { token: tokenA });
  assert.equal(list.json.items[0].dna_level, created.json.dna.stats.level);
  assert.equal(typeof list.json.items[0].completeness, "number");
  assert.equal(typeof list.json.items[0].overall_completeness, "number");
  ok("品牌列表返回 L1-L4 与完整度统计");
}

/* ---------------- confirmed 校验 ---------------- */
console.log("\n=== 2. confirmed 必须可追溯 ===");
{
  const noVerifier = await call(`/api/member/social/brands/${brandId}`, {
    method: "PATCH",
    token: tokenA,
    body: {
      dna: {
        fields: {
          "voice.style": {
            value: "细腻、自然",
            status: "confirmed",
            source_ids: [sourceUser],
            verified_by: "",
            verified_at: "",
          },
        },
      },
    },
  });
  assert.equal(noVerifier.status, 400);
  assert.match(noVerifier.json.message, /确认人|确认时间/);
  ok("缺少确认人/确认时间时拒绝 confirmed");

  const noSource = await call(`/api/member/social/brands/${brandId}`, {
    method: "PATCH",
    token: tokenA,
    body: {
      dna: {
        fields: {
          "voice.style": {
            value: "细腻、自然",
            status: "confirmed",
            source_ids: [],
            verified_by: "品牌方",
            verified_at: now,
          },
        },
      },
    },
  });
  assert.equal(noSource.status, 400);
  assert.match(noSource.json.message, /来源/);
  ok("缺少来源时拒绝 confirmed");

  const valid = await call(`/api/member/social/brands/${brandId}`, {
    method: "PATCH",
    token: tokenA,
    body: {
      dna: {
        fields: {
          "voice.style": {
            value: "细腻、自然",
            status: "confirmed",
            source_ids: [sourceUser],
            verified_by: "品牌方",
            verified_at: now,
          },
        },
      },
    },
  });
  assert.equal(valid.status, 200, valid.text);
  assert.equal(valid.json.dna.fields["voice.style"].status, "confirmed");
  ok("补齐确认记录与来源后可标记 confirmed");
}

/* ---------------- 来源引用检查 ---------------- */
console.log("\n=== 3. 来源删除引用检查 ===");
{
  const inUse = await call(`/api/member/social/brands/${brandId}`, {
    method: "PATCH",
    token: tokenA,
    body: { sources: createdSources.filter((s) => s.id !== sourceWeb) },
  });
  assert.equal(inUse.status, 409);
  assert.equal(inUse.json.error, "source_in_use");
  assert.match(inUse.json.message, /解除关联/);
  ok("删除仍被引用的来源被拒绝并提示解除关联");

  const extra = {
    id: "src-extra-0001",
    source_type: "other",
    source_name: "临时来源",
    source_url: "",
    source_description: "未被字段引用",
    collected_at: now.slice(0, 10),
    verified_at: "",
    verified_by: "",
  };
  const added = await call(`/api/member/social/brands/${brandId}`, {
    method: "PATCH",
    token: tokenA,
    body: { sources: createdSources.concat([extra]) },
  });
  assert.equal(added.status, 200, added.text);
  assert.equal(added.json.sources.length, 4);

  const removed = await call(`/api/member/social/brands/${brandId}`, {
    method: "PATCH",
    token: tokenA,
    body: { sources: createdSources },
  });
  assert.equal(removed.status, 200, removed.text);
  assert.equal(removed.json.sources.length, 3);
  ok("未被引用的来源可以删除");
}

/* ---------------- AI knowledge ---------------- */
console.log("\n=== 4. AI knowledge 查询 ===");
{
  const copy = await call(`/api/member/social/brands/${brandId}/knowledge?task=copy`, { token: tokenA });
  assert.equal(copy.status, 200);
  assert.ok(Object.keys(copy.json.fields).every((k) => ["basic", "voice", "content_strategy", "platform_strategy", "compliance"].includes(k.split(".")[0])));
  assert.ok(copy.json.fields["voice.tone"]);

  const voice = await call(`/api/member/social/brands/${brandId}/knowledge?module=voice`, { token: tokenA });
  assert.equal(voice.status, 200);
  assert.ok(Object.keys(voice.json.fields).every((k) => k.startsWith("voice.")));
  assert.equal(voice.json.fields["voice.tone"].status, "ai_suggested");
  ok("按任务/模块查询只返回对应品牌资料");

  const q = await call(`/api/member/social/brands/${brandId}/knowledge?q=花卉`, { token: tokenA });
  assert.equal(q.status, 200);
  assert.ok(Object.keys(q.json.fields).length >= 1);
  ok("关键词检索命中品牌知识");

  const prompt = await call(`/api/member/social/brands/${brandId}/knowledge?format=prompt&task=topic&include_products=1`, {
    token: tokenA,
  });
  assert.equal(prompt.status, 200);
  assert.match(prompt.json.prompt, /已确认/);
  assert.match(prompt.json.prompt, /AI 建议/);
  assert.match(prompt.json.prompt, /缺失信息/);
  assert.match(prompt.json.prompt, /事实优先级/);
  assert.doesNotMatch(prompt.json.prompt, /重量：\d/);
  ok("prompt 区分已确认/AI 建议/缺失并包含事实优先级");
}

/* ---------------- 产品、导出、导入 ---------------- */
console.log("\n=== 5. 产品事实、JSON 导出与导入 ===");
{
  const product = await call("/api/member/social/products", {
    method: "POST",
    token: tokenA,
    body: {
      title: "Paulownia Flower Earrings",
      category: "耳环",
      series: "花卉系列",
      materials: "桑蚕丝、铜线、925纯银耳钩",
      crafts: "合作工坊手工制作",
      dimensions: "",
      weight: "",
      brand_id: brandId,
      price: 158,
      currency: "USD",
      description: "泡桐花造型花卉耳环。",
    },
  });
  assert.equal(product.status, 201, product.text);
  assert.equal(product.json.item.materials, "桑蚕丝、铜线、925纯银耳钩");
  ok("产品库保存系列/材料/工艺/尺寸/重量");

  const detail = await call(`/api/member/social/brands/${brandId}`, { token: tokenA });
  assert.equal(detail.json.products.length, 1);
  assert.equal(detail.json.products[0].materials, "桑蚕丝、铜线、925纯银耳钩");
  ok("品牌详情读取本品牌产品事实");

  const exported = await call(`/api/member/social/brands/export?ids=${brandId}`, { token: tokenA });
  assert.equal(exported.status, 200, exported.text);
  assert.equal(exported.json.schema_version, 2);
  assert.equal(exported.json.brands.length, 1);
  assert.equal(exported.json.brands[0].dna.version, 2);
  assert.ok(Array.isArray(exported.json.brands[0].dna.fields["audience.personas"].value));
  assert.equal(exported.json.brands[0].products[0].materials, "桑蚕丝、铜线、925纯银耳钩");
  ok("导出 JSON 保留 12 模块、嵌套画像与产品事实");

  const before = rawDb.prepare("SELECT COUNT(*) AS n FROM social_brands WHERE member_id = ?").get(memberA).n;
  const importPayload = {
    brands: [
      {
        brand: { name: "Imported New", official_url: "https://imported.example.com/" },
        modules: {
          品牌基本信息: { 品牌英文名称: "Imported New", 品牌简介: "导入的品牌简介" },
          目标客户画像: [{ 画像名称: "导入画像 A", 年龄范围: "25-35" }, { 画像名称: "导入画像 B" }],
          品牌视觉规范: { 品牌主色: ["#F4EFE6", "#7A8B6F"] },
          品牌定位与核心价值: { 品牌定位: "导入的植物艺术珠宝定位" },
        },
        sources: [
          { source_type: "official_website", source_name: "导入官网", source_url: "https://imported.example.com/" },
        ],
      },
    ],
  };
  const preview = await call("/api/member/social/brands/import/preview", {
    method: "POST",
    token: tokenA,
    body: { data: importPayload, default_status: "ai_suggested" },
  });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.ok, true);
  assert.equal(preview.json.brands.length, 1);
  assert.ok(preview.json.brands[0].modules_recognized.includes("basic"));
  assert.ok(preview.json.brands[0].modules_recognized.includes("audience"));
  assert.equal(preview.json.brands[0]._fields, undefined);
  const afterPreview = rawDb.prepare("SELECT COUNT(*) AS n FROM social_brands WHERE member_id = ?").get(memberA).n;
  assert.equal(afterPreview, before, "预览不应写库");
  ok("导入预览识别模块、嵌套画像且不写库");

  const committed = await call("/api/member/social/brands/import", {
    method: "POST",
    token: tokenA,
    body: { data: importPayload, target: "new", default_status: "ai_suggested", mode: "merge" },
  });
  assert.equal(committed.status, 200, committed.text);
  assert.ok(committed.json.item.id);
  assert.equal(committed.json.item.name, "Imported New");
  assert.equal(committed.json.dna.fields["basic.intro"].status, "ai_suggested");
  assert.equal(committed.json.dna.fields["audience.personas"].value.length, 2);
  assert.deepEqual(committed.json.dna.fields["visual.primary_colors"].value, ["#F4EFE6", "#7A8B6F"]);
  ok("导入提交创建新品牌并保存嵌套结构");

  const importedId = committed.json.item.id;
  const roundTrip = await call(`/api/member/social/brands/export?ids=${importedId}`, { token: tokenA });
  const rePreview = await call("/api/member/social/brands/import/preview", {
    method: "POST",
    token: tokenA,
    body: { data: roundTrip.json },
  });
  assert.equal(rePreview.json.ok, true);
  assert.ok(rePreview.json.brands[0].field_count >= 4);
  ok("导出结果可重新导入（往返一致）");

  const target = await call("/api/member/social/brands", {
    method: "POST",
    token: tokenA,
    body: { name: "Merge Target", status: "active" },
  });
  const targetId = target.json.item.id;
  const first = await call("/api/member/social/brands/import", {
    method: "POST",
    token: tokenA,
    body: {
      data: { brands: [{ brand: { name: "Merge Target" }, modules: { 品牌基本信息: { 品牌简介: "第一次导入" } } }] },
      target: targetId,
      default_status: "pending",
      mode: "merge",
    },
  });
  assert.equal(first.status, 200, first.text);
  const second = await call("/api/member/social/brands/import", {
    method: "POST",
    token: tokenA,
    body: {
      data: { brands: [{ brand: { name: "Merge Target" }, modules: { 品牌基本信息: { 品牌简介: "第二次导入" } } }] },
      target: targetId,
      default_status: "pending",
      mode: "merge",
    },
  });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.dna.fields["basic.intro"].value, "第一次导入");
  const overwrite = await call("/api/member/social/brands/import", {
    method: "POST",
    token: tokenA,
    body: {
      data: { brands: [{ brand: { name: "Merge Target" }, modules: { 品牌基本信息: { 品牌简介: "覆盖导入" } } }] },
      target: targetId,
      default_status: "pending",
      mode: "overwrite",
    },
  });
  assert.equal(overwrite.status, 200, overwrite.text);
  assert.equal(overwrite.json.dna.fields["basic.intro"].value, "覆盖导入");
  ok("默认合并不覆盖已有资料，显式 overwrite 才覆盖");

  const invalid = await call("/api/member/social/brands/import/preview", {
    method: "POST",
    token: tokenA,
    body: { data: "{invalid" },
  });
  assert.equal(invalid.status, 200);
  assert.equal(invalid.json.ok, false);
  ok("非法 JSON 返回可读错误且不写库");
}

/* ---------------- 旧数据兼容 ---------------- */
console.log("\n=== 6. 旧品牌兼容 ===");
{
  const legacy = await call("/api/member/social/brands", {
    method: "POST",
    token: tokenA,
    body: {
      name: "Legacy Brand",
      official_url: "https://example.com/",
      positioning: "旧定位",
      target_audience: "旧受众",
      tone: "旧语气",
      brand_colors: "#111111, #222222",
      social_accounts: "https://instagram.com/legacy",
    },
  });
  assert.equal(legacy.status, 201, legacy.text);
  const id = legacy.json.item.id;
  assert.equal(legacy.json.dna.fields["basic.name_cn"].status, "pending");
  assert.equal(legacy.json.dna.stats.confirmed, 0);
  ok("旧品牌无 DNA 行时回退到 V2 字段并标记待确认");

  const patched = await call(`/api/member/social/brands/${id}`, {
    method: "PATCH",
    token: tokenA,
    body: { positioning: "新定位（旧接口）" },
  });
  assert.equal(patched.status, 200, patched.text);
  const updated = await call(`/api/member/social/brands/${id}`, { token: tokenA });
  assert.equal(updated.json.dna.fields["positioning.positioning"].value, "新定位（旧接口）");
  assert.equal(updated.json.dna.fields["positioning.positioning"].status, "pending");
  ok("旧字段更新同步到 Brand DNA 并保持待确认");
}

/* ---------------- 会员/品牌隔离 ---------------- */
console.log("\n=== 7. 会员与品牌隔离 ===");
{
  const brandB = await call("/api/member/social/brands", {
    method: "POST",
    token: tokenB,
    body: { name: "B 品牌", status: "active" },
  });
  const bBrandId = brandB.json.item.id;
  await call("/api/member/social/products", {
    method: "POST",
    token: tokenB,
    body: { title: "B 品牌产品", brand_id: bBrandId, price: 10, currency: "USD" },
  });
  const detailA = await call(`/api/member/social/brands/${brandId}`, { token: tokenA });
  assert.ok(detailA.json.products.every((p) => p.title !== "B 品牌产品"));
  const crossKnowledge = await call(`/api/member/social/brands/${brandId}/knowledge`, { token: tokenB });
  assert.equal(crossKnowledge.status, 404);
  const crossProducts = await call(`/api/member/social/brands/${brandId}/products`, { token: tokenB });
  assert.equal(crossProducts.status, 404);
  const crossExport = await call(`/api/member/social/brands/export?ids=${brandId}`, { token: tokenB });
  assert.equal(crossExport.json.brands.length, 0);
  const crossImport = await call("/api/member/social/brands/import", {
    method: "POST",
    token: tokenB,
    body: { data: { brands: [{ brand: { name: "X" }, modules: { 品牌基本信息: { 品牌简介: "x" } } }] }, target: brandId },
  });
  assert.equal(crossImport.status, 404);
  ok("会员 B 无法读取/导出/更新会员 A 的品牌与产品");
}

/* ---------------- VERDELIA ---------------- */
console.log("\n=== 8. VERDELIA 测试档案 ===");
{
  const { seedVerdelia } = await import(pathToFileURL(join(root, "db", "seed-brand-dna-verdelia.mjs")).href);
  const memberVd = createMember("CGVD01", "VERDELIA 测试会员");
  const result = seedVerdelia(rawDb, memberVd);
  assert.ok(result.brandId);
  assert.equal(result.productIds.length, 3);

  const dnaRow = rawDb.prepare("SELECT data FROM social_brand_dna WHERE brand_id = ?").get(result.brandId);
  const data = JSON.parse(dnaRow.data);
  assert.equal(data.version, 2);
  const fields = data.fields;
  assert.equal(fields["basic.name_cn"].status, "confirmed");
  assert.equal(fields["positioning.niche"].status, "confirmed");
  assert.equal(fields["audience.personas"].value.length, 3);
  assert.equal(fields["audience.personas"].status, "confirmed");
  assert.equal(fields["content_strategy.pillars"].value.length, 3);
  assert.equal(fields["content_strategy.pillars"].status, "ai_suggested");
  assert.equal(fields["platform_strategy.instagram"].status, "ai_suggested");
  assert.match(fields["platform_strategy.tiktok"].value.content_direction, /制作过程|材料|佩戴/);
  assert.equal(fields["product_system.materials"].status, "confirmed");
  assert.equal(fields["compliance.no_fabrication"].status, "confirmed");
  ok("VERDELIA 12 模块、3 画像、3 支柱与三平台策略状态正确");

  const products = rawDb.prepare(
    "SELECT title, price, materials, weight FROM social_products WHERE member_id = ? AND brand_id = ? ORDER BY price DESC"
  ).all(memberVd, result.brandId);
  assert.equal(products.length, 3);
  const byTitle = Object.fromEntries(products.map((p) => [p.title, p]));
  assert.equal(byTitle["Paulownia Flower Earrings"].price, 158);
  assert.match(byTitle["Paulownia Flower Earrings"].materials, /925纯银耳钩/);
  assert.equal(byTitle["Cherry Blossom Brooche"].price, 139);
  assert.match(byTitle["Cherry Blossom Brooche"].materials, /镀金合金/);
  assert.equal(byTitle["Lily Flower Hair Clip"].price, 139);
  assert.match(byTitle["Lily Flower Hair Clip"].materials, /电镀黄铜/);
  assert.ok(products.every((p) => !p.weight));
  ok("VERDELIA 三款产品价格与材料不串档，重量保持为空");

  const tokenVd = createSession(memberVd);
  const paulownia = rawDb.prepare(
    "SELECT id FROM social_products WHERE member_id = ? AND title = ?"
  ).get(memberVd, "Paulownia Flower Earrings");
  const topicPrompt = await call("/api/member/social/topics/prompt", {
    method: "POST",
    token: tokenVd,
    body: { product_id: paulownia.id, title: "泡桐花细节", angle: "展示花瓣与手工质感", platforms: ["instagram"] },
  });
  assert.equal(topicPrompt.status, 200, topicPrompt.text);
  assert.match(topicPrompt.json.prompt, /【品牌背景】/);
  assert.match(topicPrompt.json.prompt, /【品牌知识｜已确认/);
  assert.match(topicPrompt.json.prompt, /AI 建议/);
  assert.match(topicPrompt.json.prompt, /Paulownia Flower Earrings/);
  assert.match(topicPrompt.json.prompt, /925纯银耳钩/);
  assert.match(topicPrompt.json.prompt, /事实优先级/);
  assert.match(topicPrompt.json.prompt, /不得推断/);
  ok("原有选题提示词已接入 V2 状态、产品事实与事实优先级");
}

/* ---------------- L1-L4 ---------------- */
console.log("\n=== 9. L1-L4 完整度 ===");
{
  const empty = dnaStats(ensureAllDnaFields({}));
  assert.equal(empty.level, 1);
  const fields = ensureAllDnaFields({});
  for (const [key, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    if (def.aux) continue;
    let value = "示例内容";
    if (def.type === "array") value = ["示例"];
    else if (def.type === "url") value = "https://example.com/";
    else if (def.type === "repeatable") value = [{ name: "示例" }];
    else if (def.type === "platform") value = { goal: "运营目标", content_direction: "内容方向" };
    if (key === "audience.personas") value = [{ name: "画像 A" }, { name: "画像 B" }];
    if (key === "content_strategy.pillars") value = [{ name: "支柱 A" }, { name: "支柱 B" }, { name: "支柱 C" }];
    fields[key] = { value, status: "confirmed", source_ids: ["src-x"], notes: "", verified_by: "品牌方", verified_at: now, updated_at: now };
  }
  const full = dnaStats(fields);
  assert.equal(full.level, 4);
  assert.ok(full.core_confirmed_score >= 80);
  ok("完整确认档案达到 L4，空档案为 L1");
}

/* ---------------- 全新初始化后的完整档案流程 ---------------- */
console.log("\n=== 10. V2 全新初始化后的创建/保存/读取/导入/导出/隔离 ===");
{
  const freshDb = new DatabaseSync(":memory:");
  freshDb.exec(schemaSql);
  // 只执行 V2 全新初始化，不执行 V1 -> V2 数据转换
  [runV1, runV2, runV3, runBrandV1, runProductFactsV1].forEach((fn) => {
    const result = fn(freshDb);
    assert.equal(result.ok, true, result.errors.join("; "));
  });
  assert.equal(runBrandDnaV2Init(freshDb).ok, true);

  const freshEnv = { DB: makeD1(freshDb), CODE_PEPPER: PEPPER };
  const callFresh = async (path, { method = "GET", token, body } = {}) => {
    const headers = {};
    if (token) headers.Cookie = `chunge_member=${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await worker.fetch(
      new Request("https://example.com" + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      freshEnv,
      ctx
    );
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* html */
    }
    return { status: res.status, json, text };
  };
  const addMember = (code, name) => {
    const created = new Date().toISOString();
    return freshDb
      .prepare("INSERT INTO members (member_code,name,status,member_type,created_at,updated_at) VALUES (?,?,'active','lifetime',?,?) RETURNING id")
      .get(code, name, created, created).id;
  };
  const addSession = (memberId) => {
    const token = randomBytes(24).toString("hex");
    const created = new Date().toISOString();
    freshDb
      .prepare("INSERT INTO sessions (member_id,token_hash,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)")
      .run(memberId, sha256(token), new Date(Date.now() + 86400000).toISOString(), created, created);
    return token;
  };

  const tokenFreshA = addSession(addMember("FRESHA", "全新初始化会员 A"));
  const tokenFreshB = addSession(addMember("FRESHB", "全新初始化会员 B"));

  // 创建
  const created = await callFresh("/api/member/social/brands", {
    method: "POST",
    token: tokenFreshA,
    body: { name: "全新 V2 品牌 A" },
  });
  assert.equal(created.status, 201, created.text);
  const freshBrandId = created.json.item.id;

  // 保存（旧字段变更自动同步为 V2 档案）并读取
  const patched = await callFresh(`/api/member/social/brands/${freshBrandId}`, {
    method: "PATCH",
    token: tokenFreshA,
    body: { positioning: "全新 V2 定位", tone: "克制而有温度" },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.dna.version, 2);

  const read = await callFresh(`/api/member/social/brands/${freshBrandId}`, { token: tokenFreshA });
  assert.equal(read.status, 200, read.text);
  assert.equal(read.json.dna.version, 2);
  assert.equal(read.json.dna.fields["positioning.positioning"].value, "全新 V2 定位");
  assert.equal(freshDb.prepare("SELECT COUNT(*) AS c FROM social_brand_dna").get().c, 1);

  // AI 任务读取当前会员的 V2 品牌资料与对应产品
  const productCreated = await callFresh("/api/member/social/products", {
    method: "POST",
    token: tokenFreshA,
    body: { title: "全新 V2 产品", brand_id: freshBrandId, price: 99, currency: "USD", materials: "925 银", crafts: "手工镶嵌" },
  });
  assert.equal(productCreated.status, 201, productCreated.text);
  const topicPrompt = await callFresh("/api/member/social/topics/prompt", {
    method: "POST",
    token: tokenFreshA,
    body: { product_id: productCreated.json.item.id, title: "全新 V2 选题", platforms: ["instagram"] },
  });
  assert.equal(topicPrompt.status, 200, topicPrompt.text);
  assert.match(topicPrompt.json.prompt, /【品牌背景】/);
  assert.match(topicPrompt.json.prompt, /全新 V2 定位/);
  assert.match(topicPrompt.json.prompt, /全新 V2 产品/);
  assert.match(topicPrompt.json.prompt, /925 银/);

  // 导出
  const exported = await callFresh("/api/member/social/brands/export", { token: tokenFreshA });
  assert.equal(exported.status, 200, exported.text);
  assert.equal(exported.json.schema_version, 2);
  assert.equal(exported.json.brands.length, 1);

  // 导入到会员 B
  const imported = await callFresh("/api/member/social/brands/import", {
    method: "POST",
    token: tokenFreshB,
    body: { data: exported.json, brand_index: 0 },
  });
  assert.equal(imported.status, 200, imported.text);
  assert.equal(imported.json.ok, true);

  // 会员隔离
  const exportedB = await callFresh("/api/member/social/brands/export", { token: tokenFreshB });
  assert.equal(exportedB.json.brands.length, 1);
  const listA = await callFresh("/api/member/social/brands", { token: tokenFreshA });
  assert.equal(listA.status, 200, listA.text);
  assert.equal(listA.json.items.length, 1);
  assert.ok(!listA.json.items.some((item) => item.id === imported.json.item.id), "会员 A 不应看到会员 B 的品牌");
  ok("全新初始化后创建/保存/读取/导入/导出正常，会员隔离有效");
}

console.log(`\n全部 Brand DNA V2 测试通过：${passed} 项`);
