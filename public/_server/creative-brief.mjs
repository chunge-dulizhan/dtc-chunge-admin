/**
 * 图片 / 视频创作资料整理（纯规则，不调用任何 AI 服务）
 *
 * 输入当前品牌档案 V2、产品资料、选题、平台文案与学员补充要求，
 * 输出一份可直接复制给外部创作工具使用的结构化创作说明。
 *
 * 可信度规则（与 Brand DNA V2 一致）：
 *   confirmed      → 已确认事实
 *   ai_suggested   → AI 建议，仅供参考，不得当作品牌方确认
 *   pending        → 待确认，不得作为确定事实
 *   not_applicable → 不参与资料整理
 */

import { BRAND_DNA_FIELD_MAP, resolveDnaKey } from "./brand-dna.mjs";

export const BRIEF_KINDS = ["image", "video"];
export const BRIEF_KIND_LABELS = { image: "图片创作资料", video: "视频创作资料" };

const GOAL_TEXT = {
  awareness: "提升曝光",
  engagement: "提升互动",
  conversion: "促进转化",
  trust: "建立信任",
  education: "产品教育",
};
const PLATFORM_TEXT = { instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok" };

const REQUIREMENT_LIMITS = {
  image: {
    purpose: 300,
    subject: 400,
    composition: 500,
    scene: 600,
    lighting: 400,
    visual_consistency: 600,
    product_authenticity: 600,
    avoid: 600,
    extra: 800,
  },
  video: {
    purpose: 300,
    theme: 400,
    direction: 600,
    scene: 600,
    shot_plan: 800,
    camera: 500,
    pacing: 400,
    subtitle: 500,
    duration: 100,
    shooting_scene: 500,
    format: 200,
    visual_consistency: 600,
    product_authenticity: 600,
    avoid: 600,
    extra: 800,
  },
};

export function normalizeBriefKind(value) {
  return BRIEF_KINDS.includes(value) ? value : "";
}

function asText(value, max) {
  if (value == null || typeof value === "object") return "";
  const text = String(value).replace(/\u0000/g, "").replace(/\s+/g, " ").trim();
  return max && text.length > max ? text.slice(0, max) : text;
}

function asListText(value, max) {
  if (Array.isArray(value)) {
    return asText(
      value
        .map((item) => (typeof item === "string" || typeof item === "number" ? String(item).trim() : ""))
        .filter(Boolean)
        .join("、"),
      max
    );
  }
  return asText(value, max);
}

function dnaFieldText(def, field) {
  if (!def || !field) return "";
  if (def.type === "array") return asListText(field.value, 900);
  if (def.type === "platform" || def.type === "repeatable" || def.type === "object") {
    return "";
  }
  return asText(field.value, def.max || 2000);
}

function statusTag(status) {
  if (status === "confirmed") return "已确认";
  if (status === "ai_suggested") return "AI 建议";
  if (status === "pending") return "待确认";
  return "";
}

function line(text, tag) {
  return { text, tag: tag || "" };
}

function money(product) {
  if (!product || product.price == null) return "";
  return `${product.currency || "USD"} ${product.price}`;
}

function pickDna(brand, key) {
  if (!brand || !brand.dna_fields) return null;
  const fullKey = resolveDnaKey(key);
  const def = BRAND_DNA_FIELD_MAP[fullKey];
  const field = brand.dna_fields[fullKey];
  if (!def || !field || field.status === "not_applicable") return null;
  return { fullKey, def, field, text: dnaFieldText(def, field) };
}

/**
 * 规范化学员补充要求，忽略对象、数组等非文本值。
 */
export function normalizeBriefRequirements(kind, raw) {
  const limits = REQUIREMENT_LIMITS[kind] || REQUIREMENT_LIMITS.image;
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, max] of Object.entries(limits)) {
    const text = asText(raw[key], max);
    if (text) out[key] = text;
  }
  return out;
}

function collectBrand(brand, kind) {
  const lines = [];
  const missing = [];
  const state = { has_any: false, has_ai: false, has_pending: false };
  if (!brand) {
    missing.push("品牌档案（未关联品牌，品牌视觉与语言规范待补充）");
    return { lines, missing, state };
  }
  state.has_any = true;

  const push = (label, key, opts) => {
    const item = pickDna(brand, key);
    if (!item || !item.text) {
      if (opts && opts.required) missing.push(label);
      return "";
    }
    if (item.field.status === "ai_suggested") state.has_ai = true;
    if (item.field.status === "pending") state.has_pending = true;
    lines.push(line(`${label}：${item.text}`, statusTag(item.field.status)));
    return item.text;
  };

  const nameEn = pickDna(brand, "basic.name_en");
  const nameCn = pickDna(brand, "basic.name_cn");
  const name = (nameEn && nameEn.text) || (nameCn && nameCn.text) || brand.name || "";
  if (name) {
    lines.push(line(`品牌名称：${name}`, ""));
  } else {
    missing.push("品牌名称");
  }

  const image = kind === "image";
  push("品牌定位", "positioning.positioning", { required: true });
  push("品牌细分领域", "positioning.niche");
  push("品牌视觉风格", "visual.style", { required: true });
  push("品牌主色", "visual.primary_colors", { required: true });
  push("品牌辅助色", "visual.secondary_colors");
  push("品牌摄影风格", "visual.photography");
  if (image) {
    push("图片构图规范", "visual.composition");
    push("产品展示规范", "visual.product_shots");
    push("场景图片规范", "visual.scene_shots");
    push("社媒图片风格", "visual.social_style");
  } else {
    push("视频视觉风格", "visual.video_style");
    push("镜头与构图规范", "visual.composition");
    push("场景图片规范", "visual.scene_shots");
    push("社媒图片风格", "visual.social_style");
  }
  push("视觉禁用规范", "visual.prohibited");
  push("品牌语言风格", "voice.tone", { required: true });
  push("品牌表达风格", "voice.style");
  push("品牌禁用表达", "voice.banned");

  const limits = [
    ["不允许虚构的信息", "compliance.no_fabrication", true],
    ["产品宣传限制", "compliance.product_claims", false],
    ["材质与工艺表达限制", "compliance.material_craft_limits", false],
    ["价格及优惠表达要求", "compliance.price_promo_rules", false],
    ["品牌敏感表达", "compliance.sensitive", false],
    ["其他内容创作要求", "compliance.other", false],
  ];
  for (const [label, key, required] of limits) push(label, key, { required });

  return { lines, missing, state };
}

function collectProduct(product) {
  const lines = [];
  const missing = [];
  if (!product) {
    missing.push("产品资料（未选择产品）");
    return { lines, missing };
  }
  const add = (label, value, required) => {
    const text = asText(value, 900);
    if (text) {
      lines.push(line(`${label}：${text}`, "产品资料"));
    } else if (required) {
      missing.push(label);
    }
  };
  add("产品名称", product.title, true);
  if (product.series) add("产品系列", product.series);
  if (product.category) add("产品分类", product.category);
  add("产品材料", product.materials, true);
  add("产品工艺", product.crafts, true);
  add("产品卖点", product.selling_points, true);
  add("产品价格", money(product), true);
  if (product.description) add("产品外观与已知特征", product.description);
  if (product.target_customer) add("目标客户", product.target_customer);
  if (product.target_audience) add("目标受众", product.target_audience);
  if (product.keywords) add("产品关键词", product.keywords);
  if (product.product_url) add("产品链接", product.product_url);

  const dimensions = asText(product.dimensions, 500);
  const weight = asText(product.weight, 200);
  if (dimensions) lines.push(line(`产品尺寸：${dimensions}`, "产品资料"));
  else missing.push("产品尺寸（资料未提供，不得推断）");
  if (weight) lines.push(line(`产品重量：${weight}`, "产品资料"));
  else missing.push("产品重量（资料未提供，不得推断）");
  if (product.notes) add("产品补充备注", product.notes);

  return { lines, missing };
}

function collectContent(topic, post, platform) {
  const lines = [];
  const missing = [];
  if (topic) {
    lines.push(line(`当前选题：${topic.title}`, "已确认"));
    if (topic.direction) lines.push(line(`选题方向：${asText(topic.direction, 900)}`, "已确认"));
    if (topic.audience) lines.push(line(`目标客户：${asText(topic.audience, 500)}`, "已确认"));
  } else {
    missing.push("选题资料（未关联选题）");
  }
  if (post) {
    if (post.caption) lines.push(line(`当前平台文案：${asText(post.caption, 1500)}`, "已确认"));
    if (post.cta) lines.push(line(`文案 CTA：${asText(post.cta, 400)}`, "已确认"));
    if (post.hashtags) lines.push(line(`文案标签：${asText(post.hashtags, 500)}`, "已确认"));
    if (post.media_brief) lines.push(line(`配图 / 视频要求：${asText(post.media_brief, 800)}`, "已确认"));
  }
  return { lines, missing };
}

function collectPlatformGoal(topic, post, platform) {
  const lines = [];
  const missing = [];
  const finalPlatform = (post && post.platform) || platform || "";
  const platforms = finalPlatform
    ? [PLATFORM_TEXT[finalPlatform] || finalPlatform]
    : topic && topic.platforms && topic.platforms.length
      ? topic.platforms.map((p) => PLATFORM_TEXT[p] || p)
      : [];
  if (platforms.length) {
    lines.push(line(`发布平台：${platforms.join("、")}`, post || !platform ? "已确认" : "系统整理"));
  } else {
    missing.push("发布平台（未关联平台文案）");
  }
  const goal = topic && topic.goal ? GOAL_TEXT[topic.goal] || topic.goal : "";
  if (goal) lines.push(line(`内容目标：${goal}`, "已确认"));
  else missing.push("内容目标");
  if (topic && topic.content_type) {
    lines.push(line(`内容类型：${topic.content_type}`, "已确认"));
  }
  return { lines, missing };
}

function collectImageRequirements(ctx) {
  const req = ctx.requirements;
  const brand = ctx.brand;
  const product = ctx.product;
  const topic = ctx.topic;
  const lines = [];
  const missing = [];

  const add = (label, value, tag, required) => {
    const text = asText(value, 900);
    if (text) lines.push(line(`${label}：${text}`, tag));
    else if (required) missing.push(label);
  };

  add("图片用途", req.purpose || "社媒内容配图", req.purpose ? "学员补充" : "系统整理", true);
  add("图片主体", req.subject || (product && product.title) || (topic && topic.title), req.subject ? "学员补充" : "系统整理", true);

  const composition = req.composition || (pickDna(brand, "visual.composition") || {}).text;
  const compositionTag = req.composition
    ? "学员补充"
    : (() => {
        const item = pickDna(brand, "visual.composition");
        return item ? statusTag(item.field.status) : "";
      })();
  add("画面构图方向", composition, compositionTag, true);

  const sceneItem = pickDna(brand, "visual.scene_shots");
  const scene = req.scene || (sceneItem && sceneItem.text) || (topic && topic.direction);
  const sceneTag = req.scene ? "学员补充" : sceneItem && sceneItem.text ? statusTag(sceneItem.field.status) : "系统整理";
  add("场景与背景方向", scene, sceneTag, true);

  const lightItem = pickDna(brand, "visual.photography");
  const lighting = req.lighting || (lightItem && lightItem.text);
  const lightingTag = req.lighting ? "学员补充" : lightItem ? statusTag(lightItem.field.status) : "";
  add("光线与氛围方向", lighting, lightingTag, true);

  add(
    "品牌视觉一致性要求",
    req.visual_consistency ||
      (brand && brand.dna_fields
        ? "画面需遵循上述品牌视觉规范、主色与摄影风格，保持与品牌现有内容一致的视觉语言。"
        : "品牌视觉规范缺失，需人工确认后再统一画面风格。"),
    req.visual_consistency ? "学员补充" : "系统整理",
    false
  );
  add(
    "产品真实性要求",
    req.product_authenticity ||
      "产品颜色、材质、结构与配件以产品资料为准，不得改变或添加未提供的配件；未提供的尺寸、重量不得推断。",
    req.product_authenticity ? "学员补充" : "系统整理",
    false
  );
  const prohibited = (pickDna(brand, "visual.prohibited") || {}).text;
  add(
    "需要避免的画面内容",
    req.avoid || prohibited || "避免出现文字、水印、变形、低清晰度以及与产品不符的配件或背景。",
    req.avoid ? "学员补充" : prohibited ? "已确认" : "系统整理",
    false
  );
  add("补充说明", req.extra, "学员补充", false);

  return { lines, missing };
}

function collectVideoRequirements(ctx) {
  const req = ctx.requirements;
  const brand = ctx.brand;
  const product = ctx.product;
  const topic = ctx.topic;
  const lines = [];
  const missing = [];

  const add = (label, value, tag, required) => {
    const text = asText(value, 1200);
    if (text) lines.push(line(`${label}：${text}`, tag));
    else if (required) missing.push(label);
  };

  add("视频用途", req.purpose || "社媒短视频内容", req.purpose ? "学员补充" : "系统整理", true);
  add("视频主题", req.theme || (topic && topic.title) || (product && product.title), req.theme ? "学员补充" : "系统整理", true);
  add(
    "视频表现方向",
    req.direction || (topic && topic.direction),
    req.direction ? "学员补充" : "系统整理",
    true
  );

  const sceneItem = pickDna(brand, "visual.scene_shots");
  const scene = req.scene || (sceneItem && sceneItem.text);
  add("视频场景", scene, req.scene ? "学员补充" : sceneItem ? statusTag(sceneItem.field.status) : "", true);

  add(
    "画面内容安排",
    req.shot_plan || "0-3 秒：产品特写与强钩子；3-8 秒：材料、工艺与细节展示；8 秒后：佩戴 / 使用场景与行动引导。",
    req.shot_plan ? "学员补充" : "系统整理",
    false
  );
  add(
    "镜头及画面切换方向",
    req.camera || (pickDna(brand, "visual.video_style") || {}).text || "以产品细节特写与稳定镜头为主，避免快速晃动。",
    req.camera ? "学员补充" : "系统整理",
    false
  );
  add(
    "视频节奏",
    req.pacing || "前 3 秒节奏紧凑，随后稳定展示产品细节与使用场景。",
    req.pacing ? "学员补充" : "系统整理",
    false
  );
  add(
    "字幕或口播要求",
    req.subtitle || "按发布平台添加简洁字幕；如有口播，使用品牌语气，不夸大产品功能。",
    req.subtitle ? "学员补充" : "系统整理",
    false
  );
  add("视频时长", req.duration, req.duration ? "学员补充" : "", true);
  add("拍摄场景", req.shooting_scene, req.shooting_scene ? "学员补充" : "", true);
  add("表现形式", req.format, req.format ? "学员补充" : "", false);
  add(
    "品牌视觉一致性要求",
    req.visual_consistency ||
      (brand && brand.dna_fields
        ? "画面需遵循上述品牌视觉规范、主色与视频视觉风格，保持与品牌现有内容一致的视觉语言。"
        : "品牌视觉规范缺失，需人工确认后再统一画面风格。"),
    req.visual_consistency ? "学员补充" : "系统整理",
    false
  );
  add(
    "产品真实性要求",
    req.product_authenticity ||
      "产品颜色、材质、结构与配件以产品资料为准，不得改变或添加未提供的配件；未提供的尺寸、重量不得推断。",
    req.product_authenticity ? "学员补充" : "系统整理",
    false
  );
  const prohibited = (pickDna(brand, "visual.prohibited") || {}).text;
  add(
    "需要避免的画面内容",
    req.avoid || prohibited || "避免出现文字水印、画面抖动、产品变形以及与产品不符的配件。",
    req.avoid ? "学员补充" : prohibited ? "已确认" : "系统整理",
    false
  );
  add("补充说明", req.extra, "学员补充", false);

  return { lines, missing };
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = String(item || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * 生成创作资料。
 * @param {object} ctx
 * @param {"image"|"video"} ctx.kind
 * @param {object|null} ctx.brand    brandDtoWithDna 结果
 * @param {object|null} ctx.product  productDto
 * @param {object|null} ctx.topic    topicDto
 * @param {object|null} ctx.post     postDto
 * @param {string} ctx.platform
 * @param {object} ctx.requirements  已规范化的学员补充要求
 */
export function buildCreativeBrief(ctx) {
  const kind = normalizeBriefKind(ctx && ctx.kind) || "image";
  const brand = (ctx && ctx.brand) || null;
  const product = (ctx && ctx.product) || null;
  const topic = (ctx && ctx.topic) || null;
  const post = (ctx && ctx.post) || null;
  const platform = asText(ctx && ctx.platform, 20);
  const requirements = normalizeBriefRequirements(kind, ctx && ctx.requirements);

  const brandPart = collectBrand(brand, kind);
  const productPart = collectProduct(product);
  const contentPart = collectContent(topic, post, platform);
  const platformPart = collectPlatformGoal(topic, post, platform);
  const requirementPart =
    kind === "video"
      ? collectVideoRequirements({ brand, product, topic, requirements })
      : collectImageRequirements({ brand, product, topic, requirements });

  const missing = dedupe([
    ...brandPart.missing,
    ...productPart.missing,
    ...contentPart.missing,
    ...platformPart.missing,
    ...requirementPart.missing,
  ]);

  const warnings = [];
  if (!brand) warnings.push("当前任务未关联品牌档案，品牌视觉、语言与限制信息缺失，请先补充品牌档案。");
  if (!product) warnings.push("当前任务未选择产品，产品材料、工艺、价格等资料缺失。");
  if (brandPart.state.has_ai || brandPart.state.has_pending) {
    warnings.push("品牌资料中包含 AI 建议或待确认字段，已在对应条目标注，不得当作品牌方确认事实使用。");
  }
  if (productPart.missing.some((item) => item.startsWith("产品尺寸") || item.startsWith("产品重量"))) {
    warnings.push("产品尺寸或重量资料未提供，已保持为空，不得自行推断。");
  }

  const brandName = (pickDna(brand, "basic.name_en") || {}).text || (pickDna(brand, "basic.name_cn") || {}).text || (brand && brand.name) || "";
  const productName = (product && product.title) || "";
  const platformName = PLATFORM_TEXT[(post && post.platform) || platform] || "";
  const goalName = topic && topic.goal ? GOAL_TEXT[topic.goal] || topic.goal : "";
  const subject = productName || (topic && topic.title) || "当前任务";

  const title = `${BRIEF_KIND_LABELS[kind]}｜${brandName || "未关联品牌"} / ${subject}${platformName ? " / " + platformName : ""}`;
  const subjectPhrase = brandName ? `${brandName} 的 ${subject}` : subject;
  const platformPhrase = platformName ? `在 ${platformName} 发布的` : "";
  const summary =
    `请基于以下资料，为 ${subjectPhrase} 整理一份${platformPhrase}${kind === "video" ? "视频" : "图片"}创作说明` +
    `${goalName ? `，内容目标为${goalName}` : ""}。` +
    `资料按「已确认 / AI 建议 / 待确认 / 缺失」标注，未提供的产品尺寸与重量不得推断。`;

  const numerals = ["一", "二", "三", "四", "五", "六", "七", "八"];
  const sections = [
    { key: "brand", title: "品牌背景", lines: brandPart.lines },
    { key: "product", title: "产品资料", lines: productPart.lines },
    { key: "content", title: "内容主题", lines: contentPart.lines },
    { key: "platform", title: "平台与发布目标", lines: platformPart.lines },
    { key: "requirements", title: "具体创作要求", lines: requirementPart.lines },
    { key: "missing", title: "资料缺失提示", lines: missing.map((item) => line(item, "缺失")) },
  ]
    .filter((section) => section.lines.length)
    .map((section, index) => ({ ...section, title: `${numerals[index] || index + 1}、${section.title}` }));

  const copyLines = [`【${title}】`, "", summary, ""];
  for (const section of sections) {
    copyLines.push(section.title);
    for (const item of section.lines) {
      copyLines.push(`- ${item.text}${item.tag ? `［${item.tag}］` : ""}`);
    }
    copyLines.push("");
  }
  copyLines.push("【标记说明】");
  copyLines.push("- 已确认：品牌方或可靠资料已确认，可作为事实使用。");
  copyLines.push("- AI 建议：仅为参考，不得表述为品牌方已确认的信息。");
  copyLines.push("- 待确认：尚未验证，不得作为确定事实。");
  copyLines.push("- 缺失：资料未提供，严禁自行补充或推断。");
  copyLines.push("");
  copyLines.push("【使用方式】可直接粘贴到 ChatGPT 进行内容改写，或作为 Midjourney、可灵、Runway 等外部创作工具的说明。");

  return {
    kind,
    title,
    summary,
    sections,
    missing,
    warnings,
    requirements,
    text: copyLines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    context: {
      brand_id: brand ? brand.id : null,
      brand_name: brandName,
      product_id: product ? product.id : null,
      product_title: productName,
      topic_id: topic ? topic.id : null,
      topic_title: (topic && topic.title) || "",
      post_id: post ? post.id : null,
      post_title: (post && post.title) || "",
      platform: (post && post.platform) || platform || "",
      goal: (topic && topic.goal) || "",
      goal_label: goalName,
    },
  };
}
