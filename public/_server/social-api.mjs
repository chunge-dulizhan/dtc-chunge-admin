/**
 * 社媒内容策划工作台 · 服务端模块（第一阶段）
 *
 * 职责：
 *   1. 提供 /api/member/social/* 会员私有接口
 *   2. 提供工作台页面 HTML 骨架（由 _worker.js 的 memberShell 包裹）
 *
 * 数据隔离：
 *   - 所有接口由调用方传入已校验的 session
 *   - 所有 SQL 都带 member_id = ?，member_id 只取自 session.member.id
 */

import {
  BRAND_DNA_MODULES,
  BRAND_DNA_SCHEMA_VERSION,
  BRAND_DNA_STATUSES,
  BRAND_DNA_STATUS_LABELS,
  BRAND_DNA_SOURCE_TYPES,
  BRAND_DNA_SOURCE_LABELS,
  BRAND_DNA_FIELD_MAP,
  BRAND_DNA_TASK_MODULE_MAP,
  BRAND_DNA_LEVEL_LABELS,
  emptyDnaField,
  dnaFromLegacy,
  dnaStats,
  normalizeDnaFields,
  dnaLegacyMirror,
  normalizeDnaValue,
  normalizeSourceType,
  ensureAllDnaFields,
  migrateBrandDnaV1ToV2,
  dnaFieldHasValue,
  buildBrandDnaPrompt,
} from "./brand-dna.mjs";
import { previewImport, mergeImportFields, exportBrandArchive } from "./brand-dna-import.mjs";
import { BRIEF_KINDS, buildCreativeBrief, normalizeBriefRequirements } from "./creative-brief.mjs";
import {
  FRESHNESS_LABELS,
  TREND_PLATFORMS,
  TREND_PLATFORM_LABELS,
  buildCollectionConditions,
  detectPlatform,
  fetchPublicMetadata,
  normalizeSourceUrl,
  resolveSourceRegistry,
  runTrendAdapters,
  sanitizeConditionsInput,
  sha256Hex,
  trendDto,
} from "./trends.mjs";
import {
  AI_MODELS,
  AI_MODES,
  aiAvailable,
  aiLimits,
  buildTopicAiMessages,
  buildTrendAnalysisMessages,
  callWorkersAi,
  estimateRequestNeurons,
  extractAiJson,
  normalizeGeneratedTopics,
  normalizeTrendAnalysis,
  resolveAiMode,
  utcDayStart,
} from "./ai.mjs";
// 目标市场时区转换：与前端共用 public/assets/js/social/tz.js（单文件双端）
import "../assets/js/social/tz.js";
const TZ = globalThis.SocialTZ;

// 目标市场当地墙钟 → UTC。不存在时间（夏令时跳时）拒绝，重复时间取较早一次。
// cityKey 为空时：新建默认纽约；编辑用 fallbackIana 保留旧时区，避免只改备注时排期被改。
function resolveMarketSchedule(date, time, cityKey, fallbackIana) {
  const city = TZ.MARKET_CITY_MAP[cityKey] || null;
  const iana = city ? city.iana : (fallbackIana || TZ.MARKET_CITY_MAP[TZ.DEFAULT_CITY].iana);
  const localTime = time || "09:00";
  const r = TZ.wallToUtc(date, localTime, iana);
  if (r.error) return { error: "排期日期或时间不正确。" };
  if (r.nonexistent) {
    return { error: `${city ? city.name : "该时区"}当地时间 ${date} ${localTime} 因夏令时切换不存在，请换一个时间。` };
  }
  return { city, iana, cityKey: city ? city.key : "", utc: r.utc, ambiguous: r.ambiguous, localTime };
}

// 历史排期行惰性回填 UTC（生产环境加列后首次访问时精确换算，含夏令时）
async function ensureScheduleUtcBackfill(env, memberId) {
  const rows = await env.DB.prepare(
    `SELECT id, scheduled_date, scheduled_time, timezone, market_city
       FROM social_post_schedules
      WHERE member_id = ? AND scheduled_at_utc IS NULL AND deleted_at IS NULL LIMIT 200`
  ).bind(memberId).all();
  for (const row of rows.results || []) {
    let iana = row.timezone || "Asia/Shanghai";
    let city = row.market_city || "";
    if (!city) {
      const hit = Object.values(TZ.MARKET_CITY_MAP).find((c) => c.iana === iana);
      if (hit) city = hit.key;
    }
    let r = TZ.wallToUtc(row.scheduled_date, row.scheduled_time || "09:00", iana);
    if (r.error || r.nonexistent) {
      iana = "Asia/Shanghai";
      city = "";
      r = TZ.wallToUtc(row.scheduled_date, row.scheduled_time || "09:00", iana);
    }
    if (r.error) continue;
    await env.DB.prepare(
      "UPDATE social_post_schedules SET scheduled_at_utc = ?, market_city = ?, timezone = ? WHERE id = ?"
    ).bind(r.utc, city, iana, row.id).run();
  }
}

export const SOCIAL_PLATFORMS = [
  "instagram", "facebook", "tiktok", "youtube", "pinterest", "x", "threads", "reddit",
];
export const PLATFORM_LABELS = {
  instagram: "Instagram",
  facebook: "Facebook",
  tiktok: "TikTok",
  youtube: "YouTube",
  pinterest: "Pinterest",
  x: "X / Twitter",
  threads: "Threads",
  reddit: "Reddit",
};
// 品牌行业预置选项（下拉选择，避免学员自由填写造成口径混乱）
export const BRAND_INDUSTRIES = [
  "珠宝首饰", "女装服饰", "美妆个护", "鞋包配饰", "家居生活", "宠物用品",
  "母婴玩具", "数码3C", "食品饮品", "运动户外", "手工艺品", "其他",
];
export const CONTENT_TYPES = ["post", "reel", "story", "video", "carousel"];
export const CONTENT_TYPE_LABELS = {
  post: "图文帖",
  reel: "Reels 短视频",
  story: "Stories",
  video: "长视频",
  carousel: "多图轮播",
};
export const CONTENT_CATEGORIES = [
  "education",
  "brand_story",
  "product_intro",
  "promotion",
  "case_study",
  "testimonial",
  "engagement",
  "trend",
];
export const CONTENT_CATEGORY_LABELS = {
  education: "教育科普",
  brand_story: "品牌故事",
  product_intro: "产品介绍",
  promotion: "促销活动",
  case_study: "用户案例",
  testimonial: "用户评价",
  engagement: "互动话题",
  trend: "行业趋势",
};

// 平台图标：用品牌色字母徽标，避免额外图片资源，同时便于识别
const PLATFORM_ICON_META = {
  instagram: { text: "IG", cls: "ig" },
  facebook: { text: "f", cls: "fb" },
  tiktok: { text: "♪", cls: "tt" },
  youtube: { text: "▶", cls: "yt" },
  pinterest: { text: "P", cls: "pin" },
  x: { text: "𝕏", cls: "x" },
  threads: { text: "@", cls: "th" },
  reddit: { text: "r", cls: "rd" },
  other: { text: "·", cls: "other" },
};
function platformIcon(platform) {
  const meta = PLATFORM_ICON_META[platform] || PLATFORM_ICON_META.other;
  return `<span class="s-pico is-${meta.cls}" aria-hidden="true">${meta.text}</span>`;
}
function platformLabel(platform) {
  return PLATFORM_LABELS[platform] || TREND_PLATFORM_LABELS[platform] || platform || "其他";
}
function industryOptionsHtml(selected) {
  const value = String(selected || "");
  const list = BRAND_INDUSTRIES.slice();
  if (value && !list.includes(value)) list.push(value);
  return list
    .map((name) => `<option value="${name}"${name === value ? " selected" : ""}>${name}</option>`)
    .join("");
}
function categoryOptionsHtml(selected) {
  const value = String(selected || "");
  const known = Object.prototype.hasOwnProperty.call(CONTENT_CATEGORY_LABELS, value);
  let html = `<option value=""${value ? "" : " selected"}>选择分类</option>`;
  html += CONTENT_CATEGORIES.map(
    (key) => `<option value="${key}"${key === value ? " selected" : ""}>${CONTENT_CATEGORY_LABELS[key]}</option>`
  ).join("");
  if (value && !known) {
    html += `<option value="${value}" selected>${value}</option>`;
  }
  html += `<option value="__custom__">自定义…</option>`;
  return html;
}
export const CONTENT_FORMATS = [
  "single_image",
  "carousel",
  "reels",
  "koc_video",
  "ai_video",
  "product_video",
  "talking_video",
  "other",
];
export const CONTENT_FORMAT_LABELS = {
  single_image: "单张图片",
  carousel: "多图轮播",
  reels: "Reels 短视频",
  koc_video: "真人 KOC 视频",
  ai_video: "AI 视频",
  product_video: "产品展示视频",
  talking_video: "口播视频",
  other: "其他",
};
export const CONTENT_FORMAT_BY_TYPE = {
  post: "single_image",
  carousel: "carousel",
  reel: "reels",
  video: "product_video",
  story: "other",
};
export const SCHEDULE_STATUSES = ["planned", "published", "canceled"];
export const SCHEDULE_STATUS_LABELS = {
  planned: "计划发布",
  published: "已发布",
  canceled: "已取消",
};
export const TOPIC_STATUSES = ["planned", "in_progress", "used", "archived"];
export const TOPIC_STATUS_LABELS = {
  planned: "待处理",
  in_progress: "进行中",
  used: "已使用",
  archived: "已归档",
};
export const GOALS = ["awareness", "engagement", "conversion", "trust", "education"];
export const GOAL_LABELS = {
  awareness: "提升曝光",
  engagement: "提升互动",
  conversion: "促进转化",
  trust: "建立信任",
  education: "产品教育",
};

export const POST_STATUSES = ["draft", "review", "published", "archived"];
export const POST_STATUS_LABELS = {
  draft: "草稿",
  review: "待发布",
  published: "已发布",
  archived: "已归档",
  scheduled: "已排期",
};
export const BRAND_STATUSES = ["active", "archived"];
export const BRAND_STATUS_LABELS = { active: "启用", archived: "归档" };

const LIMITS = {
  title: 120,
  category: 40,
  description: 5000,
  selling: 3000,
  customer: 500,
  market: 100,
  audience: 500,
  keywords: 500,
  url: 500,
  notes: 2000,
  direction: 2000,
  aiResult: 20000,
  prompt: 20000,
  caption: 20000,
  hashtags: 500,
  cta: 300,
  mediaBrief: 2000,
  industry: 100,
  positioning: 1200,
  brandStory: 20000,
  tone: 300,
  banned: 1000,
  brandColors: 300,
  socialAccounts: 2000,
  snapshot: 60000,
};

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function nowIso() {
  return new Date().toISOString();
}

function clampText(value, max) {
  const text = String(value == null ? "" : value).trim();
  return text.length > max ? text.slice(0, max) : text;
}

function asPositiveInt(value, fallback, max = 1000000) {
  const num = parseInt(value, 10);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(num, max);
}

function parsePlatforms(value) {
  let list = value;
  if (typeof value === "string") {
    try {
      list = JSON.parse(value);
    } catch {
      list = value.split(",");
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = String(item || "").trim().toLowerCase();
    if (SOCIAL_PLATFORMS.includes(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function parsePrice(value) {
  if (value === "" || value == null) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return NaN;
  return Math.round(num * 100) / 100;
}

function normalizeUrl(value) {
  const url = clampText(value, LIMITS.url);
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function productDto(row) {
  return {
    id: row.id,
    brand_id: row.brand_id == null ? null : Number(row.brand_id),
    brand_title: row.brand_title || "",
    title: row.title,
    category: row.category || "",
    series: row.series || "",
    materials: row.materials || "",
    crafts: row.crafts || "",
    dimensions: row.dimensions || "",
    weight: row.weight || "",
    description: row.description || "",
    selling_points: row.selling_points || "",
    target_customer: row.target_customer || "",
    target_market: row.target_market || "",
    target_audience: row.target_audience || "",
    keywords: row.keywords || "",
    price: row.price == null ? null : Number(row.price),
    currency: row.currency || "USD",
    product_url: row.product_url || "",
    notes: row.notes || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function brandDto(row) {
  return {
    id: row.id,
    name: row.name,
    official_url: row.official_url || "",
    industry: row.industry || "",
    positioning: row.positioning || "",
    brand_story: row.brand_story || "",
    target_audience: row.target_audience || "",
    tone: row.tone || "",
    keywords: row.keywords || "",
    banned_words: row.banned_words || "",
    brand_colors: row.brand_colors || "",
    social_accounts: row.social_accounts || "",
    notes: row.notes || "",
    status: row.status || "active",
    logo_url: row.logo_url || "",
    product_count: row.product_count == null ? 0 : Number(row.product_count),
    source_url: row.source_url || "",
    source_status: row.source_status || "",
    source_fetched_at: row.source_fetched_at || "",
    source_error: row.source_error || "",
    source_snapshot: row.source_snapshot || "",
    dna_stats: row.dna_stats || null,
    dna_level: row.dna_level == null ? (row.dna_stats && row.dna_stats.level) || null : Number(row.dna_level),
    dna_level_label: row.dna_level_label || (row.dna_stats && row.dna_stats.level_label) || "",
    completeness: row.completeness == null ? null : Number(row.completeness),
    overall_completeness: row.overall_completeness == null ? null : Number(row.overall_completeness),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function brandSourceDto(row) {
  return {
    id: row.id,
    source_type: normalizeSourceType(row.source_type),
    source_name: row.source_name || "",
    source_url: row.source_url || "",
    source_description: row.source_description || "",
    collected_at: row.collected_at || "",
    verified_at: row.verified_at || "",
    verified_by: row.verified_by || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeBrandSource(input, now) {
  const raw = input && typeof input === "object" ? input : {};
  const id = clampText(raw.id, 80) || crypto.randomUUID();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) return { error: "来源 ID 格式不正确。" };
  const sourceType = normalizeSourceType(clampText(raw.source_type, 40));
  if (!BRAND_DNA_SOURCE_TYPES.includes(sourceType)) return { error: "来源类型不正确。" };
  const sourceName = clampText(raw.source_name || raw.name, 200);
  if (!sourceName) return { error: "请填写来源名称。" };
  const sourceUrl = normalizeUrl(raw.source_url || "");
  if (sourceUrl === null) return { error: "来源链接需以 http:// 或 https:// 开头。" };
  return {
    value: {
      id,
      source_type: sourceType,
      source_name: sourceName,
      source_url: sourceUrl,
      source_description: clampText(raw.source_description, 1000),
      collected_at: clampText(raw.collected_at, 40),
      verified_at: clampText(raw.verified_at, 40),
      verified_by: clampText(raw.verified_by, 200),
      created_at: now,
      updated_at: now,
    },
  };
}

function parseDnaData(data, legacyRow) {
  const base = dnaFromLegacy(legacyRow || {});
  if (!data) return { fields: base, meta: {} };
  try {
    const parsed = typeof data === "string" ? JSON.parse(data) : data;
    const override = parsed && parsed.fields && typeof parsed.fields === "object" ? parsed.fields : null;
    if (!override) return { fields: base, meta: (parsed && parsed.meta) || {} };
    const version = Number(parsed.version || (parsed.meta && parsed.meta.schema_version) || 1);
    if (version >= BRAND_DNA_SCHEMA_VERSION) {
      return { fields: ensureAllDnaFields(override), meta: (parsed && parsed.meta) || {} };
    }
    const migrated = migrateBrandDnaV1ToV2(override);
    const fields = { ...base };
    for (const [key, field] of Object.entries(migrated)) {
      if (!field || typeof field !== "object") continue;
      if (dnaFieldHasValue(key, field) || (field.status && field.status !== "pending") || (field.source_ids || []).length) {
        fields[key] = { ...emptyDnaField(), ...field };
      }
    }
    return { fields, meta: (parsed && parsed.meta) || {} };
  } catch {
    /* 损坏的 DNA 数据回退到旧字段，避免品牌无法打开 */
  }
  return { fields: base, meta: {} };
}

async function loadBrandDnaState(env, memberId, brandId, legacyRow) {
  const [dnaRow, sourceRows] = await Promise.all([
    env.DB.prepare("SELECT data FROM social_brand_dna WHERE brand_id = ? AND member_id = ?")
      .bind(brandId, memberId)
      .first(),
    env.DB.prepare(
      "SELECT * FROM social_brand_sources WHERE brand_id = ? AND member_id = ? ORDER BY created_at ASC"
    )
      .bind(brandId, memberId)
      .all(),
  ]);
  const parsed = parseDnaData(dnaRow && dnaRow.data, legacyRow);
  const sources = (sourceRows.results || []).map(brandSourceDto);
  return { fields: parsed.fields, meta: parsed.meta, sources, stats: dnaStats(parsed.fields) };
}

async function saveBrandDnaState(env, memberId, brandId, input, legacyRow, now) {
  const existing = await loadBrandDnaState(env, memberId, brandId, legacyRow);
  const allSources = new Map(existing.sources.map((s) => [s.id, s]));
  const incoming = input && typeof input === "object" ? input : {};
  const hasSources = Array.isArray(incoming.sources);
  const hasFields = incoming.fields && typeof incoming.fields === "object";

  if (hasSources) {
    const incomingIds = new Set();
    for (const raw of incoming.sources) {
      const normalized = normalizeBrandSource(raw, now);
      if (normalized.error) return { error: { status: 400, code: "invalid_source", message: normalized.error } };
      const value = normalized.value;
      if (incomingIds.has(value.id)) {
        return { error: { status: 400, code: "duplicate_source", message: "来源 ID 重复。" } };
      }
      incomingIds.add(value.id);
      if (allSources.has(value.id)) {
        value.created_at = allSources.get(value.id).created_at || now;
      } else {
        const other = await env.DB.prepare(
          "SELECT brand_id, member_id FROM social_brand_sources WHERE id = ?"
        ).bind(value.id).first();
        if (other && (Number(other.brand_id) !== Number(brandId) || Number(other.member_id) !== Number(memberId))) {
          return { error: { status: 409, code: "source_id_conflict", message: "来源 ID 已被其他品牌占用。" } };
        }
      }
      allSources.set(value.id, value);
    }
    const deletions = existing.sources.filter((s) => !incomingIds.has(s.id));
    for (const source of deletions) {
      const refs = [];
      for (const [key, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
        const field = existing.fields[key];
        if (!field || !Array.isArray(field.source_ids) || !field.source_ids.includes(source.id)) continue;
        const inputField = hasFields ? incoming.fields[key] : null;
        const inputSourceIds = inputField && Array.isArray(inputField.source_ids) ? inputField.source_ids : null;
        if (inputSourceIds && !inputSourceIds.includes(source.id)) continue;
        refs.push(def.label);
      }
      if (refs.length) {
        return {
          error: {
            status: 409,
            code: "source_in_use",
            message: `来源「${source.source_name}」仍被字段引用：${refs.join("、")}，请先解除关联后再删除。`,
          },
        };
      }
    }
    for (const source of deletions) allSources.delete(source.id);
  }

  let fields = existing.fields;
  if (hasFields) {
    const normalized = normalizeDnaFields(incoming.fields, existing.fields, new Set(allSources.keys()), now);
    if (normalized.errors.length) {
      return { error: { status: 400, code: "invalid_dna", message: normalized.errors[0] } };
    }
    fields = normalized.fields;
  }

  if (hasSources) {
    for (const source of allSources.values()) {
      await env.DB.prepare(
        `INSERT INTO social_brand_sources
          (id, brand_id, member_id, source_type, source_name, source_url, source_description,
           collected_at, verified_at, verified_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source_type = excluded.source_type,
           source_name = excluded.source_name,
           source_url = excluded.source_url,
           source_description = excluded.source_description,
           collected_at = excluded.collected_at,
           verified_at = excluded.verified_at,
           verified_by = excluded.verified_by,
           updated_at = excluded.updated_at`
      )
        .bind(
          source.id,
          brandId,
          memberId,
          source.source_type,
          source.source_name,
          source.source_url || "",
          source.source_description || "",
          source.collected_at || "",
          source.verified_at || "",
          source.verified_by || "",
          source.created_at || now,
          now
        )
        .run();
    }
    const keepIds = [...allSources.keys()];
    if (keepIds.length) {
      await env.DB.prepare(
        `DELETE FROM social_brand_sources
          WHERE brand_id = ? AND member_id = ? AND id NOT IN (${keepIds.map(() => "?").join(",")})`
      )
        .bind(brandId, memberId, ...keepIds)
        .run();
    } else {
      await env.DB.prepare("DELETE FROM social_brand_sources WHERE brand_id = ? AND member_id = ?")
        .bind(brandId, memberId)
        .run();
    }
  }

  if (hasSources || hasFields) {
    const meta = { ...(existing.meta || {}), schema_version: BRAND_DNA_SCHEMA_VERSION };
    if (!meta.migrated_at) meta.migrated_at = now;
    const data = JSON.stringify({ version: BRAND_DNA_SCHEMA_VERSION, fields, meta });
    await env.DB.prepare(
      `INSERT INTO social_brand_dna (brand_id, member_id, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(brand_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    )
      .bind(brandId, memberId, data, now, now)
      .run();
    const mirror = dnaLegacyMirror(fields);
    const mirrorKeys = Object.keys(mirror).filter((key) => key !== "name" || mirror[key]);
    if (mirrorKeys.length) {
      await env.DB.prepare(
        `UPDATE social_brands SET ${mirrorKeys.map((key) => `${key} = ?`).join(", ")}, updated_at = ?
         WHERE id = ? AND member_id = ?`
      )
        .bind(...mirrorKeys.map((key) => mirror[key] || ""), now, brandId, memberId)
        .run();
    }
  }

  return {
    fields,
    meta: { ...(existing.meta || {}), schema_version: BRAND_DNA_SCHEMA_VERSION },
    sources: [...allSources.values()],
    stats: dnaStats(fields),
  };
}

async function brandDtoWithDna(env, memberId, brandRow) {
  if (!brandRow) return null;
  const state = await loadBrandDnaState(env, memberId, brandRow.id, brandRow);
  return {
    ...brandDto(brandRow),
    dna_fields: state.fields,
    dna_meta: state.meta,
    dna_stats: state.stats,
    dna_level: state.stats.level,
  };
}

async function syncLegacyFieldsToDna(env, memberId, brandId, existingRow, updatedRow, now) {
  const state = await loadBrandDnaState(env, memberId, brandId, existingRow);
  const fields = { ...state.fields };
  let changed = false;
  for (const [key, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    if (!def.legacy) continue;
    const oldVal = existingRow ? existingRow[def.legacy] : "";
    const newVal = updatedRow ? updatedRow[def.legacy] : "";
    if (String(oldVal || "") === String(newVal || "")) continue;
    const field = { ...(fields[key] || emptyDnaField()) };
    field.value = normalizeDnaValue(def, newVal);
    if (field.status === "confirmed") {
      field.status = "pending";
      field.verified_by = "";
      field.verified_at = "";
      field.notes = (field.notes ? field.notes + "；" : "") + "历史字段修改后需重新确认";
    } else if (field.status !== "not_applicable") {
      field.status = "pending";
    }
    if (!dnaFieldHasValue(key, field)) field.status = "pending";
    field.updated_at = now;
    fields[key] = field;
    changed = true;
  }
  if (changed) {
    return saveBrandDnaState(env, memberId, brandId, { fields }, updatedRow, now);
  }
  return { fields, sources: state.sources, stats: state.stats };
}

async function attachBrandDnaStats(env, memberId, rows) {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => "?").join(",");
  let dnaRows = { results: [] };
  try {
    dnaRows = await env.DB.prepare(
      `SELECT brand_id, data FROM social_brand_dna WHERE member_id = ? AND brand_id IN (${placeholders})`
    )
      .bind(memberId, ...ids)
      .all();
  } catch {
    dnaRows = { results: [] };
  }
  const map = new Map((dnaRows.results || []).map((r) => [Number(r.brand_id), r.data]));
  return rows.map((row) => {
    const parsed = parseDnaData(map.get(Number(row.id)), row);
    const stats = dnaStats(parsed.fields);
    return {
      ...row,
      dna_stats: stats,
      dna_level: stats.level,
      dna_level_label: stats.level_label,
      completeness: stats.confirmed_completeness,
      overall_completeness: stats.effective_coverage,
    };
  });
}

async function brandDetailPayload(env, memberId, id) {
  const row = await env.DB.prepare(
    `SELECT b.*,
        (SELECT COUNT(*) FROM social_products p
          WHERE p.brand_id = b.id AND p.member_id = b.member_id AND p.status = 'active') AS product_count
       FROM social_brands b
      WHERE b.id = ? AND b.member_id = ? AND b.status != 'deleted'`
  )
    .bind(id, memberId)
    .first();
  if (!row) return null;
  const state = await loadBrandDnaState(env, memberId, id, row);
  const products = await env.DB.prepare(
    `SELECT id, title, category, price, currency, product_url, description, selling_points,
            series, materials, crafts, dimensions, weight, notes, updated_at
       FROM social_products
      WHERE member_id = ? AND brand_id = ? AND status = 'active'
      ORDER BY updated_at DESC`
  )
    .bind(memberId, id)
    .all();
  return {
    item: { ...brandDto(row), dna_stats: state.stats, dna_level: state.stats.level, dna_level_label: state.stats.level_label },
    dna: { version: BRAND_DNA_SCHEMA_VERSION, fields: state.fields, meta: state.meta, stats: state.stats },
    sources: state.sources,
    products: products.results || [],
  };
}

function brandKnowledgeFilter(fields, url) {
  const moduleKey = clampText(url.searchParams.get("module"), 40);
  const modulesParam = clampText(url.searchParams.get("modules"), 300);
  const task = clampText(url.searchParams.get("task"), 40);
  const q = clampText(url.searchParams.get("q"), 100).toLowerCase();
  const statusParam = clampText(url.searchParams.get("status"), 100);
  const statuses = statusParam ? statusParam.split(",").map((s) => s.trim()).filter(Boolean) : [];
  let allowed = null;
  if (modulesParam) allowed = new Set(modulesParam.split(",").map((s) => s.trim()).filter(Boolean));
  else if (task && BRAND_DNA_TASK_MODULE_MAP[task]) allowed = new Set(BRAND_DNA_TASK_MODULE_MAP[task] || []);
  const out = {};
  for (const [key, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    if (moduleKey && def.module !== moduleKey) continue;
    if (allowed && !allowed.has(def.module)) continue;
    const field = fields[key] || emptyDnaField();
    if (statuses.length && !statuses.includes(field.status)) continue;
    if (q) {
      const hay = `${def.label} ${field.value == null ? "" : JSON.stringify(field.value)} ${field.notes || ""}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out[key] = field;
  }
  return out;
}

function brandKnowledgePrompt(fields, products, options) {
  const lines = [buildBrandDnaPrompt(fields, options)];
  if (products && products.length) {
    lines.push("");
    lines.push("【关联产品事实（以 Product Library 为准，不得与品牌推断混用）】");
    for (const p of products.slice(0, 20)) {
      const price = p.price == null ? "价格待补充" : `${p.currency || "USD"} ${p.price}`;
      const desc = String(p.description || "").replace(/\s+/g, " ").slice(0, 240);
      const selling = String(p.selling_points || "").replace(/\s+/g, " ").slice(0, 240);
      const facts = [
        p.series ? `系列：${p.series}` : "",
        p.materials ? `材料：${p.materials}` : "",
        p.crafts ? `工艺：${p.crafts}` : "",
        p.dimensions ? `尺寸：${p.dimensions}` : "",
        p.weight ? `重量：${p.weight}` : "重量：暂无资料",
      ].filter(Boolean).join("｜");
      const notes = String(p.notes || "").replace(/\s+/g, " ").slice(0, 160);
      lines.push(`- ${p.title}｜${price}｜${facts}${desc ? "｜" + desc : ""}${selling ? "｜卖点：" + selling : ""}${notes ? "｜备注：" + notes : ""}`);
    }
    lines.push("产品重量、材料、尺寸只使用产品资料中的值；资料未提供的字段必须写「暂无资料」，不得推断。");
  }
  return lines.join("\n");
}

function normalizeBrandInput(body) {
  const name = clampText(body && body.name, LIMITS.title);
  if (!name) return { error: "请填写品牌名称。" };
  const officialUrl = normalizeUrl(body && body.official_url);
  if (officialUrl === null) return { error: "官网链接需以 http:// 或 https:// 开头。" };
  const status = String((body && body.status) || "active").trim();
  if (!BRAND_STATUSES.includes(status)) return { error: "品牌状态不正确。" };
  return {
    value: {
      name,
      official_url: officialUrl,
      industry: clampText(body && body.industry, LIMITS.industry),
      positioning: clampText(body && body.positioning, LIMITS.positioning),
      brand_story: clampText(body && body.brand_story, LIMITS.brandStory),
      target_audience: clampText(body && body.target_audience, LIMITS.customer),
      tone: clampText(body && body.tone, LIMITS.tone),
      keywords: clampText(body && body.keywords, LIMITS.keywords),
      banned_words: clampText(body && body.banned_words, LIMITS.banned),
      brand_colors: clampText(body && body.brand_colors, LIMITS.brandColors),
      social_accounts: clampText(body && body.social_accounts, LIMITS.socialAccounts),
      notes: clampText(body && body.notes, LIMITS.notes),
      status,
      source_url: clampText(body && body.source_url, LIMITS.url),
      source_status: clampText(body && body.source_status, 40),
      source_fetched_at: clampText(body && body.source_fetched_at, 40),
      source_snapshot: clampText(body && body.source_snapshot, LIMITS.snapshot),
      source_error: clampText(body && body.source_error, 500),
    },
  };
}

function topicDto(row) {
  return {
    id: row.id,
    product_id: row.product_id == null ? null : Number(row.product_id),
    product_title: row.product_title || "",
    title: row.title,
    direction: row.direction || "",
    platforms: parsePlatforms(row.platforms),
    content_type: row.content_type || "post",
    content_category: row.content_category || "",
    content_format: row.content_format || "",
    audience: row.audience || "",
    goal: row.goal || "",
    prompt_text: row.prompt_text || "",
    ai_result: row.ai_result || "",
    status: row.status || "planned",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const PRODUCT_FACT_FIELDS = [
  ["series", "产品系列", LIMITS.category],
  ["materials", "产品材料", 1000],
  ["crafts", "产品工艺", 1000],
  ["dimensions", "产品尺寸", 500],
  ["weight", "产品重量", 200],
];

function normalizeProductFactText(value, label, max) {
  if (value == null) return { value: "" };
  if (Array.isArray(value)) {
    if (value.some((item) => item != null && typeof item === "object")) {
      return { error: `${label}数组只能包含文本。` };
    }
    return { value: clampText(value.filter((item) => item != null && String(item).trim()).join("、"), max) };
  }
  if (typeof value === "object") {
    return { error: `${label}需为文本或文本数组，不能提交对象。` };
  }
  return { value: clampText(value, max) };
}

function normalizeProductInput(body) {
  const title = clampText(body && body.title, LIMITS.title);
  if (!title) return { error: "请填写产品名称。" };
  const facts = {};
  for (const [key, label, max] of PRODUCT_FACT_FIELDS) {
    const result = normalizeProductFactText(body && body[key], label, max);
    if (result.error) return { error: result.error };
    facts[key] = result.value;
  }
  const price = parsePrice(body && body.price);
  if (Number.isNaN(price)) return { error: "产品价格需为不小于 0 的数字。" };
  const productUrl = normalizeUrl(body && body.product_url);
  if (productUrl === null) return { error: "产品链接需以 http:// 或 https:// 开头。" };
  const currency = clampText(body && body.currency, 8).toUpperCase() || "USD";
  if (!/^[A-Z]{3}$/.test(currency)) return { error: "币种请使用 3 位字母代码，如 USD、CNY。" };
  return {
    value: {
      title,
      category: clampText(body && body.category, LIMITS.category),
      series: facts.series,
      materials: facts.materials,
      crafts: facts.crafts,
      dimensions: facts.dimensions,
      weight: facts.weight,
      description: clampText(body && body.description, LIMITS.description),
      selling_points: clampText(body && body.selling_points, LIMITS.selling),
      target_customer: clampText(body && body.target_customer, LIMITS.customer),
      target_market: clampText(body && body.target_market, LIMITS.market),
      target_audience: clampText(body && body.target_audience, LIMITS.audience),
      keywords: clampText(body && body.keywords, LIMITS.keywords),
      price,
      currency,
      product_url: productUrl,
      notes: clampText(body && body.notes, LIMITS.notes),
      brand_id: body && body.brand_id ? asPositiveInt(body.brand_id, 0) : 0,
    },
  };
}

function normalizeTopicInput(body) {
  const direction = clampText(body && body.direction, LIMITS.direction);
  const title = clampText(body && body.title, LIMITS.title) || direction.slice(0, 60) || "未命名选题";
  const platforms = parsePlatforms(body && body.platforms);
  if (!platforms.length) return { error: "请至少选择一个目标平台。" };
  const contentType = String((body && body.content_type) || "post").trim();
  if (!CONTENT_TYPES.includes(contentType)) return { error: "内容类型不正确。" };
  const goal = String((body && body.goal) || "").trim();
  if (goal && !GOALS.includes(goal)) return { error: "内容目标不正确。" };
  const status = String((body && body.status) || "planned").trim();
  if (!TOPIC_STATUSES.includes(status)) return { error: "选题状态不正确。" };
  return {
    value: {
      title,
      direction,
      platforms,
      content_type: contentType,
      content_category: clampText(body && body.content_category, 40),
      content_format: clampText(body && body.content_format, 40) || CONTENT_FORMAT_BY_TYPE[contentType] || "other",
      audience: clampText(body && body.audience, LIMITS.audience),
      goal,
      prompt_text: clampText(body && body.prompt_text, LIMITS.prompt),
      ai_result: clampText(body && body.ai_result, LIMITS.aiResult),
      status,
      product_id: body && body.product_id ? asPositiveInt(body.product_id, 0) : 0,
    },
  };
}

/** 品牌背景段落：用于选题、文案与画面提示词，保持多环节品牌一致 */
function brandBriefLines(brand, task, platform) {
  if (!brand) return [];
  if (brand.dna_fields) {
    return [
      "【品牌背景】",
      buildBrandDnaPrompt(brand.dna_fields, { limit: task === "topic" ? 3600 : 2800, task, platform }),
      "- 品牌一致性要求：所有输出需与上述定位、受众和语气一致；信息不足时写「待补充」，不得编造品牌历史、资质、数据或承诺。",
      "",
    ];
  }
  const lines = [];
  lines.push("【品牌背景】");
  if (brand.name) lines.push(`- 品牌名称：${brand.name}`);
  if (brand.industry) lines.push(`- 所属行业：${brand.industry}`);
  if (brand.positioning) lines.push(`- 品牌定位：${brand.positioning}`);
  if (brand.target_audience) lines.push(`- 核心受众：${brand.target_audience}`);
  if (brand.tone) lines.push(`- 表达语气：${brand.tone}`);
  if (brand.keywords) lines.push(`- 品牌关键词：${brand.keywords}`);
  if (brand.brand_colors) lines.push(`- 品牌色：${brand.brand_colors}`);
  if (brand.social_accounts) {
    lines.push(`- 社媒账号：${String(brand.social_accounts).replace(/\s+/g, " ").slice(0, 200)}`);
  }
  if (brand.brand_story) {
    lines.push(`- 品牌故事摘要：${String(brand.brand_story).replace(/\s+/g, " ").slice(0, 800)}`);
  }
  if (brand.banned_words) lines.push(`- 禁用词（不得出现）：${brand.banned_words}`);
  lines.push("- 品牌一致性要求：所有输出需与上述定位、受众和语气一致；信息不足时写「待补充」，不得编造品牌历史、资质、数据或承诺。");
  lines.push("");
  return lines;
}

/** 生成结构化 AI 选题任务提示词（纯模板，不调用任何外部服务） */
function buildTopicPrompt(product, topic, brand, trendRefs) {
  const lines = [];
  lines.push("你是一位熟悉独立站（DTC）出海的社媒内容策划。请基于下面的产品资料，输出可直接执行的社媒选题方案。");
  lines.push("");
  lines.push("【产品资料】");
  if (product) {
    lines.push(`- 产品名称：${product.title}`);
    if (product.category) lines.push(`- 产品分类：${product.category}`);
    if (product.series) lines.push(`- 产品系列：${product.series}`);
    if (product.materials) lines.push(`- 材料：${product.materials}`);
    if (product.crafts) lines.push(`- 工艺：${product.crafts}`);
    if (product.dimensions) lines.push(`- 尺寸：${product.dimensions}`);
    if (product.weight) lines.push(`- 重量：${product.weight}`);
    if (product.description) lines.push(`- 产品描述：${product.description}`);
    if (product.selling_points) lines.push(`- 核心卖点：${product.selling_points}`);
    if (product.target_customer) lines.push(`- 目标客户：${product.target_customer}`);
    if (product.target_market) lines.push(`- 目标市场：${product.target_market}`);
    if (product.target_audience) lines.push(`- 目标受众：${product.target_audience}`);
    if (product.keywords) lines.push(`- 产品关键词：${product.keywords}`);
    if (product.price != null) lines.push(`- 产品价格：${product.currency || "USD"} ${product.price}`);
    if (product.product_url) lines.push(`- 产品链接：${product.product_url}`);
    if (product.notes) lines.push(`- 补充备注：${product.notes}`);
  } else {
    lines.push("- （未选择具体产品，请根据选题方向给出通用建议，并标注需要补充的产品信息）");
  }
  lines.push("- 事实优先级：价格、材料、尺寸以本产品资料为准；资料未提供的字段（如重量）必须写「暂无资料」，不得推断。");
  lines.push("");
  lines.push(...brandBriefLines(brand, "topic"));
  lines.push("【本次任务】");
  lines.push(`- 选题方向：${topic.direction || "围绕产品核心卖点，规划一组可持续输出的内容"}`);
  lines.push(`- 目标平台：${topic.platforms.map((p) => PLATFORM_LABELS[p]).join("、")}`);
  lines.push(`- 内容类型：${CONTENT_TYPE_LABELS[topic.content_type] || topic.content_type}`);
  if (topic.audience) lines.push(`- 目标受众：${topic.audience}`);
  if (topic.goal) lines.push(`- 内容目标：${GOAL_LABELS[topic.goal] || topic.goal}`);
  if (Array.isArray(trendRefs) && trendRefs.length) {
    lines.push("");
    lines.push("【参考趋势与案例（仅借鉴主题、表达形式与创意方向）】");
    for (const ref of trendRefs.slice(0, 8)) {
      lines.push(`- [${ref.scope_label || ref.source_scope || "参考"}] ${ref.title || "参考趋势"}`);
      if (ref.summary) lines.push(`  摘要：${String(ref.summary).slice(0, 300)}`);
      if (ref.source_url) lines.push(`  原文：${ref.source_url}`);
    }
    lines.push("  要求：不得直接复制原始案例文案或创意表达；不得把共享案例当作当前品牌事实。");
  }
  lines.push("");
  lines.push("【输出要求】");
  lines.push("1. 给出 8-10 个具体选题，每个选题包含：选题标题、核心角度、开头 3 秒钩子、3-5 个内容要点、结尾 CTA。");
  lines.push("2. 标明每个选题最适合的平台与内容形式（图文 / Reels / Stories / 短视频 / 轮播）。");
  lines.push("3. 结合平台差异：Instagram 重视觉与标签，Facebook 重故事与社群互动，TikTok 重前三秒钩子与口语化表达。");
  lines.push("4. 不要编造产品不具备的功能或卖点；信息不足时写「待补充」。");
  lines.push("5. 用 Markdown 编号列表输出，便于直接复制回工作台保存。");
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* 第二阶段：文案与提示词                                                */
/* ------------------------------------------------------------------ */

function postDto(row) {
  return {
    id: row.id,
    topic_id: row.topic_id == null ? null : Number(row.topic_id),
    topic_title: row.live_topic_title || "",
    topic_status: row.live_topic_status || "",
    product_id: row.product_id == null ? null : Number(row.product_id),
    product_title: row.live_product_title || "",
    platform: row.platform,
    content_type: row.content_type || "post",
    content_category: row.content_category || "",
    content_format: row.content_format || "",
    title: row.title || "",
    caption: row.caption || "",
    title_zh: row.title_zh || "",
    caption_zh: row.caption_zh || "",
    hashtags: row.hashtags || "",
    cta: row.cta || "",
    media_brief: row.media_brief || "",
    prompt_text: row.prompt_text || "",
    ai_result: row.ai_result || "",
    status: row.status || "draft",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function isValidDateStr(value) {
  const text = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(text + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

function isValidTimeStr(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || ""));
}

function scheduleDto(row) {
  // 展示统一换算：scheduled_date/time 为目标市场当地墙钟，utc 为绝对时刻，
  // 北京时间一律由 utc 按 Asia/Shanghai 计算，保证各页面一致。
  const utc = row.scheduled_at_utc || "";
  const bj = utc ? TZ.utcToBeijing(utc) : { date: row.scheduled_date, time: row.scheduled_time || "" };
  return {
    id: row.id,
    post_id: row.post_id,
    platform: row.p_platform || "",
    post_title: row.p_title || "",
    post_excerpt: String(row.p_caption || "").replace(/\s+/g, " ").slice(0, 120),
    post_title_zh: row.p_title_zh || "",
    post_caption_zh: row.p_caption_zh || "",
    post_status: row.p_status || "",
    product_id: row.p_product_id == null ? null : Number(row.p_product_id),
    product_title: row.p_product_title || "",
    topic_id: row.p_topic_id == null ? null : Number(row.p_topic_id),
    topic_title: row.p_topic_title || "",
    scheduled_date: row.scheduled_date,
    scheduled_time: row.scheduled_time || "",
    timezone: row.timezone || "Asia/Shanghai",
    market_city: row.market_city || "",
    market_city_label: TZ.cityLabel(row.market_city || ""),
    utc,
    beijing_date: bj.date,
    beijing_time: bj.time,
    beijing_text: bj.date ? `${bj.date} ${bj.time}` : "",
    local_text: `${row.scheduled_date} ${row.scheduled_time || "09:00"}`,
    status: row.status || "planned",
    published_at: row.published_at || "",
    published_url: row.published_url || "",
    external_post_id: row.external_post_id || "",
    note: row.note || "",
    publish_note: row.publish_note || "",
    views: Number(row.views || 0),
    likes: Number(row.likes || 0),
    comments: Number(row.comments || 0),
    shares: Number(row.shares || 0),
    saves: Number(row.saves || 0),
    new_followers: Number(row.new_followers || 0),
    performance: row.performance || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const SCHEDULE_SELECT = `SELECT s.*,
    po.platform AS p_platform, po.title AS p_title, po.caption AS p_caption,
    po.title_zh AS p_title_zh, po.caption_zh AS p_caption_zh,
    po.status AS p_status, po.product_id AS p_product_id, po.topic_id AS p_topic_id,
    pr.title AS p_product_title, t.title AS p_topic_title
  FROM social_post_schedules s
  JOIN social_posts po ON po.id = s.post_id AND po.member_id = s.member_id AND po.status != 'deleted'
  LEFT JOIN social_products pr ON pr.id = po.product_id AND pr.member_id = po.member_id AND pr.status = 'active'
  LEFT JOIN social_topics t ON t.id = po.topic_id AND t.member_id = po.member_id AND t.status != 'deleted'`;

function normalizePostInput(body) {
  const platform = String((body && body.platform) || "").trim();
  if (!SOCIAL_PLATFORMS.includes(platform)) return { error: "请选择有效的平台。" };
  const contentType = String((body && body.content_type) || "post").trim();
  if (!CONTENT_TYPES.includes(contentType)) return { error: "内容类型不正确。" };
  const status = String((body && body.status) || "draft").trim();
  if (!POST_STATUSES.includes(status)) return { error: "文案状态不正确。" };
  const caption = clampText(body && body.caption, LIMITS.caption);
  const title = clampText(body && body.title, LIMITS.title) || caption.replace(/\s+/g, " ").slice(0, 60) || "未命名文案";
  return {
    value: {
      platform,
      content_type: contentType,
      content_category: clampText(body && body.content_category, 40),
      content_format: clampText(body && body.content_format, 40) || CONTENT_FORMAT_BY_TYPE[contentType] || "other",
      status,
      title,
      caption,
      title_zh: clampText(body && body.title_zh, LIMITS.title),
      caption_zh: clampText(body && body.caption_zh, LIMITS.caption),
      hashtags: clampText(body && body.hashtags, LIMITS.hashtags),
      cta: clampText(body && body.cta, LIMITS.cta),
      media_brief: clampText(body && body.media_brief, LIMITS.mediaBrief),
      prompt_text: clampText(body && body.prompt_text, LIMITS.prompt),
      ai_result: clampText(body && body.ai_result, LIMITS.aiResult),
      topic_id: body && body.topic_id ? asPositiveInt(body.topic_id, 0) : 0,
      product_id: body && body.product_id ? asPositiveInt(body.product_id, 0) : 0,
    },
  };
}

const PLATFORM_GUIDE = {
  instagram:
    "Instagram：以视觉表达为主，突出产品卖点与生活方式；正文 2-4 段短句，结尾引导收藏/评论；提供 5-10 个相关标签。",
  facebook:
    "Facebook：用故事化表达讲清用户痛点与使用场景，语气自然；正文可稍长，结尾提出一个互动问题或引导点击链接。",
  tiktok:
    "TikTok：前三秒必须有强钩子；使用口语化短句和明确节奏；给出口播脚本、分镜提示与明确的行动引导。",
};

function buildCopyPrompt(product, topic, post, tone, brand, trendRefs) {
  const lines = [];
  lines.push(`请为 ${PLATFORM_LABELS[post.platform]} 撰写一条${CONTENT_TYPE_LABELS[post.content_type] || "社媒"}文案。`);
  lines.push("");
  lines.push("【平台要求】");
  lines.push(PLATFORM_GUIDE[post.platform]);
  if (tone) lines.push(`- 语气：${tone}`);
  lines.push("");
  lines.push(...brandBriefLines(brand, "copy", post.platform));
  lines.push("【产品资料】");
  if (product) {
    lines.push(`- 产品名称：${product.title}`);
    if (product.category) lines.push(`- 分类：${product.category}`);
    if (product.series) lines.push(`- 系列：${product.series}`);
    if (product.materials) lines.push(`- 材料：${product.materials}`);
    if (product.crafts) lines.push(`- 工艺：${product.crafts}`);
    if (product.dimensions) lines.push(`- 尺寸：${product.dimensions}`);
    if (product.weight) lines.push(`- 重量：${product.weight}`);
    if (product.selling_points) lines.push(`- 核心卖点：${product.selling_points}`);
    if (product.target_customer) lines.push(`- 目标客户：${product.target_customer}`);
    if (product.target_audience) lines.push(`- 目标受众：${product.target_audience}`);
    if (product.keywords) lines.push(`- 关键词：${product.keywords}`);
    if (product.price != null) lines.push(`- 价格：${product.currency || "USD"} ${product.price}`);
    if (product.product_url) lines.push(`- 链接：${product.product_url}`);
  } else {
    lines.push("- （未关联产品，请根据选题方向撰写，并标注需要补充的信息）");
  }
  lines.push("");
  lines.push("【选题背景】");
  if (topic) {
    lines.push(`- 选题：${topic.title}`);
    if (topic.direction) lines.push(`- 方向：${topic.direction}`);
    if (topic.audience) lines.push(`- 受众：${topic.audience}`);
    if (topic.goal) lines.push(`- 目标：${GOAL_LABELS[topic.goal] || topic.goal}`);
    if (topic.ai_result) lines.push(`- 选题参考：${String(topic.ai_result).slice(0, 500)}`);
  } else {
    lines.push("- （未关联选题）");
  }
  if (Array.isArray(trendRefs) && trendRefs.length) {
    lines.push("");
    lines.push("【选题关联的趋势参考（仅借鉴主题与表达形式）】");
    for (const ref of trendRefs.slice(0, 8)) {
      lines.push(`- [${ref.scope_label || ref.source_scope || "参考"}] ${ref.title || "参考趋势"}`);
      if (ref.summary) lines.push(`  摘要：${String(ref.summary).slice(0, 260)}`);
      if (ref.source_url) lines.push(`  原文：${ref.source_url}`);
    }
    lines.push("  要求：不得抄袭案例原文；不得把其他品牌的私有信息或共享案例当作当前品牌事实。");
  }
  lines.push("");
  lines.push("【输出格式】");
  lines.push("1. 标题（不超过 40 字）");
  lines.push("2. 正文（可直接发布，分段清晰）");
  lines.push("3. CTA（一句行动引导）");
  lines.push("4. 标签（5-10 个，逗号分隔）");
  lines.push("5. 配图 / 视频建议（一句话）");
  lines.push("");
  lines.push("要求：不要编造产品不具备的功能；信息不足时写「待补充」；只输出文案，不解释思路。");
  return lines.join("\n");
}

function splitBriefList(value, limit) {
  return String(value || "")
    .split(/[，,、;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, limit || 5);
}

function buildDraftHashtags(product) {
  const words = splitBriefList(product && product.keywords, 4);
  const list = words.map((w) => "#" + w.replace(/\s+/g, ""));
  if (!list.length && product && product.category) list.push("#" + String(product.category).replace(/\s+/g, ""));
  return list.join(" ");
}

// 批量生成时写入平台化初稿（模板内容，可直接编辑，也可用 AI 结果覆盖）
function buildPlatformDraft(platform, product, topic) {
  const headline = String(topic.title || "").replace(/[，,、；;：:。.!！?？\s]+$/g, "").trim() || "本期分享";
  const productTitle = (product && product.title) || topic.title;
  const points = splitBriefList(product && product.selling_points, 3);
  const pointText = points.join("、");
  const audience = topic.audience || (product && (product.target_audience || product.target_customer)) || "";
  const desc = (product && product.description) || "";
  const detail = productTitle + (pointText ? "：" + pointText : "") + "。" + (pointText ? "" : desc);
  const cta = topic.goal === "conversion" ? "想要同款的，点主页链接看看。" : "有类似经历的，评论区聊聊。";
  let lines;
  if (platform === "instagram") {
    lines = [
      headline + "。",
      "",
      detail,
      audience ? "适合" + audience + "。" : "",
      "",
      cta,
      "",
      buildDraftHashtags(product),
    ];
  } else if (platform === "facebook") {
    lines = [
      headline + "。",
      "",
      "最近和不少" + (audience || "朋友") + "聊到类似的话题，发现大家都有同样的困扰。",
      "",
      detail,
      "",
      "你平时会怎么选这类产品？欢迎在评论区分享你的做法。",
    ];
  } else {
    lines = [
      "前 3 秒（钩子）：" + headline + "，先别划走！",
      "",
      "口播（3-8 秒）：" + productTitle + (pointText ? "，" + pointText : "") + "。",
      "口播（8-15 秒）：" + (desc || "细节和质感都在镜头里，记得看到最后。"),
      audience ? "口播（15-20 秒）：如果你也是" + audience + "，这条可以先收藏。" : "口播（15-20 秒）：先收藏，节日给毛孩子安排上。",
      "",
      "结尾（20-25 秒）：" + cta,
      "",
      "镜头提示：开头产品特写，中段展示佩戴或使用场景，结尾回到产品与行动引导。",
    ];
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/* ------------------------------------------------------------------ */
/* P2：官网品牌信息提取（仅首页 + About，不抓商品页）                     */
/* ------------------------------------------------------------------ */

const EXTRACT_TIMEOUT_MS = 12000;
const EXTRACT_MAX_BYTES = 2 * 1024 * 1024;

/** 拒绝内网、localhost、IP 字面量，避免 SSRF */
function isPrivateHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  // 任何 IPv4 字面量都直接拒绝
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  // IPv6 字面量
  if (host.includes(":")) return true;
  return false;
}

function normalizeExtractUrl(raw) {
  const text = clampText(raw, 500);
  if (!text) return { error: "请填写品牌官网链接。" };
  if (!/^https?:\/\//i.test(text)) return { error: "官网链接需以 http:// 或 https:// 开头。" };
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { error: "官网链接格式不正确。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { error: "官网链接只支持 http/https。" };
  if (isPrivateHost(parsed.hostname)) return { error: "不支持内网、localhost 或 IP 地址。" };
  return { value: parsed.toString() };
}

async function fetchHtml(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXTRACT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; ChungeBrandBot/1.0)",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    const finalUrl = res.url || url;
    try {
      if (isPrivateHost(new URL(finalUrl).hostname)) {
        return { ok: false, status: res.status, url: finalUrl, error: "重定向到受限制的地址。" };
      }
    } catch {
      /* ignore */
    }
    if (!res.ok) return { ok: false, status: res.status, url: finalUrl, error: `HTTP ${res.status}` };
    const contentType = String(res.headers.get("content-type") || "").toLowerCase();
    if (contentType && !/text\/html|application\/xhtml/.test(contentType)) {
      return { ok: false, status: res.status, url: finalUrl, error: "页面不是 HTML 内容。" };
    }
    const len = Number(res.headers.get("content-length") || 0);
    if (len && len > EXTRACT_MAX_BYTES) {
      return { ok: false, status: res.status, url: finalUrl, error: "页面超过 2MB，已跳过。" };
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > EXTRACT_MAX_BYTES) {
      return { ok: false, status: res.status, url: finalUrl, error: "页面超过 2MB，已跳过。" };
    }
    return { ok: true, status: res.status, url: finalUrl, html: new TextDecoder("utf-8").decode(buf) };
  } catch (err) {
    const message = err && err.name === "AbortError" ? "访问超时（12 秒）。" : "无法访问官网。";
    return { ok: false, status: 0, url, error: message };
  } finally {
    clearTimeout(timer);
  }
}

/** 去除脚本/样式/模板等非正文块，避免把 JS 字符串当成品牌文案 */
function stripNoise(html) {
  return String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template\b[\s\S]*?<\/template>/gi, " ")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ");
}

/** 粗筛正文段落：过滤代码、导航碎片与符号堆砌 */
function isMeaningfulParagraph(text) {
  const value = String(text || "").trim();
  if (value.length < 40) return false;
  if (/(function\s*\(|=>|\bdocument\.|\bwindow\.|\breturn\b|\bvar\s|\blet\s|\bconst\s|JSON\.|\$\(|<[a-z/])/i.test(value)) {
    return false;
  }
  if (/(\$\s?\d|add to cart|sold out|shop now|view product|select options|quick view|have an account|log in|checkout|subscribe|newsletter|privacy policy|terms of service|all rights reserved|we use cookies)/i.test(value)) {
    return false;
  }
  const codeMarks = (value.match(/[{};=<>]/g) || []).length;
  if (codeMarks > value.length * 0.08) return false;
  const lettersOrCjk = (value.match(/[A-Za-z\u4e00-\u9fff]/g) || []).length;
  if (lettersOrCjk < value.length * 0.45) return false;
  return true;
}

function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n) => {
      try {
        return String.fromCodePoint(Number(n));
      } catch {
        return " ";
      }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      try {
        return String.fromCodePoint(parseInt(n, 16));
      } catch {
        return " ";
      }
    })
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function htmlToText(html) {
  return decodeHtmlEntities(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|section|article|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function metaContent(html, key) {
  const src = stripNoise(html);
  const first = new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*content=["']([^"']*)["']`, "i");
  const m1 = src.match(first);
  if (m1) return decodeHtmlEntities(m1[1]).trim();
  const second = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${key}["']`, "i");
  const m2 = src.match(second);
  return m2 ? decodeHtmlEntities(m2[1]).trim() : "";
}

function extractTitle(html) {
  const m = stripNoise(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? htmlToText(m[1]).trim() : "";
}

function extractJsonLd(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  const src = String(html || "");
  while ((m = re.exec(src))) {
    try {
      const data = JSON.parse(m[1].trim());
      if (Array.isArray(data)) out.push(...data);
      else out.push(data);
    } catch {
      /* 忽略非法 JSON-LD */
    }
  }
  return out;
}

function findJsonLdOrg(nodes) {
  for (const node of nodes || []) {
    if (!node || typeof node !== "object") continue;
    const type = node["@type"];
    const types = Array.isArray(type) ? type : [type];
    if (types.some((t) => /organization|website|brand|localbusiness/i.test(String(t || "")))) return node;
  }
  return null;
}

function extractSocialLinks(html, baseUrl) {
  const links = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi;
  let m;
  const src = stripNoise(html);
  while ((m = re.exec(src))) {
    let abs;
    try {
      abs = new URL(decodeHtmlEntities(m[1]), baseUrl).toString();
    } catch {
      continue;
    }
    let host;
    try {
      host = new URL(abs).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (!/(^|\.)instagram\.com$|(^|\.)facebook\.com$|(^|\.)tiktok\.com$/.test(host)) continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    links.push(abs);
  }
  return links.slice(0, 6);
}

function findAboutUrl(html, baseUrl) {
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return "";
  }
  let best = "";
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  const src = stripNoise(html);
  while ((m = re.exec(src))) {
    let abs;
    try {
      abs = new URL(decodeHtmlEntities(m[1]), baseUrl);
    } catch {
      continue;
    }
    if (abs.protocol !== "http:" && abs.protocol !== "https:") continue;
    if (abs.origin !== base.origin) continue;
    if (/\.(js|mjs|css|json|xml|txt|png|jpe?g|webp|gif|svg|pdf|zip|ico)(\?|$)/i.test(abs.pathname)) continue;
    const path = abs.pathname.toLowerCase();
    const label = htmlToText(m[2]).toLowerCase();
    const hit =
      /about|our-story|story|who-we-are|company/.test(path) ||
      /about|our story|story|who we are|关于|品牌故事|品牌介绍/.test(label);
    if (!hit || path === "/" || path === "") continue;
    if (!best || path.length < new URL(best).pathname.length) best = abs.toString();
  }
  return best;
}

function aboutParagraphs(html) {
  const blocks = [];
  const re = /<(p|li|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  const src = stripNoise(html);
  while ((m = re.exec(src))) {
    const text = htmlToText(m[2]).replace(/\s+/g, " ").trim();
    if (!isMeaningfulParagraph(text)) continue;
    if (blocks.includes(text)) continue;
    blocks.push(text);
    if (blocks.join(" ").length > 20000) break;
  }
  return blocks;
}

async function extractBrandFromSite(rawUrl) {
  const normalized = normalizeExtractUrl(rawUrl);
  if (normalized.error) return { error: normalized.error };
  const startUrl = normalized.value;
  const warnings = [];
  const sources = [];

  const home = await fetchHtml(startUrl);
  sources.push({ url: home.url || startUrl, status: home.ok ? home.status : home.status || "error", kind: "home" });
  if (!home.ok) {
    const friendly =
      home.status === 429 || home.status === 403
        ? `目标网站限制了自动访问（HTTP ${home.status}），请手动填写品牌资料。`
        : `官网访问失败：${home.error || "未知错误"}。请手动填写品牌资料。`;
    warnings.push(friendly);
    return {
      ok: true,
      blocked: true,
      candidates: {
        name: "",
        official_url: startUrl,
        industry: "",
        positioning: "",
        brand_story: "",
        target_audience: "",
        tone: "",
        keywords: "",
        banned_words: "",
        brand_colors: "",
        social_accounts: "",
        notes: "",
        source_url: startUrl,
        source_status: "blocked",
        source_fetched_at: nowIso(),
        source_snapshot: "",
        source_error: friendly,
      },
      warnings,
      sources,
    };
  }

  const html = home.html || "";
  const nodes = extractJsonLd(html);
  const org = findJsonLdOrg(nodes) || {};
  const ogSite = metaContent(html, "og:site_name");
  const ogDesc = metaContent(html, "og:description");
  const metaDesc = metaContent(html, "description");
  const metaKeywords = metaContent(html, "keywords");
  const themeColor = metaContent(html, "theme-color");
  const title = extractTitle(html);

  const orgName = org && typeof org.name === "string" ? org.name : "";
  const orgDesc = org && typeof org.description === "string" ? org.description : "";
  let name = ogSite || orgName || title.split(/[|\-–—·]/)[0].trim();
  name = String(name || "").slice(0, 120);
  const positioning = String(ogDesc || metaDesc || orgDesc || "").slice(0, 1200);

  let socials = extractSocialLinks(html, home.url || startUrl);
  const sameAs = org && Array.isArray(org.sameAs) ? org.sameAs : [];
  sameAs.forEach((u) => {
    if (typeof u === "string" && socials.length < 6 && !socials.includes(u)) socials.push(u);
  });

  const aboutUrl = findAboutUrl(html, home.url || startUrl);
  let aboutText = "";
  if (aboutUrl) {
    const about = await fetchHtml(aboutUrl);
    sources.push({ url: aboutUrl, status: about.ok ? about.status : about.status || "error", kind: "about" });
    if (about.ok) {
      aboutText = aboutParagraphs(about.html || "").join("\n\n").slice(0, 20000);
      if (!socials.length) socials = extractSocialLinks(about.html || "", aboutUrl);
    } else {
      warnings.push(`About 页面访问失败：${about.error || "未知错误"}，品牌故事可能需要手动补充。`);
    }
  } else {
    warnings.push("未找到 About 页面，品牌故事可能需要手动补充。");
  }

  const snapshot = [
    `官网：${home.url || startUrl}`,
    title ? `标题：${title}` : "",
    metaDesc ? `描述：${metaDesc}` : "",
    aboutText ? `About：${aboutText}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, LIMITS.snapshot);

  if (!name) warnings.push("未提取到品牌名称，请手动填写。");
  if (!positioning) warnings.push("未提取到品牌定位，请手动补充。");
  if (!aboutText) warnings.push("未提取到品牌故事正文，请手动补充。");
  warnings.push("目标受众、语气与行业通常无法从官网自动判断，请手动确认。");

  return {
    ok: true,
    blocked: false,
    candidates: {
      name,
      official_url: startUrl,
      industry: "",
      positioning,
      brand_story: aboutText,
      target_audience: "",
      tone: "",
      keywords: String(metaKeywords || "").slice(0, 500),
      banned_words: "",
      brand_colors: String(themeColor || "").slice(0, 300),
      social_accounts: socials.join("\n").slice(0, LIMITS.socialAccounts),
      notes: `自动提取自 ${home.url || startUrl}`,
      source_url: home.url || startUrl,
      source_status: "ok",
      source_fetched_at: nowIso(),
      source_snapshot: snapshot,
      source_error: "",
    },
    warnings,
    sources,
  };
}

/* ------------------------------------------------------------------ */
/* 页面骨架                                                            */
/* ------------------------------------------------------------------ */

const PAGE_META = {
  "/member/app/social/": {
    title: "运营概览",
    file: "home",
    desc: "集中查看内容发布计划、待办进度和灵感收藏，快速掌握社媒运营情况。",
  },
  "/member/app/social/brands/": {
    title: "品牌信息",
    file: "brands",
    desc: "记录品牌名称、Logo、行业、官网及社媒主页，为日常内容运营提供统一的品牌背景。",
  },
  "/member/app/social/cases/": {
    title: "灵感收藏",
    file: "cases",
    desc: "收藏社媒上的优质帖子、视频及竞品内容，按平台、行业和内容形式分类整理，方便随时查找和参考。",
  },
  "/member/app/social/schedule/": {
    title: "内容排期",
    file: "schedule",
    desc: "按周或按月规划内容发布计划，统一管理不同平台的发布时间与内容状态，支持拖拽调整排期。",
  },
};

export function isSocialPage(pathname) {
  return Object.prototype.hasOwnProperty.call(PAGE_META, pathname);
}

export function socialPageScripts(pathname) {
  const meta = PAGE_META[pathname];
  if (!meta) return [];
  const scripts = ["/assets/js/social/tz.js", "/assets/js/social/core.js"];
  // 品牌资料页已简化为基础信息表单，不再加载 Word 解析库
  scripts.push(`/assets/js/social/${meta.file}.js`);
  return scripts;
}

function sTabs(active) {
  const items = [
    ["home", "/member/app/social/", "运营概览"],
    ["brands", "/member/app/social/brands/", "品牌信息"],
    ["cases", "/member/app/social/cases/", "灵感收藏"],
    ["schedule", "/member/app/social/schedule/", "内容排期"],
  ];
  return `<nav class="s-tabs" aria-label="社媒运营导航">${items
    .map(
      ([key, href, label]) =>
        `<a href="${href}" class="${key === active ? "is-active" : ""}">${label}</a>`
    )
    .join("")}</nav>`;
}

export function renderSocialPage(pathname, member) {
  const meta = PAGE_META[pathname] || PAGE_META["/member/app/social/"];
  let body;
  if (meta.file === "brands") body = brandsBody(member);
  else if (meta.file === "cases") body = casesBody(member);
  else if (meta.file === "schedule") body = scheduleBody(member);
  else body = homeBody(member);
  return { title: meta.title, body: sTabs(meta.file) + body };
}

function socialHead(title, desc, actions) {
  return `<div class="s-head">
  <div>
    <p class="s-eyebrow">SOCIAL CONTENT STUDIO</p>
    <h1>${esc(title)}</h1>
    <p class="s-lead">${esc(desc)}</p>
  </div>
  ${actions ? `<div class="s-head-actions">${actions}</div>` : ""}
</div>`;
}

function homeBody() {
  return `${socialHead(
    "运营概览",
    "集中查看内容发布计划、待办进度和灵感收藏，快速掌握社媒运营情况。",
    ""
  )}
<div class="s-actions-hero">
  <a class="s-action-card is-primary" href="/member/app/social/schedule/?new=1">
    <span class="s-action-ico" aria-hidden="true">＋</span>
    <span class="s-action-copy">
      <b>新建发布计划</b>
      <span>选择平台和日期，安排一条内容</span>
    </span>
    <span class="s-action-arrow" aria-hidden="true">→</span>
  </a>
  <a class="s-action-card" href="/member/app/social/cases/?new=1">
    <span class="s-action-ico" aria-hidden="true">☆</span>
    <span class="s-action-copy">
      <b>收藏热门内容</b>
      <span>粘贴帖子或视频链接，随时回看灵感</span>
    </span>
    <span class="s-action-arrow" aria-hidden="true">→</span>
  </a>
</div>

<div class="s-kpi-grid" id="s-summary">
  <a class="s-kpi" href="/member/app/social/schedule/">
    <span class="s-kpi-label">本周计划发布</span>
    <b data-kpi="week_planned">0</b>
    <span class="s-kpi-note" id="s-kpi-week-range">本周</span>
  </a>
  <a class="s-kpi" href="/member/app/social/schedule/">
    <span class="s-kpi-label">待发布</span>
    <b data-kpi="planned">0</b>
    <span class="s-kpi-note">已排期未发布</span>
  </a>
  <a class="s-kpi" href="/member/app/social/schedule/?view=published">
    <span class="s-kpi-label">已发布</span>
    <b data-kpi="published">0</b>
    <span class="s-kpi-note">查看发布记录</span>
  </a>
  <a class="s-kpi" href="/member/app/social/cases/">
    <span class="s-kpi-label">收藏案例</span>
    <b data-kpi="cases">0</b>
    <span class="s-kpi-note">我的灵感库</span>
  </a>
</div>

<div class="s-columns">
  <section class="s-panel">
    <div class="s-panel-head">
      <h2>本周发布日程 <span class="s-panel-note">大时间为北京时间，小字为当地时间</span></h2>
      <a href="/member/app/social/schedule/">查看排期</a>
    </div>
    <div class="s-upcoming" id="s-upcoming">
      <div class="s-skeleton">加载中…</div>
    </div>
  </section>
  <section class="s-panel">
    <div class="s-panel-head">
      <h2>最近收藏的案例</h2>
      <a href="/member/app/social/cases/">全部收藏</a>
    </div>
    <div class="s-mini-cases" id="s-recent-cases">
      <div class="s-skeleton">加载中…</div>
    </div>
  </section>
</div>`;
}

function brandsBody() {
  return `${socialHead(
    "品牌信息",
    "记录品牌名称、Logo、行业、官网及社媒主页，为日常内容运营提供统一的品牌背景。",
    `<button class="btn btn-primary" type="button" id="s-brand-add">＋ 添加品牌</button>`
  )}
<div class="s-toolbar">
  <label class="s-search"><input type="search" id="s-brand-search" placeholder="搜索品牌名称或行业" autocomplete="off"></label>
  <span class="s-toolbar-count" id="s-brand-count"></span>
</div>
<div class="s-brand-grid" id="s-brand-list">
  <div class="s-skeleton">加载中…</div>
</div>
<div class="s-empty" id="s-brand-empty" hidden>
  <b>还没有品牌信息</b>
  <p>先添加一个品牌，记录基础信息即可；后续排期和收藏都可以关联品牌。</p>
  <button class="btn btn-primary" type="button" data-brand-add>添加第一个品牌</button>
</div>

<dialog class="s-dialog" id="s-brand-dialog">
  <form class="s-dialog-form" id="s-brand-form" novalidate>
    <header class="s-dialog-head">
      <div><h2 id="s-brand-dialog-title">添加品牌</h2><p>只填基础信息即可，后续可随时补充。</p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>
      <div class="s-brand-logo-row">
        <div class="s-brand-logo-preview" id="s-brand-logo-preview">LOGO</div>
        <label class="s-field"><span>Logo 图片链接</span><input name="logo_url" maxlength="500" placeholder="https://…/logo.png"></label>
      </div>
      <div class="s-field-grid">
        <label class="s-field s-span-2"><span>品牌名称 *</span><input name="name" maxlength="120" required placeholder="例如：VERDELIA"></label>
        <label class="s-field"><span>行业</span><select name="industry"><option value="">选择行业</option>${industryOptionsHtml("")}</select></label>
        <label class="s-field"><span>官网</span><input name="official_url" maxlength="500" placeholder="https://…"></label>
      </div>
      <div class="s-field s-span-2">
        <span>社媒主页</span>
        <div class="s-social-inputs">
          ${TREND_PLATFORMS.map(
            (p) => `<label class="s-social-row">${platformIcon(p)}<span>${platformLabel(p)}</span>` +
              `<input name="social_${p}" maxlength="300" placeholder="https://…" autocomplete="off"></label>`
          ).join("")}
        </div>
      </div>
    </div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost s-danger" type="button" data-delete hidden>删除品牌</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>保存</button>
    </footer>
  </form>
</dialog>`;
}

function productsBody() {
  return `${socialHead(
    "产品资料",
    "产品资料是选题的起点。信息越具体，AI 生成的选题越贴近你的真实业务。",
    `<button class="btn btn-primary" type="button" id="s-product-add">添加产品</button>`
  )}
<div class="s-toolbar">
  <label class="s-search">
    <input type="search" id="s-product-search" placeholder="搜索产品名称、卖点、关键词" autocomplete="off">
  </label>
  <select id="s-product-category" aria-label="按分类筛选">
    <option value="">全部分类</option>
  </select>
  <span class="s-toolbar-count" id="s-product-count"></span>
</div>
<div class="s-card-grid" id="s-product-list"></div>
<div class="s-empty" id="s-product-empty" hidden>
  <b>还没有产品资料</b>
  <p>先添加一个产品，再用它的卖点和受众去规划选题。</p>
  <button class="btn btn-primary" type="button" data-product-add>添加第一个产品</button>
</div>
<div class="s-pager" id="s-product-pager"></div>

<dialog class="s-dialog" id="s-product-dialog">
  <form class="s-dialog-form" id="s-product-form" novalidate>
    <header class="s-dialog-head">
      <div>
        <h2 id="s-product-dialog-title">添加产品</h2>
        <p id="s-product-dialog-desc">带 * 的字段为必填。</p>
      </div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>
      <div class="s-docx-row">
        <label class="btn btn-ghost btn-sm" for="s-product-docx">从 Word 导入</label>
        <input type="file" id="s-product-docx" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" hidden>
        <label class="btn btn-ghost btn-sm" for="s-product-json">导入 JSON</label>
        <input type="file" id="s-product-json" accept=".json,application/json" hidden>
        <span class="s-docx-hint" id="s-product-docx-status">支持 .docx / .json，自动识别「产品名称：」等字段，文件仅在浏览器本地解析。</span>
      </div>
      <div class="s-field-grid">
        <label class="s-field s-span-2"><span>产品名称 *</span><input name="title" maxlength="120" required placeholder="例如：便携式宠物饮水杯"></label>
        <label class="s-field s-span-2"><span>关联品牌</span><select name="brand_id" id="s-product-brand"><option value="">不关联品牌</option></select></label>
        <label class="s-field"><span>产品分类</span><input name="category" list="s-category-options" maxlength="40" placeholder="例如：宠物用品"></label>
        <datalist id="s-category-options"></datalist>
        <label class="s-field"><span>产品系列</span><input name="series" maxlength="120" placeholder="例如：花卉系列"></label>
        <label class="s-field"><span>材料</span><input name="materials" maxlength="1000" placeholder="例如：桑蚕丝、铜线、925 纯银耳钩"></label>
        <label class="s-field"><span>工艺</span><input name="crafts" maxlength="1000" placeholder="例如：手工缠绕、电镀黄铜"></label>
        <label class="s-field"><span>尺寸</span><input name="dimensions" maxlength="500" placeholder="例如：长 4.5cm × 宽 2cm"></label>
        <label class="s-field"><span>重量</span><input name="weight" maxlength="200" placeholder="资料未提供时留空，AI 不得推断"></label>
        <label class="s-field"><span>产品价格</span><input name="price" inputmode="decimal" placeholder="例如：29.9"></label>
        <label class="s-field"><span>币种</span><select name="currency">
          <option value="USD">USD 美元</option>
          <option value="CNY">CNY 人民币</option>
          <option value="EUR">EUR 欧元</option>
          <option value="GBP">GBP 英镑</option>
        </select></label>
        <label class="s-field s-span-2"><span>产品链接</span><input name="product_url" maxlength="500" placeholder="https://"></label>
        <label class="s-field"><span>目标市场</span><input name="target_market" maxlength="100" placeholder="例如：美国 / 欧洲 / 英国"></label>
        <label class="s-field"><span>目标客户</span><input name="target_customer" maxlength="500" placeholder="例如：养宠的年轻上班族"></label>
        <label class="s-field s-span-2"><span>目标受众</span><input name="target_audience" maxlength="500" placeholder="例如：25-40 岁女性，关注宠物健康"></label>
        <label class="s-field s-span-2"><span>产品关键词</span><input name="keywords" maxlength="500" placeholder="用逗号分隔，例如：宠物饮水,便携,户外"></label>
        <label class="s-field s-span-2"><span>产品卖点</span><textarea name="selling_points" rows="4" maxlength="3000" placeholder="列出 3-5 个最能打动客户的卖点"></textarea></label>
        <label class="s-field s-span-2"><span>产品描述</span><textarea name="description" rows="4" maxlength="5000" placeholder="产品是什么、解决什么问题、和同类有什么不同"></textarea></label>
        <label class="s-field s-span-2"><span>补充备注</span><textarea name="notes" rows="3" maxlength="2000" placeholder="供应链、价格带、素材限制等"></textarea></label>
      </div>
    </div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost s-danger" type="button" data-delete hidden>删除产品</button>
      <button class="btn btn-ghost" type="button" id="s-product-to-image" hidden>整理图片资料</button>
      <button class="btn btn-ghost" type="button" id="s-product-to-video" hidden>整理视频资料</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>保存</button>
    </footer>
  </form>
</dialog>`;
}

function topicsBody() {
  const platformOptions = SOCIAL_PLATFORMS.map(
    (p) => `<option value="${p}">${PLATFORM_LABELS[p]}</option>`
  ).join("");
  const contentTypeOptions = CONTENT_TYPES.map(
    (t) => `<option value="${t}">${CONTENT_TYPE_LABELS[t]}</option>`
  ).join("");
  const categoryOptions = CONTENT_CATEGORIES.map(
    (c) => `<option value="${c}">${CONTENT_CATEGORY_LABELS[c]}</option>`
  ).join("");
  const formatOptions = CONTENT_FORMATS.map(
    (f) => `<option value="${f}">${CONTENT_FORMAT_LABELS[f]}</option>`
  ).join("");
  const goalOptions = GOALS.map((g) => `<option value="${g}">${GOAL_LABELS[g]}</option>`).join("");
  const statusOptions = TOPIC_STATUSES.map(
    (s) => `<option value="${s}">${TOPIC_STATUS_LABELS[s]}</option>`
  ).join("");
  const platformChecks = SOCIAL_PLATFORMS.map(
    (p) => `<label class="s-check"><input type="checkbox" name="platforms" value="${p}"><span>${PLATFORM_LABELS[p]}</span></label>`
  ).join("");

  return `${socialHead(
    "AI 选题规划",
    "选择产品、填写方向，生成任务提示词；把 ChatGPT 的结果粘贴回来保存成选题。",
    `<button class="btn btn-primary" type="button" id="s-topic-add">新建选题</button>`
  )}
<div class="s-toolbar">
  <label class="s-search">
    <input type="search" id="s-topic-search" placeholder="搜索选题标题、方向、AI 结果" autocomplete="off">
  </label>
  <select id="s-topic-status" aria-label="按状态筛选">
    <option value="">全部状态</option>
    ${statusOptions}
  </select>
  <select id="s-topic-product" aria-label="按产品筛选">
    <option value="">全部产品</option>
  </select>
  <select id="s-topic-platform" aria-label="按平台筛选">
    <option value="">全部平台</option>
    ${platformOptions}
  </select>
  <span class="s-toolbar-count" id="s-topic-count"></span>
</div>

<div class="s-board" id="s-topic-board"></div>
<div class="s-empty" id="s-topic-empty" hidden>
  <b>还没有选题</b>
  <p>先添加产品资料，再用 AI 选题规划生成第一批内容方向。</p>
  <button class="btn btn-primary" type="button" data-topic-add>新建第一个选题</button>
</div>
<div class="s-pager" id="s-topic-pager"></div>

<dialog class="s-dialog s-dialog-wide" id="s-topic-dialog">
  <form class="s-dialog-form" id="s-topic-form" novalidate>
    <header class="s-dialog-head">
      <div>
        <h2 id="s-topic-dialog-title">新建选题</h2>
        <p>先配置任务，再生成提示词，最后把 AI 结果粘贴回来。</p>
      </div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>

      <section class="s-form-section">
        <h3>1. 选题任务</h3>
        <div class="s-field-grid">
          <label class="s-field s-span-2"><span>来源产品</span><select name="product_id" id="s-topic-product-select">
            <option value="">不指定产品（通用选题）</option>
          </select></label>
          <label class="s-field s-span-2"><span>选题方向 *</span><textarea name="direction" rows="3" maxlength="2000" placeholder="例如：围绕「便携」和「防漏」做一组痛点场景内容"></textarea></label>
          <div class="s-field s-span-2">
            <span>目标平台 *</span>
            <div class="s-checks">${platformChecks}</div>
          </div>
          <label class="s-field"><span>内容类型（兼容）</span><select name="content_type">${contentTypeOptions}</select></label>
          <label class="s-field"><span>内容分类</span><select name="content_category"><option value="">未分类</option>${categoryOptions}</select></label>
          <label class="s-field"><span>制作形式</span><select name="content_format"><option value="">默认</option>${formatOptions}</select></label>
          <label class="s-field"><span>内容目标</span><select name="goal">
            <option value="">未设置</option>
            ${goalOptions}
          </select></label>
          <label class="s-field s-span-2"><span>目标受众</span><input name="audience" maxlength="500" placeholder="例如：经常带宠物外出的年轻女性"></label>
          <label class="s-field"><span>选题标题</span><input name="title" maxlength="120" placeholder="留空则自动截取选题方向"></label>
          <label class="s-field"><span>选题状态</span><select name="status">${statusOptions}</select></label>
        </div>
      </section>

      <section class="s-form-section">
        <h3>参考趋势与案例（可选）</h3>
        <p class="s-hint">可从当前品牌趋势、我的案例、共享案例中选择 1-8 条作为选题依据。共享案例只作公开参考，不会写入当前品牌档案。</p>
        <div class="s-trend-ref-box" id="s-topic-trend-refs"><span class="s-hint">尚未选择趋势参考</span></div>
        <button class="btn btn-ghost btn-sm" type="button" id="s-topic-pick-trends">选择趋势参考</button>
      </section>

      <section class="s-form-section">
        <h3>2. 直接生成选题（Workers AI）</h3>
        <p class="s-hint">读取当前品牌、产品资料与所选趋势，直接生成并保存原创选题。默认使用 Granite；勾选深度分析后使用 Mistral。</p>
        <div class="s-prompt-actions">
          <label class="s-check"><input type="checkbox" id="s-topic-ai-deep"><span>深度分析（Mistral，消耗更高）</span></label>
          <button class="btn btn-primary btn-sm" type="button" id="s-topic-ai-generate">AI 生成选题并保存</button>
        </div>
        <p class="s-hint" id="s-topic-ai-status"></p>
      </section>

      <section class="s-form-section">
        <h3>3. AI 任务提示词</h3>
        <p class="s-hint">系统会把产品资料和上面的设置组织成结构化提示词。复制到 ChatGPT 网页版使用，无需配置任何付费 API。</p>
        <div class="s-prompt-actions">
          <button class="btn btn-primary btn-sm" type="button" id="s-topic-build-prompt">生成提示词</button>
          <button class="btn btn-ghost btn-sm" type="button" id="s-topic-copy-prompt" disabled>复制提示词</button>
        </div>
        <textarea class="s-prompt-box" name="prompt_text" id="s-topic-prompt" rows="10" maxlength="20000" placeholder="点击「生成提示词」后，这里会显示可复制的任务提示词"></textarea>
      </section>

      <section class="s-form-section">
        <h3>4. 粘贴 AI 结果</h3>
        <p class="s-hint">把 ChatGPT 返回的选题结果粘贴到这里，保存后即可在列表中查看和编辑。</p>
        <textarea name="ai_result" class="s-prompt-box" rows="8" maxlength="20000" placeholder="粘贴 ChatGPT 返回的选题内容"></textarea>
      </section>
    </div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost s-danger" type="button" data-delete hidden>删除选题</button>
      <button class="btn btn-ghost" type="button" id="s-topic-to-image" hidden>整理图片资料</button>
      <button class="btn btn-ghost" type="button" id="s-topic-to-video" hidden>整理视频资料</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>保存选题</button>
    </footer>
  </form>
</dialog>

<dialog class="s-dialog" id="s-topic-generate-dialog">
  <form class="s-dialog-form" id="s-topic-generate-form">
    <header class="s-dialog-head">
      <div><h2>生成平台文案</h2><p>按平台生成独立初稿（模板内容，可直接编辑，也可用 AI 重写），已有文案会自动跳过。</p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <p class="s-hint">选题：<b id="s-topic-generate-title"></b></p>
      <div class="s-checks" id="s-topic-generate-platforms"></div>
      <p class="s-hint">每个平台生成一条独立记录与平台化初稿，之后可以在「平台文案」中分别编辑或回填 AI 结果。</p>
      <p class="s-hint"><label><input type="checkbox" id="s-topic-generate-refresh"> 重新生成已有草稿正文（覆盖草稿，已发布/待发布的不受影响）</label></p>
    </div>
    <footer class="s-dialog-foot">
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit">生成文案</button>
    </footer>
  </form>
</dialog>

<dialog class="s-dialog s-dialog-wide" id="s-topic-trend-dialog">
  <div class="s-dialog-form">
    <header class="s-dialog-head">
      <div>
        <h2>选择趋势参考</h2>
        <p>最多选择 8 条；共享案例只作公开参考，不得当作当前品牌事实。</p>
      </div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-seg" id="s-topic-trend-tabs" role="tablist">
        <button type="button" class="is-active" data-ttab="brand">品牌趋势</button>
        <button type="button" data-ttab="mine">我的案例</button>
        <button type="button" data-ttab="shared">共享案例</button>
      </div>
      <div class="s-toolbar">
        <label class="s-search"><input type="search" id="s-topic-trend-q" placeholder="搜索标题、摘要、标签" autocomplete="off"></label>
        <span class="s-toolbar-count" id="s-topic-trend-count"></span>
      </div>
      <div class="s-trend-pick-list" id="s-topic-trend-list"><div class="s-skeleton">加载中…</div></div>
    </div>
    <footer class="s-dialog-foot">
      <span class="s-hint" id="s-topic-trend-selected">已选 0 条</span>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="button" id="s-topic-trend-confirm">确定</button>
    </footer>
  </div>
</dialog>`;
}

/* ------------------------------------------------------------------ */
/* 第二阶段页面：平台文案                                               */
/* ------------------------------------------------------------------ */

function postsBody() {
  const platformOptions = SOCIAL_PLATFORMS.map(
    (p) => `<option value="${p}">${PLATFORM_LABELS[p]}</option>`
  ).join("");
  const contentTypeOptions = CONTENT_TYPES.map(
    (t) => `<option value="${t}">${CONTENT_TYPE_LABELS[t]}</option>`
  ).join("");
  const categoryOptions = CONTENT_CATEGORIES.map(
    (c) => `<option value="${c}">${CONTENT_CATEGORY_LABELS[c]}</option>`
  ).join("");
  const formatOptions = CONTENT_FORMATS.map(
    (f) => `<option value="${f}">${CONTENT_FORMAT_LABELS[f]}</option>`
  ).join("");
  const statusOptions = POST_STATUSES.map(
    (s) => `<option value="${s}">${POST_STATUS_LABELS[s]}</option>`
  ).join("");
  return `${socialHead(
    "平台文案",
    "同一选题可拆成 Instagram、Facebook、TikTok 三条独立文案，编辑一个平台不会影响其它平台。",
    `<button class="btn btn-primary" type="button" id="s-post-add">新建文案</button>`
  )}
<div class="s-toolbar">
  <label class="s-search"><input type="search" id="s-post-search" placeholder="搜索标题、正文、标签" autocomplete="off"></label>
  <select id="s-post-platform" aria-label="按平台筛选"><option value="">全部平台</option>${platformOptions}</select>
  <select id="s-post-status" aria-label="按状态筛选"><option value="">全部状态</option>${statusOptions}</select>
  <select id="s-post-product" aria-label="按产品筛选"><option value="">全部产品</option></select>
  <select id="s-post-topic" aria-label="按选题筛选"><option value="">全部选题</option></select>
  <span class="s-toolbar-count" id="s-post-count"></span>
</div>
<div class="s-card-grid" id="s-post-list"></div>
<div class="s-empty" id="s-post-empty" hidden>
  <b>还没有平台文案</b>
  <p>可以从 AI 选题批量生成，也可以直接新建一条平台文案。</p>
  <button class="btn btn-primary" type="button" data-post-add>新建第一条文案</button>
</div>
<div class="s-pager" id="s-post-pager"></div>

<dialog class="s-dialog s-dialog-wide" id="s-post-dialog">
  <form class="s-dialog-form" id="s-post-form" novalidate>
    <header class="s-dialog-head">
      <div><h2 id="s-post-dialog-title">新建平台文案</h2><p>每个平台独立保存，互不覆盖。</p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>

      <section class="s-form-section">
        <h3>1. 文案归属</h3>
        <div class="s-field-grid">
          <label class="s-field"><span>平台 *</span><select name="platform">${platformOptions}</select></label>
          <label class="s-field"><span>内容类型（兼容）</span><select name="content_type">${contentTypeOptions}</select></label>
          <label class="s-field"><span>内容分类</span><select name="content_category"><option value="">未分类</option>${categoryOptions}</select></label>
          <label class="s-field"><span>制作形式</span><select name="content_format"><option value="">默认</option>${formatOptions}</select></label>
          <label class="s-field"><span>来源选题</span><select name="topic_id" id="s-post-topic-select"><option value="">不关联选题</option></select></label>
          <label class="s-field"><span>关联产品</span><select name="product_id" id="s-post-product-select"><option value="">不关联产品</option></select></label>
          <label class="s-field"><span>状态</span><select name="status">${statusOptions}</select></label>
        </div>
        <div class="s-trend-ref-box" id="s-post-trend-refs" hidden></div>
      </section>

      <section class="s-form-section">
        <h3>2. 平台文案</h3>
        <div class="s-field-grid">
          <label class="s-field s-span-2"><span>标题</span><input name="title" maxlength="120" placeholder="留空则自动截取正文"></label>
          <label class="s-field s-span-2"><span>正文 <em class="s-char-count" id="s-post-char">0 字</em></span>
            <textarea name="caption" rows="7" maxlength="20000" placeholder="填写或粘贴该平台的独立文案"></textarea>
          </label>
          <label class="s-field"><span>标签</span><input name="hashtags" maxlength="500" placeholder="#tag1, #tag2"></label>
          <label class="s-field"><span>CTA</span><input name="cta" maxlength="300" placeholder="例如：点主页链接查看"></label>
          <label class="s-field s-span-2"><span>配图 / 视频要求</span><textarea name="media_brief" rows="2" maxlength="2000" placeholder="给设计或拍摄的简要说明"></textarea></label>
        </div>
      </section>

      <section class="s-form-section">
        <h3>3. AI 文案辅助</h3>
        <p class="s-hint">生成任务提示词 → 复制到 ChatGPT → 把结果粘贴回来。回填只影响当前平台的这一条文案。</p>
        <div class="s-field-grid">
          <label class="s-field"><span>语气</span><select id="s-post-tone">
            <option value="">默认</option><option value="口语化">口语化</option><option value="专业可信">专业可信</option><option value="轻松幽默">轻松幽默</option>
          </select></label>
        </div>
        <div class="s-prompt-actions">
          <button class="btn btn-primary btn-sm" type="button" id="s-post-build-prompt">生成文案提示词</button>
          <button class="btn btn-ghost btn-sm" type="button" id="s-post-copy-prompt" disabled>复制提示词</button>
        </div>
        <textarea class="s-prompt-box" name="prompt_text" id="s-post-prompt" rows="9" maxlength="20000" placeholder="点击「生成文案提示词」后显示"></textarea>
        <label class="s-field s-mt"><span>AI 返回结果</span><textarea name="ai_result" id="s-post-ai-result" class="s-prompt-box" rows="6" maxlength="20000" placeholder="粘贴 ChatGPT 返回的文案"></textarea></label>
        <div class="s-prompt-actions s-mt">
          <button class="btn btn-ghost btn-sm" type="button" id="s-post-apply">填入正文</button>
        </div>
      </section>
    </div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost s-danger" type="button" data-delete hidden>删除文案</button>
      <button class="btn btn-ghost" type="button" id="s-post-to-image" hidden>整理图片资料</button>
      <button class="btn btn-ghost" type="button" id="s-post-to-video" hidden>整理视频资料</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>保存文案</button>
    </footer>
  </form>
</dialog>`;
}

const CASE_HOOK_TYPES = ["痛点型", "反差型", "教程型", "清单型", "场景型", "对比型", "悬念型", "情感共鸣", "其他"];

function casesBody() {
  const platformOptions = TREND_PLATFORMS.map(
    (p) => `<option value="${p}">${TREND_PLATFORM_LABELS[p]}</option>`
  ).join("");
  const formatOptions = CONTENT_FORMATS.map(
    (f) => `<option value="${f}">${CONTENT_FORMAT_LABELS[f]}</option>`
  ).join("");
  const hookOptions = CASE_HOOK_TYPES.map((h) => `<option value="${h}">${h}</option>`).join("");
  return `${socialHead(
    "灵感收藏",
    "收藏社媒上的优质帖子、视频及竞品内容，按平台、行业和内容形式分类整理，方便随时查找和参考。",
    `<button class="btn btn-primary" type="button" id="s-case-add">＋ 收藏内容</button>`
  )}
<div class="s-seg s-case-scope" role="tablist" id="s-case-scope">
  <button type="button" class="is-active" data-scope="mine">我的收藏</button>
  <button type="button" data-scope="shared">共享案例库</button>
</div>
<div class="s-toolbar s-toolbar-case">
  <label class="s-search"><input type="search" id="s-case-search" placeholder="搜索标题、备注或标签" autocomplete="off"></label>
  <select id="s-case-platform" aria-label="按平台筛选"><option value="">全部平台</option>${platformOptions}</select>
  <select id="s-case-industry" aria-label="按行业筛选"><option value="">全部行业</option>${BRAND_INDUSTRIES.map((name) => `<option value="${name}">${name}</option>`).join("")}</select>
  <select id="s-case-format" aria-label="按内容形式筛选"><option value="">全部形式</option>${formatOptions}</select>
  <select id="s-case-hook" aria-label="按 Hook 类型筛选"><option value="">全部 Hook</option>${hookOptions}</select>
  <span class="s-toolbar-count" id="s-case-count"></span>
</div>
<div class="s-case-grid" id="s-case-list">
  <div class="s-skeleton">加载中…</div>
</div>
<div class="s-empty" id="s-case-empty" hidden>
  <b id="s-case-empty-title">还没有收藏内容</b>
  <p id="s-case-empty-text">在 Instagram、TikTok 或 Facebook 看到好的帖子或视频，复制链接收藏到这里。</p>
  <button class="btn btn-primary" type="button" data-case-add>收藏第一个内容</button>
</div>
<div class="s-pager" id="s-case-pager"></div>

<dialog class="s-dialog s-dialog-wide" id="s-case-dialog">
  <form class="s-dialog-form" id="s-case-form" novalidate>
    <header class="s-dialog-head">
      <div>
        <h2 id="s-case-dialog-title">收藏内容</h2>
        <p>粘贴链接即可，保存时会尝试读取页面标题、摘要和封面；读取失败也能手动补充。</p>
      </div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>
      <div class="s-field-grid">
        <label class="s-field s-span-2"><span>内容链接 *</span><input name="source_url" placeholder="https://www.instagram.com/p/…" autocomplete="off"></label>
        <label class="s-field"><span>所属品牌</span><select name="brand_id"></select></label>
        <label class="s-field"><span>平台</span><select name="platform"><option value="">自动识别</option>${platformOptions}</select></label>
        <label class="s-field s-span-2"><span>标题</span><input name="title" maxlength="300" placeholder="留空会自动读取页面标题"></label>
        <label class="s-field s-span-2"><span>摘要 / 备注内容</span><textarea name="summary" rows="3" maxlength="1200" placeholder="这条内容为什么值得参考？"></textarea></label>
        <label class="s-field"><span>行业</span><select name="industry"><option value="">选择行业</option>${industryOptionsHtml("")}</select></label>
        <label class="s-field"><span>内容形式</span><select name="content_format"><option value="">未指定</option>${formatOptions}</select></label>
        <label class="s-field"><span>Hook 类型</span><select name="hook">${hookOptions}</select></label>
        <label class="s-field"><span>标签（逗号分隔）</span><input name="hashtags" maxlength="300" placeholder="耳环, 夏季上新, 开箱"></label>
        <label class="s-field s-span-2"><span>封面图链接（可选）</span><input name="cover_image" maxlength="500" placeholder="https://…（留空自动读取）"></label>
        <label class="s-field s-span-2"><span>个人备注</span><input name="note" maxlength="1000" placeholder="例如：钩子很抓人，可以借鉴开场"></label>
      </div>
    </div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost s-danger" type="button" data-delete hidden>删除</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>保存</button>
    </footer>
  </form>
</dialog>

<dialog class="s-dialog s-dialog-wide" id="s-case-detail-dialog">
  <div class="s-dialog-form">
    <header class="s-dialog-head">
      <div><h2 id="s-case-detail-title">案例详情</h2><p id="s-case-detail-sub"></p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll" id="s-case-detail-body"></div>
    <footer class="s-dialog-foot">
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>关闭</button>
      <button class="btn btn-ghost" type="button" data-detail-edit>编辑</button>
      <a class="btn btn-primary" id="s-case-detail-link" href="#" target="_blank" rel="noopener">打开原链接</a>
    </footer>
  </div>
</dialog>`;
}

function scheduleBody() {
  const platformOptions = SOCIAL_PLATFORMS.map(
    (p) => `<option value="${p}">${PLATFORM_LABELS[p]}</option>`
  ).join("");
  const categoryOptions = CONTENT_CATEGORIES.map(
    (c) => `<option value="${c}">${CONTENT_CATEGORY_LABELS[c]}</option>`
  ).join("");
  const formatOptions = CONTENT_FORMATS.map(
    (f) => `<option value="${f}">${CONTENT_FORMAT_LABELS[f]}</option>`
  ).join("");
  // 目标市场城市下拉：按北美/欧洲分组
  const marketOptions = TZ.MARKET_GROUPS.map((g) =>
    `<optgroup label="${g.region}">` +
    g.cities.map((c) => `<option value="${c.key}">${c.country} · ${c.name}</option>`).join("") +
    "</optgroup>"
  ).join("");
  const tzPreview = '<div class="s-tz-preview s-span-2" data-tz-preview hidden></div>';
  return `${socialHead(
    "内容排期",
    "按周或按月规划内容发布计划，统一管理不同平台的发布时间与内容状态，支持拖拽调整排期。",
    `<button class="btn btn-primary" type="button" id="s-plan-new">＋ 新建发布计划</button>`
  )}
<div class="s-seg s-schedule-views" role="tablist" id="s-schedule-views">
  <button type="button" class="is-active" data-view="week">周历</button>
  <button type="button" data-view="month">月历</button>
  <button type="button" data-view="published">发布记录</button>
  <button type="button" data-view="stash">待制作</button>
</div>

<section id="s-schedule-stash">
  <div class="s-toolbar">
    <label class="s-search"><input type="search" id="s-schedule-search" placeholder="搜索文案标题或正文" autocomplete="off"></label>
    <select id="s-schedule-platform" aria-label="按平台筛选"><option value="">全部平台</option>${platformOptions}</select>
    <select id="s-schedule-category" aria-label="按内容分类筛选"><option value="">全部分类</option>${categoryOptions}</select>
    <select id="s-schedule-format" aria-label="按制作形式筛选"><option value="">全部形式</option>${formatOptions}</select>
    <span class="s-toolbar-count" id="s-schedule-stash-count"></span>
  </div>
  <div class="s-stash-layout">
    <div class="s-stash-list" id="s-stash-list"></div>
    <aside class="s-stash-tip">
      <b>待制作说明</b>
      <p>这里显示还没有排期的内容。把卡片拖到周历或月历的日期上，或点击“安排日期”手动选择日期。</p>
      <p>已发布和计划中的排期都算有效排期；取消或删除最后一个排期后，内容会回到待制作。</p>
    </aside>
  </div>
  <div class="s-empty" id="s-stash-empty" hidden>
    <b>待制作是空的</b>
    <p>所有内容都已经安排了排期。需要新内容时，用右上角「新建发布计划」直接安排一条。</p>
    <button class="btn btn-primary" type="button" data-new-plan>新建发布计划</button>
  </div>
  <div class="s-pager" id="s-stash-pager"></div>
</section>

<section id="s-schedule-published" hidden>
  <div class="s-toolbar">
    <label class="s-search"><input type="search" id="s-pub-search" placeholder="搜索标题或发布链接" autocomplete="off"></label>
    <select id="s-pub-platform" aria-label="按平台筛选"><option value="">全部平台</option>${platformOptions}</select>
    <select id="s-pub-month" aria-label="按月份筛选"><option value="">全部月份</option></select>
    <span class="s-toolbar-count" id="s-pub-count"></span>
  </div>
  <div class="s-pub-list" id="s-pub-list"><div class="s-skeleton">加载中…</div></div>
  <div class="s-empty" id="s-pub-empty" hidden>
    <b>还没有发布记录</b>
    <p>在周历或月历中把排期标记为已发布后，这里会按发布时间汇总，方便回看发布节奏和已发布内容。</p>
    <button class="btn btn-primary" type="button" data-new-plan>新建发布计划</button>
  </div>
  <div class="s-pager" id="s-pub-pager"></div>
</section>

<section id="s-schedule-calendar" hidden>
  <div class="s-cal-toolbar">
    <button class="btn btn-ghost btn-sm" type="button" id="s-cal-prev">上一周</button>
    <button class="btn btn-ghost btn-sm" type="button" id="s-cal-today">返回本周</button>
    <button class="btn btn-ghost btn-sm" type="button" id="s-cal-next">下一周</button>
    <b id="s-cal-label"></b>
    <span class="s-panel-note">卡片大时间为北京时间，小字为目标市场当地时间</span>
    <span class="s-cal-summary" id="s-cal-summary"></span>
  </div>
  <div class="s-cal-legend">
    <span><i class="s-dot planned"></i>待发布</span>
    <span><i class="s-dot published"></i>已发布</span>
    <span><i class="s-dot canceled"></i>已取消</span>
    <span class="s-cal-legend-sep"></span>
    <span><i class="s-dot is-ig"></i>Instagram</span>
    <span><i class="s-dot is-fb"></i>Facebook</span>
    <span><i class="s-dot is-tt"></i>TikTok</span>
    <span><i class="s-dot is-yt"></i>YouTube</span>
    <span><i class="s-dot is-pin"></i>Pinterest</span>
    <span><i class="s-dot is-x"></i>X / Twitter</span>
    <span><i class="s-dot is-th"></i>Threads</span>
    <span><i class="s-dot is-rd"></i>Reddit</span>
  </div>
  <div class="s-cal-scroll">
    <div class="s-week" id="s-week-view"></div>
    <div class="s-month" id="s-month-view" hidden></div>
  </div>
</section>

<dialog class="s-dialog" id="s-schedule-confirm-dialog">
  <form class="s-dialog-form" id="s-schedule-confirm-form" novalidate>
    <header class="s-dialog-head">
      <div><h2 id="s-schedule-confirm-title">安排发布日期</h2><p>确认后才会保存排期。</p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>
      <div class="s-field-grid">
        <label class="s-field"><span>目标市场 *</span><select name="market_city">${marketOptions}</select></label>
        <label class="s-field"><span>目标市场日期 *</span><input type="date" name="scheduled_date" required></label>
        <label class="s-field"><span>目标市场时间</span><input type="time" name="scheduled_time"></label>
        ${tzPreview}
        <label class="s-field s-span-2"><span>排期备注</span><input name="note" maxlength="1000" placeholder="例如：配合新品上新，上午发布"></label>
      </div>
      <p class="s-hint" id="s-schedule-confirm-hint"></p>
    </div>
    <footer class="s-dialog-foot">
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>确认排期</button>
    </footer>
  </form>
</dialog>

<dialog class="s-dialog s-dialog-wide" id="s-schedule-detail-dialog">
  <form class="s-dialog-form" id="s-schedule-detail-form" novalidate>
    <header class="s-dialog-head">
      <div><h2>排期详情</h2><p id="s-schedule-detail-sub"></p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>
      <section class="s-form-section">
        <h3>关联文案</h3>
        <div class="s-schedule-post" id="s-schedule-post"></div>
      </section>
      <section class="s-form-section">
        <h3>排期信息</h3>
        <div class="s-field-grid">
          <label class="s-field"><span>目标市场 *</span><select name="market_city">${marketOptions}</select></label>
          <label class="s-field"><span>目标市场日期 *</span><input type="date" name="scheduled_date" required></label>
          <label class="s-field"><span>目标市场时间</span><input type="time" name="scheduled_time"></label>
          ${tzPreview}
          <label class="s-field s-span-2"><span>排期备注</span><input name="note" maxlength="1000"></label>
        </div>
      </section>
      <section class="s-form-section" id="s-schedule-publish-section" hidden>
        <h3>发布记录</h3>
        <div class="s-field-grid">
          <label class="s-field"><span>实际发布时间</span><input type="datetime-local" name="published_at"></label>
          <label class="s-field"><span>发布链接</span><input name="published_url" maxlength="500" placeholder="https://..."></label>
          <label class="s-field s-span-2"><span>发布备注</span><input name="publish_note" maxlength="1000"></label>
        </div>
        <p class="s-stats-head">效果记录（发布后补录，用于复盘）</p>
        <div class="s-stats-grid">
          <label class="s-field"><span>播放量</span><input type="number" name="views" min="0" step="1" inputmode="numeric" placeholder="0"></label>
          <label class="s-field"><span>点赞数</span><input type="number" name="likes" min="0" step="1" inputmode="numeric" placeholder="0"></label>
          <label class="s-field"><span>评论数</span><input type="number" name="comments" min="0" step="1" inputmode="numeric" placeholder="0"></label>
          <label class="s-field"><span>分享数</span><input type="number" name="shares" min="0" step="1" inputmode="numeric" placeholder="0"></label>
          <label class="s-field"><span>收藏数</span><input type="number" name="saves" min="0" step="1" inputmode="numeric" placeholder="0"></label>
          <label class="s-field"><span>涨粉数</span><input type="number" name="new_followers" min="0" step="1" inputmode="numeric" placeholder="0"></label>
        </div>
        <div class="s-perf-row">
          <span class="s-perf-label">表现标签</span>
          <div class="s-perf-group" id="s-perf-group">
            <label class="s-perf"><input type="radio" name="performance" value="hit"><span>爆款</span></label>
            <label class="s-perf"><input type="radio" name="performance" value="potential"><span>潜力</span></label>
            <label class="s-perf"><input type="radio" name="performance" value="normal"><span>正常</span></label>
            <label class="s-perf"><input type="radio" name="performance" value="low"><span>低效</span></label>
            <label class="s-perf"><input type="radio" name="performance" value="abnormal"><span>异常</span></label>
          </div>
        </div>
        <p class="s-hint">发布记录只用于登记，系统不会自动发布到 Instagram / Facebook / TikTok。</p>
      </section>
      <p class="s-hint" id="s-schedule-detail-hint"></p>
    </div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost s-danger" type="button" data-delete>删除排期</button>
      <button class="btn btn-ghost" type="button" data-cancel-schedule>取消排期</button>
      <button class="btn btn-ghost" type="button" data-publish>标记已发布</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>关闭</button>
      <button class="btn btn-primary" type="submit" data-save>保存修改</button>
    </footer>
  </form>
</dialog>

<dialog class="s-dialog" id="s-stash-view-dialog">
  <form class="s-dialog-form" id="s-stash-view-form" novalidate>
    <header class="s-dialog-head">
      <div><h2 id="s-stash-view-title">编辑文案</h2><p id="s-stash-view-sub"></p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>
      <div class="s-field-grid">
        <label class="s-field"><span>发布平台 *</span><select name="platform" required>${platformOptions}</select></label>
        <label class="s-field"><span>内容分类</span><select name="content_category"><option value="">未选分类</option>${categoryOptions}</select></label>
        <label class="s-field"><span>制作形式</span><select name="content_format"><option value="">未指定</option>${formatOptions}</select></label>
        <label class="s-field s-span-2"><span>内容标题 *</span><input name="title" maxlength="120" required placeholder="例如：夏日新品耳环上新预告"></label>
        <label class="s-field s-span-2"><span>中文标题</span><input name="title_zh" maxlength="120" placeholder="英文标题的中文翻译（选填）"></label>
        <label class="s-field s-span-2"><span>正文</span><textarea name="caption" rows="4" maxlength="2000" placeholder="写下这条内容的正文或要点"></textarea></label>
        <label class="s-field s-span-2"><span>中文正文</span><textarea name="caption_zh" rows="3" maxlength="2000" placeholder="英文正文的中文翻译（选填）"></textarea></label>
        <label class="s-field"><span>目标市场</span><select name="market_city">${marketOptions}</select></label>
        <label class="s-field"><span>目标市场日期</span><input type="date" name="scheduled_date"></label>
        <label class="s-field"><span>目标市场时间</span><input type="time" name="scheduled_time"></label>
        ${tzPreview}
        <label class="s-field s-span-2"><span>备注</span><input name="note" maxlength="1000" placeholder="例如：配合新品上新"></label>
      </div>
      <p class="s-hint">填写发布日期后会直接进入排期日历；留空则继续留在待制作。保存后已排期的记录也会显示最新文案。</p>
    </div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost s-danger" type="button" data-delete-stash>删除内容</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>保存修改</button>
    </footer>
  </form>
</dialog>

<dialog class="s-dialog" id="s-day-dialog">
  <div class="s-dialog-form">
    <header class="s-dialog-head">
      <div><h2 id="s-day-title">当天排期</h2><p>点击排期查看详情。</p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll"><div class="s-day-list" id="s-day-list"></div></div>
    <footer class="s-dialog-foot">
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>关闭</button>
    </footer>
  </div>
</dialog>

<dialog class="s-dialog" id="s-plan-dialog">
  <form class="s-dialog-form" id="s-plan-form" novalidate>
    <header class="s-dialog-head">
      <div><h2>新建发布计划</h2><p>填写内容并选择日期，保存后会出现在排期日历中。</p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>
      <div class="s-field-grid">
        <label class="s-field"><span>发布平台 *</span><select name="platform" required>${platformOptions}</select></label>
        <label class="s-field"><span>内容分类</span><select name="content_category" data-category-select>${categoryOptionsHtml("")}</select></label>
        <label class="s-field" data-category-custom hidden><span>自定义分类</span><input name="content_category_custom" maxlength="40" placeholder="输入自定义分类名称"></label>
        <label class="s-field"><span>制作形式</span><select name="content_format"><option value="">未指定</option>${formatOptions}</select></label>
        <label class="s-field s-span-2"><span>内容标题 *</span><input name="title" maxlength="120" placeholder="例如：夏日新品耳环上新预告"></label>
        <label class="s-field s-span-2"><span>中文标题</span><input name="title_zh" maxlength="120" placeholder="英文标题的中文翻译（选填）"></label>
        <label class="s-field s-span-2"><span>内容正文（可选）</span><textarea name="caption" rows="4" maxlength="2000" placeholder="可以先记下内容要点，发布前再补充文案"></textarea></label>
        <label class="s-field s-span-2"><span>中文正文</span><textarea name="caption_zh" rows="3" maxlength="2000" placeholder="英文正文的中文翻译（选填）"></textarea></label>
        <label class="s-field"><span>目标市场 *</span><select name="market_city">${marketOptions}</select></label>
        <label class="s-field"><span>目标市场日期 *</span><input type="date" name="scheduled_date" required></label>
        <label class="s-field"><span>目标市场时间</span><input type="time" name="scheduled_time"></label>
        ${tzPreview}
        <label class="s-field s-span-2"><span>备注</span><input name="note" maxlength="1000" placeholder="例如：配合新品上新"></label>
      </div>
      <p class="s-hint">保存后可在日历中拖拽调整日期，点击卡片可查看详情或标记已发布。</p>
    </div>
    <footer class="s-dialog-foot">
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>保存发布计划</button>
    </footer>
  </form>
</dialog>`;
}

function trendsBody() {
  const platformOptions = TREND_PLATFORMS.map(
    (p) => `<option value="${p}">${TREND_PLATFORM_LABELS[p]}</option>`
  ).join("");
  const formatOptions = CONTENT_FORMATS.map(
    (f) => `<option value="${f}">${CONTENT_FORMAT_LABELS[f]}</option>`
  ).join("");
  const freshnessOptions = Object.entries(FRESHNESS_LABELS)
    .map(([key, label]) => `<option value="${key}">${label}</option>`)
    .join("");
  const platformChecks = TREND_PLATFORMS.filter((p) => p !== "other")
    .map(
      (p) =>
        `<label class="s-check"><input type="checkbox" name="platforms" value="${p}"><span>${TREND_PLATFORM_LABELS[p]}</span></label>`
    )
    .join("");

  const sharedToolbar = (prefix) => `<div class="s-toolbar">
    <label class="s-search"><input type="search" id="${prefix}-q" placeholder="搜索标题、摘要、标签" autocomplete="off"></label>
    <select id="${prefix}-platform" aria-label="按平台筛选"><option value="">全部平台</option>${platformOptions}</select>
    <input type="search" id="${prefix}-industry" placeholder="行业 / 话题" aria-label="按行业或话题筛选">
    <select id="${prefix}-format" aria-label="按内容形式筛选"><option value="">全部形式</option>${formatOptions}</select>
    <select id="${prefix}-freshness" aria-label="按时效筛选"><option value="">全部时效</option>${freshnessOptions}</select>
    <input type="date" id="${prefix}-from" aria-label="开始日期">
    <input type="date" id="${prefix}-to" aria-label="结束日期">
    <span class="s-toolbar-count" id="${prefix}-count"></span>
  </div>`;

  return `${socialHead(
    "市场趋势情报",
    "按品牌沉淀趋势线索与优秀社媒案例。自动采集只保留真实获取到的字段，不虚构互动数据。",
    `<button class="btn btn-primary" type="button" id="s-trend-add">添加案例</button>`
  )}
<div class="s-trend-brandbar">
  <label class="s-field s-trend-brand-field"><span>当前品牌</span>
    <select id="s-trend-brand"><option value="">读取品牌中…</option></select>
  </label>
  <div class="s-trend-brand-actions">
    <button class="btn btn-ghost btn-sm" type="button" id="s-trend-regenerate">按品牌档案生成条件</button>
    <button class="btn btn-ghost btn-sm" type="button" id="s-trend-conditions-edit">调整采集条件</button>
    <button class="btn btn-primary btn-sm" type="button" id="s-trend-collect">运行采集</button>
  </div>
</div>
<div class="s-form-alert" data-alert hidden id="s-trend-alert"></div>
<div class="s-trend-conditions" id="s-trend-conditions">
  <div class="s-skeleton">选择品牌后读取采集条件…</div>
</div>
<div class="s-trend-run" id="s-trend-run" hidden></div>

<div class="s-seg s-trend-tabs" role="tablist" id="s-trend-tabs">
  <button type="button" class="is-active" data-tab="brand">品牌趋势</button>
  <button type="button" data-tab="shared">共享案例</button>
  <button type="button" data-tab="mine">我的案例</button>
</div>

<div class="s-trend-ai-bar" id="s-trend-ai-bar">
  <div class="s-trend-ai-bar-main">
    <b>AI 趋势分析</b>
    <span class="s-hint">勾选 1-8 条趋势或案例，按需调用 Workers AI；页面打开时不会自动调用。</span>
    <span class="s-chip" id="s-trend-ai-count">已选 0 条</span>
  </div>
  <div class="s-trend-ai-bar-actions">
    <select id="s-trend-ai-mode" aria-label="选择分析模型">
      <option value="standard">标准分析（Granite）</option>
      <option value="deep">深度分析（Mistral，消耗更高）</option>
    </select>
    <button class="btn btn-primary btn-sm" type="button" id="s-trend-ai-run">AI 分析所选</button>
    <span class="s-hint" id="s-trend-ai-quota"></span>
  </div>
</div>

<section class="s-trend-panel" data-panel="brand">
  <div class="s-toolbar">
    <label class="s-search"><input type="search" id="s-trend-q" placeholder="搜索标题、摘要、标签" autocomplete="off"></label>
    <select id="s-trend-platform" aria-label="按平台筛选"><option value="">全部平台</option>${platformOptions}</select>
    <input type="search" id="s-trend-country" placeholder="地区" aria-label="按地区筛选">
    <input type="search" id="s-trend-industry" placeholder="行业 / 话题" aria-label="按行业筛选">
    <select id="s-trend-format" aria-label="按内容形式筛选"><option value="">全部形式</option>${formatOptions}</select>
    <select id="s-trend-freshness" aria-label="按时效筛选"><option value="">全部时效</option>${freshnessOptions}</select>
    <input type="date" id="s-trend-from" aria-label="开始日期">
    <input type="date" id="s-trend-to" aria-label="结束日期">
    <span class="s-toolbar-count" id="s-trend-count"></span>
  </div>
  <div class="s-card-grid s-trend-grid" id="s-trend-list"></div>
  <div class="s-empty" id="s-trend-empty" hidden>
    <b>还没有品牌趋势数据</b>
    <p>自动采集数据源需要授权或配置。你可以先运行采集查看数据源状态，或通过“添加案例”沉淀优秀案例。</p>
    <button class="btn btn-primary" type="button" data-trend-add>添加案例</button>
  </div>
  <div class="s-pager" id="s-trend-pager"></div>
  <details class="s-trend-sources" id="s-trend-sources-wrap">
    <summary>数据源验证结果与官方趋势入口</summary>
    <div class="s-trend-source-list" id="s-trend-sources"><div class="s-skeleton">加载中…</div></div>
  </details>
</section>

<section class="s-trend-panel" data-panel="shared" hidden>
  ${sharedToolbar("s-shared")}
  <div class="s-card-grid s-trend-grid" id="s-shared-list"></div>
  <div class="s-empty" id="s-shared-empty" hidden>
    <b>还没有共享案例</b>
    <p>学员提交案例时默认共享，共享后所有学员都可以查看和参考。</p>
  </div>
  <div class="s-pager" id="s-shared-pager"></div>
</section>

<section class="s-trend-panel" data-panel="mine" hidden>
  <div class="s-toolbar">
    <label class="s-search"><input type="search" id="s-mine-q" placeholder="搜索标题、摘要、标签" autocomplete="off"></label>
    <select id="s-mine-platform" aria-label="按平台筛选"><option value="">全部平台</option>${platformOptions}</select>
    <select id="s-mine-visibility" aria-label="按共享状态筛选">
      <option value="">全部状态</option>
      <option value="shared">已共享</option>
      <option value="private">私有</option>
    </select>
    <span class="s-toolbar-count" id="s-mine-count"></span>
  </div>
  <div class="s-card-grid s-trend-grid" id="s-mine-list"></div>
  <div class="s-empty" id="s-mine-empty" hidden>
    <b>你还没有提交案例</b>
    <p>粘贴 Instagram、TikTok、Facebook 或其他公开内容链接，即可沉淀为个人或共享案例。</p>
    <button class="btn btn-primary" type="button" data-trend-add>添加第一个案例</button>
  </div>
  <div class="s-pager" id="s-mine-pager"></div>
</section>

<dialog class="s-dialog s-dialog-wide" id="s-trend-dialog">
  <form class="s-dialog-form" id="s-trend-form" novalidate>
    <header class="s-dialog-head">
      <div><h2 id="s-trend-dialog-title">添加案例</h2><p>提交后默认进入共享案例库，可随时改为私有。</p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>
      <section class="s-form-section">
        <h3>案例链接</h3>
        <div class="s-field-grid">
          <label class="s-field s-span-2"><span>内容链接 *</span><input name="source_url" maxlength="1000" placeholder="https://www.instagram.com/p/..." required></label>
          <label class="s-field"><span>平台</span><select name="platform"><option value="">自动识别</option>${platformOptions}</select></label>
          <label class="s-field"><span>所属品牌 *</span><select name="brand_id" id="s-trend-form-brand" required></select></label>
          <label class="s-field"><span>内容形式</span><select name="content_format"><option value="">未填写</option>${formatOptions}</select></label>
          <label class="s-field"><span>发布时间</span><input type="date" name="published_at"></label>
          <label class="s-field s-span-2"><span>标题</span><input name="title" maxlength="300" placeholder="留空时尝试从公开页面自动读取"></label>
          <label class="s-field s-span-2"><span>摘要</span><textarea name="summary" rows="3" maxlength="1200" placeholder="留空时尝试从公开页面自动读取"></textarea></label>
          <label class="s-field"><span>行业或话题</span><input name="industry" maxlength="100" placeholder="例如：珠宝首饰 / 春日穿搭"></label>
          <label class="s-field"><span>共享状态</span><select name="visibility"><option value="shared">共享（默认）</option><option value="private">仅自己可见</option></select></label>
          <label class="s-field s-span-2"><span>参考备注</span><textarea name="note" rows="2" maxlength="1000" placeholder="为什么值得参考，例如：开头 3 秒钩子很好"></textarea></label>
        </div>
        <p class="s-hint" id="s-trend-form-hint">保存时会尝试读取公开页面标题和摘要；读取失败不影响保存，可手动补充。</p>
      </section>
    </div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost s-danger" type="button" data-delete hidden>删除案例</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>保存案例</button>
    </footer>
  </form>
</dialog>

<dialog class="s-dialog s-dialog-wide" id="s-trend-conditions-dialog">
  <form class="s-dialog-form" id="s-trend-conditions-form" novalidate>
    <header class="s-dialog-head">
      <div><h2>调整趋势采集条件</h2><p>采集条件按品牌独立保存；保存后只影响当前品牌。</p></div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll">
      <div class="s-form-alert" data-alert hidden></div>
      <div class="s-field-grid">
        <label class="s-field"><span>品牌行业</span><input name="industry" maxlength="100" placeholder="例如：珠宝首饰"></label>
        <label class="s-field"><span>细分领域</span><input name="niche" maxlength="200" placeholder="例如：植物艺术珠宝"></label>
        <label class="s-field s-span-2"><span>关注关键词（每行一个）</span><textarea name="keywords" rows="3" maxlength="3000"></textarea></label>
        <label class="s-field s-span-2"><span>关注地区（每行一个）</span><textarea name="countries" rows="2" maxlength="2000"></textarea></label>
        <label class="s-field s-span-2"><span>关注话题 / 选题方向（每行一个）</span><textarea name="topics" rows="2" maxlength="3000"></textarea></label>
        <div class="s-field s-span-2"><span>关注平台</span><div class="s-check-row" id="s-trend-condition-platforms">${platformChecks}</div></div>
        <label class="s-field s-span-2"><span>产品类型 / 系列（每行一个）</span><textarea name="product_types" rows="2" maxlength="2000"></textarea></label>
        <label class="s-field s-span-2"><span>产品关键词（每行一个）</span><textarea name="product_keywords" rows="2" maxlength="2000"></textarea></label>
      </div>
      <p class="s-hint">“按品牌档案生成条件”会读取当前品牌 V2 与产品资料，覆盖已保存的条件。</p>
    </div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost" type="button" id="s-trend-conditions-regenerate">按品牌档案重生成</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>取消</button>
      <button class="btn btn-primary" type="submit" data-save>保存条件</button>
    </footer>
  </form>
</dialog>

<dialog class="s-dialog s-dialog-wide" id="s-trend-ai-dialog">
  <div class="s-dialog-form">
    <header class="s-dialog-head">
      <div>
        <h2>AI 趋势分析</h2>
        <p>分析结果包含 AI 判断，不代表已验证的市场事实；无真实互动数据时显示「暂无数据」。</p>
      </div>
      <button class="s-close" type="button" data-close aria-label="关闭">×</button>
    </header>
    <div class="s-dialog-scroll" id="s-trend-ai-result"></div>
    <footer class="s-dialog-foot">
      <button class="btn btn-ghost" type="button" id="s-trend-ai-refresh">重新分析</button>
      <span class="s-foot-spacer"></span>
      <button class="btn btn-ghost" type="button" data-close>关闭</button>
      <button class="btn btn-primary" type="button" id="s-trend-ai-to-topic">转化为选题</button>
    </footer>
  </div>
</dialog>`;
}

/* ------------------------------------------------------------------ */
/* API · AI 额度预留（模块级，便于单独测试）                            */
/* ------------------------------------------------------------------ */

// 排队预留 180 秒；进入 running 后改为租约（心跳续租），不再有固定执行上限
export const AI_RESERVATION_TTL_SECONDS = 180;
export const AI_RUNNING_LEASE_SECONDS = 300;
export const AI_HEARTBEAT_INTERVAL_MS = 30000;
const ACTIVE_RESERVATION_STATUSES = "('reserved','running','suspected_stale')";

/**
 * 清理预留：
 *   - reserved：超过 180 秒未开始执行，标记 expired；
 *   - running：超过租约未续租，标记 suspected_stale（疑似失联），但继续占用额度；
 *   - suspected_stale 只能由原请求恢复（心跳/结算/失败释放）或管理员确认终止后释放。
 */
export async function reapStaleAiReservations({ env, now = nowIso() }) {
  const staleBefore = new Date(
    new Date(now).getTime() - AI_RUNNING_LEASE_SECONDS * 1000
  ).toISOString();
  const expired = await env.DB.prepare(
    "UPDATE social_ai_reservations SET status = 'expired', updated_at = ? WHERE status = 'reserved' AND expires_at <= ?"
  )
    .bind(now, now)
    .run();
  const suspected = await env.DB.prepare(
    "UPDATE social_ai_reservations SET status = 'suspected_stale', updated_at = ? WHERE status = 'running' AND updated_at <= ?"
  )
    .bind(now, staleBefore)
    .run();
  return {
    expired: Number(expired && expired.meta ? expired.meta.changes : 0),
    suspected: Number(suspected && suspected.meta ? suspected.meta.changes : 0),
  };
}

export async function getAiUsageSummary({ env, memberId, now = nowIso() }) {
  const dayStart = utcDayStart(new Date(now));
  const limits = aiLimits(env);
  const [memberRow, siteRow, memberReservedRow, siteReservedRow, memberSuspected, siteSuspected] =
    await Promise.all([
      env.DB.prepare(
        `SELECT COALESCE(SUM(neurons), 0) AS n,
                COALESCE(SUM(CASE WHEN neuron_source = 'estimated' THEN neurons ELSE 0 END), 0) AS estimated
           FROM social_ai_usage WHERE member_id = ? AND created_at >= ?`
      ).bind(memberId, dayStart).first(),
      env.DB.prepare(
        `SELECT COALESCE(SUM(neurons), 0) AS n,
                COALESCE(SUM(CASE WHEN neuron_source = 'estimated' THEN neurons ELSE 0 END), 0) AS estimated
           FROM social_ai_usage WHERE created_at >= ?`
      ).bind(dayStart).first(),
      env.DB.prepare(
        `SELECT COALESCE(SUM(reserved_neurons), 0) AS n FROM social_ai_reservations
          WHERE member_id = ? AND status IN ${ACTIVE_RESERVATION_STATUSES}
            AND (status = 'suspected_stale' OR expires_at > ?)`
      ).bind(memberId, now).first(),
      env.DB.prepare(
        `SELECT COALESCE(SUM(reserved_neurons), 0) AS n FROM social_ai_reservations
          WHERE status IN ${ACTIVE_RESERVATION_STATUSES}
            AND (status = 'suspected_stale' OR expires_at > ?)`
      ).bind(now).first(),
      env.DB.prepare(
        "SELECT COUNT(*) AS c, COALESCE(SUM(reserved_neurons), 0) AS n FROM social_ai_reservations WHERE member_id = ? AND status = 'suspected_stale'"
      ).bind(memberId).first(),
      env.DB.prepare(
        "SELECT COUNT(*) AS c, COALESCE(SUM(reserved_neurons), 0) AS n FROM social_ai_reservations WHERE status = 'suspected_stale'"
      ).first(),
    ]);
  const round = (value) => Math.round(Number(value || 0) * 1000) / 1000;
  const memberUsed = round(memberRow && memberRow.n);
  const memberEstimated = round(memberRow && memberRow.estimated);
  const siteUsed = round(siteRow && siteRow.n);
  const siteEstimated = round(siteRow && siteRow.estimated);
  return {
    day_start: dayStart,
    member_used: memberUsed,
    member_real_neurons: round(Math.max(0, memberUsed - memberEstimated)),
    member_estimated_neurons: memberEstimated,
    member_reserved_neurons: round(memberReservedRow && memberReservedRow.n),
    member_suspected_count: Number(memberSuspected && memberSuspected.c ? memberSuspected.c : 0),
    member_suspected_neurons: round(memberSuspected && memberSuspected.n),
    member_limit: limits.member_daily_neurons,
    site_used: siteUsed,
    site_real_neurons: round(Math.max(0, siteUsed - siteEstimated)),
    site_estimated_neurons: siteEstimated,
    site_reserved_neurons: round(siteReservedRow && siteReservedRow.n),
    site_suspected_count: Number(siteSuspected && siteSuspected.c ? siteSuspected.c : 0),
    site_suspected_neurons: round(siteSuspected && siteSuspected.n),
    site_limit: limits.site_daily_neurons,
  };
}

/**
 * 原子预留额度：单条 INSERT ... SELECT 同时校验会员与全站剩余额度。
 * 并发请求会在数据库中串行化，后到请求能看到先到请求的预留，避免同时读取同一剩余额度。
 */
export async function reserveAiQuota({
  env,
  memberId,
  brandId,
  feature,
  model,
  estimate,
  now = nowIso(),
}) {
  const current = new Date(now);
  const dayStart = utcDayStart(current);
  const expiresAt = new Date(current.getTime() + AI_RESERVATION_TTL_SECONDS * 1000).toISOString();
  const limits = aiLimits(env);
  // 清理排队超时与心跳失联的预留（running 不按固定总时长释放）
  await reapStaleAiReservations({ env, now });
  const inserted = await env.DB.prepare(
    `INSERT INTO social_ai_reservations
      (member_id, brand_id, feature, model, reserved_neurons, status, created_at, expires_at, updated_at)
     SELECT ?, ?, ?, ?, ?, 'reserved', ?, ?, ?
     WHERE (
       (SELECT COALESCE(SUM(neurons), 0) FROM social_ai_usage WHERE member_id = ? AND created_at >= ?)
       + (SELECT COALESCE(SUM(reserved_neurons), 0) FROM social_ai_reservations
            WHERE member_id = ? AND status IN ${ACTIVE_RESERVATION_STATUSES}
             AND (status = 'suspected_stale' OR expires_at > ?))
       + ? <= ?
     ) AND (
       (SELECT COALESCE(SUM(neurons), 0) FROM social_ai_usage WHERE created_at >= ?)
       + (SELECT COALESCE(SUM(reserved_neurons), 0) FROM social_ai_reservations
            WHERE status IN ${ACTIVE_RESERVATION_STATUSES}
             AND (status = 'suspected_stale' OR expires_at > ?))
       + ? <= ?
     )`
  )
    .bind(
      memberId,
      brandId || null,
      feature,
      model,
      estimate,
      now,
      expiresAt,
      now,
      memberId,
      dayStart,
      memberId,
      now,
      estimate,
      limits.member_daily_neurons,
      dayStart,
      now,
      estimate,
      limits.site_daily_neurons
    )
    .run();
  const changes = Number(inserted && inserted.meta ? inserted.meta.changes : 0);
  if (!changes) {
    const summary = await getAiUsageSummary({ env, memberId, now });
    if (summary.member_used + summary.member_reserved_neurons + estimate > summary.member_limit) {
      return {
        ok: false,
        error: "member_quota_exceeded",
        message: `今日 AI 用量已达会员上限（已用 ${summary.member_used} / ${summary.member_limit} Neurons，另有 ${summary.member_reserved_neurons} 预留中），请明天再试或使用提示词模式。`,
        summary,
      };
    }
    return {
      ok: false,
      error: "site_budget_exceeded",
      message: `今日全站 AI 预算已达保护上限（已用 ${summary.site_used} / ${summary.site_limit} Neurons，另有 ${summary.site_reserved_neurons} 预留中），请明天再试。`,
      summary,
    };
  }
  return {
    ok: true,
    id: Number(inserted.meta.last_row_id || 0),
    estimate,
    expires_at: expiresAt,
  };
}

/** 开始调用模型前把预留标记为 running，并建立可续租的执行租约 */
export async function markAiReservationRunning({ env, reservationId, now = nowIso() }) {
  const expiresAt = new Date(
    new Date(now).getTime() + AI_RUNNING_LEASE_SECONDS * 1000
  ).toISOString();
  const updated = await env.DB.prepare(
    "UPDATE social_ai_reservations SET status = 'running', expires_at = ?, updated_at = ? WHERE id = ? AND status = 'reserved'"
  ).bind(expiresAt, now, reservationId).run();
  return { ok: Number(updated && updated.meta ? updated.meta.changes : 0) > 0, expires_at: expiresAt };
}

/** 执行期心跳续租；疑似失联的请求可通过心跳恢复正常 running。返回 ok=false 表示已进入终态 */
export async function heartbeatAiReservation({ env, reservationId, now = nowIso() }) {
  const expiresAt = new Date(
    new Date(now).getTime() + AI_RUNNING_LEASE_SECONDS * 1000
  ).toISOString();
  const updated = await env.DB.prepare(
    "UPDATE social_ai_reservations SET status = 'running', expires_at = ?, updated_at = ? WHERE id = ? AND status IN ('running','suspected_stale')"
  ).bind(expiresAt, now, reservationId).run();
  return { ok: Number(updated && updated.meta ? updated.meta.changes : 0) > 0, expires_at: expiresAt };
}

/**
 * 启动执行期心跳定时器，返回 stop()。
 * 定时器不会阻塞进程退出（Node 下 unref）；预留进入终态后自动停止。
 */
export function startAiReservationHeartbeat({
  env,
  reservationId,
  intervalMs = AI_HEARTBEAT_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearIntervalFn(timer);
  };
  const timer = setIntervalFn(async () => {
    if (stopped) return;
    try {
      const result = await heartbeatAiReservation({ env, reservationId });
      if (!result.ok) stop();
    } catch {
      // 单次续租失败不终止请求；下一次心跳继续尝试
    }
  }, intervalMs);
  if (timer && typeof timer.unref === "function") timer.unref();
  return { stop };
}

function buildAiUsageStatement({ env, memberId, brandId, feature, result, status, errorMessage, meta, now }) {
  return env.DB.prepare(
    `INSERT INTO social_ai_usage
      (member_id, brand_id, feature, model, model_id, status, prompt_tokens, completion_tokens,
       neurons, neuron_source, error_message, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    memberId,
    brandId || null,
    feature,
    result.model || "granite",
    result.model_id || "",
    status,
    result.usage ? result.usage.prompt_tokens || 0 : 0,
    result.usage ? result.usage.completion_tokens || 0 : 0,
    Number(result.neurons) || 0,
    result.neuron_source || "none",
    errorMessage || "",
    JSON.stringify(meta || {}),
    now
  );
}

/**
 * 调用成功（含已产生真实消耗但输出异常）：结算预留并记录用量。
 * 只处理 reserved / running；已结算、已释放的重复调用直接返回 duplicate，不重复记账。
 * 若请求在 900 秒后才完成（已 expired），仍补记一次真实用量，保证统计不缺失。
 */
export async function settleAiReservation({
  env,
  memberId,
  reservationId,
  brandId,
  feature,
  result,
  status,
  errorMessage,
  meta,
  now = nowIso(),
}) {
  const updated = await env.DB.prepare(
    "UPDATE social_ai_reservations SET status = 'settled', settled_neurons = ?, updated_at = ? WHERE id = ? AND status IN ('reserved','running','suspected_stale')"
  )
    .bind(Number(result.neurons) || 0, now, reservationId)
    .run();
  let changes = Number(updated && updated.meta ? updated.meta.changes : 0);
  let late = false;
  if (!changes) {
    const row = await env.DB.prepare("SELECT status FROM social_ai_reservations WHERE id = ?")
      .bind(reservationId)
      .first();
    if (
      !row ||
      (row.status !== "expired" &&
        row.status !== "suspected_stale" &&
        row.status !== "released")
    ) {
      return { ok: false, duplicate: true, status: row ? row.status : "missing" };
    }
    // 人工确认终止后原请求仍迟到成功：补记一次真实用量并把预留收敛为 settled
    const lateUpdate = await env.DB.prepare(
      "UPDATE social_ai_reservations SET status = 'settled', settled_neurons = ?, updated_at = ? WHERE id = ? AND status IN ('expired','suspected_stale','released')"
    )
      .bind(Number(result.neurons) || 0, now, reservationId)
      .run();
    changes = Number(lateUpdate && lateUpdate.meta ? lateUpdate.meta.changes : 0);
    if (!changes) return { ok: false, duplicate: true, status: row.status };
    late = true;
  }
  await buildAiUsageStatement({
    env,
    memberId,
    brandId,
    feature,
    result,
    status,
    errorMessage,
    meta,
    now,
  }).run();
  return { ok: true, late };
}

/** 调用失败：释放预留并保留失败日志（Neurons 为 0，不重复计入预算） */
export async function releaseAiReservationForMember({
  env,
  memberId,
  reservationId,
  brandId,
  feature,
  result,
  status,
  errorMessage,
  meta,
  now = nowIso(),
}) {
  const updated = await env.DB.prepare(
    "UPDATE social_ai_reservations SET status = 'released', settled_neurons = 0, updated_at = ? WHERE id = ? AND status IN ('reserved','running','suspected_stale')"
  )
    .bind(now, reservationId)
    .run();
  let changes = Number(updated && updated.meta ? updated.meta.changes : 0);
  if (!changes) {
    const row = await env.DB.prepare("SELECT status FROM social_ai_reservations WHERE id = ?")
      .bind(reservationId)
      .first();
    if (!row || (row.status !== "expired" && row.status !== "suspected_stale")) {
      return { ok: false, duplicate: true, status: row ? row.status : "missing" };
    }
    const lateUpdate = await env.DB.prepare(
      "UPDATE social_ai_reservations SET status = 'released', settled_neurons = 0, updated_at = ? WHERE id = ? AND status IN ('expired','suspected_stale')"
    )
      .bind(now, reservationId)
      .run();
    changes = Number(lateUpdate && lateUpdate.meta ? lateUpdate.meta.changes : 0);
    if (!changes) return { ok: false, duplicate: true, status: row.status };
  }
  await buildAiUsageStatement({
    env,
    memberId,
    brandId,
    feature,
    result,
    status,
    errorMessage,
    meta,
    now,
  }).run();
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* 管理端 · 异常 AI 预留查看与安全释放                                  */
/* ------------------------------------------------------------------ */

/** 列出疑似失联预留（继续占用额度，等待原请求恢复或人工确认终止） */
export async function listSuspectedStaleReservations({ env, limit = 50 }) {
  const rows = await env.DB.prepare(
    `SELECT r.id, r.member_id, r.brand_id, r.feature, r.model, r.reserved_neurons,
            r.status, r.created_at, r.updated_at, m.member_code, m.name AS member_name
       FROM social_ai_reservations r
       LEFT JOIN members m ON m.id = r.member_id
      WHERE r.status = 'suspected_stale'
      ORDER BY r.updated_at ASC
      LIMIT ?`
  )
    .bind(Math.max(1, Math.min(200, Number(limit) || 50)))
    .all();
  const list = Array.isArray(rows && rows.results) ? rows.results : [];
  const total = list.reduce((sum, row) => sum + Number(row.reserved_neurons || 0), 0);
  return {
    count: list.length,
    total_neurons: Math.round(total * 1000) / 1000,
    rows: list,
  };
}

/**
 * 人工确认请求已终止后释放疑似失联预留。
 * 必须显式传入 confirmTerminated=true；仅允许 suspected_stale 状态，running 不会被误释放。
 */
export async function releaseSuspectedStaleReservation({
  env,
  reservationId,
  confirmTerminated,
  now = nowIso(),
}) {
  if (confirmTerminated !== true) {
    return { ok: false, error: "confirmation_required" };
  }
  const row = await env.DB.prepare("SELECT * FROM social_ai_reservations WHERE id = ?")
    .bind(reservationId)
    .first();
  if (!row) return { ok: false, error: "not_found" };
  if (row.status !== "suspected_stale") {
    return { ok: false, error: "invalid_status", status: row.status };
  }
  const updated = await env.DB.prepare(
    "UPDATE social_ai_reservations SET status = 'released', settled_neurons = 0, updated_at = ? WHERE id = ? AND status = 'suspected_stale'"
  )
    .bind(now, reservationId)
    .run();
  if (!Number(updated && updated.meta ? updated.meta.changes : 0)) {
    return { ok: false, duplicate: true };
  }
  await buildAiUsageStatement({
    env,
    memberId: row.member_id,
    brandId: row.brand_id,
    feature: row.feature,
    result: {
      model: row.model || "granite",
      model_id: "",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      neurons: 0,
      neuron_source: "none",
    },
    status: "released",
    errorMessage: "manual_release_after_termination_confirmed",
    meta: { released_by: "admin", reservation_status_before: "suspected_stale" },
    now,
  }).run();
  return { ok: true, released_neurons: Number(row.reserved_neurons) || 0 };
}

/* ------------------------------------------------------------------ */
/* API                                                                */
/* ------------------------------------------------------------------ */

export async function handleSocialApi(request, env, ctx, url, session, helpers) {
  const { json, fail, readJson, originAllowed } = helpers;
  const method = request.method;
  const path = url.pathname;
  const memberId = session && session.member ? session.member.id : 0;

  if (!memberId) return fail(401, "not_logged_in", "请先输入会员访问码。");

  // 排期相关请求前确保历史行已换算为 UTC（生产加列后的惰性回填，幂等）
  if (path.startsWith("/api/member/social/schedules") || path === "/api/member/social/summary") {
    await ensureScheduleUtcBackfill(env, memberId);
  }

  const writeGuard = () => {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    return null;
  };

  // 校验品牌归属：0 表示不关联；非法或不属于当前会员返回 null
  const resolveBrandId = async (value) => {
    if (!value) return 0;
    const brand = await env.DB.prepare(
      "SELECT id FROM social_brands WHERE id = ? AND member_id = ? AND status = 'active'"
    ).bind(value, memberId).first();
    return brand ? Number(brand.id) : null;
  };

  // 按产品关联品牌读取品牌资料（用于提示词注入）
  const loadBrandForProduct = async (product) => {
    if (!product || !product.brand_id) return null;
    return env.DB.prepare(
      "SELECT * FROM social_brands WHERE id = ? AND member_id = ? AND status = 'active'"
    ).bind(product.brand_id, memberId).first();
  };

  const logEvent = (entityType, entityId, action, fromValue, toValue, note) => {
    const stmt = env.DB.prepare(
      `INSERT INTO social_events (member_id, entity_type, entity_id, action, from_value, to_value, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(memberId, entityType, entityId, action, fromValue || null, toValue || null, note || null, nowIso());
    const run = stmt.run().catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(run);
  };

  /* ---------------- AI 与趋势参考：公共辅助 ---------------- */
  const TREND_SCOPE_LABELS = { brand: "品牌趋势", mine: "我的案例", shared: "共享案例" };
  const parseJsonValue = (value, fallback) => {
    if (!value) return fallback;
    try {
      const parsed = JSON.parse(value);
      return parsed == null ? fallback : parsed;
    } catch {
      return fallback;
    }
  };

  const loadTrendItemForScope = async (scope, id, brandId) => {
    const key = String(scope || "").trim();
    if (!Number.isFinite(Number(id)) || Number(id) <= 0) return null;
    if (key === "brand") {
      if (!brandId) return null;
      const row = await env.DB.prepare(
        "SELECT * FROM social_trends WHERE id = ? AND member_id = ? AND brand_id = ? AND source_type = 'automatic' AND status = 'active'"
      ).bind(id, memberId, brandId).first();
      return row ? { row, scope: key } : null;
    }
    if (key === "mine") {
      const row = await env.DB.prepare(
        "SELECT * FROM social_trends WHERE id = ? AND member_id = ? AND source_type = 'manual' AND status = 'active'"
      ).bind(id, memberId).first();
      return row ? { row, scope: key } : null;
    }
    if (key === "shared") {
      const row = await env.DB.prepare(
        "SELECT * FROM social_trends WHERE id = ? AND visibility = 'shared' AND source_type = 'manual' AND status = 'active'"
      ).bind(id).first();
      return row ? { row, scope: key } : null;
    }
    return null;
  };

  const trendItemForAi = (entry) => {
    const dto = trendDto(entry.row, { shared: entry.scope === "shared" });
    return {
      id: Number(entry.row.id),
      scope: entry.scope,
      scope_label: TREND_SCOPE_LABELS[entry.scope] || entry.scope,
      title: dto.title,
      summary: dto.summary,
      platform: dto.platform,
      hashtags: dto.hashtags,
      content_format: dto.content_format,
      published_at: dto.published_at,
      source_url: dto.source_url,
      source_name: dto.source_name,
      industry: dto.industry,
      match_terms: dto.match_terms,
      note: dto.note,
    };
  };

  // 解析并校验学员选择的趋势；任一不可访问则整体拒绝，避免越权读取
  const resolveTrendItems = async (rawItems, brandId) => {
    const list = Array.isArray(rawItems) ? rawItems.slice(0, 8) : [];
    const items = [];
    const seen = new Set();
    for (const entry of list) {
      const scope = String((entry && entry.scope) || "").trim();
      const id = asPositiveInt(entry && entry.id, 0);
      if (!id) continue;
      const found = await loadTrendItemForScope(scope, id, brandId);
      if (!found) {
        return { error: "所选的趋势或案例不可用，请刷新后重新选择。" };
      }
      const uniqueKey = scope + ":" + id;
      if (seen.has(uniqueKey)) continue;
      seen.add(uniqueKey);
      items.push(trendItemForAi(found));
    }
    return { items };
  };

  const trendSnapshot = (item, brandName) => ({
    trend_id: item.id,
    scope: item.scope,
    scope_label: item.scope_label,
    title: item.title,
    summary: item.summary,
    source_url: item.source_url,
    platform: item.platform,
    source_name: item.source_name,
    content_format: item.content_format,
    hashtags: item.hashtags,
    published_at: item.published_at,
    brand_name: item.scope === "shared" ? "" : brandName || "",
    captured_at: nowIso(),
  });

  const insertTopicTrendLinks = async (topicId, items, brandName) => {
    for (const item of items || []) {
      await env.DB.prepare(
        `INSERT INTO social_topic_trends (member_id, topic_id, trend_id, source_scope, snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(memberId, topicId, item.id, item.scope, JSON.stringify(trendSnapshot(item, brandName)), nowIso())
        .run();
    }
  };

  const replaceTopicTrendLinks = async (topicId, items, brandName) => {
    await env.DB.prepare("DELETE FROM social_topic_trends WHERE member_id = ? AND topic_id = ?")
      .bind(memberId, topicId)
      .run();
    await insertTopicTrendLinks(topicId, items, brandName);
  };

  const loadTopicTrendRefs = async (topicId) => {
    try {
      const rows = await env.DB.prepare(
        "SELECT * FROM social_topic_trends WHERE member_id = ? AND topic_id = ? ORDER BY id"
      ).bind(memberId, topicId).all();
      return (rows.results || []).map((row) => ({
        link_id: row.id,
        trend_id: row.trend_id == null ? null : Number(row.trend_id),
        source_scope: row.source_scope,
        ...parseJsonValue(row.snapshot_json, {}),
      }));
    } catch {
      // 迁移尚未执行时不影响选题主流程
      return [];
    }
  };

  const attachTopicTrendRefs = async (topics) => {
    const list = Array.isArray(topics) ? topics : [];
    if (!list.length) return list;
    const ids = list.map((item) => item.id).filter(Boolean);
    if (!ids.length) return list;
    const placeholders = ids.map(() => "?").join(",");
    let rows;
    try {
      rows = await env.DB.prepare(
        `SELECT * FROM social_topic_trends WHERE member_id = ? AND topic_id IN (${placeholders}) ORDER BY id`
      ).bind(memberId, ...ids).all();
    } catch {
      return list;
    }
    const grouped = new Map();
    for (const row of rows.results || []) {
      const key = Number(row.topic_id);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push({
        link_id: row.id,
        trend_id: row.trend_id == null ? null : Number(row.trend_id),
        source_scope: row.source_scope,
        ...parseJsonValue(row.snapshot_json, {}),
      });
    }
    for (const item of list) item.trend_refs = grouped.get(Number(item.id)) || [];
    return list;
  };

  const aiUsageSummary = () => getAiUsageSummary({ env, memberId });
  const reserveAiBudget = (payload) => reserveAiQuota({ env, memberId, ...payload });
  const markAiRunning = (reservationId) => markAiReservationRunning({ env, reservationId });
  const settleAiUsage = (payload) => settleAiReservation({ env, memberId, ...payload });
  const releaseAiReservation = (reservationId, payload) =>
    releaseAiReservationForMember({ env, memberId, reservationId, ...payload });

  const analysisDto = (row) => ({
    id: row.id,
    brand_id: row.brand_id,
    mode: row.mode,
    model: row.model,
    model_label: (AI_MODELS[row.model] && AI_MODELS[row.model].label) || row.model,
    trend_ids: parseJsonValue(row.trend_ids, []),
    status: row.status,
    result: parseJsonValue(row.result_json, null),
    sources: parseJsonValue(row.source_snapshot_json, []),
    prompt_tokens: Number(row.prompt_tokens || 0),
    completion_tokens: Number(row.completion_tokens || 0),
    neurons: Number(row.neurons || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  });

  const aiBrandPrompt = (brand) => {
    if (!brand) return "";
    if (brand.dna_fields) {
      return buildBrandDnaPrompt(brand.dna_fields, { limit: 1600, task: "topic" });
    }
    return [
      brand.name ? `品牌名称：${brand.name}` : "",
      brand.industry ? `所属行业：${brand.industry}` : "",
      brand.positioning ? `品牌定位：${brand.positioning}` : "",
      brand.target_audience ? `核心受众：${brand.target_audience}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  };

  const loadAiBrandContext = async (brandRow) => {
    const brand = await brandDtoWithDna(env, memberId, brandRow);
    const products = await env.DB.prepare(
      "SELECT * FROM social_products WHERE member_id = ? AND brand_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 6"
    ).bind(memberId, brandRow.id).all();
    return {
      brandRow,
      brand,
      brandPrompt: aiBrandPrompt(brand),
      products: (products.results || []).map(productDto),
    };
  };

  if (path === "/api/member/social/ai/status" && method === "GET") {
    const summary = await aiUsageSummary();
    return json({
      ok: true,
      available: aiAvailable(env),
      models: Object.values(AI_MODELS).map((model) => ({
        key: model.key,
        id: model.id,
        label: model.label,
      })),
      modes: Object.values(AI_MODES).map((mode) => ({ key: mode.key, model: mode.model, label: mode.label })),
      quota: summary,
      day_reset: "00:00 UTC",
      reservation_ttl_seconds: AI_RESERVATION_TTL_SECONDS,
      reservation_running_lease_seconds: AI_RUNNING_LEASE_SECONDS,
      heartbeat_interval_seconds: AI_HEARTBEAT_INTERVAL_MS / 1000,
    });
  }

  /* ---------------- 工作台统计 ---------------- */
  if (path === "/api/member/social/summary" && method === "GET") {
    // 以中国时区计算“今天/本周”，避免 UTC 边界把周一凌晨算到上一周
    const shanghai = new Date(Date.now() + 8 * 3600 * 1000);
    const pad2 = (n) => (n < 10 ? "0" : "") + n;
    const ymd = (d) =>
      `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const mondayOffset = (shanghai.getUTCDay() + 6) % 7;
    const weekStart = ymd(new Date(shanghai.getTime() - mondayOffset * 86400000));
    const weekEnd = ymd(new Date(shanghai.getTime() + (6 - mondayOffset) * 86400000));
    // 本周（北京时间）对应的 UTC 区间，周历/首页/排期页共用同一口径
    const weekUtcFrom = TZ.beijingDayStartUtc(weekStart);
    const weekUtcTo = TZ.beijingDayStartUtc(TZ.addDays(weekEnd, 1));

    const [brands, cases, weekPlanned, planned, published, upcoming, recentCases] = await Promise.all([
      env.DB.prepare(
        "SELECT COUNT(*) AS n FROM social_brands WHERE member_id = ? AND status = 'active'"
      ).bind(memberId).first(),
      env.DB.prepare(
        "SELECT COUNT(*) AS n FROM social_trends WHERE member_id = ? AND source_type = 'manual' AND status = 'active'"
      ).bind(memberId).first(),
      env.DB.prepare(
        `SELECT COUNT(*) AS n FROM social_post_schedules s
           JOIN social_posts po ON po.id = s.post_id AND po.member_id = s.member_id AND po.status != 'deleted'
          WHERE s.member_id = ? AND s.deleted_at IS NULL AND s.status = 'planned'
            AND s.scheduled_at_utc >= ? AND s.scheduled_at_utc < ?`
      ).bind(memberId, weekUtcFrom, weekUtcTo).first(),
      env.DB.prepare(
        `SELECT COUNT(*) AS n FROM social_post_schedules s
           JOIN social_posts po ON po.id = s.post_id AND po.member_id = s.member_id AND po.status != 'deleted'
          WHERE s.member_id = ? AND s.deleted_at IS NULL AND s.status = 'planned'`
      ).bind(memberId).first(),
      env.DB.prepare(
        `SELECT COUNT(*) AS n FROM social_post_schedules s
           JOIN social_posts po ON po.id = s.post_id AND po.member_id = s.member_id AND po.status != 'deleted'
          WHERE s.member_id = ? AND s.deleted_at IS NULL AND s.status = 'published'`
      ).bind(memberId).first(),
      env.DB.prepare(
        `SELECT s.id, s.scheduled_date, s.scheduled_time, s.scheduled_at_utc, s.market_city, s.status, po.title AS post_title, po.platform
           FROM social_post_schedules s
           JOIN social_posts po ON po.id = s.post_id AND po.member_id = s.member_id AND po.status != 'deleted'
          WHERE s.member_id = ? AND s.deleted_at IS NULL AND s.status IN ('planned', 'published')
            AND s.scheduled_at_utc >= ? AND s.scheduled_at_utc < ?
          ORDER BY s.scheduled_at_utc ASC, s.id ASC
          LIMIT 50`
      ).bind(memberId, weekUtcFrom, weekUtcTo).all(),
      env.DB.prepare(
        "SELECT * FROM social_trends WHERE member_id = ? AND source_type = 'manual' AND status = 'active'" +
        " ORDER BY collected_at DESC, id DESC LIMIT 4"
      ).bind(memberId).all(),
    ]);
    return json({
      ok: true,
      stats: {
        brands: Number(brands ? brands.n : 0),
        cases: Number(cases ? cases.n : 0),
        week_planned: Number(weekPlanned ? weekPlanned.n : 0),
        planned: Number(planned ? planned.n : 0),
        published: Number(published ? published.n : 0),
      },
      week: { from: weekStart, to: weekEnd },
      upcoming: (upcoming.results || []).map((r) => {
        const bj = r.scheduled_at_utc ? TZ.utcToBeijing(r.scheduled_at_utc) : { date: r.scheduled_date, time: r.scheduled_time || "" };
        return {
          id: Number(r.id),
          scheduled_date: bj.date,
          scheduled_time: bj.time,
          local_date: r.scheduled_date,
          local_time: r.scheduled_time || "",
          market_city_label: TZ.cityLabel(r.market_city || ""),
          status: r.status,
          post_title: r.post_title || "未命名文案",
          platform: r.platform || "other",
        };
      }),
      recent_cases: (recentCases.results || []).map((row) => {
        const item = trendDto(row);
        return {
          id: item.id,
          title: item.title || item.summary || "未命名案例",
          platform: item.platform,
          industry: item.industry,
          hashtags: item.hashtags,
          hook: item.hook,
          cover_image: item.cover_image,
          source_url: item.source_url,
          collected_at: item.collected_at,
          published_at: item.published_at,
        };
      }),
    });
  }

  /* ---------------- 平台文案 ---------------- */
  if (path === "/api/member/social/posts" && method === "GET") {
    const q = clampText(url.searchParams.get("q"), 100);
    const platform = clampText(url.searchParams.get("platform"), 20);
    const status = clampText(url.searchParams.get("status"), 20);
    const productId = asPositiveInt(url.searchParams.get("product_id"), 0);
    const topicId = asPositiveInt(url.searchParams.get("topic_id"), 0);
    const category = clampText(url.searchParams.get("content_category"), 40);
    const format = clampText(url.searchParams.get("content_format"), 40);
    const page = asPositiveInt(url.searchParams.get("page"), 1, 100000);
    const pageSize = asPositiveInt(url.searchParams.get("page_size"), 12, 50);

    const where = ["po.member_id = ?", "po.status != 'deleted'"];
    const args = [memberId];
    if (q) {
      where.push("(po.title LIKE ? OR po.caption LIKE ? OR po.hashtags LIKE ? OR po.cta LIKE ?)");
      const like = `%${q}%`;
      args.push(like, like, like, like);
    }
    if (platform && SOCIAL_PLATFORMS.includes(platform)) {
      where.push("po.platform = ?");
      args.push(platform);
    }
    if (status && POST_STATUSES.includes(status)) {
      where.push("po.status = ?");
      args.push(status);
    }
    if (productId) {
      where.push("po.product_id = ?");
      args.push(productId);
    }
    if (topicId) {
      where.push("po.topic_id = ?");
      args.push(topicId);
    }
    if (category) {
      where.push("po.content_category = ?");
      args.push(category);
    }
    if (format) {
      where.push("po.content_format = ?");
      args.push(format);
    }
    const whereSql = where.join(" AND ");

    const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM social_posts po WHERE ${whereSql}`)
      .bind(...args)
      .first();
    const rows = await env.DB.prepare(
      `SELECT po.*, t.title AS live_topic_title, t.status AS live_topic_status, p.title AS live_product_title
         FROM social_posts po
         LEFT JOIN social_topics t ON t.id = po.topic_id AND t.member_id = po.member_id AND t.status != 'deleted'
         LEFT JOIN social_products p ON p.id = po.product_id AND p.member_id = po.member_id AND p.status = 'active'
        WHERE ${whereSql}
        ORDER BY po.updated_at DESC
        LIMIT ? OFFSET ?`
    )
      .bind(...args, pageSize, (page - 1) * pageSize)
      .all();

    return json({
      ok: true,
      items: (rows.results || []).map(postDto),
      total: Number(totalRow ? totalRow.n : 0),
      page,
      page_size: pageSize,
    });
  }

  if (path === "/api/member/social/posts" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const normalized = normalizePostInput(body);
    if (normalized.error) return fail(400, "invalid_input", normalized.error);
    const v = normalized.value;

    let topic = null;
    if (v.topic_id) {
      topic = await env.DB.prepare(
        "SELECT * FROM social_topics WHERE id = ? AND member_id = ? AND status != 'deleted'"
      ).bind(v.topic_id, memberId).first();
      if (!topic) return fail(404, "not_found", "选题不存在。");
    }
    let productId = v.product_id;
    if (!productId && topic && topic.product_id) productId = Number(topic.product_id);
    if (productId) {
      const product = await env.DB.prepare(
        "SELECT id FROM social_products WHERE id = ? AND member_id = ? AND status = 'active'"
      ).bind(productId, memberId).first();
      if (!product) return fail(404, "not_found", "产品不存在。");
    }
    if (v.topic_id) {
      const existing = await env.DB.prepare(
        "SELECT id FROM social_posts WHERE member_id = ? AND topic_id = ? AND platform = ? AND status != 'deleted'"
      ).bind(memberId, v.topic_id, v.platform).first();
      if (existing) {
        return fail(409, "duplicate_post", `该选题已经有 ${PLATFORM_LABELS[v.platform]} 文案，请直接编辑已有记录。`);
      }
    }
    const title = v.title === "未命名文案" && topic ? topic.title : v.title;
    try {
      const row = await env.DB.prepare(
        `INSERT INTO social_posts
          (member_id, topic_id, product_id, platform, content_type, content_category, content_format,
           title, title_zh, caption, caption_zh, hashtags, cta, media_brief, prompt_text, ai_result, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`
      )
        .bind(
          memberId,
          v.topic_id || null,
          productId || null,
          v.platform,
          v.content_type,
          v.content_category,
          v.content_format,
          title,
          v.title_zh,
          v.caption,
          v.caption_zh,
          v.hashtags,
          v.cta,
          v.media_brief,
          v.prompt_text,
          v.ai_result,
          v.status,
          nowIso(),
          nowIso()
        )
        .first();
      logEvent("post", row.id, "create", null, v.platform);
      return json({ ok: true, item: postDto(row) }, 201);
    } catch (err) {
      if (String(err && err.message).includes("UNIQUE")) {
        return fail(409, "duplicate_post", "该选题在这个平台已有文案，请直接编辑已有记录。");
      }
      throw err;
    }
  }

  const postStatusMatch = path.match(/^\/api\/member\/social\/posts\/(\d+)\/status$/);
  if (postStatusMatch && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const id = parseInt(postStatusMatch[1], 10);
    const body = await readJson(request);
    const status = String((body && body.status) || "").trim();
    if (!POST_STATUSES.includes(status)) return fail(400, "invalid_status", "文案状态不正确。");
    const existing = await env.DB.prepare(
      "SELECT * FROM social_posts WHERE id = ? AND member_id = ? AND status != 'deleted'"
    ).bind(id, memberId).first();
    if (!existing) return fail(404, "not_found", "文案不存在。");
    await env.DB.prepare(
      "UPDATE social_posts SET status = ?, updated_at = ? WHERE id = ? AND member_id = ?"
    ).bind(status, nowIso(), id, memberId).run();
    logEvent("post", id, "status", existing.status, status);
    return json({ ok: true });
  }

  const postPromptMatch = path.match(/^\/api\/member\/social\/posts\/(\d+)\/prompt$/);
  if (postPromptMatch && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const id = parseInt(postPromptMatch[1], 10);
    const body = (await readJson(request)) || {};
    const post = await env.DB.prepare(
      "SELECT * FROM social_posts WHERE id = ? AND member_id = ? AND status != 'deleted'"
    ).bind(id, memberId).first();
    if (!post) return fail(404, "not_found", "文案不存在。");
    const topic = post.topic_id
      ? await env.DB.prepare(
          "SELECT * FROM social_topics WHERE id = ? AND member_id = ?"
        ).bind(post.topic_id, memberId).first()
      : null;
    const product = post.product_id
      ? await env.DB.prepare(
          "SELECT * FROM social_products WHERE id = ? AND member_id = ?"
        ).bind(post.product_id, memberId).first()
      : null;
    const brandRow = await loadBrandForProduct(product);
    const brand = await brandDtoWithDna(env, memberId, brandRow);
    const trendRefs = post.topic_id ? await loadTopicTrendRefs(Number(post.topic_id)) : [];
    const prompt = buildCopyPrompt(
      product ? productDto(product) : null,
      topic ? topicDto(topic) : null,
      postDto(post),
      clampText(body.tone, 40),
      brand,
      trendRefs
    );
    return json({ ok: true, prompt });
  }

  const postApplyMatch = path.match(/^\/api\/member\/social\/posts\/(\d+)\/apply-result$/);
  if (postApplyMatch && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const id = parseInt(postApplyMatch[1], 10);
    const body = (await readJson(request)) || {};
    const post = await env.DB.prepare(
      "SELECT * FROM social_posts WHERE id = ? AND member_id = ? AND status != 'deleted'"
    ).bind(id, memberId).first();
    if (!post) return fail(404, "not_found", "文案不存在。");
    const incoming = clampText(body.ai_result, LIMITS.aiResult) || clampText(post.ai_result, LIMITS.aiResult);
    if (!incoming) return fail(400, "empty_result", "请先粘贴 AI 返回的文案。");
    const hasContent = String(post.caption || "").trim().length > 0;
    if (hasContent && body.force !== true) {
      return fail(409, "confirm_required", "当前正文已有内容，确认覆盖后才能替换。");
    }
    await env.DB.prepare(
      "UPDATE social_posts SET caption = ?, ai_result = ?, updated_at = ? WHERE id = ? AND member_id = ?"
    ).bind(incoming, incoming, nowIso(), id, memberId).run();
    logEvent("post", id, "update", "caption", "ai_result_fill");
    return json({ ok: true, caption: incoming });
  }

  const postMatch = path.match(/^\/api\/member\/social\/posts\/(\d+)$/);
  if (postMatch) {
    const id = parseInt(postMatch[1], 10);
    const existing = await env.DB.prepare(
      "SELECT * FROM social_posts WHERE id = ? AND member_id = ? AND status != 'deleted'"
    ).bind(id, memberId).first();
    if (method === "GET") {
      if (!existing) return fail(404, "not_found", "文案不存在。");
      return json({ ok: true, item: postDto(existing) });
    }
    if (method === "PATCH" || method === "POST") {
      const guard = writeGuard();
      if (guard) return guard;
      if (!existing) return fail(404, "not_found", "文案不存在。");
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");
      // 局部更新：未传字段沿用原值，避免编辑正文时丢失产品/选题关联
      const mergedPost = {
        platform: body.platform !== undefined ? body.platform : existing.platform,
        content_type: body.content_type !== undefined ? body.content_type : existing.content_type,
        content_category: body.content_category !== undefined ? body.content_category : existing.content_category,
        content_format: body.content_format !== undefined ? body.content_format : existing.content_format,
        status: body.status !== undefined ? body.status : existing.status,
        title: body.title !== undefined ? body.title : existing.title,
        title_zh: body.title_zh !== undefined ? body.title_zh : existing.title_zh,
        caption: body.caption !== undefined ? body.caption : existing.caption,
        caption_zh: body.caption_zh !== undefined ? body.caption_zh : existing.caption_zh,
        hashtags: body.hashtags !== undefined ? body.hashtags : existing.hashtags,
        cta: body.cta !== undefined ? body.cta : existing.cta,
        media_brief: body.media_brief !== undefined ? body.media_brief : existing.media_brief,
        prompt_text: body.prompt_text !== undefined ? body.prompt_text : existing.prompt_text,
        ai_result: body.ai_result !== undefined ? body.ai_result : existing.ai_result,
        topic_id: body.topic_id !== undefined ? body.topic_id : existing.topic_id,
        product_id: body.product_id !== undefined ? body.product_id : existing.product_id,
      };
      const normalized = normalizePostInput(mergedPost);
      if (normalized.error) return fail(400, "invalid_input", normalized.error);
      const v = normalized.value;
      let productId = v.product_id;
      if (v.topic_id) {
        const topic = await env.DB.prepare(
          "SELECT id, product_id FROM social_topics WHERE id = ? AND member_id = ? AND status != 'deleted'"
        ).bind(v.topic_id, memberId).first();
        if (!topic) return fail(404, "not_found", "选题不存在。");
        if (!productId && topic.product_id) productId = Number(topic.product_id);
      }
      if (productId) {
        const product = await env.DB.prepare(
          "SELECT id FROM social_products WHERE id = ? AND member_id = ? AND status = 'active'"
        ).bind(productId, memberId).first();
        if (!product) return fail(404, "not_found", "产品不存在。");
      }
      try {
        const row = await env.DB.prepare(
          `UPDATE social_posts SET
            topic_id = ?, product_id = ?, platform = ?, content_type = ?,
            content_category = ?, content_format = ?, title = ?, title_zh = ?, caption = ?, caption_zh = ?,
            hashtags = ?, cta = ?, media_brief = ?, prompt_text = ?, ai_result = ?, status = ?, updated_at = ?
           WHERE id = ? AND member_id = ? AND status != 'deleted'
           RETURNING *`
        )
          .bind(
            v.topic_id || null,
            productId || null,
            v.platform,
            v.content_type,
            v.content_category,
            v.content_format,
            v.title,
            v.title_zh,
            v.caption,
            v.caption_zh,
            v.hashtags,
            v.cta,
            v.media_brief,
            v.prompt_text,
            v.ai_result,
            v.status,
            nowIso(),
            id,
            memberId
          )
          .first();
        logEvent("post", id, "update", existing.platform, v.platform);
        return json({ ok: true, item: postDto(row) });
      } catch (err) {
        if (String(err && err.message).includes("UNIQUE")) {
          return fail(409, "duplicate_post", "该选题在这个平台已有文案，不能重复。");
        }
        throw err;
      }
    }
    if (method === "DELETE") {
      const guard = writeGuard();
      if (guard) return guard;
      if (!existing) return fail(404, "not_found", "文案不存在。");
      await env.DB.prepare(
        "UPDATE social_posts SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ? AND member_id = ?"
      ).bind(nowIso(), nowIso(), id, memberId).run();
      // 文案删除时同步关闭关联排期，避免留下无法识别来源的有效排期
      await env.DB.prepare(
        `UPDATE social_post_schedules SET status = 'canceled', deleted_at = ?, updated_at = ?
          WHERE member_id = ? AND post_id = ? AND deleted_at IS NULL`
      ).bind(nowIso(), nowIso(), memberId, id).run();
      logEvent("post", id, "delete", existing.status, "deleted");
      return json({ ok: true });
    }
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  /* ---------------- 内容排期 ---------------- */
  if (path === "/api/member/social/schedules" && method === "GET") {
    const from = clampText(url.searchParams.get("from"), 10);
    const to = clampText(url.searchParams.get("to"), 10);
    if (!isValidDateStr(from) || !isValidDateStr(to)) return fail(400, "invalid_date", "日期范围不正确。");
    if (from > to) return fail(400, "invalid_range", "开始日期不能晚于结束日期。");
    const span = (new Date(to + "T00:00:00Z") - new Date(from + "T00:00:00Z")) / 86400000;
    if (span > 370) return fail(400, "range_too_large", "查询范围不能超过 370 天。");
    const platform = clampText(url.searchParams.get("platform"), 20);
    const status = clampText(url.searchParams.get("status"), 20);
    const includeCanceled = url.searchParams.get("include_canceled") === "1";

    // from/to 为北京时间日历日期，换算成 UTC 区间后过滤，保证周历/月历按北京时间展示
    const utcFrom = TZ.beijingDayStartUtc(from);
    const utcTo = TZ.beijingDayStartUtc(TZ.addDays(to, 1));
    const where = ["s.member_id = ?", "s.deleted_at IS NULL", "s.scheduled_at_utc >= ? AND s.scheduled_at_utc < ?"];
    const args = [memberId, utcFrom, utcTo];
    if (status && SCHEDULE_STATUSES.includes(status)) {
      where.push("s.status = ?");
      args.push(status);
    } else if (!includeCanceled) {
      where.push("s.status != 'canceled'");
    }
    if (platform && SOCIAL_PLATFORMS.includes(platform)) {
      where.push("po.platform = ?");
      args.push(platform);
    }
    const rows = await env.DB.prepare(
      `${SCHEDULE_SELECT} WHERE ${where.join(" AND ")}
       ORDER BY s.scheduled_at_utc ASC, s.id ASC`
    ).bind(...args).all();
    return json({ ok: true, items: (rows.results || []).map(scheduleDto), from, to });
  }

  if (path === "/api/member/social/schedules/stats" && method === "GET") {
    const from = clampText(url.searchParams.get("from"), 10);
    const to = clampText(url.searchParams.get("to"), 10);
    if (!isValidDateStr(from) || !isValidDateStr(to)) return fail(400, "invalid_date", "日期范围不正确。");
    if (from > to) return fail(400, "invalid_range", "开始日期不能晚于结束日期。");
    // 按北京时间日期聚合（夏令时会导致同一 UTC 日落在不同北京日，不能直接用 SQL 日期分组）
    const utcFrom = TZ.beijingDayStartUtc(from);
    const utcTo = TZ.beijingDayStartUtc(TZ.addDays(to, 1));
    const rows = await env.DB.prepare(
      `SELECT s.scheduled_at_utc AS utc, s.status
         FROM social_post_schedules s
         JOIN social_posts po ON po.id = s.post_id AND po.member_id = s.member_id AND po.status != 'deleted'
        WHERE s.member_id = ? AND s.deleted_at IS NULL
          AND s.scheduled_at_utc >= ? AND s.scheduled_at_utc < ?`
    ).bind(memberId, utcFrom, utcTo).all();
    const byDay = {};
    for (const r of rows.results || []) {
      const day = TZ.utcToBeijing(r.utc).date;
      if (!byDay[day]) byDay[day] = { date: day, planned: 0, published: 0, canceled: 0 };
      if (byDay[day][r.status] !== undefined) byDay[day][r.status]++;
    }
    return json({ ok: true, items: Object.values(byDay).sort((a, b) => a.date < b.date ? -1 : 1) });
  }

  if (path === "/api/member/social/schedules/stash" && method === "GET") {
    const q = clampText(url.searchParams.get("q"), 100);
    const platform = clampText(url.searchParams.get("platform"), 20);
    const productId = asPositiveInt(url.searchParams.get("product_id"), 0);
    const topicId = asPositiveInt(url.searchParams.get("topic_id"), 0);
    const category = clampText(url.searchParams.get("content_category"), 40);
    const format = clampText(url.searchParams.get("content_format"), 40);
    const page = asPositiveInt(url.searchParams.get("page"), 1, 100000);
    const pageSize = asPositiveInt(url.searchParams.get("page_size"), 50, 100);

    const where = [
      "po.member_id = ?",
      "po.status != 'deleted'",
      "po.status != 'archived'",
      `NOT EXISTS (
        SELECT 1 FROM social_post_schedules s
         WHERE s.member_id = po.member_id AND s.post_id = po.id
           AND s.status IN ('planned', 'published') AND s.deleted_at IS NULL
      )`,
    ];
    const args = [memberId];
    if (q) {
      where.push("(po.title LIKE ? OR po.caption LIKE ? OR po.hashtags LIKE ? OR po.cta LIKE ?)");
      const like = `%${q}%`;
      args.push(like, like, like, like);
    }
    if (platform && SOCIAL_PLATFORMS.includes(platform)) {
      where.push("po.platform = ?");
      args.push(platform);
    }
    if (productId) { where.push("po.product_id = ?"); args.push(productId); }
    if (topicId) { where.push("po.topic_id = ?"); args.push(topicId); }
    if (category) { where.push("po.content_category = ?"); args.push(category); }
    if (format) { where.push("po.content_format = ?"); args.push(format); }
    const whereSql = where.join(" AND ");
    const totalRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM social_posts po WHERE ${whereSql}`
    ).bind(...args).first();
    const rows = await env.DB.prepare(
      `SELECT po.*, t.title AS live_topic_title, t.status AS live_topic_status, p.title AS live_product_title
         FROM social_posts po
         LEFT JOIN social_topics t ON t.id = po.topic_id AND t.member_id = po.member_id AND t.status != 'deleted'
         LEFT JOIN social_products p ON p.id = po.product_id AND p.member_id = po.member_id AND p.status = 'active'
        WHERE ${whereSql}
        ORDER BY po.updated_at DESC
        LIMIT ? OFFSET ?`
    ).bind(...args, pageSize, (page - 1) * pageSize).all();
    return json({
      ok: true,
      items: (rows.results || []).map(postDto),
      total: Number(totalRow ? totalRow.n : 0),
      page,
      page_size: pageSize,
    });
  }

  // 已发布内容汇总：按发布时间倒序，支持搜索、平台与月份筛选
  if (path === "/api/member/social/schedules/published" && method === "GET") {
    const q = clampText(url.searchParams.get("q"), 80);
    const platform = clampText(url.searchParams.get("platform"), 20);
    const month = clampText(url.searchParams.get("month"), 7);
    const page = asPositiveInt(url.searchParams.get("page"), 1);
    const pageSize = Math.min(asPositiveInt(url.searchParams.get("page_size"), 20), 100);
    const where = ["s.member_id = ?", "s.deleted_at IS NULL", "s.status = 'published'"];
    const args = [memberId];
    if (platform && SOCIAL_PLATFORMS.includes(platform)) {
      where.push("po.platform = ?");
      args.push(platform);
    }
    if (/^\d{4}-\d{2}$/.test(month)) {
      // 月份筛选按北京时间月份
      const y = Number(month.slice(0, 4));
      const m = Number(month.slice(5, 7));
      const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
      where.push("s.scheduled_at_utc >= ? AND s.scheduled_at_utc < ?");
      args.push(TZ.beijingDayStartUtc(`${month}-01`), TZ.beijingDayStartUtc(nextMonth));
    }
    if (q) {
      where.push("(po.title LIKE ? OR po.caption LIKE ? OR s.published_url LIKE ?)");
      const like = `%${q}%`;
      args.push(like, like, like);
    }
    const whereSql = where.join(" AND ");
    const [rows, totalRow, monthRows] = await Promise.all([
      env.DB.prepare(
        `${SCHEDULE_SELECT} WHERE ${whereSql}
         ORDER BY COALESCE(s.published_at, s.scheduled_at_utc) DESC, s.id DESC
         LIMIT ? OFFSET ?`
      ).bind(...args, pageSize, (page - 1) * pageSize).all(),
      env.DB.prepare(
        `SELECT COUNT(*) AS n FROM social_post_schedules s
           JOIN social_posts po ON po.id = s.post_id AND po.member_id = s.member_id AND po.status != 'deleted'
          WHERE ${whereSql}`
      ).bind(...args).first(),
      env.DB.prepare(
        `SELECT s.scheduled_at_utc AS utc FROM social_post_schedules s
          WHERE s.member_id = ? AND s.deleted_at IS NULL AND s.status = 'published'
            AND s.scheduled_at_utc IS NOT NULL`
      ).bind(memberId).all(),
    ]);
    const monthSet = new Set();
    for (const r of monthRows.results || []) {
      const m = TZ.utcToBeijing(r.utc).date.slice(0, 7);
      if (m) monthSet.add(m);
    }
    return json({
      ok: true,
      items: (rows.results || []).map(scheduleDto),
      total: Number(totalRow ? totalRow.n : 0),
      page,
      page_size: pageSize,
      months: [...monthSet].sort().reverse(),
    });
  }

  if (path === "/api/member/social/schedules" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const postId = asPositiveInt(body.post_id, 0);
    if (!postId) return fail(400, "invalid_post", "请选择平台文案。");
    const scheduledDate = clampText(body.scheduled_date, 10);
    if (!isValidDateStr(scheduledDate)) return fail(400, "invalid_date", "排期日期不正确。");
    const rawTime = clampText(body.scheduled_time, 5);
    if (rawTime && !isValidTimeStr(rawTime)) return fail(400, "invalid_time", "排期时间不正确。");
    // 目标市场城市 + 当地日期时间 → UTC（自动处理夏令时、跨日）。
    // 未选城市但显式传了 timezone 时尊重原时区；两者都缺省才默认纽约。
    const cityInput = clampText(body.market_city, 40);
    const fallbackIana = cityInput ? undefined : (clampText(body.timezone, 40) || undefined);
    const resolved = resolveMarketSchedule(scheduledDate, rawTime, cityInput, fallbackIana);
    if (resolved.error) return fail(422, "invalid_local_time", resolved.error);
    const timezone = resolved.iana;
    const marketCity = resolved.cityKey;
    const scheduledUtc = resolved.utc;
    const note = clampText(body.note, 1000);
    const post = await env.DB.prepare(
      "SELECT id, platform FROM social_posts WHERE id = ? AND member_id = ? AND status != 'deleted'"
    ).bind(postId, memberId).first();
    if (!post) return fail(404, "not_found", "平台文案不存在。");
    const dup = await env.DB.prepare(
      `SELECT id FROM social_post_schedules
        WHERE member_id = ? AND post_id = ? AND scheduled_at_utc = ?
          AND status != 'canceled' AND deleted_at IS NULL`
    ).bind(memberId, postId, scheduledUtc).first();
    if (dup) return fail(409, "duplicate_schedule", "该文案在相同日期与时间已有排期。");
    const now = nowIso();
    try {
      const row = await env.DB.prepare(
        `INSERT INTO social_post_schedules
          (member_id, post_id, scheduled_date, scheduled_time, timezone, market_city, scheduled_at_utc, status, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?)
         RETURNING id`
      ).bind(memberId, postId, scheduledDate, rawTime || null, timezone, marketCity, scheduledUtc, note || null, now, now).first();
      const full = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE s.id = ? AND s.member_id = ? AND s.deleted_at IS NULL`)
        .bind(row.id, memberId).first();
      logEvent("schedule", row.id, "create", null, scheduledDate);
      return json({ ok: true, item: scheduleDto(full) }, 201);
    } catch (err) {
      if (String(err && err.message).includes("UNIQUE")) {
        return fail(409, "duplicate_schedule", "该文案在相同日期与时间已有排期。");
      }
      throw err;
    }
  }

  const scheduleCancelMatch = path.match(/^\/api\/member\/social\/schedules\/(\d+)\/cancel$/);
  if (scheduleCancelMatch && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const id = parseInt(scheduleCancelMatch[1], 10);
    const existing = await env.DB.prepare(
      "SELECT * FROM social_post_schedules WHERE id = ? AND member_id = ? AND deleted_at IS NULL"
    ).bind(id, memberId).first();
    if (!existing) return fail(404, "not_found", "排期不存在。");
    if (existing.status === "published") return fail(409, "invalid_status", "已发布排期不能取消。");
    if (existing.status === "canceled") return json({ ok: true, item: scheduleDto(await env.DB.prepare(`${SCHEDULE_SELECT} WHERE s.id = ? AND s.member_id = ?`).bind(id, memberId).first()) });
    await env.DB.prepare(
      "UPDATE social_post_schedules SET status = 'canceled', updated_at = ? WHERE id = ? AND member_id = ?"
    ).bind(nowIso(), id, memberId).run();
    logEvent("schedule", id, "cancel", existing.status, existing.scheduled_date);
    const full = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE s.id = ? AND s.member_id = ? AND s.deleted_at IS NULL`)
      .bind(id, memberId).first();
    return json({ ok: true, item: scheduleDto(full) });
  }

  const schedulePublishMatch = path.match(/^\/api\/member\/social\/schedules\/(\d+)\/publish$/);
  if (schedulePublishMatch && (method === "POST" || method === "PATCH")) {
    const guard = writeGuard();
    if (guard) return guard;
    const id = parseInt(schedulePublishMatch[1], 10);
    const existing = await env.DB.prepare(
      "SELECT * FROM social_post_schedules WHERE id = ? AND member_id = ? AND deleted_at IS NULL"
    ).bind(id, memberId).first();
    if (!existing) return fail(404, "not_found", "排期不存在。");
    if (existing.status === "canceled") return fail(409, "invalid_status", "已取消排期不能标记发布。");
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const publishedAt = clampText(body.published_at, 40) || existing.published_at || nowIso();
    const publishedUrl = clampText(body.published_url, 500);
    const externalPostId = clampText(body.external_post_id, 200);
    const note = body.note !== undefined ? clampText(body.note, 1000) : existing.note;
    const publishNote = body.publish_note !== undefined ? clampText(body.publish_note, 1000) : existing.publish_note;
    // 发布效果数据：非负整数；表现标签限定五档，可清空
    const toCount = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    const statKeys = ["views", "likes", "comments", "shares", "saves", "new_followers"];
    const stats = {};
    for (const key of statKeys) {
      stats[key] = body[key] !== undefined ? toCount(body[key]) : Number(existing[key] || 0);
    }
    const PERFORMANCE_TAGS = ["hit", "potential", "normal", "low", "abnormal"];
    const performance = body.performance !== undefined ? String(body.performance || "") : (existing.performance || "");
    if (performance && !PERFORMANCE_TAGS.includes(performance)) return fail(400, "invalid_input", "表现标签不正确。");
    await env.DB.prepare(
      `UPDATE social_post_schedules SET status = 'published', published_at = ?, published_url = ?,
        external_post_id = ?, note = ?, publish_note = ?,
        views = ?, likes = ?, comments = ?, shares = ?, saves = ?, new_followers = ?, performance = ?, updated_at = ?
        WHERE id = ? AND member_id = ?`
    ).bind(
      publishedAt, publishedUrl, externalPostId, note, publishNote,
      stats.views, stats.likes, stats.comments, stats.shares, stats.saves, stats.new_followers, performance,
      nowIso(), id, memberId
    ).run();
    logEvent("schedule", id, "publish", existing.status, existing.scheduled_date);
    const full = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE s.id = ? AND s.member_id = ? AND s.deleted_at IS NULL`)
      .bind(id, memberId).first();
    return json({ ok: true, item: scheduleDto(full) });
  }

  const scheduleMatch = path.match(/^\/api\/member\/social\/schedules\/(\d+)$/);
  if (scheduleMatch) {
    const id = parseInt(scheduleMatch[1], 10);
    const existing = await env.DB.prepare(
      "SELECT * FROM social_post_schedules WHERE id = ? AND member_id = ? AND deleted_at IS NULL"
    ).bind(id, memberId).first();
    if (method === "GET") {
      if (!existing) return fail(404, "not_found", "排期不存在。");
      const full = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE s.id = ? AND s.member_id = ? AND s.deleted_at IS NULL`)
        .bind(id, memberId).first();
      return json({ ok: true, item: scheduleDto(full) });
    }
    if (method === "PATCH" || method === "POST") {
      const guard = writeGuard();
      if (guard) return guard;
      if (!existing) return fail(404, "not_found", "排期不存在。");
      if (existing.status === "canceled") return fail(409, "invalid_status", "已取消排期不能修改。");
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");
      const scheduledDate = body.scheduled_date !== undefined ? clampText(body.scheduled_date, 10) : existing.scheduled_date;
      if (!isValidDateStr(scheduledDate)) return fail(400, "invalid_date", "排期日期不正确。");
      const rawTime = body.scheduled_time !== undefined ? clampText(body.scheduled_time, 5) : (existing.scheduled_time || "");
      if (rawTime && !isValidTimeStr(rawTime)) return fail(400, "invalid_time", "排期时间不正确。");
      const cityInput = body.market_city !== undefined ? clampText(body.market_city, 40) : (existing.market_city || "");
      const resolved = resolveMarketSchedule(scheduledDate, rawTime, cityInput, existing.timezone || "Asia/Shanghai");
      if (resolved.error) return fail(422, "invalid_local_time", resolved.error);
      const timezone = resolved.iana;
      const marketCity = resolved.cityKey;
      const scheduledUtc = resolved.utc;
      const note = body.note !== undefined ? clampText(body.note, 1000) : existing.note;
      const publishedAt = body.published_at !== undefined ? clampText(body.published_at, 40) : existing.published_at;
      const publishedUrl = body.published_url !== undefined ? clampText(body.published_url, 500) : existing.published_url;
      const externalPostId = body.external_post_id !== undefined ? clampText(body.external_post_id, 200) : existing.external_post_id;
      const publishNote = body.publish_note !== undefined ? clampText(body.publish_note, 1000) : existing.publish_note;
      if ((body.published_at !== undefined || body.published_url !== undefined || body.external_post_id !== undefined) && existing.status !== "published") {
        return fail(409, "invalid_status", "只有已发布排期才能修改发布记录。");
      }
      const dup = await env.DB.prepare(
        `SELECT id FROM social_post_schedules
          WHERE member_id = ? AND post_id = ? AND scheduled_at_utc = ?
            AND status != 'canceled' AND deleted_at IS NULL AND id != ?`
      ).bind(memberId, existing.post_id, scheduledUtc, id).first();
      if (dup) return fail(409, "duplicate_schedule", "该文案在相同日期与时间已有排期。");
      try {
        await env.DB.prepare(
          `UPDATE social_post_schedules SET scheduled_date = ?, scheduled_time = ?, timezone = ?, market_city = ?, scheduled_at_utc = ?, note = ?,
            published_at = ?, published_url = ?, external_post_id = ?, publish_note = ?, updated_at = ?
           WHERE id = ? AND member_id = ? AND deleted_at IS NULL`
        ).bind(scheduledDate, rawTime || null, timezone, marketCity, scheduledUtc, note, publishedAt || null, publishedUrl || null, externalPostId || null, publishNote || null, nowIso(), id, memberId).run();
        logEvent("schedule", id, "update", existing.scheduled_date, scheduledDate);
        const full = await env.DB.prepare(`${SCHEDULE_SELECT} WHERE s.id = ? AND s.member_id = ? AND s.deleted_at IS NULL`)
          .bind(id, memberId).first();
        return json({ ok: true, item: scheduleDto(full) });
      } catch (err) {
        if (String(err && err.message).includes("UNIQUE")) {
          return fail(409, "duplicate_schedule", "该文案在相同日期与时间已有排期。");
        }
        throw err;
      }
    }
    if (method === "DELETE") {
      const guard = writeGuard();
      if (guard) return guard;
      if (!existing) return fail(404, "not_found", "排期不存在。");
      await env.DB.prepare(
        "UPDATE social_post_schedules SET status = 'canceled', deleted_at = ?, updated_at = ? WHERE id = ? AND member_id = ?"
      ).bind(nowIso(), nowIso(), id, memberId).run();
      logEvent("schedule", id, "delete", existing.status, existing.scheduled_date);
      return json({ ok: true });
    }
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const postSchedulesMatch = path.match(/^\/api\/member\/social\/posts\/(\d+)\/schedules$/);
  if (postSchedulesMatch && method === "GET") {
    const postId = parseInt(postSchedulesMatch[1], 10);
    const post = await env.DB.prepare(
      "SELECT id FROM social_posts WHERE id = ? AND member_id = ? AND status != 'deleted'"
    ).bind(postId, memberId).first();
    if (!post) return fail(404, "not_found", "平台文案不存在。");
    const rows = await env.DB.prepare(
      `${SCHEDULE_SELECT} WHERE s.post_id = ? AND s.member_id = ? AND s.deleted_at IS NULL
       ORDER BY s.scheduled_date ASC, COALESCE(s.scheduled_time, '00:00') ASC, s.id ASC`
    ).bind(postId, memberId).all();
    return json({ ok: true, items: (rows.results || []).map(scheduleDto) });
  }

  /* ---------------- 品牌全案 ---------------- */
  if (path === "/api/member/social/brands/extract" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const result = await extractBrandFromSite(body.url != null ? body.url : body.official_url);
    if (result.error) return fail(400, "invalid_url", result.error);
    return json({
      ok: true,
      candidates: result.candidates,
      warnings: result.warnings,
      sources: result.sources,
      blocked: !!result.blocked,
    });
  }

  if (path === "/api/member/social/brands" && method === "GET") {
    const q = clampText(url.searchParams.get("q"), 100);
    const status = clampText(url.searchParams.get("status"), 20);
    const page = asPositiveInt(url.searchParams.get("page"), 1, 100000);
    const pageSize = asPositiveInt(url.searchParams.get("page_size"), 12, 50);

    const where = ["b.member_id = ?", "b.status != 'deleted'"];
    const args = [memberId];
    if (q) {
      where.push("(b.name LIKE ? OR b.positioning LIKE ? OR b.industry LIKE ? OR b.keywords LIKE ? OR b.brand_story LIKE ?)");
      const like = `%${q}%`;
      args.push(like, like, like, like, like);
    }
    if (status && BRAND_STATUSES.includes(status)) {
      where.push("b.status = ?");
      args.push(status);
    }
    const whereSql = where.join(" AND ");

    const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM social_brands b WHERE ${whereSql}`)
      .bind(...args)
      .first();
    const rows = await env.DB.prepare(
      `SELECT b.*,
          (SELECT COUNT(*) FROM social_products p
            WHERE p.brand_id = b.id AND p.member_id = b.member_id AND p.status = 'active') AS product_count
         FROM social_brands b
        WHERE ${whereSql}
        ORDER BY b.updated_at DESC
        LIMIT ? OFFSET ?`
    )
      .bind(...args, pageSize, (page - 1) * pageSize)
      .all();

    const listRows = await attachBrandDnaStats(env, memberId, rows.results || []);
    // 品牌 Logo 存在 Brand DNA 的 basic.logo_url 字段，列表页一次性取出，避免逐品牌查询
    const logoMap = new Map();
    const ids = listRows.map((row) => row.id).filter((v) => v > 0);
    if (ids.length) {
      const dnaRows = await env.DB.prepare(
        `SELECT brand_id, data FROM social_brand_dna
          WHERE member_id = ? AND brand_id IN (${ids.map(() => "?").join(",")})`
      )
        .bind(memberId, ...ids)
        .all();
      for (const dnaRow of dnaRows.results || []) {
        try {
          const parsed = JSON.parse(dnaRow.data || "{}");
          const field = parsed && parsed.fields ? parsed.fields["basic.logo_url"] : null;
          const value = field && typeof field.value === "string" ? field.value.trim() : "";
          if (value) logoMap.set(Number(dnaRow.brand_id), value.slice(0, 500));
        } catch {
          /* 忽略损坏的 DNA 数据，不影响列表 */
        }
      }
    }
    return json({
      ok: true,
      items: listRows.map((row) =>
        brandDto({ ...row, source_snapshot: "", logo_url: logoMap.get(Number(row.id)) || "" })
      ),
      total: Number(totalRow ? totalRow.n : 0),
      page,
      page_size: pageSize,
    });
  }

  if (path === "/api/member/social/brands" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const normalized = normalizeBrandInput(body);
    if (normalized.error) return fail(400, "invalid_input", normalized.error);
    const v = normalized.value;
    const now = nowIso();
    const row = await env.DB.prepare(
      `INSERT INTO social_brands
        (member_id, name, official_url, industry, positioning, brand_story, target_audience, tone,
         keywords, banned_words, brand_colors, social_accounts, notes, status,
         source_url, source_status, source_fetched_at, source_snapshot, source_error,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
      .bind(
        memberId,
        v.name,
        v.official_url,
        v.industry,
        v.positioning,
        v.brand_story,
        v.target_audience,
        v.tone,
        v.keywords,
        v.banned_words,
        v.brand_colors,
        v.social_accounts,
        v.notes,
        v.status,
        v.source_url,
        v.source_status,
        v.source_fetched_at,
        v.source_snapshot,
        v.source_error,
        now,
        now
      )
      .first();
    logEvent("brand", row.id, "create", null, v.name);

    const dnaInput = body.dna && typeof body.dna === "object" ? body.dna : null;
    if (dnaInput || Array.isArray(body.sources)) {
      const saved = await saveBrandDnaState(
        env,
        memberId,
        row.id,
        {
          fields: dnaInput ? (dnaInput.fields || dnaInput) : undefined,
          sources: body.sources,
        },
        row,
        now
      );
      if (saved.error) {
        await env.DB.prepare("DELETE FROM social_brand_sources WHERE brand_id = ? AND member_id = ?").bind(row.id, memberId).run();
        await env.DB.prepare("DELETE FROM social_brand_dna WHERE brand_id = ? AND member_id = ?").bind(row.id, memberId).run();
        await env.DB.prepare("DELETE FROM social_brands WHERE id = ? AND member_id = ?").bind(row.id, memberId).run();
        return fail(saved.error.status, saved.error.code, saved.error.message);
      }
    }

    const detail = await brandDetailPayload(env, memberId, row.id);
    return json(
      { ok: true, item: detail.item, dna: detail.dna, sources: detail.sources, products: detail.products },
      201
    );
  }

  if (path === "/api/member/social/brands/schema" && method === "GET") {
    return json({
      ok: true,
      schema_version: BRAND_DNA_SCHEMA_VERSION,
      modules: BRAND_DNA_MODULES,
      statuses: BRAND_DNA_STATUSES,
      status_labels: BRAND_DNA_STATUS_LABELS,
      source_types: BRAND_DNA_SOURCE_TYPES,
      source_labels: BRAND_DNA_SOURCE_LABELS,
      task_module_map: BRAND_DNA_TASK_MODULE_MAP,
      level_labels: BRAND_DNA_LEVEL_LABELS,
    });
  }

  if (path === "/api/member/social/brands/import/preview" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = await readJson(request);
    if (!body || !body.data) return fail(400, "invalid_body", "请提供要导入的 JSON 数据。");
    const preview = previewImport(body.data, { default_status: body.default_status });
    const brands = [];
    for (const item of preview.brands) {
      let matched = null;
      try {
        matched = await env.DB.prepare(
          "SELECT id, name FROM social_brands WHERE member_id = ? AND status != 'deleted' AND lower(name) = lower(?) LIMIT 1"
        )
          .bind(memberId, item.name)
          .first();
      } catch {
        matched = null;
      }
      brands.push({
        ...item,
        matched_brand_id: matched ? matched.id : null,
        matched_brand_name: matched ? matched.name : "",
        _fields: undefined,
        _sources: undefined,
      });
    }
    return json({ ...preview, brands });
  }

  if (path === "/api/member/social/brands/import" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = await readJson(request);
    if (!body || !body.data) return fail(400, "invalid_body", "请提供要导入的 JSON 数据。");
    const preview = previewImport(body.data, { default_status: body.default_status });
    if (!preview.ok) return fail(400, "invalid_import", preview.errors[0] || "导入数据格式不正确。");
    const index = Math.max(0, parseInt(body.brand_index, 10) || 0);
    const entry = preview.brands[index];
    if (!entry) return fail(400, "invalid_import", "未找到要导入的品牌数据。");
    if (entry.errors && entry.errors.length) return fail(400, "invalid_import", entry.errors[0]);
    const now = nowIso();
    let brandRow = null;
    let isNew = false;
    const target = body.target == null ? "new" : String(body.target);
    if (target && target !== "new") {
      const targetId = parseInt(target, 10) || 0;
      brandRow = await env.DB.prepare(
        "SELECT * FROM social_brands WHERE id = ? AND member_id = ? AND status != 'deleted'"
      )
        .bind(targetId, memberId)
        .first();
      if (!brandRow) return fail(404, "not_found", "要更新的品牌不存在。");
    } else {
      const value = (key) => {
        const field = entry._fields[key];
        const raw = field ? field.value : "";
        return Array.isArray(raw) ? raw.join(", ") : String(raw == null ? "" : raw);
      };
      const normalized = normalizeBrandInput({
        name: entry.name,
        official_url: entry.official_url || value("basic.official_url"),
        industry: value("basic.industry"),
        positioning: value("positioning.positioning"),
        brand_story: value("basic.intro"),
        target_audience: value("audience.summary"),
        tone: value("voice.tone"),
        keywords: value("voice.keywords"),
        banned_words: value("voice.banned"),
        brand_colors: value("visual.primary_colors"),
        social_accounts: value("basic.social_accounts"),
        notes: value("basic.notes"),
        status: "active",
      });
      if (normalized.error) return fail(400, "invalid_input", normalized.error);
      const v = normalized.value;
      brandRow = await env.DB.prepare(
        `INSERT INTO social_brands
          (member_id, name, official_url, industry, positioning, brand_story, target_audience, tone,
           keywords, banned_words, brand_colors, social_accounts, notes, status,
           source_url, source_status, source_fetched_at, source_snapshot, source_error,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`
      )
        .bind(
          memberId, v.name, v.official_url, v.industry, v.positioning, v.brand_story,
          v.target_audience, v.tone, v.keywords, v.banned_words, v.brand_colors,
          v.social_accounts, v.notes, v.status, v.source_url, v.source_status,
          v.source_fetched_at, v.source_snapshot, v.source_error, now, now
        )
        .first();
      isNew = true;
      logEvent("brand", brandRow.id, "import", null, v.name);
    }

    const sourceIdMap = new Map();
    const importedSources = [];
    for (const source of entry._sources || []) {
      let id = source.id;
      const existing = await env.DB.prepare(
        "SELECT brand_id, member_id FROM social_brand_sources WHERE id = ?"
      )
        .bind(id)
        .first();
      if (existing && (Number(existing.brand_id) !== Number(brandRow.id) || Number(existing.member_id) !== Number(memberId))) {
        const nextId = crypto.randomUUID();
        sourceIdMap.set(id, nextId);
        id = nextId;
      }
      importedSources.push({ ...source, id });
    }
    const incomingFields = {};
    for (const [key, field] of Object.entries(entry._fields || {})) {
      incomingFields[key] = {
        ...field,
        source_ids: (field.source_ids || []).map((id) => sourceIdMap.get(id) || id),
      };
    }
    const existingState = isNew
      ? { fields: ensureAllDnaFields({}), sources: [], meta: {} }
      : await loadBrandDnaState(env, memberId, brandRow.id, brandRow);
    const merged = mergeImportFields(existingState.fields, incomingFields, body.mode === "overwrite" ? "overwrite" : "merge");
    const allSources = [...existingState.sources];
    for (const source of importedSources) {
      if (!allSources.some((s) => s.id === source.id)) allSources.push(source);
    }
    const saved = await saveBrandDnaState(
      env,
      memberId,
      brandRow.id,
      { fields: merged.fields, sources: allSources },
      brandRow,
      now
    );
    if (saved.error) {
      if (isNew) {
        await env.DB.prepare("DELETE FROM social_brand_sources WHERE brand_id = ? AND member_id = ?").bind(brandRow.id, memberId).run();
        await env.DB.prepare("DELETE FROM social_brand_dna WHERE brand_id = ? AND member_id = ?").bind(brandRow.id, memberId).run();
        await env.DB.prepare("DELETE FROM social_brands WHERE id = ? AND member_id = ?").bind(brandRow.id, memberId).run();
      }
      return fail(saved.error.status, saved.error.code, saved.error.message);
    }
    const detail = await brandDetailPayload(env, memberId, brandRow.id);
    return json({
      ok: true,
      mode: body.mode === "overwrite" ? "overwrite" : "merge",
      updated: merged.updated.length,
      skipped: merged.skipped.length,
      item: detail.item,
      dna: detail.dna,
      sources: detail.sources,
      products: detail.products,
    });
  }

  if (path === "/api/member/social/brands/export" && method === "GET") {
    const idsParam = clampText(url.searchParams.get("ids"), 500);
    let rows;
    if (idsParam) {
      const ids = idsParam.split(",").map((v) => parseInt(v, 10)).filter((v) => v > 0).slice(0, 50);
      if (!ids.length) return fail(400, "invalid_ids", "请提供要导出的品牌 ID。");
      rows = (
        await env.DB.prepare(
          `SELECT * FROM social_brands
            WHERE member_id = ? AND status != 'deleted' AND id IN (${ids.map(() => "?").join(",")})
            ORDER BY updated_at DESC`
        )
          .bind(memberId, ...ids)
          .all()
      ).results || [];
    } else {
      rows = (
        await env.DB.prepare(
          "SELECT * FROM social_brands WHERE member_id = ? AND status != 'deleted' ORDER BY updated_at DESC LIMIT 50"
        )
          .bind(memberId)
          .all()
      ).results || [];
    }
    const brands = [];
    for (const row of rows) {
      const state = await loadBrandDnaState(env, memberId, row.id, row);
      const products = (
        await env.DB.prepare(
          `SELECT id, title, category, price, currency, product_url, series, materials, crafts, dimensions, weight
             FROM social_products
            WHERE member_id = ? AND brand_id = ? AND status = 'active'
            ORDER BY updated_at DESC`
        )
          .bind(memberId, row.id)
          .all()
      ).results || [];
      brands.push(exportBrandArchive({
        brand: row,
        fields: state.fields,
        sources: state.sources,
        products,
        meta: { level: state.stats.level, level_label: state.stats.level_label, stats: state.stats },
      }));
    }
    return json({
      ok: true,
      schema_version: BRAND_DNA_SCHEMA_VERSION,
      exported_at: nowIso(),
      brands,
    });
  }

  const brandKnowledgeMatch = path.match(/^\/api\/member\/social\/brands\/(\d+)\/knowledge$/);
  if (brandKnowledgeMatch && method === "GET") {
    const id = parseInt(brandKnowledgeMatch[1], 10);
    const row = await env.DB.prepare(
      "SELECT * FROM social_brands WHERE id = ? AND member_id = ? AND status != 'deleted'"
    )
      .bind(id, memberId)
      .first();
    if (!row) return fail(404, "not_found", "品牌不存在。");
    const state = await loadBrandDnaState(env, memberId, id, row);
    const fields = brandKnowledgeFilter(state.fields, url);
    const includeProducts = ["1", "true"].includes(String(url.searchParams.get("include_products") || ""));
    const products = includeProducts
      ? (
          await env.DB.prepare(
            `SELECT id, title, category, price, currency, product_url, description, selling_points,
                    series, materials, crafts, dimensions, weight, notes, updated_at
               FROM social_products
              WHERE member_id = ? AND brand_id = ? AND status = 'active'
              ORDER BY updated_at DESC`
          )
            .bind(memberId, id)
            .all()
        ).results || []
      : [];
    const usedSourceIds = new Set();
    for (const field of Object.values(fields)) {
      for (const sid of field.source_ids || []) usedSourceIds.add(sid);
    }
    const sources = state.sources.filter((s) => usedSourceIds.has(s.id));
    const stats = dnaStats(state.fields);
    const payload = {
      ok: true,
      brand: { id: row.id, name: row.name },
      fields,
      stats,
      level: stats.level,
      level_label: stats.level_label,
      sources,
      products,
    };
    if (String(url.searchParams.get("format") || "") === "prompt") {
      const task = clampText(url.searchParams.get("task"), 40);
      const modulesParam = clampText(url.searchParams.get("modules"), 300);
      payload.prompt = brandKnowledgePrompt(fields, products, {
        task: task || undefined,
        modules: modulesParam ? modulesParam.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      });
    }
    return json(payload);
  }

  const brandProductsMatch = path.match(/^\/api\/member\/social\/brands\/(\d+)\/products$/);
  if (brandProductsMatch && method === "GET") {
    const id = parseInt(brandProductsMatch[1], 10);
    const brandRow = await env.DB.prepare(
      "SELECT id FROM social_brands WHERE id = ? AND member_id = ? AND status != 'deleted'"
    )
      .bind(id, memberId)
      .first();
    if (!brandRow) return fail(404, "not_found", "品牌不存在。");
    const products = await env.DB.prepare(
      `SELECT id, title, category, price, currency, product_url, series, materials, crafts, dimensions, weight, updated_at
         FROM social_products
        WHERE member_id = ? AND brand_id = ? AND status = 'active'
        ORDER BY updated_at DESC`
    )
      .bind(memberId, id)
      .all();
    return json({ ok: true, items: products.results || [] });
  }

  const brandMatch = path.match(/^\/api\/member\/social\/brands\/(\d+)$/);
  if (brandMatch) {
    const id = parseInt(brandMatch[1], 10);
    if (method === "GET") {
      const detail = await brandDetailPayload(env, memberId, id);
      if (!detail) return fail(404, "not_found", "品牌不存在。");
      return json({
        ok: true,
        item: detail.item,
        dna: detail.dna,
        sources: detail.sources,
        products: detail.products,
      });
    }
    if (method === "PATCH" || method === "POST") {
      const guard = writeGuard();
      if (guard) return guard;
      const existing = await env.DB.prepare(
        "SELECT * FROM social_brands WHERE id = ? AND member_id = ? AND status != 'deleted'"
      ).bind(id, memberId).first();
      if (!existing) return fail(404, "not_found", "品牌不存在。");
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");
      const merged = {};
      [
        "name", "official_url", "industry", "positioning", "brand_story", "target_audience", "tone",
        "keywords", "banned_words", "brand_colors", "social_accounts", "notes", "status",
        "source_url", "source_status", "source_fetched_at", "source_snapshot", "source_error",
      ].forEach((key) => {
        merged[key] = body[key] !== undefined ? body[key] : existing[key];
      });
      const normalized = normalizeBrandInput(merged);
      if (normalized.error) return fail(400, "invalid_input", normalized.error);
      const v = normalized.value;
      const row = await env.DB.prepare(
        `UPDATE social_brands SET
          name = ?, official_url = ?, industry = ?, positioning = ?, brand_story = ?,
          target_audience = ?, tone = ?, keywords = ?, banned_words = ?, brand_colors = ?,
          social_accounts = ?, notes = ?, status = ?,
          source_url = ?, source_status = ?, source_fetched_at = ?, source_snapshot = ?, source_error = ?,
          updated_at = ?
         WHERE id = ? AND member_id = ? AND status != 'deleted'
         RETURNING *`
      )
        .bind(
          v.name,
          v.official_url,
          v.industry,
          v.positioning,
          v.brand_story,
          v.target_audience,
          v.tone,
          v.keywords,
          v.banned_words,
          v.brand_colors,
          v.social_accounts,
          v.notes,
          v.status,
          v.source_url,
          v.source_status,
          v.source_fetched_at,
          v.source_snapshot,
          v.source_error,
          nowIso(),
          id,
          memberId
        )
        .first();
      logEvent("brand", id, "update", existing.name, v.name);

      const dnaInput = body.dna && typeof body.dna === "object" ? body.dna : null;
      if (!dnaInput) {
        const synced = await syncLegacyFieldsToDna(env, memberId, id, existing, row, nowIso());
        if (synced.error) return fail(synced.error.status, synced.error.code, synced.error.message);
      }
      if (dnaInput || Array.isArray(body.sources)) {
        const saved = await saveBrandDnaState(
          env,
          memberId,
          id,
          {
            fields: dnaInput ? (dnaInput.fields || dnaInput) : undefined,
            sources: body.sources,
          },
          row,
          nowIso()
        );
        if (saved.error) return fail(saved.error.status, saved.error.code, saved.error.message);
      }

      const detail = await brandDetailPayload(env, memberId, id);
      return json({
        ok: true,
        item: detail.item,
        dna: detail.dna,
        sources: detail.sources,
        products: detail.products,
      });
    }
    if (method === "DELETE") {
      const guard = writeGuard();
      if (guard) return guard;
      const existing = await env.DB.prepare(
        "SELECT * FROM social_brands WHERE id = ? AND member_id = ? AND status != 'deleted'"
      ).bind(id, memberId).first();
      if (!existing) return fail(404, "not_found", "品牌不存在。");
      const usedRow = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM social_products WHERE member_id = ? AND brand_id = ? AND status = 'active'"
      ).bind(memberId, id).first();
      const used = Number(usedRow ? usedRow.n : 0);
      if (used > 0) {
        return fail(409, "brand_in_use", `该品牌下还有 ${used} 个产品，请先解除产品关联后再删除品牌。`);
      }
      await env.DB.prepare(
        "UPDATE social_brands SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ? AND member_id = ?"
      ).bind(nowIso(), nowIso(), id, memberId).run();
      logEvent("brand", id, "delete", existing.name, null);
      return json({ ok: true });
    }
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  /* ---------------- 产品资料 ---------------- */
  if (path === "/api/member/social/products" && method === "GET") {
    const q = clampText(url.searchParams.get("q"), 100);
    const category = clampText(url.searchParams.get("category"), 40);
    const page = asPositiveInt(url.searchParams.get("page"), 1, 100000);
    const pageSize = asPositiveInt(url.searchParams.get("page_size"), 12, 50);

    const where = ["p.member_id = ?", "p.status = 'active'"];
    const args = [memberId];
    if (q) {
      where.push("(p.title LIKE ? OR p.description LIKE ? OR p.selling_points LIKE ? OR p.keywords LIKE ? OR p.target_audience LIKE ? OR b.name LIKE ?)");
      const like = `%${q}%`;
      args.push(like, like, like, like, like, like);
    }
    if (category) {
      where.push("p.category = ?");
      args.push(category);
    }
    const brandId = asPositiveInt(url.searchParams.get("brand_id"), 0);
    if (brandId) {
      where.push("p.brand_id = ?");
      args.push(brandId);
    }
    const whereSql = where.join(" AND ");

    const totalRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM social_products p
         LEFT JOIN social_brands b ON b.id = p.brand_id AND b.member_id = p.member_id
        WHERE ${whereSql}`
    )
      .bind(...args)
      .first();
    const total = Number(totalRow ? totalRow.n : 0);
    const rows = await env.DB.prepare(
      `SELECT p.*, b.name AS brand_title
         FROM social_products p
         LEFT JOIN social_brands b ON b.id = p.brand_id AND b.member_id = p.member_id AND b.status = 'active'
        WHERE ${whereSql} ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`
    )
      .bind(...args, pageSize, (page - 1) * pageSize)
      .all();

    const categoryRows = await env.DB.prepare(
      "SELECT DISTINCT category FROM social_products WHERE member_id = ? AND status = 'active' AND category IS NOT NULL AND TRIM(category) != '' ORDER BY category"
    ).bind(memberId).all();

    return json({
      ok: true,
      items: (rows.results || []).map(productDto),
      total,
      page,
      page_size: pageSize,
      categories: (categoryRows.results || []).map((r) => r.category),
    });
  }

  if (path === "/api/member/social/products" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const normalized = normalizeProductInput(body);
    if (normalized.error) return fail(400, "invalid_input", normalized.error);
    const v = normalized.value;
    const brandId = await resolveBrandId(v.brand_id);
    if (brandId === null) return fail(404, "not_found", "关联的品牌不存在。");
    const now = nowIso();
    const row = await env.DB.prepare(
      `INSERT INTO social_products
        (member_id, brand_id, title, category, series, materials, crafts, dimensions, weight, description, selling_points, target_customer, target_market, target_audience, keywords, price, currency, product_url, notes, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
       RETURNING *`
    )
      .bind(
        memberId,
        brandId || null,
        v.title,
        v.category,
        v.series,
        v.materials,
        v.crafts,
        v.dimensions,
        v.weight,
        v.description,
        v.selling_points,
        v.target_customer,
        v.target_market,
        v.target_audience,
        v.keywords,
        v.price,
        v.currency,
        v.product_url,
        v.notes,
        now,
        now
      )
      .first();
    logEvent("product", row.id, "create", null, v.title);
    return json({ ok: true, item: productDto(row) }, 201);
  }

  const productMatch = path.match(/^\/api\/member\/social\/products\/(\d+)$/);
  if (productMatch) {
    const id = parseInt(productMatch[1], 10);
    if (method === "GET") {
      const row = await env.DB.prepare(
        `SELECT p.*, b.name AS brand_title
           FROM social_products p
           LEFT JOIN social_brands b ON b.id = p.brand_id AND b.member_id = p.member_id AND b.status = 'active'
          WHERE p.id = ? AND p.member_id = ? AND p.status = 'active'`
      ).bind(id, memberId).first();
      if (!row) return fail(404, "not_found", "产品不存在。");
      return json({ ok: true, item: productDto(row) });
    }
    if (method === "PATCH" || method === "POST") {
      const guard = writeGuard();
      if (guard) return guard;
      const existing = await env.DB.prepare(
        "SELECT * FROM social_products WHERE id = ? AND member_id = ? AND status = 'active'"
      ).bind(id, memberId).first();
      if (!existing) return fail(404, "not_found", "产品不存在。");
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");
      // 局部更新：未提交字段沿用数据库原值，避免误清空其他资料
      const mergedProduct = {};
      ["title", "category", "series", "materials", "crafts", "dimensions", "weight", "description", "selling_points", "target_customer", "target_market", "target_audience", "keywords", "price", "currency", "product_url", "notes", "brand_id"].forEach((key) => {
        mergedProduct[key] = body[key] !== undefined ? body[key] : existing[key];
      });
      const normalized = normalizeProductInput(mergedProduct);
      if (normalized.error) return fail(400, "invalid_input", normalized.error);
      const v = normalized.value;
      const brandId = await resolveBrandId(v.brand_id);
      if (brandId === null) return fail(404, "not_found", "关联的品牌不存在。");
      const now = nowIso();
      const row = await env.DB.prepare(
        `UPDATE social_products SET
          brand_id = ?, title = ?, category = ?, series = ?, materials = ?, crafts = ?, dimensions = ?, weight = ?,
          description = ?, selling_points = ?, target_customer = ?,
          target_market = ?, target_audience = ?, keywords = ?, price = ?, currency = ?,
          product_url = ?, notes = ?, updated_at = ?
         WHERE id = ? AND member_id = ? AND status = 'active'
         RETURNING *`
      )
        .bind(
          brandId || null,
          v.title,
          v.category,
          v.series,
          v.materials,
          v.crafts,
          v.dimensions,
          v.weight,
          v.description,
          v.selling_points,
          v.target_customer,
          v.target_market,
          v.target_audience,
          v.keywords,
          v.price,
          v.currency,
          v.product_url,
          v.notes,
          now,
          id,
          memberId
        )
        .first();
      logEvent("product", id, "update", existing.title, v.title);
      return json({ ok: true, item: productDto(row) });
    }
    if (method === "DELETE") {
      const guard = writeGuard();
      if (guard) return guard;
      const existing = await env.DB.prepare(
        "SELECT * FROM social_products WHERE id = ? AND member_id = ? AND status = 'active'"
      ).bind(id, memberId).first();
      if (!existing) return fail(404, "not_found", "产品不存在。");
      const usedRow = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM social_topics WHERE member_id = ? AND product_id = ? AND status != 'deleted'"
      ).bind(memberId, id).first();
      const used = Number(usedRow ? usedRow.n : 0);
      if (used > 0) {
        return fail(409, "product_in_use", `该产品下还有 ${used} 个选题，请先删除这些选题后再删除产品。`);
      }
      await env.DB.prepare(
        "UPDATE social_products SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ? AND member_id = ?"
      ).bind(nowIso(), nowIso(), id, memberId).run();
      logEvent("product", id, "delete", existing.title, null);
      return json({ ok: true });
    }
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  /* ---------------- 选题提示词预览 ---------------- */
  if (path === "/api/member/social/topics/prompt" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const normalized = normalizeTopicInput(body);
    if (normalized.error) return fail(400, "invalid_input", normalized.error);
    let product = null;
    if (normalized.value.product_id) {
      product = await env.DB.prepare(
        "SELECT * FROM social_products WHERE id = ? AND member_id = ? AND status = 'active'"
      ).bind(normalized.value.product_id, memberId).first();
      if (!product) return fail(404, "not_found", "产品不存在。");
    }
    let brand = null;
    if (product) {
      const brandRow = await loadBrandForProduct(product);
      brand = await brandDtoWithDna(env, memberId, brandRow);
    } else if (body.brand_id) {
      const brandRow = await env.DB.prepare(
        "SELECT * FROM social_brands WHERE id = ? AND member_id = ? AND status = 'active'"
      ).bind(asPositiveInt(body.brand_id, 0), memberId).first();
      if (brandRow) brand = await brandDtoWithDna(env, memberId, brandRow);
    }
    const selection = Array.isArray(body.trend_links) ? body.trend_links : Array.isArray(body.trend_items) ? body.trend_items : [];
    let trendRefs = [];
    if (selection.length) {
      const brandId = product && product.brand_id ? Number(product.brand_id) : asPositiveInt(body.brand_id, 0);
      const resolved = await resolveTrendItems(selection, brandId);
      if (resolved.error) return fail(404, "not_found", resolved.error);
      trendRefs = resolved.items;
    }
    const prompt = buildTopicPrompt(product ? productDto(product) : null, normalized.value, brand, trendRefs);
    return json({ ok: true, prompt });
  }

  /* ---------------- 选题 ---------------- */
  if (path === "/api/member/social/topics" && method === "GET") {
    const q = clampText(url.searchParams.get("q"), 100);
    const status = clampText(url.searchParams.get("status"), 20);
    const productId = asPositiveInt(url.searchParams.get("product_id"), 0);
    const platform = clampText(url.searchParams.get("platform"), 20);
    const page = asPositiveInt(url.searchParams.get("page"), 1, 100000);
    const pageSize = asPositiveInt(url.searchParams.get("page_size"), 20, 50);

    const where = ["t.member_id = ?", "t.status != 'deleted'"];
    const args = [memberId];
    if (q) {
      where.push("(t.title LIKE ? OR t.direction LIKE ? OR t.ai_result LIKE ? OR t.product_title LIKE ?)");
      const like = `%${q}%`;
      args.push(like, like, like, like);
    }
    if (status && TOPIC_STATUSES.includes(status)) {
      where.push("t.status = ?");
      args.push(status);
    }
    if (productId) {
      where.push("t.product_id = ?");
      args.push(productId);
    }
    if (platform && SOCIAL_PLATFORMS.includes(platform)) {
      where.push("t.platforms LIKE ?");
      args.push(`%"${platform}"%`);
    }
    const whereSql = where.join(" AND ");

    const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM social_topics t WHERE ${whereSql}`)
      .bind(...args)
      .first();
    const total = Number(totalRow ? totalRow.n : 0);
    const rows = await env.DB.prepare(
      `SELECT t.*, p.title AS live_product_title
         FROM social_topics t
         LEFT JOIN social_products p ON p.id = t.product_id AND p.member_id = t.member_id AND p.status = 'active'
        WHERE ${whereSql}
        ORDER BY t.updated_at DESC
        LIMIT ? OFFSET ?`
    )
      .bind(...args, pageSize, (page - 1) * pageSize)
      .all();

    const items = (rows.results || []).map((row) => {
      const dto = topicDto(row);
      dto.product_title = row.live_product_title || row.product_title || "";
      return dto;
    });
    await attachTopicTrendRefs(items);

    return json({ ok: true, items, total, page, page_size: pageSize });
  }

  if (path === "/api/member/social/topics" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const normalized = normalizeTopicInput(body);
    if (normalized.error) return fail(400, "invalid_input", normalized.error);
    const v = normalized.value;
    let productTitle = "";
    let product = null;
    if (v.product_id) {
      product = await env.DB.prepare(
        "SELECT id, title, brand_id FROM social_products WHERE id = ? AND member_id = ? AND status = 'active'"
      ).bind(v.product_id, memberId).first();
      if (!product) return fail(404, "not_found", "产品不存在。");
      productTitle = product.title;
    }
    const now = nowIso();
    const row = await env.DB.prepare(
      `INSERT INTO social_topics
        (member_id, product_id, product_title, title, direction, platforms, content_type, content_category, content_format,
         audience, goal, prompt_text, ai_result, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
      .bind(
        memberId,
        v.product_id || null,
        productTitle,
        v.title,
        v.direction,
        JSON.stringify(v.platforms),
        v.content_type,
        v.content_category,
        v.content_format,
        v.audience,
        v.goal,
        v.prompt_text,
        v.ai_result,
        v.status,
        now,
        now
      )
      .first();
    const selection = Array.isArray(body.trend_links) ? body.trend_links : Array.isArray(body.trend_items) ? body.trend_items : [];
    let savedRefs = [];
    if (selection.length) {
      const brandId = product && product.brand_id ? Number(product.brand_id) : asPositiveInt(body.brand_id, 0);
      const resolved = await resolveTrendItems(selection, brandId);
      if (resolved.error) {
        await env.DB.prepare(
          "UPDATE social_topics SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ? AND member_id = ?"
        ).bind(nowIso(), nowIso(), row.id, memberId).run();
        return fail(404, "not_found", resolved.error);
      }
      const brandRow = brandId
        ? await env.DB.prepare("SELECT name FROM social_brands WHERE id = ? AND member_id = ?")
            .bind(brandId, memberId)
            .first()
        : null;
      await insertTopicTrendLinks(row.id, resolved.items, brandRow ? brandRow.name : "");
      savedRefs = resolved.items.map((item) => trendSnapshot(item, brandRow ? brandRow.name : ""));
    }
    logEvent("topic", row.id, "create", null, v.title);
    const item = topicDto(row);
    item.trend_refs = savedRefs;
    return json({ ok: true, item }, 201);
  }

  const generatePostsMatch = path.match(/^\/api\/member\/social\/topics\/(\d+)\/generate-posts$/);
  if (generatePostsMatch && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const topicId = parseInt(generatePostsMatch[1], 10);
    const body = (await readJson(request)) || {};
    const topic = await env.DB.prepare(
      "SELECT * FROM social_topics WHERE id = ? AND member_id = ? AND status != 'deleted'"
    ).bind(topicId, memberId).first();
    if (!topic) return fail(404, "not_found", "选题不存在。");

    const requested = body.platforms ? parsePlatforms(body.platforms) : parsePlatforms(topic.platforms);
    const platforms = requested.length ? requested : SOCIAL_PLATFORMS.slice();
    const product = topic.product_id
      ? await env.DB.prepare(
          "SELECT * FROM social_products WHERE id = ? AND member_id = ? AND status != 'deleted'"
        ).bind(topic.product_id, memberId).first()
      : null;
    const refreshDrafts = body.refresh_drafts === true || body.refresh_drafts === "true";
    const brandRow = await loadBrandForProduct(product);
    const brand = await brandDtoWithDna(env, memberId, brandRow);
    const trendRefs = await loadTopicTrendRefs(topicId);
    const created = [];
    const filled = [];
    const refreshed = [];
    const skipped = [];
    for (const platform of platforms) {
      const existing = await env.DB.prepare(
        "SELECT id, caption, prompt_text, status FROM social_posts WHERE member_id = ? AND topic_id = ? AND platform = ? AND status != 'deleted'"
      ).bind(memberId, topicId, platform).first();
      if (existing) {
        // 正文为空自动补齐；勾选重新生成时，仅覆盖“草稿”状态的正文
        const canFill = !String(existing.caption || "").trim();
        const canRefresh = refreshDrafts && existing.status === "draft";
        if (canFill || canRefresh) {
          const draftPost = { platform, content_type: topic.content_type || "post", title: topic.title };
          const draftCaption = buildPlatformDraft(platform, product, topic);
          const draftPrompt = canRefresh
            ? buildCopyPrompt(product, topic, draftPost, "", brand, trendRefs)
            : String(existing.prompt_text || "").trim()
              ? existing.prompt_text
              : buildCopyPrompt(product, topic, draftPost, "", brand, trendRefs);
          await env.DB.prepare(
            "UPDATE social_posts SET caption = ?, prompt_text = ?, updated_at = ? WHERE id = ? AND member_id = ?"
          ).bind(draftCaption, draftPrompt, nowIso(), existing.id, memberId).run();
          (canFill ? filled : refreshed).push({ platform, post_id: existing.id });
        } else {
          skipped.push({ platform, post_id: existing.id });
        }
        continue;
      }
      try {
        const draftPost = { platform, content_type: topic.content_type || "post", title: topic.title };
        const draftCaption = buildPlatformDraft(platform, product, topic);
        const draftPrompt = buildCopyPrompt(product, topic, draftPost, "", brand, trendRefs);
        const row = await env.DB.prepare(
          `INSERT INTO social_posts
            (member_id, topic_id, product_id, platform, content_type, content_category, content_format,
             title, caption, hashtags, cta, media_brief, prompt_text, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', ?, 'draft', ?, ?)
           RETURNING id`
        )
          .bind(
            memberId,
            topicId,
            topic.product_id || null,
            platform,
            topic.content_type || "post",
            topic.content_category || "",
            topic.content_format || CONTENT_FORMAT_BY_TYPE[topic.content_type || "post"] || "other",
            topic.title,
            draftCaption,
            draftPrompt,
            nowIso(),
            nowIso()
          )
          .first();
        created.push(row.id);
        logEvent("post", row.id, "create", null, platform);
      } catch (err) {
        if (String(err && err.message).includes("UNIQUE")) {
          const again = await env.DB.prepare(
            "SELECT id FROM social_posts WHERE member_id = ? AND topic_id = ? AND platform = ? AND status != 'deleted'"
          ).bind(memberId, topicId, platform).first();
          skipped.push({ platform, post_id: again ? again.id : null });
        } else {
          throw err;
        }
      }
    }
    return json({ ok: true, created, filled, refreshed, skipped, platforms });
  }

  const topicStatusMatch = path.match(/^\/api\/member\/social\/topics\/(\d+)\/status$/);
  if (topicStatusMatch && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const id = parseInt(topicStatusMatch[1], 10);
    const body = await readJson(request);
    const status = String((body && body.status) || "").trim();
    if (!TOPIC_STATUSES.includes(status)) return fail(400, "invalid_status", "选题状态不正确。");
    const existing = await env.DB.prepare(
      "SELECT * FROM social_topics WHERE id = ? AND member_id = ? AND status != 'deleted'"
    ).bind(id, memberId).first();
    if (!existing) return fail(404, "not_found", "选题不存在。");
    await env.DB.prepare(
      "UPDATE social_topics SET status = ?, updated_at = ? WHERE id = ? AND member_id = ?"
    ).bind(status, nowIso(), id, memberId).run();
    logEvent("topic", id, "status", existing.status, status);
    return json({ ok: true });
  }

  const topicMatch = path.match(/^\/api\/member\/social\/topics\/(\d+)$/);
  if (topicMatch) {
    const id = parseInt(topicMatch[1], 10);
    if (method === "GET") {
      const row = await env.DB.prepare(
        "SELECT * FROM social_topics WHERE id = ? AND member_id = ? AND status != 'deleted'"
      ).bind(id, memberId).first();
      if (!row) return fail(404, "not_found", "选题不存在。");
      const item = topicDto(row);
      item.trend_refs = await loadTopicTrendRefs(id);
      return json({ ok: true, item });
    }
    if (method === "PATCH" || method === "POST") {
      const guard = writeGuard();
      if (guard) return guard;
      const existing = await env.DB.prepare(
        "SELECT * FROM social_topics WHERE id = ? AND member_id = ? AND status != 'deleted'"
      ).bind(id, memberId).first();
      if (!existing) return fail(404, "not_found", "选题不存在。");
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");
      // 局部更新：未提交字段沿用数据库原值，避免误清空产品关联与其他内容
      const mergedTopic = {
        product_id: body.product_id !== undefined ? body.product_id : existing.product_id,
        title: body.title !== undefined ? body.title : existing.title,
        direction: body.direction !== undefined ? body.direction : existing.direction,
        platforms: body.platforms !== undefined ? body.platforms : parsePlatforms(existing.platforms),
        content_type: body.content_type !== undefined ? body.content_type : existing.content_type,
        content_category: body.content_category !== undefined ? body.content_category : existing.content_category,
        content_format: body.content_format !== undefined ? body.content_format : existing.content_format,
        audience: body.audience !== undefined ? body.audience : existing.audience,
        goal: body.goal !== undefined ? body.goal : existing.goal,
        prompt_text: body.prompt_text !== undefined ? body.prompt_text : existing.prompt_text,
        ai_result: body.ai_result !== undefined ? body.ai_result : existing.ai_result,
        status: body.status !== undefined ? body.status : existing.status,
      };
      const normalized = normalizeTopicInput(mergedTopic);
      if (normalized.error) return fail(400, "invalid_input", normalized.error);
      const v = normalized.value;
      let productTitle = "";
      if (v.product_id) {
        const product = await env.DB.prepare(
          "SELECT id, title FROM social_products WHERE id = ? AND member_id = ? AND status = 'active'"
        ).bind(v.product_id, memberId).first();
        if (!product) return fail(404, "not_found", "产品不存在。");
        productTitle = product.title;
      }
      const row = await env.DB.prepare(
        `UPDATE social_topics SET
          product_id = ?, product_title = ?, title = ?, direction = ?, platforms = ?, content_type = ?,
          content_category = ?, content_format = ?,
          audience = ?, goal = ?, prompt_text = ?, ai_result = ?, status = ?, updated_at = ?
         WHERE id = ? AND member_id = ? AND status != 'deleted'
         RETURNING *`
      )
        .bind(
          v.product_id || null,
          productTitle,
          v.title,
          v.direction,
          JSON.stringify(v.platforms),
          v.content_type,
          v.content_category,
          v.content_format,
          v.audience,
          v.goal,
          v.prompt_text,
          v.ai_result,
          v.status,
          nowIso(),
          id,
          memberId
        )
        .first();
      const selection = Array.isArray(body.trend_links) ? body.trend_links : Array.isArray(body.trend_items) ? body.trend_items : null;
      if (selection) {
        let brandId = asPositiveInt(body.brand_id, 0);
        if (v.product_id) {
          const productRow = await env.DB.prepare(
            "SELECT brand_id FROM social_products WHERE id = ? AND member_id = ?"
          ).bind(v.product_id, memberId).first();
          brandId = productRow && productRow.brand_id ? Number(productRow.brand_id) : 0;
        }
        const resolved = await resolveTrendItems(selection, brandId);
        if (resolved.error) return fail(404, "not_found", resolved.error);
        const brandRow = brandId
          ? await env.DB.prepare("SELECT name FROM social_brands WHERE id = ? AND member_id = ?").bind(brandId, memberId).first()
          : null;
        await replaceTopicTrendLinks(id, resolved.items, brandRow ? brandRow.name : "");
      }
      logEvent("topic", id, "update", existing.title, v.title);
      const item = topicDto(row);
      item.trend_refs = await loadTopicTrendRefs(id);
      return json({ ok: true, item });
    }
    if (method === "DELETE") {
      const guard = writeGuard();
      if (guard) return guard;
      const existing = await env.DB.prepare(
        "SELECT * FROM social_topics WHERE id = ? AND member_id = ? AND status != 'deleted'"
      ).bind(id, memberId).first();
      if (!existing) return fail(404, "not_found", "选题不存在。");
      await env.DB.prepare(
        "UPDATE social_topics SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ? AND member_id = ?"
      ).bind(nowIso(), nowIso(), id, memberId).run();
      logEvent("topic", id, "delete", existing.title, null);
      return json({ ok: true });
    }
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  /* ---------------- 创作资料整理（规则生成，不调用 AI） ---------------- */
  if (path === "/api/member/social/creative-brief" && method === "POST") {
    const body = (await readJson(request)) || {};
    const kind = String(body.kind || "").trim();
    if (!BRIEF_KINDS.includes(kind)) return fail(400, "invalid_kind", "创作类型必须是图片或视频。");

    let productId = asPositiveInt(body.product_id, 0);
    let topicId = asPositiveInt(body.topic_id, 0);
    let postId = asPositiveInt(body.post_id, 0);
    let brandId = asPositiveInt(body.brand_id, 0);
    let platform = clampText(body.platform, 20);
    if (platform && !SOCIAL_PLATFORMS.includes(platform)) {
      return fail(400, "invalid_platform", "平台不正确。");
    }

    let post = null;
    let topic = null;
    let product = null;

    if (postId) {
      post = await env.DB.prepare(
        "SELECT * FROM social_posts WHERE id = ? AND member_id = ? AND status != 'deleted'"
      ).bind(postId, memberId).first();
      if (!post) return fail(404, "not_found", "关联的平台文案不存在。");
      if (!topicId && post.topic_id) topicId = Number(post.topic_id);
      if (!productId && post.product_id) productId = Number(post.product_id);
      if (!platform) platform = post.platform;
    }
    if (topicId) {
      topic = await env.DB.prepare(
        "SELECT * FROM social_topics WHERE id = ? AND member_id = ? AND status != 'deleted'"
      ).bind(topicId, memberId).first();
      if (!topic) return fail(404, "not_found", "关联的选题不存在。");
      if (!productId && topic.product_id) productId = Number(topic.product_id);
    }
    if (productId) {
      product = await env.DB.prepare(
        "SELECT * FROM social_products WHERE id = ? AND member_id = ? AND status = 'active'"
      ).bind(productId, memberId).first();
      if (!product) return fail(404, "not_found", "关联的产品不存在。");
    }

    // 产品所属品牌优先；显式传入品牌时不允许跨品牌混用
    let brandRow = null;
    if (product && product.brand_id) {
      if (brandId && Number(product.brand_id) !== Number(brandId)) {
        return fail(400, "brand_mismatch", "所选产品不属于当前品牌，请重新选择。");
      }
      brandId = Number(product.brand_id);
    }
    if (brandId) {
      brandRow = await env.DB.prepare(
        "SELECT * FROM social_brands WHERE id = ? AND member_id = ? AND status = 'active'"
      ).bind(brandId, memberId).first();
      if (!brandRow) return fail(404, "not_found", "关联的品牌不存在。");
    }

    const brand = brandRow ? await brandDtoWithDna(env, memberId, brandRow) : null;
    const brief = buildCreativeBrief({
      kind,
      brand,
      product: product ? productDto(product) : null,
      topic: topic ? topicDto(topic) : null,
      post: post ? postDto(post) : null,
      platform,
      requirements: normalizeBriefRequirements(kind, body.requirements),
    });

    return json({
      ok: true,
      kind,
      brief,
      generated_at: nowIso(),
    });
  }

  /* ---------------- 市场趋势情报 ---------------- */
  const trendJsonList = (value) => {
    if (!value) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return String(value).split(/[,，]/).map((item) => item.trim()).filter(Boolean);
    }
  };
  const trendConditionsDto = (row) => ({
    id: row.id,
    brand_id: row.brand_id,
    industry: row.industry || "",
    niche: row.niche || "",
    product_types: trendJsonList(row.product_types),
    product_keywords: trendJsonList(row.product_keywords),
    countries: trendJsonList(row.countries),
    customer_segments: trendJsonList(row.customer_segments),
    platforms: trendJsonList(row.platforms),
    topics: trendJsonList(row.topics),
    keywords: trendJsonList(row.keywords),
    generated_at: row.generated_at || "",
    updated_at: row.updated_at || "",
  });
  const loadTrendBrand = async (value) => {
    const brandId = asPositiveInt(value, 0);
    if (!brandId) return null;
    return env.DB.prepare(
      "SELECT * FROM social_brands WHERE id = ? AND member_id = ? AND status = 'active'"
    ).bind(brandId, memberId).first();
  };
  const defaultTrendBrand = async () => {
    return env.DB.prepare(
      "SELECT * FROM social_brands WHERE member_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1"
    ).bind(memberId).first();
  };
  const buildTrendConditions = async (brandRow) => {
    const brand = await brandDtoWithDna(env, memberId, brandRow);
    const products = await env.DB.prepare(
      "SELECT * FROM social_products WHERE member_id = ? AND brand_id = ? AND status = 'active'"
    ).bind(memberId, brandRow.id).all();
    return buildCollectionConditions(brand, products.results || []);
  };
  const saveTrendConditions = async (brandRow, values, generatedAt) => {
    const now = nowIso();
    const row = await env.DB.prepare(
      `INSERT INTO social_trend_conditions
        (member_id, brand_id, industry, niche, product_types, product_keywords, countries,
         customer_segments, platforms, topics, keywords, generated_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(member_id, brand_id) DO UPDATE SET
         industry = excluded.industry,
         niche = excluded.niche,
         product_types = excluded.product_types,
         product_keywords = excluded.product_keywords,
         countries = excluded.countries,
         customer_segments = excluded.customer_segments,
         platforms = excluded.platforms,
         topics = excluded.topics,
         keywords = excluded.keywords,
         generated_at = excluded.generated_at,
         updated_at = excluded.updated_at
       RETURNING *`
    )
      .bind(
        memberId,
        brandRow.id,
        values.industry || "",
        values.niche || "",
        JSON.stringify(values.product_types || []),
        JSON.stringify(values.product_keywords || []),
        JSON.stringify(values.countries || []),
        JSON.stringify(values.customer_segments || []),
        JSON.stringify(values.platforms || []),
        JSON.stringify(values.topics || []),
        JSON.stringify(values.keywords || []),
        generatedAt || now,
        now,
        now
      )
      .first();
    return row;
  };
  const loadTrendConditions = async (brandRow, forceGenerate) => {
    const existing = await env.DB.prepare(
      "SELECT * FROM social_trend_conditions WHERE member_id = ? AND brand_id = ?"
    ).bind(memberId, brandRow.id).first();
    if (existing && !forceGenerate) return { row: existing, saved: true };
    const values = await buildTrendConditions(brandRow);
    const row = await saveTrendConditions(brandRow, values, nowIso());
    return { row, saved: true };
  };
  const trendDateExpr = (field) =>
    field === "published" ? "COALESCE(NULLIF(published_at, ''), collected_at)" : "collected_at";

  const queryTrends = async (scope, brandId, params) => {
    const page = asPositiveInt(params.get("page"), 1, 100000);
    const pageSize = asPositiveInt(params.get("page_size"), 12, 50);
    const q = clampText(params.get("q"), 100);
    const platform = clampText(params.get("platform"), 20);
    const country = clampText(params.get("country"), 80);
    const industry = clampText(params.get("industry"), 100);
    const contentFormat = clampText(params.get("content_format"), 40);
    const freshness = clampText(params.get("freshness"), 20);
    const dateFrom = clampText(params.get("date_from"), 20);
    const dateTo = clampText(params.get("date_to"), 20);
    const visibility = clampText(params.get("visibility"), 20);
    const dateField = params.get("date_field") === "published" ? "published" : "collected";
    const dateExpr = trendDateExpr(dateField);

    const where = ["t.status = 'active'"];
    const args = [];
    if (scope === "brand") {
      where.push("t.member_id = ?", "t.brand_id = ?", "t.source_type = 'automatic'");
      args.push(memberId, brandId);
    } else if (scope === "shared") {
      where.push("t.visibility = 'shared'", "t.source_type = 'manual'");
    } else {
      where.push("t.member_id = ?", "t.source_type = 'manual'");
      args.push(memberId);
      if (brandId) {
        where.push("t.brand_id = ?");
        args.push(brandId);
      }
      if (visibility === "shared" || visibility === "private") {
        where.push("t.visibility = ?");
        args.push(visibility);
      }
    }
    if (q) {
      where.push("(t.title LIKE ? OR t.summary LIKE ? OR t.hashtags LIKE ? OR t.note LIKE ? OR t.source_name LIKE ?)");
      const like = `%${q}%`;
      args.push(like, like, like, like, like);
    }
    if (platform && TREND_PLATFORMS.includes(platform)) {
      where.push("t.platform = ?");
      args.push(platform);
    }
    if (scope === "brand" && country) {
      where.push("t.country LIKE ?");
      args.push(`%${country}%`);
    }
    if (industry) {
      where.push("t.industry LIKE ?");
      args.push(`%${industry}%`);
    }
    if (contentFormat && CONTENT_FORMATS.includes(contentFormat)) {
      where.push("t.content_format = ?");
      args.push(contentFormat);
    }
    if (dateFrom) {
      where.push(`date(${dateExpr}) >= date(?)`);
      args.push(dateFrom);
    }
    if (dateTo) {
      where.push(`date(${dateExpr}) <= date(?)`);
      args.push(dateTo);
    }
    if (freshness === "recent") where.push(`date(${dateExpr}) >= date('now', '-7 day')`);
    if (freshness === "watch") where.push(`date(${dateExpr}) >= date('now', '-30 day') AND date(${dateExpr}) < date('now', '-7 day')`);
    if (freshness === "history") where.push(`date(${dateExpr}) < date('now', '-30 day')`);
    const whereSql = where.join(" AND ");

    const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM social_trends t WHERE ${whereSql}`)
      .bind(...args)
      .first();
    const total = Number(totalRow ? totalRow.n : 0);
    const rows = await env.DB.prepare(
      `SELECT t.*, b.name AS brand_name FROM social_trends t
         LEFT JOIN social_brands b ON b.id = t.brand_id AND b.member_id = t.member_id
        WHERE ${whereSql}
        ORDER BY ${dateExpr} DESC, t.id DESC LIMIT ? OFFSET ?`
    )
      .bind(...args, pageSize, (page - 1) * pageSize)
      .all();
    return {
      items: (rows.results || []).map((row) => trendDto(row, { shared: scope === "shared" })),
      total,
      page,
      page_size: pageSize,
    };
  };

  const trendFilterOptions = async (scope, brandId) => {
    const where = ["status = 'active'"];
    const args = [];
    if (scope === "brand") {
      where.push("member_id = ?", "brand_id = ?", "source_type = 'automatic'");
      args.push(memberId, brandId);
    } else if (scope === "shared") {
      where.push("visibility = 'shared'", "source_type = 'manual'");
    } else {
      where.push("member_id = ?", "source_type = 'manual'");
      args.push(memberId);
      if (brandId) {
        where.push("brand_id = ?");
        args.push(brandId);
      }
    }
    const rows = await env.DB.prepare(
      `SELECT DISTINCT platform, country, industry, content_format FROM social_trends WHERE ${where.join(" AND ")}`
    )
      .bind(...args)
      .all();
    const result = { platforms: [], countries: [], industries: [], content_formats: [] };
    for (const row of rows.results || []) {
      if (row.platform && !result.platforms.includes(row.platform)) result.platforms.push(row.platform);
      if (row.country && !result.countries.includes(row.country)) result.countries.push(row.country);
      if (row.industry && !result.industries.includes(row.industry)) result.industries.push(row.industry);
      if (row.content_format && !result.content_formats.includes(row.content_format)) result.content_formats.push(row.content_format);
    }
    return result;
  };

  if (path === "/api/member/social/trends/sources" && method === "GET") {
    return json({ ok: true, sources: resolveSourceRegistry(env), verified_at: "2026-12-06" });
  }

  if (path === "/api/member/social/trends/conditions" && method === "GET") {
    let brandRow = await loadTrendBrand(url.searchParams.get("brand_id"));
    if (!brandRow) brandRow = await defaultTrendBrand();
    if (!brandRow) return fail(400, "brand_required", "请先创建品牌档案。");
    const existing = await env.DB.prepare(
      "SELECT * FROM social_trend_conditions WHERE member_id = ? AND brand_id = ?"
    ).bind(memberId, brandRow.id).first();
    let conditions;
    let saved = false;
    if (existing) {
      conditions = trendConditionsDto(existing);
      saved = true;
    } else {
      conditions = await buildTrendConditions(brandRow);
    }
    const lastRun = await env.DB.prepare(
      "SELECT * FROM social_trend_runs WHERE member_id = ? AND brand_id = ? ORDER BY id DESC LIMIT 1"
    ).bind(memberId, brandRow.id).first();
    return json({
      ok: true,
      brand: { id: brandRow.id, name: brandRow.name },
      conditions,
      saved,
      last_run: lastRun
        ? {
            id: lastRun.id,
            status: lastRun.status,
            item_count: Number(lastRun.item_count || 0),
            message: lastRun.message || "",
            sources: trendJsonList(lastRun.sources_json),
            started_at: lastRun.started_at,
            finished_at: lastRun.finished_at,
          }
        : null,
      sources: resolveSourceRegistry(env),
    });
  }

  if (path === "/api/member/social/trends/conditions" && method === "PUT") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = (await readJson(request)) || {};
    const brandRow = await loadTrendBrand(body.brand_id);
    if (!brandRow) return fail(404, "not_found", "品牌不存在。");
    const loaded = await loadTrendConditions(brandRow, false);
    const current = trendConditionsDto(loaded.row);
    const input = sanitizeConditionsInput(body);
    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
    const merged = {
      industry: has("industry") ? input.industry : current.industry,
      niche: has("niche") ? input.niche : current.niche,
      product_types: has("product_types") ? input.product_types : current.product_types,
      product_keywords: has("product_keywords") ? input.product_keywords : current.product_keywords,
      countries: has("countries") ? input.countries : current.countries,
      customer_segments: current.customer_segments,
      platforms: has("platforms") ? input.platforms : current.platforms,
      topics: has("topics") ? input.topics : current.topics,
      keywords: has("keywords") ? input.keywords : current.keywords,
    };
    const row = await saveTrendConditions(brandRow, merged, current.generated_at);
    return json({ ok: true, brand: { id: brandRow.id, name: brandRow.name }, conditions: trendConditionsDto(row) });
  }

  if (path === "/api/member/social/trends/conditions/regenerate" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = (await readJson(request)) || {};
    const brandRow = await loadTrendBrand(body.brand_id);
    if (!brandRow) return fail(404, "not_found", "品牌不存在。");
    const loaded = await loadTrendConditions(brandRow, true);
    return json({ ok: true, brand: { id: brandRow.id, name: brandRow.name }, conditions: trendConditionsDto(loaded.row) });
  }

  if (path === "/api/member/social/trends/collect" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = (await readJson(request)) || {};
    const brandRow = await loadTrendBrand(body.brand_id);
    if (!brandRow) return fail(404, "not_found", "品牌不存在。");
    const loaded = await loadTrendConditions(brandRow, false);
    const conditions = trendConditionsDto(loaded.row);
    const startedAt = nowIso();
    const result = await runTrendAdapters({ env, conditions });
    let created = 0;
    let updated = 0;
    for (const record of result.records) {
      const urlHash = await sha256Hex(record.source_url);
      const existing = await env.DB.prepare(
        "SELECT id FROM social_trends WHERE brand_id = ? AND url_hash = ? AND source_type = 'automatic' AND status = 'active'"
      ).bind(brandRow.id, urlHash).first();
      const timestamp = nowIso();
      if (existing) {
        await env.DB.prepare(
          `UPDATE social_trends SET
             platform = ?, source_name = ?, source_adapter = ?, external_id = ?,
             title = CASE WHEN ? != '' THEN ? ELSE title END,
             summary = CASE WHEN ? != '' THEN ? ELSE summary END,
             country = CASE WHEN ? != '' THEN ? ELSE country END,
             industry = CASE WHEN ? != '' THEN ? ELSE industry END,
             hashtags = CASE WHEN ? != '' THEN ? ELSE hashtags END,
             content_format = ?, published_at = CASE WHEN ? != '' THEN ? ELSE published_at END,
             collected_at = ?, views = COALESCE(?, views), likes = COALESCE(?, likes),
             comments = COALESCE(?, comments), collection_status = 'success', error_message = '',
             raw_json = ?, match_terms = ?, relevance_score = ?, updated_at = ?
           WHERE id = ? AND member_id = ?`
        )
          .bind(
            record.platform || "other",
            record.source_name || "",
            record.source_adapter || "",
            record.external_id || "",
            record.title || "", record.title || "",
            record.summary || "", record.summary || "",
            record.country || "", record.country || "",
            record.industry || "", record.industry || "",
            Array.isArray(record.hashtags) && record.hashtags.length ? JSON.stringify(record.hashtags) : "",
            Array.isArray(record.hashtags) && record.hashtags.length ? JSON.stringify(record.hashtags) : "",
            record.content_format || "other",
            record.published_at || "", record.published_at || "",
            record.collected_at || timestamp,
            record.views == null ? null : Number(record.views),
            record.likes == null ? null : Number(record.likes),
            record.comments == null ? null : Number(record.comments),
            record.raw_json || "",
            JSON.stringify(record.match_terms || []),
            record.relevance_score == null ? null : Number(record.relevance_score),
            timestamp,
            existing.id,
            memberId
          )
          .run();
        updated += 1;
      } else {
        await env.DB.prepare(
          `INSERT INTO social_trends
            (member_id, brand_id, source_type, source_name, source_adapter, platform, source_url, url_hash,
             external_id, title, summary, country, industry, hashtags, content_format, published_at, collected_at,
             views, likes, comments, note, visibility, submitted_by, collection_status, error_message, raw_json,
             match_terms, relevance_score, status, created_at, updated_at)
           VALUES (?, ?, 'automatic', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'private', NULL, 'success', '', ?, ?, ?, 'active', ?, ?)`
        )
          .bind(
            memberId,
            brandRow.id,
            record.source_name || "",
            record.source_adapter || "",
            record.platform || "other",
            record.source_url,
            urlHash,
            record.external_id || "",
            record.title || "",
            record.summary || "",
            record.country || "",
            record.industry || "",
            Array.isArray(record.hashtags) ? JSON.stringify(record.hashtags) : "[]",
            record.content_format || "other",
            record.published_at || "",
            record.collected_at || timestamp,
            record.views == null ? null : Number(record.views),
            record.likes == null ? null : Number(record.likes),
            record.comments == null ? null : Number(record.comments),
            record.raw_json || "",
            JSON.stringify(record.match_terms || []),
            record.relevance_score == null ? null : Number(record.relevance_score),
            timestamp,
            timestamp
          )
          .run();
        created += 1;
      }
    }
    const finishedAt = nowIso();
    const attempted = result.sources.filter((item) => item.status !== "not_configured" && item.status !== "unavailable");
    let runStatus = "unavailable";
    if (result.records.length > 0) runStatus = "success";
    else if (attempted.some((item) => item.status === "error") && attempted.every((item) => item.status === "error")) runStatus = "failed";
    else if (attempted.some((item) => item.status === "error")) runStatus = "partial";
    else if (attempted.some((item) => item.status === "success" || item.status === "skipped")) runStatus = "success";
    const filteredCount = Number(result.filtered_count || 0);
    const skippedForConditions = attempted.some((item) => item.status === "skipped");
    const message =
      result.records.length > 0
        ? `采集完成：新增 ${created} 条，更新 ${updated} 条，过滤无关 ${filteredCount} 条。`
        : skippedForConditions
          ? "采集完成：当前品牌缺少可用于判断相关性的行业或关键词，未写入任何内容。"
          : filteredCount > 0
            ? `采集完成：已过滤 ${filteredCount} 条无关内容，没有匹配当前品牌条件的新内容。`
            : "当前没有可用数据源返回内容；已记录各数据源状态，未写入虚构数据。";
    const runRow = await env.DB.prepare(
      `INSERT INTO social_trend_runs
        (member_id, brand_id, status, sources_json, item_count, message, started_at, finished_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
    )
      .bind(
        memberId,
        brandRow.id,
        runStatus,
        JSON.stringify(result.sources),
        result.records.length,
        message,
        startedAt,
        finishedAt,
        finishedAt
      )
      .first();
    logEvent("trend_run", runRow.id, "collect", null, runStatus);
    return json({
      ok: true,
      run: {
        id: runRow.id,
        status: runStatus,
        message,
        item_count: result.records.length,
        sources: result.sources,
        started_at: startedAt,
        finished_at: finishedAt,
      },
      items_created: created,
      items_updated: updated,
    });
  }

  if (path === "/api/member/social/trends/shared" && method === "GET") {
    const result = await queryTrends("shared", 0, url.searchParams);
    return json({
      ok: true,
      ...result,
      filters: await trendFilterOptions("shared", 0),
    });
  }

  if (path === "/api/member/social/trends/mine" && method === "GET") {
    const brandId = asPositiveInt(url.searchParams.get("brand_id"), 0);
    const result = await queryTrends("mine", brandId, url.searchParams);
    return json({
      ok: true,
      ...result,
      filters: await trendFilterOptions("mine", brandId),
    });
  }

  if (path === "/api/member/social/trends" && method === "GET") {
    let brandRow = await loadTrendBrand(url.searchParams.get("brand_id"));
    if (!brandRow) brandRow = await defaultTrendBrand();
    if (!brandRow) return fail(400, "brand_required", "请先创建品牌档案。");
    const result = await queryTrends("brand", brandRow.id, url.searchParams);
    const lastRun = await env.DB.prepare(
      "SELECT * FROM social_trend_runs WHERE member_id = ? AND brand_id = ? ORDER BY id DESC LIMIT 1"
    ).bind(memberId, brandRow.id).first();
    return json({
      ok: true,
      brand: { id: brandRow.id, name: brandRow.name },
      ...result,
      filters: await trendFilterOptions("brand", brandRow.id),
      last_run: lastRun
        ? {
            id: lastRun.id,
            status: lastRun.status,
            item_count: Number(lastRun.item_count || 0),
            message: lastRun.message || "",
            sources: trendJsonList(lastRun.sources_json),
            started_at: lastRun.started_at,
            finished_at: lastRun.finished_at,
          }
        : null,
    });
  }

  /* ---------------- 趋势 AI 分析 ---------------- */
  if (path === "/api/member/social/trends/ai/analyze" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = (await readJson(request)) || {};
    let brandRow = await loadTrendBrand(body.brand_id);
    if (!brandRow) brandRow = await defaultTrendBrand();
    if (!brandRow) return fail(400, "brand_required", "请先创建品牌档案。");
    const selection = Array.isArray(body.items)
      ? body.items
      : Array.isArray(body.trend_links)
        ? body.trend_links
        : [];
    if (!selection.length) return fail(400, "invalid_items", "请至少选择一条趋势或案例。");
    const resolved = await resolveTrendItems(selection, brandRow.id);
    if (resolved.error) return fail(404, "not_found", resolved.error);
    if (!resolved.items.length) return fail(400, "invalid_items", "请至少选择一条趋势或案例。");
    if (!aiAvailable(env)) {
      return fail(503, "ai_not_configured", "Workers AI 尚未配置，当前无法进行 AI 分析；原始趋势数据不受影响。");
    }
    const mode = resolveAiMode(body.mode);
    const modelKey = mode.model;
    const cacheKey = await sha256Hex(
      JSON.stringify({
        v: 2,
        member_id: memberId,
        brand_id: Number(brandRow.id),
        mode: mode.key,
        model: modelKey,
        items: resolved.items.map((item) => ({
          id: item.id,
          scope: item.scope,
          title: item.title,
          summary: item.summary,
          source_url: item.source_url,
        })),
      })
    );
    if (body.refresh !== true) {
      const cachedRow = await env.DB.prepare(
        "SELECT * FROM social_trend_analyses WHERE member_id = ? AND brand_id = ? AND cache_key = ? AND status = 'success'"
      ).bind(memberId, brandRow.id, cacheKey).first();
      if (cachedRow) {
        return json({ ok: true, cached: true, analysis: analysisDto(cachedRow), quota: await aiUsageSummary() });
      }
    }
    const context = await loadAiBrandContext(brandRow);
    const messages = buildTrendAnalysisMessages({
      brand: { prompt: context.brandPrompt },
      products: context.products,
      items: resolved.items,
      mode: mode.key,
    });
    const maxTokens = 1400;
    const estimate = estimateRequestNeurons({ modelKey, messages, maxTokens });
    const reservation = await reserveAiBudget({
      brandId: brandRow.id,
      feature: "trend_analysis",
      model: modelKey,
      estimate,
    });
    if (!reservation.ok) return fail(429, reservation.error, reservation.message);
    await markAiRunning(reservation.id);
    const heartbeat = startAiReservationHeartbeat({ env, reservationId: reservation.id });
    try {
    const result = await callWorkersAi({ env, modelKey, messages, maxTokens, temperature: 0.3 });
    const trendIds = resolved.items.map((item) => item.id);
    const usageMeta = { mode: mode.key, trend_ids: trendIds, estimated_neurons: estimate };
    if (!result.ok) {
      await releaseAiReservation(reservation.id, {
        brandId: brandRow.id,
        feature: "trend_analysis",
        result,
        status: "failed",
        errorMessage: result.message,
        meta: usageMeta,
      });
      return json(
        { ok: false, error: result.error, message: `${result.message} 原始趋势数据已保留，可稍后重试或继续使用提示词模式。` },
        result.error === "ai_not_configured" ? 503 : 502
      );
    }
    const parsed = extractAiJson(result.text);
    if (!parsed) {
      await settleAiUsage({
        reservationId: reservation.id,
        brandId: brandRow.id,
        feature: "trend_analysis",
        result,
        status: "failed",
        errorMessage: "invalid_ai_output",
        meta: usageMeta,
      });
      return json(
        { ok: false, error: "invalid_ai_output", message: "AI 返回格式不正确，本次未保存分析结果；原始趋势数据不受影响。" },
        502
      );
    }
    await settleAiUsage({
      reservationId: reservation.id,
      brandId: brandRow.id,
      feature: "trend_analysis",
      result,
      status: "success",
      meta: usageMeta,
    });
    const normalized = normalizeTrendAnalysis(parsed, resolved.items, modelKey);
    const sources = resolved.items.map((item) => trendSnapshot(item, brandRow.name));
    const now = nowIso();
    const saved = await env.DB.prepare(
      `INSERT INTO social_trend_analyses
        (member_id, brand_id, mode, model, trend_ids, trend_ids_key, cache_key, status,
         result_json, source_snapshot_json, prompt_tokens, completion_tokens, neurons, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'success', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(member_id, brand_id, cache_key) DO UPDATE SET
         mode = excluded.mode, model = excluded.model, trend_ids = excluded.trend_ids,
         trend_ids_key = excluded.trend_ids_key, result_json = excluded.result_json,
         source_snapshot_json = excluded.source_snapshot_json, prompt_tokens = excluded.prompt_tokens,
         completion_tokens = excluded.completion_tokens, neurons = excluded.neurons,
         status = 'success', updated_at = excluded.updated_at
       RETURNING *`
    )
      .bind(
        memberId,
        brandRow.id,
        mode.key,
        modelKey,
        JSON.stringify(trendIds),
        `,${trendIds.join(",")},`,
        cacheKey,
        JSON.stringify(normalized),
        JSON.stringify(sources),
        result.usage.prompt_tokens || 0,
        result.usage.completion_tokens || 0,
        result.neurons || 0,
        now,
        now
      )
      .first();
    logEvent("trend_analysis", saved.id, "create", null, mode.key);
    return json({
      ok: true,
      cached: false,
      analysis: analysisDto(saved),
      usage: {
        model: modelKey,
        model_id: result.model_id,
        prompt_tokens: result.usage.prompt_tokens || 0,
        completion_tokens: result.usage.completion_tokens || 0,
        neurons: result.neurons || 0,
        neuron_source: result.neuron_source,
        estimated_reserved_neurons: estimate,
      },
      quota: await aiUsageSummary(),
    });
    } finally {
      heartbeat.stop();
    }
  }

  if (path === "/api/member/social/trends/ai/analysis" && method === "GET") {
    let brandRow = await loadTrendBrand(url.searchParams.get("brand_id"));
    if (!brandRow) brandRow = await defaultTrendBrand();
    if (!brandRow) return fail(400, "brand_required", "请先创建品牌档案。");
    const scope = String(url.searchParams.get("scope") || "brand").trim();
    const trendId = asPositiveInt(url.searchParams.get("trend_id"), 0);
    if (!trendId) return fail(400, "invalid_trend", "请指定趋势或案例。");
    const found = await loadTrendItemForScope(scope, trendId, brandRow.id);
    if (!found) return fail(404, "not_found", "所选趋势或案例不可用。");
    const row = await env.DB.prepare(
      "SELECT * FROM social_trend_analyses WHERE member_id = ? AND brand_id = ? AND status = 'success' AND trend_ids_key LIKE ? ORDER BY id DESC LIMIT 1"
    ).bind(memberId, brandRow.id, `%,${trendId},%`).first();
    return json({
      ok: true,
      analysis: row ? analysisDto(row) : null,
      quota: await aiUsageSummary(),
    });
  }

  /* ---------------- AI 选题生成 ---------------- */
  if (path === "/api/member/social/topics/ai/generate" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = (await readJson(request)) || {};
    let product = null;
    const productId = asPositiveInt(body.product_id, 0);
    if (productId) {
      product = await env.DB.prepare(
        "SELECT * FROM social_products WHERE id = ? AND member_id = ? AND status = 'active'"
      ).bind(productId, memberId).first();
      if (!product) return fail(404, "not_found", "产品不存在。");
    }
    const brandId = product && product.brand_id ? Number(product.brand_id) : asPositiveInt(body.brand_id, 0);
    const brandRow = brandId
      ? await env.DB.prepare("SELECT * FROM social_brands WHERE id = ? AND member_id = ? AND status = 'active'")
          .bind(brandId, memberId)
          .first()
      : null;
    if (!brandRow) return fail(400, "brand_required", "请先选择品牌，或选择已关联品牌的产品。");
    const direction = clampText(body.direction, LIMITS.direction);
    if (!direction) return fail(400, "direction_required", "请填写选题方向。");
    const platforms = parsePlatforms(body.platforms);
    if (!platforms.length) return fail(400, "platform_required", "请至少选择一个目标平台。");
    const contentType = CONTENT_TYPES.includes(String(body.content_type || ""))
      ? String(body.content_type)
      : "post";
    const selection = Array.isArray(body.items)
      ? body.items
      : Array.isArray(body.trend_links)
        ? body.trend_links
        : [];
    const resolved = await resolveTrendItems(selection, brandRow.id);
    if (resolved.error) return fail(404, "not_found", resolved.error);
    if (!aiAvailable(env)) {
      return fail(503, "ai_not_configured", "Workers AI 尚未配置，当前无法直接生成选题；可继续使用提示词模式。");
    }
    const mode = resolveAiMode(body.mode);
    const modelKey = mode.model;

    const context = await loadAiBrandContext(brandRow);
    const messages = buildTopicAiMessages({
      brand: { prompt: context.brandPrompt },
      products: context.products,
      items: resolved.items,
      direction,
      platforms,
      audience: clampText(body.audience, LIMITS.audience),
      goal: clampText(body.goal, 40),
      contentType,
    });
    const maxTokens = 1600;
    const estimate = estimateRequestNeurons({ modelKey, messages, maxTokens });
    const reservation = await reserveAiBudget({
      brandId: brandRow.id,
      feature: "topic_generate",
      model: modelKey,
      estimate,
    });
    if (!reservation.ok) return fail(429, reservation.error, reservation.message);
    await markAiRunning(reservation.id);
    const heartbeat = startAiReservationHeartbeat({ env, reservationId: reservation.id });
    try {
    const result = await callWorkersAi({ env, modelKey, messages, maxTokens, temperature: 0.7 });
    const trendIds = resolved.items.map((item) => item.id);
    const usageMeta = { mode: mode.key, trend_ids: trendIds, estimated_neurons: estimate };
    if (!result.ok) {
      await releaseAiReservation(reservation.id, {
        brandId: brandRow.id,
        feature: "topic_generate",
        result,
        status: "failed",
        errorMessage: result.message,
        meta: usageMeta,
      });
      return json(
        { ok: false, error: result.error, message: `${result.message} 本次未生成或保存选题，原有数据不受影响。` },
        result.error === "ai_not_configured" ? 503 : 502
      );
    }
    const parsed = extractAiJson(result.text);
    if (!parsed) {
      await settleAiUsage({
        reservationId: reservation.id,
        brandId: brandRow.id,
        feature: "topic_generate",
        result,
        status: "failed",
        errorMessage: "invalid_ai_output",
        meta: usageMeta,
      });
      return json(
        { ok: false, error: "invalid_ai_output", message: "AI 返回格式不正确，本次未保存选题；现有选题不受影响。" },
        502
      );
    }
    const generated = normalizeGeneratedTopics(parsed, { items: resolved.items, platformList: platforms });
    if (!generated.length) {
      await settleAiUsage({
        reservationId: reservation.id,
        brandId: brandRow.id,
        feature: "topic_generate",
        result,
        status: "failed",
        errorMessage: "empty_topics",
        meta: usageMeta,
      });
      return json({ ok: false, error: "empty_topics", message: "AI 未返回可用选题，请调整方向后重试。" }, 502);
    }
    await settleAiUsage({
      reservationId: reservation.id,
      brandId: brandRow.id,
      feature: "topic_generate",
      result,
      status: "success",
      meta: usageMeta,
    });
    const shouldSave = body.save !== false;
    const items = [];
    if (shouldSave) {
      for (const topic of generated) {
        const contentFormat = topic.content_format;
        const typeForFormat =
          contentFormat === "reels"
            ? "reel"
            : contentFormat === "carousel"
              ? "carousel"
              : contentFormat === "product_video" || contentFormat === "koc_video" || contentFormat === "talking_video" || contentFormat === "ai_video"
                ? "video"
                : contentType;
        const refs = resolved.items.filter((item) => topic.trend_refs.some((ref) => ref.trend_id === item.id));
        const aiResult = [
          `核心角度：${topic.angle}`,
          `目标受众：${topic.audience}`,
          `推荐平台：${topic.platforms.join("、")}`,
          `趋势参考：${topic.trend_refs.length ? topic.trend_refs.map((ref) => ref.title).join("、") : "无"}`,
          `为什么适合当前品牌：${topic.why_brand}`,
          `内容创作建议：${topic.creation_tips}`,
        ].join("\n");
        const now = nowIso();
        const row = await env.DB.prepare(
          `INSERT INTO social_topics
            (member_id, product_id, product_title, title, direction, platforms, content_type, content_category, content_format,
             audience, goal, prompt_text, ai_result, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 'planned', ?, ?)
           RETURNING *`
        )
          .bind(
            memberId,
            product ? product.id : null,
            product ? product.title : "",
            topic.title,
            topic.angle,
            JSON.stringify(topic.platforms),
            typeForFormat,
            clampText(body.content_category, 40),
            contentFormat,
            topic.audience,
            clampText(body.goal, 40),
            aiResult,
            now,
            now
          )
          .first();
        await insertTopicTrendLinks(row.id, refs, brandRow.name);
        logEvent("topic", row.id, "create", null, topic.title);
        const dto = topicDto(row);
        dto.trend_refs = await loadTopicTrendRefs(row.id);
        items.push(dto);
      }
    }
    return json({
      ok: true,
      saved: shouldSave,
      model: modelKey,
      mode: mode.key,
      usage: {
        model: modelKey,
        model_id: result.model_id,
        prompt_tokens: result.usage.prompt_tokens || 0,
        completion_tokens: result.usage.completion_tokens || 0,
        neurons: result.neurons || 0,
        neuron_source: result.neuron_source,
        estimated_reserved_neurons: estimate,
      },
      generated,
      items,
      quota: await aiUsageSummary(),
    });
    } finally {
      heartbeat.stop();
    }
  }

  if (path === "/api/member/social/trends/cases" && method === "POST") {
    const guard = writeGuard();
    if (guard) return guard;
    const body = (await readJson(request)) || {};
    const brandRow = await loadTrendBrand(body.brand_id);
    if (!brandRow) return fail(404, "not_found", "品牌不存在。");
    const normalized = normalizeSourceUrl(body.source_url);
    if (normalized.error) return fail(400, "invalid_url", normalized.error);
    const urlHash = await sha256Hex(normalized.url);
    const duplicate = await env.DB.prepare(
      "SELECT id FROM social_trends WHERE member_id = ? AND url_hash = ? AND source_type = 'manual' AND status = 'active'"
    ).bind(memberId, urlHash).first();
    if (duplicate) {
      return json({ ok: false, error: "duplicate", message: "你已经提交过这个链接。", existing_id: duplicate.id }, 409);
    }
    const sharedDuplicate = await env.DB.prepare(
      "SELECT id FROM social_trends WHERE url_hash = ? AND source_type = 'manual' AND visibility = 'shared' AND status = 'active' AND member_id != ? LIMIT 1"
    ).bind(urlHash, memberId).first();
    if (sharedDuplicate) {
      return json(
        {
          ok: false,
          error: "duplicate_shared",
          message: "该链接已在共享案例库中，可直接在共享案例中查看。",
          existing_shared_id: sharedDuplicate.id,
        },
        409
      );
    }

    const platform = TREND_PLATFORMS.includes(String(body.platform || ""))
      ? String(body.platform)
      : detectPlatform(normalized.url);
    let title = clampText(body.title, 300);
    let summary = clampText(body.summary, 1200);
    let publishedAt = clampText(body.published_at, 40);
    let coverImage = clampText(body.cover_image, 500);
    let metadataStatus = "not_requested";
    if (!title || !summary || !coverImage) {
      const metadata = await fetchPublicMetadata(normalized.url, {
        fetchImpl: env.TREND_FETCH || undefined,
        allowLocal: env.TREND_ALLOW_LOCAL_METADATA === "1",
      });
      if (metadata.ok) {
        title = title || metadata.title || "";
        summary = summary || metadata.summary || "";
        publishedAt = publishedAt || metadata.published_at || "";
        coverImage = coverImage || metadata.cover_image || "";
        metadataStatus = "ok";
      } else {
        metadataStatus = metadata.error || "unavailable";
      }
    }
    const hook = clampText(body.hook, 40);
    const contentFormat = CONTENT_FORMATS.includes(String(body.content_format || ""))
      ? String(body.content_format)
      : "other";
    const visibility = body.visibility === "private" ? "private" : "shared";
    const hashtags = Array.isArray(body.hashtags)
      ? body.hashtags.map((item) => clampText(item, 40)).filter(Boolean).slice(0, 12)
      : [];
    const timestamp = nowIso();
    const row = await env.DB.prepare(
      `INSERT INTO social_trends
        (member_id, brand_id, source_type, source_name, source_adapter, platform, source_url, url_hash,
         external_id, title, summary, country, industry, hashtags, content_format, published_at, collected_at,
         views, likes, comments, note, visibility, submitted_by, collection_status, error_message, raw_json,
         status, created_at, updated_at)
       VALUES (?, ?, 'manual', ?, 'manual', ?, ?, ?, '', ?, ?, '', ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, 'success', '', ?, 'active', ?, ?)
       RETURNING *`
    )
      .bind(
        memberId,
        brandRow.id,
        TREND_PLATFORM_LABELS[platform] || "学员提交",
        platform,
        normalized.url,
        urlHash,
        title,
        summary,
        clampText(body.industry, 100),
        JSON.stringify(hashtags),
        contentFormat,
        publishedAt,
        timestamp,
        clampText(body.note, 1000),
        visibility,
        memberId,
        JSON.stringify({ hook, cover_image: coverImage }),
        timestamp,
        timestamp
      )
      .first();
    logEvent("trend_case", row.id, "create", null, visibility);
    return json(
      {
        ok: true,
        item: trendDto({ ...row, brand_name: brandRow.name }),
        metadata_status: metadataStatus,
      },
      201
    );
  }

  const trendCaseMatch = path.match(/^\/api\/member\/social\/trends\/cases\/(\d+)$/);
  if (trendCaseMatch) {
    const id = parseInt(trendCaseMatch[1], 10);
    const existing = await env.DB.prepare(
      "SELECT * FROM social_trends WHERE id = ? AND member_id = ? AND source_type = 'manual' AND status = 'active'"
    ).bind(id, memberId).first();
    if (!existing) return fail(404, "not_found", "案例不存在。");
    if (method === "PATCH" || method === "POST") {
      const guard = writeGuard();
      if (guard) return guard;
      const body = (await readJson(request)) || {};
      const platform = body.platform !== undefined && TREND_PLATFORMS.includes(String(body.platform))
        ? String(body.platform)
        : existing.platform;
      const contentFormat =
        body.content_format !== undefined && CONTENT_FORMATS.includes(String(body.content_format))
          ? String(body.content_format)
          : existing.content_format;
      const visibility =
        body.visibility !== undefined
          ? body.visibility === "shared" ? "shared" : "private"
          : existing.visibility;
      const hashtags =
        body.hashtags !== undefined
          ? JSON.stringify(
              (Array.isArray(body.hashtags) ? body.hashtags : [])
                .map((item) => clampText(item, 40))
                .filter(Boolean)
                .slice(0, 12)
            )
          : existing.hashtags;
      // Hook / 封面保存在 raw_json，未传入时沿用旧值
      let rawExtra = {};
      if (existing.raw_json) {
        try {
          const parsed = JSON.parse(existing.raw_json);
          if (parsed && typeof parsed === "object") rawExtra = parsed;
        } catch {
          rawExtra = {};
        }
      }
      if (body.hook !== undefined) rawExtra.hook = clampText(body.hook, 40);
      if (body.cover_image !== undefined) rawExtra.cover_image = clampText(body.cover_image, 500);
      const row = await env.DB.prepare(
        `UPDATE social_trends SET
           platform = ?, title = ?, summary = ?, industry = ?, hashtags = ?, content_format = ?,
           published_at = ?, note = ?, visibility = ?, raw_json = ?, updated_at = ?
         WHERE id = ? AND member_id = ? AND source_type = 'manual' AND status = 'active'
         RETURNING *`
      )
        .bind(
          platform,
          body.title !== undefined ? clampText(body.title, 300) : existing.title,
          body.summary !== undefined ? clampText(body.summary, 1200) : existing.summary,
          body.industry !== undefined ? clampText(body.industry, 100) : existing.industry,
          hashtags,
          contentFormat,
          body.published_at !== undefined ? clampText(body.published_at, 40) : existing.published_at,
          body.note !== undefined ? clampText(body.note, 1000) : existing.note,
          visibility,
          JSON.stringify(rawExtra),
          nowIso(),
          id,
          memberId
        )
        .first();
      const brand = await env.DB.prepare("SELECT name FROM social_brands WHERE id = ? AND member_id = ?")
        .bind(row.brand_id, memberId)
        .first();
      logEvent("trend_case", id, "update", existing.visibility, visibility);
      return json({ ok: true, item: trendDto({ ...row, brand_name: brand ? brand.name : "" }) });
    }
    if (method === "DELETE") {
      const guard = writeGuard();
      if (guard) return guard;
      await env.DB.prepare(
        "DELETE FROM social_trends WHERE id = ? AND member_id = ? AND source_type = 'manual'"
      ).bind(id, memberId).run();
      logEvent("trend_case", id, "delete", existing.visibility, null);
      return json({ ok: true });
    }
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  return fail(404, "not_found", "接口不存在。");
}
