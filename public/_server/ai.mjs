/**
 * Cloudflare Workers AI 统一调用层（第四阶段第三部分）
 *
 * 设计原则：
 *   1. 只通过 Workers AI 绑定调用，不引入任何外部付费 AI 服务。
 *   2. 默认 Granite（轻量、低成本），仅在明确选择深度分析时使用 Mistral。
 *   3. 记录接口真实返回的 neurons（区分 result.neurons / usage.neurons）；接口未返回时按官方单价估算并标注 source。
 *   4. 提示词严格约束：不虚构互动数据、市场数据、排名，不输出其他品牌私有资料。
 *   5. 输入统一裁剪，避免把全量历史数据塞进单次请求。
 */

export const AI_MODELS = {
  granite: {
    key: "granite",
    id: "@cf/ibm-granite/granite-4.0-h-micro",
    label: "Granite 4.0 H Micro",
    neurons_per_m_input: 1542,
    neurons_per_m_output: 10158,
    max_input_tokens: 131000,
  },
  mistral: {
    key: "mistral",
    id: "@cf/mistralai/mistral-small-3.1-24b-instruct",
    label: "Mistral Small 3.1 24B",
    neurons_per_m_input: 31876,
    neurons_per_m_output: 50488,
    max_input_tokens: 128000,
  },
};

export const AI_MODES = {
  standard: { key: "standard", model: "granite", label: "标准分析（Granite）" },
  deep: { key: "deep", model: "mistral", label: "深度分析（Mistral）" },
};

export const AI_FEATURES = {
  trend_analysis: "趋势 AI 分析",
  topic_generate: "AI 选题生成",
};

// 调用前保守预估下限：真实消耗以接口返回为准，这里只用于额度预留与并发保护
export const AI_ESTIMATED_NEURONS = { granite: 40, mistral: 320 };

// 第四阶段第三部分生产部署前统一预算：单会员 1000 / 全站 7000，每日 00:00 UTC 重置
const DEFAULT_MEMBER_DAILY_NEURONS = 1000;
const DEFAULT_SITE_DAILY_NEURONS = 7000;

function positiveNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function resolveAiMode(mode) {
  const key = String(mode || "").trim();
  if (key === "deep" || key === "mistral") return AI_MODES.deep;
  return AI_MODES.standard;
}

export function aiLimits(env) {
  return {
    member_daily_neurons: positiveNumber(env && env.AI_MEMBER_DAILY_NEURONS, DEFAULT_MEMBER_DAILY_NEURONS),
    site_daily_neurons: positiveNumber(env && env.AI_SITE_DAILY_NEURONS, DEFAULT_SITE_DAILY_NEURONS),
  };
}

export function aiAvailable(env) {
  return !!(env && env.AI && typeof env.AI.run === "function");
}

/** UTC 当天 00:00 的 ISO 时间（与 Cloudflare 每日 Neurons 重置口径一致） */
export function utcDayStart(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

export function estimateNeurons(modelKey, usage) {
  const model = AI_MODELS[modelKey] || AI_MODELS.granite;
  const prompt = Number(usage && usage.prompt_tokens) || 0;
  const completion = Number(usage && usage.completion_tokens) || 0;
  if (!prompt && !completion) return 0;
  const value =
    (prompt * model.neurons_per_m_input + completion * model.neurons_per_m_output) / 1e6;
  return Math.round(value * 1000) / 1000;
}

/**
 * 按字符类别统计，用于输入 Token 预估。
 * 说明：中文/日文/韩文按 1.5 Token/字估算（BPE 可能把生僻字拆成多个 Token），
 * ASCII 按 3.5 字符/Token（英文实测约 2.9 字符/Token），其他 Unicode 按 1.5 Token/字。
 */
export function classifyPromptChars(text) {
  let cjk = 0;
  let ascii = 0;
  let other = 0;
  let emoji = 0;
  for (const ch of String(text == null ? "" : text)) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x1f000 && cp <= 0x1faff) emoji += 1;
    else if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff)
    )
      cjk += 1;
    else if (cp <= 0x7f) ascii += 1;
    else other += 1;
  }
  return { cjk, ascii, other, emoji };
}

/** 输入 Token 保守预估（不依赖外部 tokenizer；每条消息另加 4 Token 结构开销） */
export function estimatePromptTokens(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let total = 8;
  for (const item of list) {
    const counts = classifyPromptChars(item && item.content);
    total += 4;
    total += counts.cjk * 1.5 + counts.ascii / 3.5 + counts.other * 1.5 + counts.emoji * 2;
  }
  return Math.ceil(total);
}

/**
 * 调用前保守预估（用于额度预留）：
 *   - 输入按字符类别估算 Token（中文不再使用 字符数/2，避免系统性低估）；
 *   - 输出按请求的最大 max_tokens 估算；
 *   - 叠加 15% 安全余量；
 *   - 不低于模型保底值（Granite 40 / Mistral 320）。
 * 真实消耗仍以接口返回的 neurons / usage.neurons 为准。
 */
export function estimateRequestNeurons({ modelKey, messages, maxTokens }) {
  const model = AI_MODELS[modelKey] || AI_MODELS.granite;
  const promptTokens = estimatePromptTokens(messages);
  const completionTokens = Math.max(1, Number(maxTokens) || 900);
  const raw = (promptTokens * model.neurons_per_m_input + completionTokens * model.neurons_per_m_output) / 1e6;
  const withMargin = Math.ceil(raw * 1.15 * 1000) / 1000;
  const floor = AI_ESTIMATED_NEURONS[model.key] || 40;
  return Math.max(floor, withMargin);
}

function normalizeUsage(raw) {
  const usage = raw && typeof raw === "object" ? raw : {};
  const prompt = Number(usage.prompt_tokens != null ? usage.prompt_tokens : usage.input_tokens);
  const completion = Number(
    usage.completion_tokens != null ? usage.completion_tokens : usage.output_tokens
  );
  return {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
  };
}

/**
 * 读取接口返回的真实 Neurons，并保留来源标签：
 *   - result.neurons       顶层字段
 *   - usage.neurons        usage 内字段
 *   - estimated            Token 单价估算
 *   - none                 无法获取用量
 */
function readReturnedNeurons(result) {
  if (result && typeof result.neurons === "number" && Number.isFinite(result.neurons)) {
    return { neurons: result.neurons, source: "result.neurons" };
  }
  if (
    result &&
    result.usage &&
    typeof result.usage.neurons === "number" &&
    Number.isFinite(result.usage.neurons)
  ) {
    return { neurons: result.usage.neurons, source: "usage.neurons" };
  }
  return null;
}

/**
 * 调用 Workers AI。
 * 返回：{ ok, text, model, usage:{prompt_tokens,completion_tokens}, neurons, neuron_source, error, message }
 */
export async function callWorkersAi({ env, modelKey, messages, maxTokens = 900, temperature = 0.4 }) {
  const model = AI_MODELS[modelKey] || AI_MODELS.granite;
  if (!aiAvailable(env)) {
    return {
      ok: false,
      model: model.key,
      model_id: model.id,
      error: "ai_not_configured",
      message: "Workers AI 尚未配置（缺少 AI 绑定），本次未调用模型。",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      neurons: 0,
      neuron_source: "none",
    };
  }
  try {
    const result = await env.AI.run(model.id, {
      messages,
      max_tokens: maxTokens,
      temperature,
    });
    let text = "";
    if (typeof result === "string") text = result;
    else if (result && typeof result.response === "string") text = result.response;
    else if (result && result.result && typeof result.result.response === "string") text = result.result.response;
    else if (result && typeof result === "object") text = JSON.stringify(result);
    if (!text.trim()) {
      return {
        ok: false,
        model: model.key,
        model_id: model.id,
        error: "ai_empty",
        message: "AI 返回内容为空，请稍后重试。",
        usage: normalizeUsage(result && result.usage),
        neurons: 0,
        neuron_source: "none",
      };
    }
    const usage = normalizeUsage(result && result.usage);
    const returned = readReturnedNeurons(result);
    let neurons = 0;
    let neuronSource = "none";
    if (returned) {
      neurons = returned.neurons;
      neuronSource = returned.source;
    } else if (usage.prompt_tokens > 0 || usage.completion_tokens > 0) {
      const estimated = estimateNeurons(model.key, usage);
      if (estimated > 0) {
        neurons = estimated;
        neuronSource = "estimated";
      }
    }
    return {
      ok: true,
      text,
      model: model.key,
      model_id: model.id,
      usage,
      neurons,
      neuron_source: neuronSource,
    };
  } catch (err) {
    return {
      ok: false,
      model: model.key,
      model_id: model.id,
      error: "ai_failed",
      message: (err && err.message) || "AI 调用失败，请稍后重试。",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      neurons: 0,
      neuron_source: "none",
    };
  }
}

/** 从模型输出中尽力提取 JSON（兼容 ```json 代码块与前后说明文字） */
export function extractAiJson(text) {
  const value = String(text || "").trim();
  if (!value) return null;
  const fenced = value.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : value;
  const tryParse = (raw) => {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };
  const direct = tryParse(candidate);
  if (direct) return direct;
  const firstObj = candidate.indexOf("{");
  const lastObj = candidate.lastIndexOf("}");
  if (firstObj >= 0 && lastObj > firstObj) {
    const parsed = tryParse(candidate.slice(firstObj, lastObj + 1));
    if (parsed) return parsed;
  }
  const firstArr = candidate.indexOf("[");
  const lastArr = candidate.lastIndexOf("]");
  if (firstArr >= 0 && lastArr > firstArr) {
    const parsed = tryParse(candidate.slice(firstArr, lastArr + 1));
    if (parsed) return parsed;
  }
  return null;
}

function cleanText(value, max) {
  if (value == null || typeof value === "object") return "";
  const out = String(value).replace(/\u0000/g, "").replace(/\s+/g, " ").trim();
  return max && out.length > max ? out.slice(0, max) : out;
}

function cleanList(value, max = 6, itemMax = 60) {
  const raw = Array.isArray(value) ? value : value == null ? [] : String(value).split(/[,，、;；\n]/);
  const out = [];
  for (const item of raw) {
    const text = cleanText(item, itemMax);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

export function buildAiSystemPrompt() {
  return [
    "你是社媒内容策划助手，服务跨境电商独立站品牌。",
    "必须严格遵守：",
    "1. 只输出一个合法 JSON 对象，不要输出 Markdown 代码块以外的解释文字。",
    "2. 不得虚构浏览量、点赞量、评论量、销售数据、市场规模、热门排名等数据；没有真实数据时写「暂无数据」。",
    "3. 不得把关键词命中数量当作趋势热度。",
    "4. 品牌相关性、热度、可行性都属于「AI 判断」，不是已验证的市场事实，需在理由中说明依据。",
    "5. 不得输出其他品牌的名称、品牌档案、产品资料、客户信息或私有案例内容。",
    "6. 共享案例只能作为公开参考，不得当作当前品牌的产品或品牌事实。",
    "7. 不要复制原始案例文案，只提炼主题、表达形式与创意方向。",
    "8. 信息不足时写「待补充」或「未知数据」，不得编造。",
  ].join("\n");
}

/**
 * 趋势 AI 分析提示词。
 * items: [{ id, scope, title, summary, platform, hashtags, content_format, published_at, source_url, source_name, industry, note }]
 */
export function buildTrendAnalysisMessages({ brand, products, items, mode }) {
  const lines = [];
  lines.push("【分析任务】");
  lines.push("请分析下列市场趋势 / 案例，判断它们与当前品牌的内容相关性，并给出可执行的内容机会建议。");
  lines.push("");
  lines.push("【当前品牌】");
  lines.push(brand && brand.prompt ? brand.prompt : "- 待补充");
  lines.push("");
  lines.push("【当前品牌产品资料】");
  if (Array.isArray(products) && products.length) {
    for (const product of products.slice(0, 6)) {
      lines.push(
        `- ${cleanText(product.title, 80)}${product.category ? "｜分类：" + cleanText(product.category, 40) : ""}` +
          `${product.selling_points ? "｜卖点：" + cleanText(product.selling_points, 160) : ""}` +
          `${product.target_audience ? "｜受众：" + cleanText(product.target_audience, 80) : ""}`
      );
    }
  } else {
    lines.push("- 暂无产品资料");
  }
  lines.push("");
  lines.push("【趋势与案例】（只包含当前会员有权访问的数据）");
  items.forEach((item, index) => {
    lines.push(`#${index + 1} trend_id=${item.id} 来源=${item.scope_label} 平台=${item.platform || "other"}`);
    lines.push(`标题：${cleanText(item.title, 240) || "暂无标题"}`);
    if (item.summary) lines.push(`摘要：${cleanText(item.summary, 500)}`);
    if (item.hashtags && item.hashtags.length) lines.push(`标签：${item.hashtags.slice(0, 8).join(" ")}`);
    if (item.content_format) lines.push(`内容形式：${item.content_format}`);
    if (item.published_at) lines.push(`发布时间：${item.published_at}`);
    if (item.match_terms && item.match_terms.length) {
      lines.push(`规则匹配依据（关键词命中，不代表热度）：${item.match_terms.slice(0, 8).join("、")}`);
    }
    if (item.note) lines.push(`提交备注：${cleanText(item.note, 240)}`);
    lines.push(`原始链接：${item.source_url}`);
    lines.push("");
  });
  lines.push("【输出要求】");
  lines.push(
    '返回 JSON：{"overall_summary":"整体结论","brand_match":"high|medium|low|unknown","brand_match_reason":"匹配理由","items":[{"trend_id":数字,"theme":"趋势主题","summary":"趋势摘要","brand_relevance":{"level":"high|medium|low|unknown","reason":"与品牌定位的匹配理由"},"content_opportunity":"内容机会","recommended_platforms":["instagram"],"recommended_formats":["reels"],"related_products":["产品名称"],"recommendation":"执行建议","confidence":"ai_judgment"}],"caveats":["数据限制说明"]}'
  );
  lines.push("每个输入 trend_id 必须对应输出一个 item，不得遗漏或新增 trend_id。");
  lines.push("推荐平台只能从 instagram / facebook / tiktok 中选择；推荐内容形式只能从 single_image / carousel / reels / koc_video / ai_video / product_video / talking_video / other 中选择。");
  lines.push("如果没有任何真实互动数据，caveats 中必须说明「暂无真实互动数据，热度与可行性仅为 AI 判断」。");
  lines.push("只输出 JSON。");
  return [
    { role: "system", content: buildAiSystemPrompt() },
    { role: "user", content: lines.join("\n") },
  ];
}

/**
 * AI 选题生成提示词。
 */
export function buildTopicAiMessages({ brand, products, items, direction, platforms, audience, goal, contentType }) {
  const lines = [];
  lines.push("【选题生成任务】");
  lines.push("请结合当前品牌、产品与所选趋势参考，生成符合品牌定位的原创社媒选题。");
  lines.push("禁止直接复制原始案例的文案或创意表达，只能借鉴主题、表达形式与创意方向。");
  lines.push("");
  lines.push("【当前品牌】");
  lines.push(brand && brand.prompt ? brand.prompt : "- 待补充");
  lines.push("");
  lines.push("【产品资料】");
  if (Array.isArray(products) && products.length) {
    for (const product of products.slice(0, 6)) {
      lines.push(
        `- ${cleanText(product.title, 80)}${product.category ? "｜分类：" + cleanText(product.category, 40) : ""}` +
          `${product.selling_points ? "｜卖点：" + cleanText(product.selling_points, 160) : ""}` +
          `${product.target_audience ? "｜受众：" + cleanText(product.target_audience, 80) : ""}`
      );
    }
  } else {
    lines.push("- 暂无产品资料");
  }
  lines.push("");
  lines.push("【本次任务】");
  lines.push(`- 选题方向：${cleanText(direction, 300) || "围绕品牌核心卖点，规划可持续输出的内容"}`);
  lines.push(`- 目标平台：${(platforms || []).join("、") || "未指定"}`);
  if (audience) lines.push(`- 目标受众：${cleanText(audience, 200)}`);
  if (goal) lines.push(`- 内容目标：${cleanText(goal, 60)}`);
  if (contentType) lines.push(`- 内容类型：${cleanText(contentType, 40)}`);
  lines.push("");
  lines.push("【参考趋势与案例】（仅作为公开参考）");
  if (!items.length) {
    lines.push("- 本次未选择趋势参考，请基于品牌与产品资料生成。");
  } else {
    items.forEach((item, index) => {
      lines.push(`#${index + 1} trend_id=${item.id} 来源=${item.scope_label} 平台=${item.platform || "other"}`);
      lines.push(`标题：${cleanText(item.title, 240) || "暂无标题"}`);
      if (item.summary) lines.push(`摘要：${cleanText(item.summary, 400)}`);
      if (item.hashtags && item.hashtags.length) lines.push(`标签：${item.hashtags.slice(0, 8).join(" ")}`);
      if (item.content_format) lines.push(`内容形式：${item.content_format}`);
    });
  }
  lines.push("");
  lines.push("【输出要求】");
  lines.push(
    '返回 JSON：{"topics":[{"title":"选题标题","angle":"核心内容角度","audience":"目标受众","platforms":["instagram"],"content_format":"reels","related_products":["产品名称"],"trend_refs":[{"trend_id":数字,"title":"参考趋势标题"}],"why_brand":"为什么适合当前品牌","creation_tips":"内容创作建议"}]}'
  );
  lines.push("生成 4-6 条选题。trend_refs 中的 trend_id 只能来自上方的参考趋势；没有参考时返回空数组。");
  lines.push("不得出现销量、浏览量、点赞量、评论量、市场规模或热门排名等未经提供的数据。");
  lines.push("只输出 JSON。");
  return [
    { role: "system", content: buildAiSystemPrompt() },
    { role: "user", content: lines.join("\n") },
  ];
}

/**
 * 规范化趋势分析输出。
 * 只保留输入中存在的 trend_id，避免模型编造新的趋势。
 */
export function normalizeTrendAnalysis(raw, items, modelKey) {
  const input = Array.isArray(items) ? items : [];
  const source = raw && typeof raw === "object" ? raw : {};
  const rawItems = Array.isArray(source.items) ? source.items : [];
  const byId = new Map();
  for (const entry of rawItems) {
    const id = Number(entry && entry.trend_id);
    if (Number.isFinite(id) && !byId.has(id)) byId.set(id, entry || {});
  }
  const allowedPlatforms = ["instagram", "facebook", "tiktok"];
  const allowedFormats = ["single_image", "carousel", "reels", "koc_video", "ai_video", "product_video", "talking_video", "other"];
  const normalizedItems = input.map((item) => {
    const entry = byId.get(Number(item.id)) || {};
    const relevance = entry.brand_relevance && typeof entry.brand_relevance === "object" ? entry.brand_relevance : {};
    const level = ["high", "medium", "low", "unknown"].includes(String(relevance.level))
      ? String(relevance.level)
      : "unknown";
    return {
      trend_id: Number(item.id),
      scope: item.scope,
      title: cleanText(item.title, 240),
      source_url: item.source_url,
      platform: item.platform || "other",
      theme: cleanText(entry.theme, 120) || "待补充",
      summary: cleanText(entry.summary, 600) || "待补充",
      brand_relevance: {
        level,
        label: level === "high" ? "高相关" : level === "medium" ? "中等相关" : level === "low" ? "低相关" : "未知",
        reason: cleanText(relevance.reason, 400) || "待补充",
      },
      content_opportunity: cleanText(entry.content_opportunity, 600) || "待补充",
      recommended_platforms: cleanList(entry.recommended_platforms, 3, 20).filter((p) =>
        allowedPlatforms.includes(p)
      ),
      recommended_formats: cleanList(entry.recommended_formats, 4, 24).filter((f) =>
        allowedFormats.includes(f)
      ),
      related_products: cleanList(entry.related_products, 4, 60),
      recommendation: cleanText(entry.recommendation, 500) || "待补充",
      confidence: "ai_judgment",
      confidence_label: "AI 判断",
      views: null,
      likes: null,
      comments: null,
      metrics_note: "暂无真实互动数据",
    };
  });
  const brandMatch = ["high", "medium", "low", "unknown"].includes(String(source.brand_match))
    ? String(source.brand_match)
    : "unknown";
  const caveats = cleanList(source.caveats, 5, 200);
  if (!caveats.some((item) => item.includes("互动数据") || item.includes("AI 判断"))) {
    caveats.push("暂无真实互动数据，热度与可行性仅为 AI 判断，不代表已验证的市场事实。");
  }
  return {
    overall_summary: cleanText(source.overall_summary, 800) || "待补充",
    brand_match: brandMatch,
    brand_match_label:
      brandMatch === "high" ? "高度匹配" : brandMatch === "medium" ? "部分匹配" : brandMatch === "low" ? "匹配度较低" : "未知",
    brand_match_reason: cleanText(source.brand_match_reason, 500) || "待补充",
    items: normalizedItems,
    caveats,
    model: modelKey,
    generated_at: new Date().toISOString(),
    data_labels: {
      existing: "已有数据（实际采集或学员提交）",
      rule_match: "规则匹配（关键词命中及匹配依据，不代表热度）",
      ai_judgment: "AI 判断（分析建议，非已验证事实）",
      unknown: "未知数据（当前无来源支持）",
    },
  };
}

/** 规范化 AI 选题输出；trend_refs 只允许引用真实选中的趋势 */
export function normalizeGeneratedTopics(raw, { items, platformList }) {
  const source = raw && typeof raw === "object" ? raw : {};
  const list = Array.isArray(source.topics) ? source.topics : Array.isArray(raw) ? raw : [];
  const allowedPlatforms = Array.isArray(platformList) && platformList.length ? platformList : ["instagram", "facebook", "tiktok"];
  const allowedFormats = ["single_image", "carousel", "reels", "koc_video", "ai_video", "product_video", "talking_video", "other"];
  const refById = new Map((items || []).map((item) => [Number(item.id), item]));
  return list.slice(0, 6).map((entry) => {
    const refs = Array.isArray(entry && entry.trend_refs) ? entry.trend_refs : [];
    const trendRefs = [];
    for (const ref of refs) {
      const id = Number(ref && ref.trend_id);
      const refItem = refById.get(id);
      if (!refItem) continue;
      if (trendRefs.some((item) => item.trend_id === id)) continue;
      trendRefs.push({
        trend_id: id,
        title: cleanText(refItem.title, 240) || "参考趋势",
        scope: refItem.scope,
        source_url: refItem.source_url,
        platform: refItem.platform || "other",
      });
    }
    const platforms = cleanList(entry && entry.platforms, 3, 20).filter((p) => allowedPlatforms.includes(p));
    const contentFormat = cleanText(entry && entry.content_format, 24);
    return {
      title: cleanText(entry && entry.title, 120) || "未命名选题",
      angle: cleanText(entry && entry.angle, 400) || "待补充",
      audience: cleanText(entry && entry.audience, 200) || "待补充",
      platforms: platforms.length ? platforms : allowedPlatforms.slice(0, 1),
      content_format: allowedFormats.includes(contentFormat) ? contentFormat : "other",
      related_products: cleanList(entry && entry.related_products, 4, 60),
      trend_refs: trendRefs,
      why_brand: cleanText(entry && entry.why_brand, 500) || "待补充",
      creation_tips: cleanText(entry && entry.creation_tips, 500) || "待补充",
    };
  });
}
