/**
 * 市场趋势情报：数据源注册、采集条件、链接规范化与适配器
 *
 * 设计原则：
 *   - 不虚构浏览量 / 点赞量 / 评论量 / 热门排名
 *   - 官方接口需要授权且未配置时，明确返回 not_configured / unavailable
 *   - 每个数据源独立适配器，单个失败不影响其他数据源
 *   - 自动采集只写入实际获取到的字段
 */

import { resolveDnaKey } from "./brand-dna.mjs";

export const TREND_PLATFORMS = ["instagram", "facebook", "tiktok", "youtube", "pinterest", "x", "threads", "reddit"];
export const TREND_PLATFORM_LABELS = {
  instagram: "Instagram",
  facebook: "Facebook",
  tiktok: "TikTok",
  youtube: "YouTube",
  pinterest: "Pinterest",
  x: "X / Twitter",
  threads: "Threads",
  reddit: "Reddit",
  other: "其他",
};
export const TREND_VISIBILITIES = ["shared", "private"];
export const FRESHNESS_LABELS = {
  recent: "近期趋势",
  watch: "持续观察",
  history: "历史参考",
};

/**
 * 数据源注册表。
 * status：
 *   available       可实际运行（当前仅管理员配置 RSS 时）
 *   not_configured  需要授权/配置，本阶段未接入
 *   unavailable     无官方可用接口或不允许商业使用
 */
export const SOURCE_REGISTRY = [
  {
    key: "tiktok_creative_center",
    name: "TikTok Creative Center",
    platform: "tiktok",
    status: "unavailable",
    official_url: "https://ads.tiktok.com/business/creativecenter/",
    usage: "official_web_entry",
    fields: ["公开趋势页展示信息"],
    limits: [
      "Creative Center 是公开网页入口，未提供面向商业产品的公开趋势 API",
      "TikTok Research API 仅面向获批学术/非营利研究，商业用户不可申请",
      "TikTok Display API 需要创作者授权，无法覆盖全平台趋势",
    ],
    message: "未接入自动采集；保留官方趋势入口与人工案例收集。",
  },
  {
    key: "instagram_graph",
    name: "Instagram Graph API",
    platform: "instagram",
    status: "not_configured",
    official_url: "https://developers.facebook.com/docs/instagram-platform",
    usage: "official_api",
    fields: ["话题标签搜索结果", "公开媒体字段（取决于权限）"],
    limits: [
      "需要 Meta 应用、Business/Creator 账号与 App Review",
      "Instagram Public Content Access 权限需要审核，并可能需商业验证",
      "话题标签查询每账号滚动 7 天最多 30 个，无全平台趋势接口",
    ],
    message: "未配置 Meta 应用与访问令牌；接入前需完成授权与审核。",
  },
  {
    key: "facebook_graph",
    name: "Facebook Graph API",
    platform: "facebook",
    status: "not_configured",
    official_url: "https://developers.facebook.com/docs/graph-api",
    usage: "official_api",
    fields: ["公开主页/帖子字段（取决于权限）"],
    limits: [
      "需要 Meta 应用、页面授权与相应权限审核",
      "不提供全平台热门趋势接口",
      "批量与商业使用受平台条款限制",
    ],
    message: "未配置 Meta 应用与页面授权；接入前需完成审核。",
  },
  {
    key: "google_trends",
    name: "Google Trends",
    platform: "other",
    status: "unavailable",
    official_url: "https://trends.google.com/",
    usage: "official_web_entry",
    fields: ["公开趋势页面展示信息"],
    limits: [
      "Google 未提供官方公开 Trends API",
      "第三方抓取接口不属于官方能力，稳定性和商业使用需自行评估",
      "本阶段不使用非官方抓取接口",
    ],
    message: "未接入自动采集；保留官方趋势入口。",
  },
  {
    key: "rss_public",
    name: "公开 RSS / Atom 订阅",
    platform: "other",
    status: "not_configured",
    official_url: "",
    usage: "public_feed",
    fields: ["标题", "摘要", "原始链接", "发布时间", "来源名称"],
    limits: [
      "仅使用管理员配置的公开 RSS / Atom 订阅",
      "不抓取需要登录、验证码或明确禁止采集的页面",
      "RSS 通常不提供浏览量、点赞量、评论量，缺失字段保持为空",
    ],
    message: "未配置公开 RSS 订阅；配置 TREND_RSS_FEEDS 后可用。",
  },
];

export function resolveSourceRegistry(env) {
  const feeds = String((env && env.TREND_RSS_FEEDS) || "").trim();
  return SOURCE_REGISTRY.map((source) => {
    if (source.key !== "rss_public") return { ...source };
    return {
      ...source,
      status: feeds ? "available" : "not_configured",
      message: feeds ? "已配置公开 RSS / Atom 订阅。" : source.message,
    };
  });
}

function text(value, max = 500) {
  if (value == null || typeof value === "object") return "";
  const out = String(value).replace(/\u0000/g, "").replace(/\s+/g, " ").trim();
  return max && out.length > max ? out.slice(0, max) : out;
}

function list(value, max = 20, itemMax = 80) {
  const raw = Array.isArray(value) ? value : value == null ? [] : String(value).split(/[,，、\n]/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const valueText = typeof item === "string" || typeof item === "number" ? text(item, itemMax) : "";
    if (!valueText) continue;
    const key = valueText.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(valueText);
    if (out.length >= max) break;
  }
  return out;
}

function dnaValue(fields, key) {
  if (!fields) return null;
  const fullKey = resolveDnaKey(key);
  const field = fields[fullKey];
  if (!field || field.status === "not_applicable") return null;
  return field.value;
}

function dnaText(fields, key, max = 300) {
  return text(dnaValue(fields, key), max);
}

function dnaList(fields, key, max = 20) {
  return list(dnaValue(fields, key), max);
}

function objectHasContent(value) {
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some((item) => {
    if (Array.isArray(item)) return item.some((entry) => text(entry));
    if (item && typeof item === "object") return objectHasContent(item);
    return !!text(item);
  });
}

/**
 * 根据品牌档案 V2 与产品资料生成采集条件。
 * 只把 confirmed / ai_suggested / pending 中已填写的内容作为关键词来源；
 * 状态仅影响可信度，不在此处伪造品牌事实。
 */
export function buildCollectionConditions(brand, products) {
  const fields = (brand && brand.dna_fields) || {};
  const productRows = Array.isArray(products) ? products : [];

  const industry = dnaText(fields, "basic.industry", 100) || dnaText(fields, "positioning.niche", 100);
  const niche = dnaText(fields, "positioning.niche", 200);
  const countries = list(
    [...dnaList(fields, "market.core_markets", 12), ...dnaList(fields, "basic.target_markets", 12)],
    12,
    80
  );

  const platformValues = [
    ...dnaList(fields, "basic.social_platforms", 6),
    ...["instagram", "facebook", "tiktok"].filter((key) => objectHasContent(dnaValue(fields, `platform_strategy.${key}`))),
  ];
  const platforms = [];
  for (const value of platformValues) {
    const key = String(value).toLowerCase();
    const normalized =
      key.includes("instagram") || key === "ig" ? "instagram"
        : key.includes("facebook") || key === "fb" ? "facebook"
          : key.includes("tiktok") || key === "tt" ? "tiktok"
            : key === "youtube" ? "youtube"
              : key === "pinterest" ? "pinterest"
                : key === "x" || key.includes("twitter") ? "x"
                  : "";
    if (normalized && !platforms.includes(normalized)) platforms.push(normalized);
  }

  const personaNames = [];
  const personas = dnaValue(fields, "audience.personas");
  if (Array.isArray(personas)) {
    for (const persona of personas) {
      if (!persona || typeof persona !== "object") continue;
      const name = text(persona.name, 80);
      if (name) personaNames.push(name);
    }
  }
  const customerSegments = list(
    [dnaText(fields, "audience.summary", 300), ...personaNames],
    10,
    120
  );

  const productTypes = list(
    [
      ...productRows.map((p) => p.category),
      ...productRows.map((p) => p.series),
      ...dnaList(fields, "product_system.categories", 12),
      ...dnaList(fields, "product_system.series", 12),
    ],
    20,
    80
  );

  const productKeywords = list(
    [
      ...productRows.map((p) => p.keywords),
      ...productRows.map((p) => p.materials),
      ...dnaList(fields, "product_system.materials", 6),
    ],
    20,
    60
  );

  const pillarNames = [];
  const pillars = dnaValue(fields, "content_strategy.pillars");
  if (Array.isArray(pillars)) {
    for (const pillar of pillars) {
      if (!pillar || typeof pillar !== "object") continue;
      const name = text(pillar.name, 80);
      if (name) pillarNames.push(name);
    }
  }
  const topics = list(
    [
      ...pillarNames,
      ...dnaList(fields, "market.scenarios", 12),
      ...dnaList(fields, "product_system.scenarios", 12),
    ],
    20,
    100
  );

  const keywords = list(
    [
      ...dnaList(fields, "positioning.keywords", 12),
      ...dnaList(fields, "voice.keywords", 12),
      ...productKeywords,
      ...productTypes,
    ],
    30,
    60
  );

  return {
    industry,
    niche,
    product_types: productTypes,
    product_keywords: productKeywords,
    countries,
    customer_segments: customerSegments,
    platforms,
    topics,
    keywords,
  };
}

/* ------------------------------------------------------------------ */
/* 链接处理                                                            */
/* ------------------------------------------------------------------ */

const TRACKING_PARAMS = [
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "fbclid", "gclid", "yclid", "igshid", "si", "_r", "_t", "share_id", "ref_src",
];

export function normalizeSourceUrl(raw) {
  const value = text(raw, 1200);
  if (!value) return { error: "请填写内容链接。" };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { error: "链接格式不正确，请填写完整的 http(s) 链接。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { error: "仅支持 http / https 链接。" };
  }
  parsed.hash = "";
  for (const param of TRACKING_PARAMS) parsed.searchParams.delete(param);
  parsed.hostname = parsed.hostname.toLowerCase();
  if (parsed.pathname !== "/" && parsed.pathname.endsWith("/")) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  }
  return { url: parsed.toString(), host: parsed.hostname };
}

export function detectPlatform(rawUrl) {
  let host = "";
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "other";
  }
  if (host.includes("instagram.com")) return "instagram";
  if (host.includes("facebook.com") || host.includes("fb.watch")) return "facebook";
  if (host.includes("tiktok.com")) return "tiktok";
  if (host.includes("youtube.com") || host.includes("youtu.be")) return "youtube";
  if (host.includes("pinterest.")) return "pinterest";
  if (host === "x.com" || host.includes("twitter.com")) return "x";
  if (host.includes("threads.")) return "threads";
  if (host.includes("reddit.com")) return "reddit";
  return "other";
}

export async function sha256Hex(value) {
  const data = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isPrivateHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "::1" || host === "[::1]") return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  return false;
}

function decodeEntities(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function stripTags(value) {
  return decodeEntities(String(value || "").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function metaContent(html, patterns) {
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match && match[1]) return stripTags(match[1]);
  }
  return "";
}

export function extractHashtags(...values) {
  const source = values.filter(Boolean).join(" ");
  const tags = [];
  const regex = /#([\p{L}\p{N}_]{2,40})/gu;
  let match;
  while ((match = regex.exec(source)) && tags.length < 12) {
    const tag = "#" + match[1];
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/**
 * 读取公开页面元信息。仅用于单条用户提交链接，不作为批量采集接口。
 * 默认阻止内网地址，避免 SSRF。
 */
export async function fetchPublicMetadata(rawUrl, options = {}) {
  const normalized = normalizeSourceUrl(rawUrl);
  if (normalized.error) return { ok: false, error: normalized.error };
  const parsed = new URL(normalized.url);
  const allowLocal = options.allowLocal === true;
  if (!allowLocal && isPrivateHost(parsed.hostname)) {
    return { ok: false, error: "不允许读取内网或本地地址。" };
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeout = options.timeout || 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetchImpl(normalized.url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; SocialTrendBot/1.0; +https://example.com/bot)",
        Accept: "text/html,application/xhtml+xml",
      },
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      return { ok: false, error: `页面返回 ${res ? res.status : "无响应"}` };
    }
    const type = String((res.headers && res.headers.get && res.headers.get("content-type")) || "");
    if (type && !type.includes("html")) {
      return { ok: false, error: "链接不是 HTML 页面。" };
    }
    const html = String(await res.text()).slice(0, 300000);
    const title =
      metaContent(html, [
        /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i,
        /<title[^>]*>([\s\S]*?)<\/title>/i,
      ]).slice(0, 300);
    const summary =
      metaContent(html, [
        /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i,
        /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i,
      ]).slice(0, 1200);
    const published = metaContent(html, [
      /<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i,
      /"datePublished"\s*:\s*"([^"]+)"/i,
    ]).slice(0, 60);
    const siteName = metaContent(html, [
      /<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i,
    ]).slice(0, 80);
    // 封面图：优先 og:image，其次 twitter:image；相对地址按页面地址补全
    let coverImage = metaContent(html, [
      /<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
      /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
    ]).slice(0, 500);
    if (coverImage) {
      try {
        coverImage = new URL(coverImage, normalized.url).href.slice(0, 500);
      } catch {
        coverImage = "";
      }
    }
    return {
      ok: true,
      title,
      summary,
      published_at: published,
      site_name: siteName,
      cover_image: coverImage,
      hashtags: extractHashtags(title, summary),
      final_url: normalized.url,
      platform: detectPlatform(normalized.url),
    };
  } catch (err) {
    return { ok: false, error: err && err.name === "AbortError" ? "读取页面超时。" : "无法读取页面信息。" };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* RSS / Atom 适配器                                                    */
/* ------------------------------------------------------------------ */

function parseFeed(xml, fallbackName) {
  const items = [];
  const blocks = String(xml || "").match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || [];
  for (const block of blocks.slice(0, 30)) {
    const title = stripTags((block.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "").slice(0, 300);
    let link = "";
    const rssLink = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    if (rssLink) {
      link = decodeEntities(rssLink[1]).trim();
    } else {
      const href = block.match(/<link[^>]+href=["']([^"']+)["']/i);
      if (href) link = decodeEntities(href[1]).trim();
    }
    const summary = stripTags(
      (block.match(/<(description|summary|content)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2] || ""
    ).slice(0, 1200);
    const pub =
      (block.match(/<(pubDate|published|updated)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2] || "";
    const guid = stripTags((block.match(/<guid[^>]*>([\s\S]*?)<\/guid>/i) || [])[1] || "");
    if (!link) continue;
    items.push({
      title,
      link,
      summary,
      published_raw: decodeEntities(pub).trim(),
      external_id: guid || link,
      feed_name: fallbackName,
    });
  }
  const feedTitle = stripTags((String(xml || "").match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
  return { title: feedTitle, items };
}

function toIsoDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString();
}

/* ------------------------------------------------------------------ */
/* 品牌相关性筛选                                                       */
/* ------------------------------------------------------------------ */

const CJK_RE = /[\u3400-\u9fff]/;
// 强相关条件：必须至少命中其中之一，避免仅凭地区或客户描述把无关内容归入品牌
const STRONG_RELEVANCE_BUCKETS = new Set([
  "industry", "niche", "product_types", "product_keywords", "topics", "keywords",
]);

function normalizeForMatch(value) {
  return String(value == null ? "" : value)
    .toLowerCase()
    .replace(/[#＃]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cjkBigrams(term) {
  const out = [];
  if (term.length < 4) return out;
  for (let i = 0; i + 2 <= term.length; i += 1) {
    const window = term.slice(i, i + 2);
    if (CJK_RE.test(window)) out.push(window);
  }
  return out;
}

/**
 * 根据当前品牌的采集条件构建匹配词。
 * 中文复合词补充二元片段（如“植物艺术珠宝”→“植物/珠宝”），
 * 英文按空格与标点拆分；countries / customer_segments 仅作辅助匹配。
 */
export function buildRelevanceTerms(conditions) {
  const source = conditions && typeof conditions === "object" ? conditions : {};
  const buckets = {
    industry: [source.industry],
    niche: [source.niche],
    product_types: source.product_types,
    product_keywords: source.product_keywords,
    countries: source.countries,
    topics: source.topics,
    keywords: source.keywords,
    customer_segments: source.customer_segments,
  };
  const seen = new Set();
  const terms = [];
  for (const [bucket, values] of Object.entries(buckets)) {
    const list = Array.isArray(values) ? values : values == null ? [] : [values];
    for (const raw of list) {
      const term = normalizeForMatch(raw);
      if (!term) continue;
      const variants = new Set([term]);
      if (CJK_RE.test(term)) {
        for (const window of cjkBigrams(term)) variants.add(window);
      } else {
        for (const token of term.split(/[^a-z0-9]+/)) {
          if (token.length >= 3) variants.add(token);
        }
      }
      // 中英混输（如“jewellery珠宝”）时，额外补充英文词，避免整段关键词无法命中
      for (const token of term.replace(/[\u3400-\u9fff]+/g, " ").split(/[^a-z0-9]+/)) {
        if (token.length >= 3) variants.add(token);
      }
      for (const variant of variants) {
        if (variant.length < 2) continue;
        const key = `${bucket}|${variant}`;
        if (seen.has(key)) continue;
        seen.add(key);
        terms.push({ term: variant, bucket });
      }
    }
  }
  return terms;
}

/**
 * 判断一条 RSS 内容是否与当前品牌相关。
 * 返回命中词、命中条件类别与是否达到强相关门槛。
 */
export function evaluateTrendRelevance(record, conditions) {
  const terms = buildRelevanceTerms(conditions);
  const text = normalizeForMatch([
    record && record.title,
    record && record.summary,
    record && Array.isArray(record.hashtags) ? record.hashtags.join(" ") : "",
    record && record.source_name,
  ].join(" "));
  const matchedMap = new Map();
  for (const { term, bucket } of terms) {
    if (!text.includes(term)) continue;
    if (!matchedMap.has(term)) matchedMap.set(term, bucket);
  }
  const matched = Array.from(matchedMap.entries()).map(([term, bucket]) => ({ term, bucket }));
  const strong = matched.filter((item) => STRONG_RELEVANCE_BUCKETS.has(item.bucket));
  return {
    matched: strong.length > 0,
    strong_count: strong.length,
    terms: matched.map((item) => item.term).slice(0, 12),
    buckets: Array.from(new Set(matched.map((item) => item.bucket))),
  };
}

export async function runTrendAdapters({ env, conditions, now = new Date() }) {
  const fetchImpl = (env && env.TREND_FETCH) || globalThis.fetch;
  const registry = resolveSourceRegistry(env);
  const sources = [];
  const records = [];
  const collectedAt = now.toISOString();
  const relevanceTerms = buildRelevanceTerms(conditions);
  const hasStrongTerms = relevanceTerms.some((item) => STRONG_RELEVANCE_BUCKETS.has(item.bucket));
  let filteredCount = 0;

  for (const source of registry) {
    if (source.key !== "rss_public") {
      sources.push({
        key: source.key,
        name: source.name,
        status: source.status,
        message: source.message,
        official_url: source.official_url,
        item_count: 0,
        fetched_count: 0,
        filtered_count: 0,
      });
      continue;
    }
    if (source.status !== "available") {
      sources.push({
        key: source.key,
        name: source.name,
        status: source.status,
        message: source.message,
        official_url: source.official_url,
        item_count: 0,
        fetched_count: 0,
        filtered_count: 0,
      });
      continue;
    }
    if (!hasStrongTerms) {
      sources.push({
        key: source.key,
        name: source.name,
        status: "skipped",
        message: "当前品牌采集条件中没有可用于判断相关性的行业或关键词，未写入任何内容。",
        official_url: source.official_url,
        item_count: 0,
        fetched_count: 0,
        filtered_count: 0,
      });
      continue;
    }
    const feeds = String(env.TREND_RSS_FEEDS || "")
      .split(/[\n,，]/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 10);
    for (const feedUrl of feeds) {
      const feedCheck = normalizeSourceUrl(feedUrl);
      if (feedCheck.error) {
        sources.push({ key: source.key, name: feedUrl, status: "error", message: feedCheck.error, official_url: "", item_count: 0, fetched_count: 0, filtered_count: 0 });
        continue;
      }
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        let res;
        try {
          res = await fetchImpl(feedCheck.url, {
            signal: controller.signal,
            headers: { "User-Agent": "SocialTrendBot/1.0", Accept: "application/rss+xml,application/atom+xml,application/xml,text/xml" },
          });
        } finally {
          clearTimeout(timer);
        }
        if (!res || !res.ok) throw new Error(`订阅返回 ${res ? res.status : "无响应"}`);
        const xml = String(await res.text()).slice(0, 500000);
        const parsed = parseFeed(xml, feedCheck.host);
        let fetched = 0;
        let used = 0;
        for (const item of parsed.items) {
          const linkCheck = normalizeSourceUrl(item.link);
          if (linkCheck.error) continue;
          if (fetched >= 50) break;
          fetched += 1;
          const platform = detectPlatform(linkCheck.url);
          const candidate = {
            platform,
            source_url: linkCheck.url,
            external_id: text(item.external_id, 500),
            title: item.title,
            summary: item.summary,
            country: conditions.countries[0] || "",
            industry: conditions.industry || "",
            hashtags: extractHashtags(item.title, item.summary),
            content_format: "other",
            published_at: toIsoDate(item.published_raw),
            collected_at: collectedAt,
            views: null,
            likes: null,
            comments: null,
            source_name: parsed.title || item.feed_name || feedCheck.host,
            source_adapter: source.key,
          };
          const relevance = evaluateTrendRelevance(candidate, conditions);
          if (!relevance.matched) {
            filteredCount += 1;
            continue;
          }
          records.push({
            ...candidate,
            match_terms: relevance.terms,
            relevance_score: relevance.strong_count,
            raw_json: JSON.stringify({
              feed: feedCheck.url,
              guid: item.external_id,
              match_terms: relevance.terms,
              match_buckets: relevance.buckets,
            }).slice(0, 2000),
          });
          used += 1;
          if (used >= 20) break;
        }
        const filteredHere = fetched - used;
        sources.push({
          key: source.key,
          name: parsed.title || feedCheck.host,
          status: "success",
          message: `读取 ${fetched} 条，匹配 ${used} 条，过滤无关 ${filteredHere} 条`,
          official_url: feedCheck.url,
          item_count: used,
          fetched_count: fetched,
          filtered_count: filteredHere,
        });
      } catch (err) {
        sources.push({
          key: source.key,
          name: feedCheck.host,
          status: "error",
          message: err && err.name === "AbortError" ? "订阅读取超时" : "订阅读取失败",
          official_url: feedCheck.url,
          item_count: 0,
          fetched_count: 0,
          filtered_count: 0,
        });
      }
    }
  }

  return { records, sources, filtered_count: filteredCount, matched_count: records.length };
}

export function freshnessStatus(dateValue, now = new Date()) {
  const textValue = text(dateValue, 60);
  if (!textValue) return "history";
  const date = new Date(textValue);
  if (Number.isNaN(date.getTime())) return "history";
  const days = (now.getTime() - date.getTime()) / 86400000;
  if (days <= 7) return "recent";
  if (days <= 30) return "watch";
  return "history";
}

export function trendDto(row, options = {}) {
  const shared = options.shared === true;
  // 手动收藏的附加信息（Hook 类型、封面图）保存在 raw_json，不额外占表字段
  let rawExtra = {};
  if (row.raw_json) {
    try {
      const parsed = typeof row.raw_json === "string" ? JSON.parse(row.raw_json) : row.raw_json;
      if (parsed && typeof parsed === "object") rawExtra = parsed;
    } catch {
      rawExtra = {};
    }
  }
  const base = {
    id: row.id,
    source_type: row.source_type,
    platform: row.platform || "other",
    source_url: row.source_url,
    title: row.title || "",
    summary: row.summary || "",
    country: row.country || "",
    industry: row.industry || "",
    hashtags: (() => {
      if (!row.hashtags) return [];
      try {
        const parsed = JSON.parse(row.hashtags);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return String(row.hashtags).split(/[,，]/).map((item) => item.trim()).filter(Boolean);
      }
    })(),
    content_format: row.content_format || "other",
    hook: typeof rawExtra.hook === "string" ? rawExtra.hook : "",
    cover_image: typeof rawExtra.cover_image === "string" ? rawExtra.cover_image : "",
    published_at: row.published_at || "",
    collected_at: row.collected_at || "",
    note: row.note || "",
    source_name: row.source_name || "",
    source_adapter: row.source_adapter || "",
    match_terms: (() => {
      if (!row.match_terms) return [];
      try {
        const parsed = JSON.parse(row.match_terms);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return String(row.match_terms).split(/[,，]/).map((item) => item.trim()).filter(Boolean);
      }
    })(),
    relevance_score: row.relevance_score == null ? null : Number(row.relevance_score),
    collection_status: row.collection_status || "success",
    error_message: row.error_message || "",
    freshness_status: freshnessStatus(row.published_at || row.collected_at),
    views: row.views == null ? null : Number(row.views),
    likes: row.likes == null ? null : Number(row.likes),
    comments: row.comments == null ? null : Number(row.comments),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (shared) {
    return {
      ...base,
      visibility: "shared",
      submitted_at: row.created_at,
      shared_at: row.shared_at || row.updated_at,
      submitted_by_label: "社区学员",
    };
  }
  return {
    ...base,
    member_id: row.member_id,
    brand_id: row.brand_id,
    brand_name: row.brand_name || "",
    visibility: row.visibility || "private",
    submitted_by: row.submitted_by == null ? null : Number(row.submitted_by),
    status: row.status || "active",
  };
}

export function sanitizeConditionsInput(body) {
  const source = body && typeof body === "object" ? body : {};
  return {
    keywords: list(source.keywords, 30, 60),
    countries: list(source.countries, 12, 80),
    platforms: list(source.platforms, 6, 20)
      .map((item) => String(item).toLowerCase())
      .filter((item) => TREND_PLATFORMS.includes(item)),
    topics: list(source.topics, 20, 100),
    product_types: list(source.product_types, 20, 80),
    product_keywords: list(source.product_keywords, 20, 60),
    industry: text(source.industry, 100),
    niche: text(source.niche, 200),
  };
}
