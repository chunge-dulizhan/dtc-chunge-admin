/**
 * Brand DNA V2 JSON 导入 / 导出纯函数
 *
 * 支持标准导出格式，也兼容常见的中文模块名、字段名和 ChatGPT 整理出的嵌套结构。
 * 预览阶段不写库；提交阶段由 social-api 负责品牌归属与来源 ID 校验。
 */

import {
  BRAND_DNA_FIELD_MAP,
  BRAND_DNA_MODULES,
  BRAND_DNA_SCHEMA_VERSION,
  BRAND_DNA_STATUSES,
  BRAND_DNA_SOURCE_LABELS,
  BRAND_DNA_SOURCE_TYPES,
  dnaStats,
  ensureAllDnaFields,
  normalizeDnaValue,
  normalizeSourceType,
  resolveDnaKey,
} from "./brand-dna.mjs";

const MODULE_ALIASES = {
  basic: "basic",
  "品牌基本信息": "basic",
  "基本信息": "basic",
  positioning: "positioning",
  "品牌定位与核心价值": "positioning",
  "品牌定位与价值": "positioning",
  "品牌定位": "positioning",
  story: "story",
  "品牌故事与文化": "story",
  "品牌故事": "story",
  market: "market",
  "目标市场分析": "market",
  "市场分析": "market",
  audience: "audience",
  "目标客户画像": "audience",
  "客户画像": "audience",
  product_system: "product_system",
  "产品体系与核心卖点": "product_system",
  "产品体系": "product_system",
  visual: "visual",
  "品牌视觉规范": "visual",
  "视觉规范": "visual",
  voice: "voice",
  "品牌语言与文案规范": "voice",
  "品牌语言": "voice",
  content_strategy: "content_strategy",
  "社媒内容定位与内容支柱": "content_strategy",
  "内容策略": "content_strategy",
  "内容支柱": "content_strategy",
  platform_strategy: "platform_strategy",
  "各社媒平台运营方向": "platform_strategy",
  "平台策略": "platform_strategy",
  marketing: "marketing",
  "营销策略与转化路径": "marketing",
  "营销策略": "marketing",
  compliance: "compliance",
  "品牌限制与内容规范": "compliance",
  "内容规范": "compliance",
  provenance: "provenance",
  "来源与可信度": "provenance",
};

const EXTRA_LABEL_ALIASES = {
  "品牌名称": "basic.name_cn",
  "品牌名": "basic.name_cn",
  "中文名称": "basic.name_cn",
  "英文名称": "basic.name_en",
  "官网": "basic.official_url",
  "品牌官网": "basic.official_url",
  "官方网站": "basic.official_url",
  "品牌logo": "basic.logo_url",
  "logo": "basic.logo_url",
  "成立时间": "basic.founded_at",
  "创立时间": "basic.founded_at",
  "所属行业": "basic.industry",
  "行业": "basic.industry",
  "经营模式": "basic.business_model",
  "销售渠道": "basic.sales_channels",
  "目标市场": "basic.target_markets",
  "社媒平台": "basic.social_platforms",
  "品牌简介": "basic.intro",
  "核心业务": "basic.core_business",
  "品牌定位": "positioning.positioning",
  "细分领域": "positioning.niche",
  "核心理念": "positioning.core_philosophy",
  "品牌使命": "positioning.mission",
  "品牌愿景": "positioning.vision",
  "品牌价值观": "positioning.values",
  "核心价值": "positioning.core_value",
  "差异化优势": "positioning.differentiation",
  "竞争优势": "positioning.advantages",
  "消费者价值": "positioning.customer_value",
  "定位关键词": "positioning.keywords",
  "品牌故事": "story.story",
  "设计理念": "story.design_idea",
  "品牌设计理念": "story.design_idea",
  "创立背景": "story.background",
  "创立初衷": "story.origin",
  "文化来源": "story.culture",
  "工艺传承": "story.craft_heritage",
  "情感价值": "story.emotional_value",
  "生活方式": "story.lifestyle",
  "情感连接": "story.consumer_connection",
  "核心市场": "market.core_markets",
  "消费趋势": "market.trends",
  "购买习惯": "market.purchase_habits",
  "消费场景": "market.scenarios",
  "市场机会": "market.opportunities",
  "竞争情况": "market.competition",
  "市场进入策略": "market.entry_strategy",
  "核心目标客户": "audience.summary",
  "目标受众": "audience.summary",
  "客户画像": "audience.personas",
  "客户画像列表": "audience.personas",
  "产品体系概述": "product_system.overview",
  "核心材料": "product_system.materials",
  "核心制作工艺": "product_system.crafts",
  "主要材料": "product_system.materials",
  "主要工艺": "product_system.crafts",
  "产品设计特色": "product_system.features",
  "产品设计特点": "product_system.features",
  "产品差异化优势": "product_system.differentiation",
  "产品价值主张": "product_system.value_proposition",
  "主要使用场景": "product_system.scenarios",
  "产品定价策略": "product_system.pricing",
  "产品分类": "product_system.categories",
  "产品系列": "product_system.series",
  "品牌主色": "visual.primary_colors",
  "品牌标准色": "visual.primary_colors",
  "品牌辅助色": "visual.secondary_colors",
  "品牌字体": "visual.fonts",
  "品牌视觉风格": "visual.style",
  "品牌摄影风格": "visual.photography",
  "图片构图规范": "visual.composition",
  "产品展示规范": "visual.product_shots",
  "场景图片规范": "visual.scene_shots",
  "社媒图片风格": "visual.social_style",
  "视频视觉风格": "visual.video_style",
  "视觉禁用规范": "visual.prohibited",
  "品牌语气": "voice.tone",
  "品牌语言定位": "voice.language",
  "品牌表达风格": "voice.style",
  "品牌常用关键词": "voice.keywords",
  "品牌推荐表达": "voice.preferred",
  "品牌禁用表达": "voice.banned",
  "禁用词": "voice.banned",
  "英文文案风格": "voice.english_style",
  "产品描述规范": "voice.product_copy",
  "品牌故事表达规范": "voice.story_copy",
  "营销文案表达规范": "voice.marketing_copy",
  "行动引导cta规范": "voice.cta",
  "文案示例": "voice.examples",
  "社媒整体内容定位": "content_strategy.overall_positioning",
  "内容风格": "content_strategy.style",
  "内容运营目标": "content_strategy.goals",
  "内容支柱": "content_strategy.pillars",
  "内容支柱列表": "content_strategy.pillars",
  "品牌曝光策略": "marketing.exposure",
  "产品种草策略": "marketing.seeding",
  "用户信任建设": "marketing.trust",
  "社媒互动策略": "marketing.community",
  "独立站引流策略": "marketing.site_traffic",
  "产品转化策略": "marketing.conversion",
  "用户复购策略": "marketing.repurchase",
  "礼品营销策略": "marketing.gifting",
  "节日营销策略": "marketing.holiday",
  "新品推广策略": "marketing.new_product",
  "促销活动策略": "marketing.promotion",
  "用户评价与口碑策略": "marketing.reviews",
  "已确认的品牌事实": "compliance.confirmed_facts",
  "不允许虚构的信息": "compliance.no_fabrication",
  "产品宣传限制": "compliance.product_claims",
  "材质与工艺表达限制": "compliance.material_craft_limits",
  "功效与性能表达限制": "compliance.efficacy_limits",
  "价格及优惠表达要求": "compliance.price_promo_rules",
  "用户评价引用规范": "compliance.review_rules",
  "品牌敏感表达": "compliance.sensitive",
  "其他内容创作要求": "compliance.other",
  "社媒账号": "basic.social_accounts",
  "补充备注": "basic.notes",
  "备注": "basic.notes",
};

const MODULE_DEFAULT_FIELDS = {
  basic: "basic.intro",
  positioning: "positioning.positioning",
  story: "story.story",
  market: "market.market_traits",
  audience: "audience.summary",
  product_system: "product_system.overview",
  visual: "visual.style",
  voice: "voice.tone",
  content_strategy: "content_strategy.overall_positioning",
  marketing: "marketing.exposure",
  compliance: "compliance.confirmed_facts",
};

function labelKey(value) {
  return String(value == null ? "" : value)
    .replace(/[：:]/g, "")
    .replace(/\s+/g, "")
    .replace(/[（）()【】\[\]]/g, "")
    .toLowerCase();
}

const FIELD_LABEL_INDEX = (() => {
  const index = {};
  for (const [fullKey, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    index[labelKey(def.label)] = fullKey;
  }
  for (const [label, fullKey] of Object.entries(EXTRA_LABEL_ALIASES)) {
    index[labelKey(label)] = fullKey;
  }
  return index;
})();

const BARE_FIELD_INDEX = (() => {
  const index = {};
  for (const [fullKey, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    if (!index[def.key]) index[def.key] = fullKey;
    else index[def.key] = null;
  }
  return index;
})();

function resolveModuleKey(raw) {
  const value = String(raw || "").trim();
  return MODULE_ALIASES[value] || MODULE_ALIASES[labelKey(value)] || null;
}

function resolveFieldKey(rawKey, moduleKey) {
  const value = String(rawKey || "").trim();
  if (!value) return null;
  if (BRAND_DNA_FIELD_MAP[value]) return value;
  const alias = resolveDnaKey(value);
  if (BRAND_DNA_FIELD_MAP[alias]) return alias;
  if (moduleKey && BRAND_DNA_FIELD_MAP[`${moduleKey}.${value}`]) return `${moduleKey}.${value}`;
  const byLabel = FIELD_LABEL_INDEX[labelKey(value)];
  if (byLabel) return byLabel;
  if (moduleKey) {
    const moduleField = BRAND_DNA_FIELD_MAP[`${moduleKey}.${value}`];
    if (moduleField) return `${moduleKey}.${value}`;
  }
  const bare = BARE_FIELD_INDEX[value];
  return bare || null;
}

function isEmptyFieldValue(def, value) {
  if (def.type === "repeatable") return !Array.isArray(value) || !value.some((item) => Object.values(item || {}).some((v) => (Array.isArray(v) ? v.length : String(v || "").trim())));
  if (def.type === "platform") {
    if (!value || typeof value !== "object") return true;
    return !Object.values(value).some((item) => Object.values(item || {}).some((v) => (Array.isArray(v) ? v.length : String(v || "").trim())));
  }
  if (def.type === "array") return !Array.isArray(value) || !value.length;
  if (def.type === "object") return !value || !Object.keys(value).length;
  return !String(value == null ? "" : value).trim();
}

function mapSubObject(itemDefs, raw) {
  const out = {};
  if (raw == null) return out;
  if (typeof raw === "string") {
    const first = itemDefs[0] && itemDefs[0].key;
    if (first) out[first] = raw;
    return out;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) return out;
  const index = {};
  for (const f of itemDefs) {
    index[f.key] = f.key;
    index[labelKey(f.label)] = f.key;
  }
  for (const [key, value] of Object.entries(raw)) {
    const target = index[key] || index[labelKey(key)];
    if (target) out[target] = value;
  }
  return out;
}

function mapRepeatableValue(def, raw) {
  let list = raw;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [mapSubObject(def.item_fields || [], list)];
    }
  }
  if (list && !Array.isArray(list) && typeof list === "object") list = [list];
  if (!Array.isArray(list)) return [];
  return list.map((item) => mapSubObject(def.item_fields || [], item));
}

function mapPlatformValue(def, raw) {
  if (typeof raw === "string") return { content_direction: raw };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  let obj = raw;
  if (obj[def.key] && typeof obj[def.key] === "object" && !Array.isArray(obj[def.key])) obj = obj[def.key];
  return mapSubObject(def.item_fields || [], obj);
}

function normalizeField(def, raw, defaultStatus) {
  const warnings = [];
  const errors = [];
  let envelope = null;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if ("value" in raw || "status" in raw || "source_ids" in raw || "verified_by" in raw) envelope = raw;
  }
  let valueInput = envelope ? envelope.value : raw;
  if (def.type === "repeatable") valueInput = mapRepeatableValue(def, valueInput);
  if (def.type === "platform") valueInput = mapPlatformValue(def, valueInput);
  const value = normalizeDnaValue(def, valueInput);
  if (value === null) errors.push(`${def.label}格式不正确，请填写合法 JSON。`);

  let status = envelope && BRAND_DNA_STATUSES.includes(envelope.status) ? envelope.status : defaultStatus;
  if (!BRAND_DNA_STATUSES.includes(status)) status = "pending";
  if (isEmptyFieldValue(def, value) && status !== "not_applicable" && status !== "confirmed") status = "pending";

  const sourceIds = envelope && Array.isArray(envelope.source_ids) ? envelope.source_ids.map(String).filter(Boolean) : [];
  const notes = envelope && envelope.notes ? String(envelope.notes) : "";
  const verifiedBy = envelope && envelope.verified_by ? String(envelope.verified_by) : "";
  const verifiedAt = envelope && envelope.verified_at ? String(envelope.verified_at) : "";
  if (status === "confirmed") {
    if (isEmptyFieldValue(def, value)) {
      status = "pending";
      warnings.push(`${def.label}导入时标记为已确认但没有内容，已降级为待确认。`);
    } else if (!verifiedBy || !verifiedAt || !sourceIds.length) {
      status = "pending";
      warnings.push(`${def.label}缺少确认记录或来源，已降级为待确认。`);
    }
  }
  return {
    field: { value, status, source_ids: sourceIds, notes, verified_by: verifiedBy, verified_at: verifiedAt, updated_at: "" },
    warnings,
    errors,
  };
}

function normalizeSource(raw, index) {
  const source = raw && typeof raw === "object" ? raw : {};
  const type = normalizeSourceType(source.source_type || source.type);
  const name = String(source.source_name || source.name || source.title || "").trim();
  return {
    id: String(source.id || `import-source-${index + 1}`),
    source_type: BRAND_DNA_SOURCE_TYPES.includes(type) ? type : "other",
    source_name: name || `${BRAND_DNA_SOURCE_LABELS[type] || "导入来源"} ${index + 1}`,
    source_url: String(source.source_url || source.url || "").trim(),
    source_description: String(source.source_description || source.description || "").trim(),
    collected_at: String(source.collected_at || "").trim(),
    verified_at: String(source.verified_at || "").trim(),
    verified_by: String(source.verified_by || "").trim(),
  };
}

function collectFields(entry) {
  const fields = {};
  const unmapped = [];
  const dna = entry && typeof entry.dna === "object" ? entry.dna : null;
  const canonical = dna && dna.fields && typeof dna.fields === "object" ? dna.fields : null;
  if (canonical) {
    for (const [rawKey, rawValue] of Object.entries(canonical)) {
      const key = resolveFieldKey(rawKey, null);
      if (!key) {
        unmapped.push(rawKey);
        continue;
      }
      fields[key] = rawValue;
    }
    return { fields, unmapped };
  }
  if (entry && entry.fields && typeof entry.fields === "object" && !Array.isArray(entry.fields)) {
    for (const [rawKey, rawValue] of Object.entries(entry.fields)) {
      const key = resolveFieldKey(rawKey, null);
      if (!key) {
        unmapped.push(rawKey);
        continue;
      }
      fields[key] = rawValue;
    }
    return { fields, unmapped };
  }
  const modules = entry && entry.modules && typeof entry.modules === "object" ? entry.modules : entry;
  for (const [rawModuleKey, moduleValue] of Object.entries(modules || {})) {
    const moduleKey = resolveModuleKey(rawModuleKey);
    if (!moduleKey || moduleKey === "provenance") {
      if (!["brand", "dna", "sources", "products", "meta", "schema_version"].includes(rawModuleKey)) unmapped.push(rawModuleKey);
      continue;
    }
    if (moduleValue == null || moduleValue === "") continue;
    if (typeof moduleValue === "string" || typeof moduleValue === "number") {
      const key = MODULE_DEFAULT_FIELDS[moduleKey];
      if (key) fields[key] = moduleValue;
      continue;
    }
    if (Array.isArray(moduleValue)) {
      if (moduleKey === "audience") fields["audience.personas"] = moduleValue;
      else if (moduleKey === "content_strategy") fields["content_strategy.pillars"] = moduleValue;
      else if (moduleKey === "platform_strategy") {
        for (const item of moduleValue) {
          if (!item || typeof item !== "object") continue;
          const platform = String(item.platform || item.name || "").toLowerCase();
          if (platform && ["instagram", "facebook", "tiktok"].includes(platform)) fields[`platform_strategy.${platform}`] = item;
        }
      } else unmapped.push(rawModuleKey);
      continue;
    }
    if (typeof moduleValue === "object") {
      for (const [rawFieldKey, rawValue] of Object.entries(moduleValue)) {
        if (moduleKey === "platform_strategy" && ["instagram", "facebook", "tiktok"].includes(rawFieldKey.toLowerCase())) {
          fields[`platform_strategy.${rawFieldKey.toLowerCase()}`] = rawValue;
          continue;
        }
        const key = resolveFieldKey(rawFieldKey, moduleKey);
        if (!key) {
          unmapped.push(`${rawModuleKey}.${rawFieldKey}`);
          continue;
        }
        fields[key] = rawValue;
      }
    }
  }
  return { fields, unmapped };
}

export function parseImportPayload(raw) {
  let data = raw;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return { entries: [], errors: ["JSON 格式不正确，请检查文件内容。"] };
    }
  }
  if (!data || typeof data !== "object") return { entries: [], errors: ["导入内容必须是 JSON 对象或数组。"] };

  let list;
  if (Array.isArray(data)) list = data;
  else if (Array.isArray(data.brands)) list = data.brands;
  else if (data.brand || data.dna) list = [data];
  else if (data.modules) list = [{ modules: data.modules, brand: data.brand, sources: data.sources }];
  else list = [data];

  const entries = [];
  const errors = [];
  list.forEach((rawEntry, index) => {
    if (!rawEntry || typeof rawEntry !== "object") {
      errors.push(`第 ${index + 1} 个品牌数据不是对象。`);
      return;
    }
    const entry = rawEntry;
    const brand = entry.brand && typeof entry.brand === "object" ? entry.brand : entry;
    const collected = collectFields(entry);
    const sources = Array.isArray(entry.sources) ? entry.sources.map(normalizeSource) : [];
    const name =
      String(brand.name || brand.brand_name || "").trim() ||
      String((collected.fields["basic.name_cn"] || {}).value || collected.fields["basic.name_cn"] || "").trim() ||
      `导入品牌 ${index + 1}`;
    entries.push({
      name,
      official_url: String(brand.official_url || (collected.fields["basic.official_url"] || {}).value || "").trim(),
      fields: collected.fields,
      sources,
      products: Array.isArray(entry.products) ? entry.products : [],
      unmapped: collected.unmapped,
      index,
    });
  });
  return { entries, errors };
}

export function previewImport(raw, options) {
  const opts = options || {};
  const defaultStatus = BRAND_DNA_STATUSES.includes(opts.default_status) ? opts.default_status : "ai_suggested";
  const parsed = parseImportPayload(raw);
  const brands = [];
  for (const entry of parsed.entries) {
    const fields = ensureAllDnaFields({});
    const warnings = [];
    const errors = [];
    const unmapped = [...entry.unmapped];
    for (const [rawKey, rawValue] of Object.entries(entry.fields)) {
      const key = resolveFieldKey(rawKey, null);
      const def = BRAND_DNA_FIELD_MAP[key];
      if (!def) {
        unmapped.push(rawKey);
        continue;
      }
      const result = normalizeField(def, rawValue, defaultStatus);
      fields[key] = result.field;
      warnings.push(...result.warnings);
      errors.push(...result.errors);
    }
    const stats = dnaStats(fields);
    const moduleSet = new Set();
    let fieldCount = 0;
    for (const [key, field] of Object.entries(fields)) {
      const def = BRAND_DNA_FIELD_MAP[key];
      if (!def || def.aux) continue;
      if (field.status === "not_applicable") continue;
      if (isEmptyFieldValue(def, field.value)) continue;
      fieldCount += 1;
      moduleSet.add(key.split(".")[0]);
    }
    const modules = [...moduleSet];
    brands.push({
      index: entry.index,
      name: entry.name,
      official_url: entry.official_url,
      field_count: fieldCount,
      status_counts: { confirmed: stats.confirmed, ai_suggested: stats.ai_suggested, pending: stats.pending, not_applicable: stats.not_applicable },
      modules_recognized: modules,
      missing_core: stats.core_missing.slice(0, 20),
      sources_count: entry.sources.length,
      products_count: entry.products.length,
      unmapped,
      warnings,
      errors,
      level: stats.level,
      level_label: stats.level_label,
      stats,
      _fields: fields,
      _sources: entry.sources,
    });
  }
  return { ok: parsed.errors.length === 0, errors: [...parsed.errors], brands, schema_version: BRAND_DNA_SCHEMA_VERSION };
}

export function mergeImportFields(existingFields, incomingFields, mode) {
  const base = ensureAllDnaFields(existingFields);
  const incoming = ensureAllDnaFields(incomingFields);
  const skipped = [];
  const updated = [];
  for (const [key, field] of Object.entries(incoming)) {
    const def = BRAND_DNA_FIELD_MAP[key];
    if (!def) continue;
    const existing = base[key];
    const incomingEmpty = isEmptyFieldValue(def, field.value);
    if (mode !== "overwrite" && existing && !isEmptyFieldValue(def, existing.value)) {
      skipped.push(key);
      continue;
    }
    if (incomingEmpty && mode !== "overwrite") {
      skipped.push(key);
      continue;
    }
    base[key] = { ...field, updated_at: "" };
    updated.push(key);
  }
  return { fields: base, skipped, updated };
}

export function exportBrandArchive({ brand, fields, sources, products, meta }) {
  const schema = ensureAllDnaFields(fields);
  return {
    brand: {
      id: brand && brand.id,
      name: (brand && brand.name) || "",
      official_url: (brand && brand.official_url) || "",
      industry: (brand && brand.industry) || "",
      positioning: (brand && brand.positioning) || "",
      brand_story: (brand && brand.brand_story) || "",
      target_audience: (brand && brand.target_audience) || "",
      tone: (brand && brand.tone) || "",
      keywords: (brand && brand.keywords) || "",
      banned_words: (brand && brand.banned_words) || "",
      brand_colors: (brand && brand.brand_colors) || "",
      social_accounts: (brand && brand.social_accounts) || "",
      notes: (brand && brand.notes) || "",
    },
    dna: {
      version: BRAND_DNA_SCHEMA_VERSION,
      fields: schema,
    },
    sources: (sources || []).map((s) => ({
      id: s.id,
      source_type: s.source_type,
      source_name: s.source_name,
      source_url: s.source_url,
      source_description: s.source_description,
      collected_at: s.collected_at,
      verified_at: s.verified_at,
      verified_by: s.verified_by,
    })),
    products: (products || []).map((p) => ({
      id: p.id,
      title: p.title,
      category: p.category,
      price: p.price,
      currency: p.currency,
      product_url: p.product_url,
      series: p.series,
      materials: p.materials,
      crafts: p.crafts,
      dimensions: p.dimensions,
      weight: p.weight,
    })),
    meta: meta || {},
  };
}
