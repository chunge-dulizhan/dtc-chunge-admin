/**
 * Brand DNA V2：12 模块品牌档案的字段目录与纯函数
 *
 * 该文件同时被服务端 API 与页面共享（页面通过 window.BRAND_DNA_SCHEMA 读取），
 * 保证字段 key、类型、权重、旧字段映射和完整度口径只有一份定义。
 */

export const BRAND_DNA_SCHEMA_VERSION = 2;

export const BRAND_DNA_STATUSES = ["confirmed", "ai_suggested", "pending", "not_applicable"];
export const BRAND_DNA_STATUS_LABELS = {
  confirmed: "已确认",
  ai_suggested: "AI 建议",
  pending: "待确认",
  not_applicable: "不适用",
};

export const BRAND_DNA_SOURCE_TYPES = [
  "brand_input",
  "official_website",
  "existing_proposal",
  "product_materials",
  "market_research",
  "ai_analysis",
  "other",
];
export const BRAND_DNA_SOURCE_LABELS = {
  brand_input: "品牌方填写",
  official_website: "品牌官方网站",
  existing_proposal: "品牌现有全案",
  product_materials: "品牌产品资料",
  market_research: "市场研究",
  ai_analysis: "AI 分析建议",
  other: "其他来源",
};

/** V1 来源枚举 → V2 来源枚举 */
export const BRAND_DNA_SOURCE_TYPE_ALIASES = {
  user_provided: "brand_input",
  official_website: "official_website",
  official_document: "existing_proposal",
  product_page: "product_materials",
  customer_feedback: "market_research",
  external_research: "market_research",
  ai_analysis: "ai_analysis",
  other: "other",
};

export function normalizeSourceType(type) {
  const value = String(type || "").trim();
  if (BRAND_DNA_SOURCE_TYPES.includes(value)) return value;
  return BRAND_DNA_SOURCE_TYPE_ALIASES[value] || "other";
}

const PERSONA_FIELDS = [
  { key: "name", label: "画像名称", type: "string", max: 120 },
  { key: "age", label: "年龄范围", type: "string", max: 100 },
  { key: "gender", label: "性别", type: "string", max: 100 },
  { key: "region", label: "国家或地区", type: "string", max: 160 },
  { key: "occupation", label: "职业及生活方式", type: "text", max: 1200 },
  { key: "interests", label: "兴趣爱好", type: "array", max: 600 },
  { key: "spending", label: "消费能力", type: "string", max: 200 },
  { key: "aesthetic", label: "审美偏好", type: "text", max: 800 },
  { key: "motivation", label: "主要购买动机", type: "array", max: 600 },
  { key: "scenarios", label: "购买场景", type: "array", max: 600 },
  { key: "pain_points", label: "消费痛点", type: "text", max: 800 },
  { key: "concerns", label: "购买顾虑", type: "text", max: 800 },
  { key: "decision_factors", label: "影响购买决策的因素", type: "text", max: 800 },
  { key: "social_platforms", label: "常用社媒平台", type: "array", max: 400 },
  { key: "content_interests", label: "可能关注的内容类型", type: "array", max: 600 },
];

const PILLAR_FIELDS = [
  { key: "name", label: "内容支柱名称", type: "string", max: 120 },
  { key: "positioning", label: "内容定位", type: "text", max: 800 },
  { key: "goal", label: "内容目标", type: "text", max: 800 },
  { key: "audience", label: "核心受众", type: "text", max: 800 },
  { key: "formats", label: "主要内容形式", type: "array", max: 400 },
  { key: "themes", label: "内容主题", type: "array", max: 600 },
  { key: "topic_directions", label: "推荐选题方向", type: "text", max: 1200 },
  { key: "product_link", label: "产品关联", type: "text", max: 600 },
  { key: "value", label: "内容价值", type: "text", max: 800 },
  { key: "cautions", label: "内容创作注意事项", type: "text", max: 800 },
];

const PLATFORM_FIELDS = [
  { key: "goal", label: "平台运营目标", type: "text", max: 800 },
  { key: "audience", label: "平台受众", type: "text", max: 800 },
  { key: "account_positioning", label: "账号定位", type: "text", max: 800 },
  { key: "content_direction", label: "内容方向", type: "text", max: 1200 },
  { key: "formats", label: "内容形式", type: "array", max: 400 },
  { key: "style", label: "内容风格", type: "text", max: 800 },
  { key: "themes", label: "推荐发布主题", type: "text", max: 1200 },
  { key: "product_display", label: "产品展示方式", type: "text", max: 800 },
  { key: "engagement", label: "用户互动策略", type: "text", max: 800 },
  { key: "conversion", label: "引流与转化策略", type: "text", max: 800 },
  { key: "cautions", label: "平台运营注意事项", type: "text", max: 800 },
];

function platformField(key, label, weight) {
  return {
    key,
    label,
    type: "platform",
    weight,
    max: 8000,
    item_fields: PLATFORM_FIELDS,
    placeholder: `分别填写 ${label} 的运营目标、受众、内容方向与转化策略`,
  };
}

export const BRAND_DNA_MODULES = [
  {
    key: "basic",
    label: "品牌基本信息",
    desc: "品牌是谁、来自哪里、卖什么、面向哪些市场。",
    fields: [
      { key: "name_cn", label: "品牌中文名称", type: "string", weight: 3, max: 120, required: true, legacy: "name", placeholder: "例如：薇黛莉亚" },
      { key: "name_en", label: "品牌英文名称", type: "string", weight: 2, max: 120, placeholder: "例如：VERDELIA" },
      { key: "official_url", label: "品牌官方网站", type: "url", weight: 2, max: 500, legacy: "official_url", placeholder: "https://" },
      { key: "logo_url", label: "品牌 Logo 链接", type: "url", weight: 1, max: 500, placeholder: "https://…（本期只存链接，不上传图片）" },
      { key: "founded_at", label: "品牌创立时间", type: "string", weight: 1, max: 100, placeholder: "例如：2019 年 / 2019-05" },
      { key: "industry", label: "品牌所属行业", type: "string", weight: 2, max: 100, legacy: "industry", placeholder: "例如：珠宝首饰" },
      { key: "business_model", label: "品牌经营模式", type: "text", weight: 2, max: 800, placeholder: "例如：独立站 DTC、批发、联名合作" },
      { key: "sales_channels", label: "主要销售渠道", type: "array", weight: 2, max: 600, placeholder: "例如：独立站、Amazon、线下买手店（每行一个）" },
      { key: "target_markets", label: "主要目标市场", type: "array", weight: 2, max: 600, placeholder: "例如：美国、加拿大（每行一个）" },
      { key: "social_platforms", label: "当前运营社媒平台", type: "array", weight: 2, max: 400, placeholder: "例如：Instagram、Facebook、TikTok" },
      { key: "intro", label: "品牌简介", type: "text", weight: 3, max: 20000, legacy: "brand_story", placeholder: "品牌起源、理念、核心业务与想坚持的事情" },
      { key: "core_business", label: "品牌核心业务", type: "text", weight: 2, max: 1200, placeholder: "品牌最主要的业务与收入来源" },
      { key: "social_accounts", label: "社媒账号", type: "array", weight: 0, aux: true, max: 2000, legacy: "social_accounts", placeholder: "每行一个，例如：Instagram: @verdelia" },
      { key: "notes", label: "补充备注", type: "text", weight: 0, aux: true, max: 4000, legacy: "notes", placeholder: "品牌规范、素材限制、其他补充" },
    ],
  },
  {
    key: "positioning",
    label: "品牌定位与核心价值",
    desc: "品牌为谁解决什么问题、坚持什么、与同类有何不同。",
    fields: [
      { key: "positioning", label: "品牌定位", type: "text", weight: 3, max: 1200, legacy: "positioning", placeholder: "一句话说明品牌为谁解决什么问题、与同类有何不同" },
      { key: "niche", label: "品牌所属细分领域", type: "string", weight: 2, max: 200, placeholder: "例如：植物艺术珠宝" },
      { key: "core_philosophy", label: "品牌核心理念", type: "text", weight: 2, max: 1200, placeholder: "品牌最核心的创作与经营理念" },
      { key: "mission", label: "品牌使命", type: "text", weight: 2, max: 800, placeholder: "品牌想为消费者或行业带来什么改变" },
      { key: "vision", label: "品牌愿景", type: "text", weight: 2, max: 800, placeholder: "品牌希望成为什么" },
      { key: "values", label: "品牌价值观", type: "text", weight: 2, max: 1200, placeholder: "品牌坚持的价值准则" },
      { key: "core_value", label: "品牌核心价值", type: "text", weight: 3, max: 1200, placeholder: "品牌最不可替代的价值" },
      { key: "differentiation", label: "品牌差异化优势", type: "text", weight: 3, max: 1200, placeholder: "与同类品牌相比最不同的地方" },
      { key: "advantages", label: "品牌竞争优势", type: "text", weight: 2, max: 1200, placeholder: "设计、材料、工艺、故事、渠道等优势" },
      { key: "customer_value", label: "品牌消费者价值", type: "text", weight: 2, max: 1200, placeholder: "消费者购买品牌后获得的价值" },
      { key: "keywords", label: "品牌定位关键词", type: "array", weight: 2, max: 600, placeholder: "例如：自然、植物、手工、艺术（每行一个）" },
    ],
  },
  {
    key: "story",
    label: "品牌故事与文化",
    desc: "品牌从哪里来、为什么存在、想传递什么。",
    fields: [
      { key: "background", label: "品牌创立背景", type: "text", weight: 2, max: 3000, placeholder: "创立时的行业、市场与个人背景" },
      { key: "origin", label: "品牌创立初衷", type: "text", weight: 2, max: 2000, placeholder: "为什么创立这个品牌" },
      { key: "story", label: "品牌故事", type: "text", weight: 3, max: 20000, placeholder: "完整品牌故事，可用于官网与内容创作" },
      { key: "design_idea", label: "品牌设计理念", type: "text", weight: 3, max: 2000, placeholder: "设计灵感、审美原则、创作方法" },
      { key: "culture", label: "品牌文化来源", type: "text", weight: 2, max: 2000, placeholder: "文化、地域、艺术或家族背景" },
      { key: "craft_heritage", label: "品牌工艺传承", type: "text", weight: 2, max: 2000, placeholder: "工艺来源、传承关系、手作方式" },
      { key: "emotional_value", label: "品牌情感价值", type: "text", weight: 2, max: 1200, placeholder: "品牌希望带给消费者的情感体验" },
      { key: "lifestyle", label: "品牌希望传递的生活方式", type: "text", weight: 2, max: 1200, placeholder: "品牌倡导的生活状态与审美方式" },
      { key: "consumer_connection", label: "品牌与消费者的情感连接", type: "text", weight: 2, max: 1200, placeholder: "品牌如何与消费者建立长期关系" },
    ],
  },
  {
    key: "market",
    label: "目标市场分析",
    desc: "市场在哪里、消费者怎么买、机会与竞争如何。",
    fields: [
      { key: "core_markets", label: "核心目标国家和地区", type: "array", weight: 2, max: 600, placeholder: "例如：美国、加拿大（每行一个）" },
      { key: "market_traits", label: "各市场消费特征", type: "text", weight: 2, max: 3000, placeholder: "不同市场的消费能力、偏好与差异" },
      { key: "trends", label: "目标市场消费趋势", type: "text", weight: 2, max: 2000, placeholder: "品类趋势、审美趋势、渠道趋势" },
      { key: "purchase_habits", label: "目标市场购买习惯", type: "text", weight: 2, max: 2000, placeholder: "决策路径、价格敏感度、复购习惯" },
      { key: "culture_aesthetics", label: "目标市场文化与审美特点", type: "text", weight: 2, max: 2000, placeholder: "文化禁忌、审美偏好、节日与场景" },
      { key: "scenarios", label: "产品适用的消费场景", type: "array", weight: 2, max: 800, placeholder: "例如：日常佩戴、婚礼、节日送礼" },
      { key: "opportunities", label: "市场机会", type: "text", weight: 2, max: 2000, placeholder: "尚未被满足的需求或内容机会" },
      { key: "competition", label: "市场竞争情况", type: "text", weight: 2, max: 2000, placeholder: "主要竞争品牌、品类同质化与竞争格局" },
      { key: "entry_strategy", label: "市场进入策略", type: "text", weight: 2, max: 2000, placeholder: "先进入哪个市场、通过什么渠道与内容切入" },
    ],
  },
  {
    key: "audience",
    label: "目标客户画像",
    desc: "支持建立多个客户画像；没有依据的字段保持待确认，不要强行填写。",
    fields: [
      { key: "summary", label: "客户画像概述", type: "text", weight: 3, max: 3000, legacy: "target_audience", placeholder: "整体客户特征与共同需求" },
      { key: "personas", label: "客户画像列表", type: "repeatable", weight: 3, max: 50000, item_label: "客户画像", item_fields: PERSONA_FIELDS, max_items: 12, placeholder: "每个画像单独维护年龄、职业、动机、痛点与决策因素" },
    ],
  },
  {
    key: "product_system",
    label: "产品体系与核心卖点",
    desc: "品牌层面的产品结构；具体 SKU 的价格、材料、尺寸以产品资料为准。",
    fields: [
      { key: "overview", label: "产品体系概述", type: "text", weight: 3, max: 3000, placeholder: "品牌产品结构、价格带与核心品类" },
      { key: "design_idea", label: "产品设计理念", type: "text", weight: 2, max: 2000, placeholder: "产品设计的原则与灵感" },
      { key: "materials", label: "核心材料", type: "text", weight: 3, max: 2000, placeholder: "品牌常用材料（具体 SKU 材料以产品资料为准）" },
      { key: "crafts", label: "核心制作工艺", type: "text", weight: 2, max: 2000, placeholder: "手工、编织、镶嵌、电镀等" },
      { key: "features", label: "产品设计特色", type: "text", weight: 2, max: 2000, placeholder: "造型、结构、佩戴方式等共同特点" },
      { key: "differentiation", label: "产品差异化优势", type: "text", weight: 2, max: 2000, placeholder: "与同类产品相比的差异" },
      { key: "value_proposition", label: "产品价值主张", type: "text", weight: 2, max: 1200, placeholder: "产品为消费者提供的核心价值" },
      { key: "scenarios", label: "主要使用场景", type: "array", weight: 2, max: 800, placeholder: "例如：通勤、约会、婚礼、送礼" },
      { key: "pricing", label: "产品定价策略", type: "text", weight: 2, max: 1200, placeholder: "价格带、折扣策略与定价逻辑" },
      { key: "positioning_fit", label: "产品与品牌定位的关系", type: "text", weight: 2, max: 1200, placeholder: "产品如何支撑品牌定位" },
      { key: "categories", label: "产品分类", type: "array", weight: 2, max: 600, placeholder: "例如：耳环、胸针、发夹（每行一个）" },
      { key: "series", label: "产品系列", type: "array", weight: 2, max: 600, placeholder: "例如：花卉系列、自然系列（每行一个）" },
      { key: "notes", label: "补充说明", type: "text", weight: 0, aux: true, max: 4000, placeholder: "重量、尺寸等缺失说明，具体以产品资料为准" },
    ],
  },
  {
    key: "visual",
    label: "品牌视觉规范",
    desc: "本期只维护文字规范与公开链接，不上传图片或视频。",
    fields: [
      { key: "logo_usage", label: "Logo 使用规范", type: "text", weight: 2, max: 2000, placeholder: "Logo 使用方式、留白、禁止变形等" },
      { key: "primary_colors", label: "品牌主色", type: "array", weight: 3, max: 600, legacy: "brand_colors", placeholder: "例如：#F4EFE6, #7A8B6F" },
      { key: "secondary_colors", label: "品牌辅助色", type: "array", weight: 2, max: 600, placeholder: "例如：#D8C3A5, #2F3B2F" },
      { key: "fonts", label: "品牌字体", type: "text", weight: 1, max: 500, placeholder: "字体名称或风格" },
      { key: "style", label: "品牌视觉风格", type: "text", weight: 3, max: 2000, placeholder: "例如：自然、柔和、留白、手作质感" },
      { key: "photography", label: "品牌摄影风格", type: "text", weight: 2, max: 2000, placeholder: "光线、背景、构图与后期风格" },
      { key: "composition", label: "图片构图规范", type: "text", weight: 2, max: 1200, placeholder: "近景细节、平铺、留白比例等" },
      { key: "product_shots", label: "产品展示规范", type: "text", weight: 2, max: 1200, placeholder: "产品拍摄角度、背景、道具与细节要求" },
      { key: "scene_shots", label: "场景图片规范", type: "text", weight: 2, max: 1200, placeholder: "模特、场景、氛围与搭配要求" },
      { key: "social_style", label: "社媒图片风格", type: "text", weight: 2, max: 1200, placeholder: "社媒封图、轮播、Stories 的视觉风格" },
      { key: "video_style", label: "视频视觉风格", type: "text", weight: 2, max: 1200, placeholder: "Reels / TikTok 的镜头、节奏与色调" },
      { key: "prohibited", label: "视觉禁用规范", type: "text", weight: 2, max: 1200, placeholder: "不要使用的颜色、背景、滤镜或素材" },
    ],
  },
  {
    key: "voice",
    label: "品牌语言与文案规范",
    desc: "用于选题、文案和画面提示词，避免输出与品牌语气不一致。",
    fields: [
      { key: "language", label: "品牌语言定位", type: "text", weight: 2, max: 1200, placeholder: "例如：英文为主、简洁、有诗意" },
      { key: "tone", label: "品牌语气", type: "text", weight: 3, max: 500, legacy: "tone", placeholder: "例如：温柔、克制、有诗意" },
      { key: "style", label: "品牌表达风格", type: "text", weight: 2, max: 1200, placeholder: "句式、节奏、叙事方式" },
      { key: "keywords", label: "品牌常用关键词", type: "array", weight: 2, max: 600, legacy: "keywords", placeholder: "例如：自然、手工、花卉（每行一个）" },
      { key: "preferred", label: "品牌推荐表达", type: "text", weight: 2, max: 2000, placeholder: "推荐使用的句式、开场与描述方式" },
      { key: "banned", label: "品牌禁用表达", type: "text", weight: 3, max: 2000, legacy: "banned_words", placeholder: "例如：最便宜、第一、100%、永久" },
      { key: "english_style", label: "英文文案风格", type: "text", weight: 2, max: 1200, placeholder: "英文文案的语气、长度与用词偏好" },
      { key: "product_copy", label: "产品描述规范", type: "text", weight: 2, max: 2000, placeholder: "产品标题、卖点、详情页的描述规范" },
      { key: "story_copy", label: "品牌故事表达规范", type: "text", weight: 2, max: 2000, placeholder: "品牌故事如何讲述、避免什么" },
      { key: "marketing_copy", label: "营销文案表达规范", type: "text", weight: 2, max: 2000, placeholder: "促销、上新、节日营销的表达要求" },
      { key: "cta", label: "行动引导 CTA 规范", type: "text", weight: 2, max: 1200, placeholder: "常用 CTA 与禁止使用的引导方式" },
      { key: "examples", label: "文案示例", type: "text", weight: 2, max: 6000, placeholder: "粘贴 1-3 条符合品牌语气的文案" },
    ],
  },
  {
    key: "content_strategy",
    label: "社媒内容定位与内容支柱",
    desc: "支持多个内容支柱；支柱之间应有明确差异，不要简单复制。",
    fields: [
      { key: "overall_positioning", label: "社媒整体内容定位", type: "text", weight: 3, max: 2000, placeholder: "品牌社媒账号整体想传递什么" },
      { key: "style", label: "内容风格", type: "text", weight: 2, max: 1200, placeholder: "内容语气、视觉与叙事风格" },
      { key: "goals", label: "内容运营目标", type: "array", weight: 2, max: 600, placeholder: "例如：品牌认知、互动、引流、转化" },
      { key: "pillars", label: "内容支柱列表", type: "repeatable", weight: 3, max: 50000, item_label: "内容支柱", item_fields: PILLAR_FIELDS, max_items: 12, placeholder: "每个支柱独立维护定位、目标、受众、形式与选题方向" },
    ],
  },
  {
    key: "platform_strategy",
    label: "各社媒平台运营方向",
    desc: "Instagram、Facebook、TikTok 的内容策略必须独立维护，不能复制同一套方向。",
    fields: [
      platformField("instagram", "Instagram", 2),
      platformField("facebook", "Facebook", 2),
      platformField("tiktok", "TikTok", 2),
    ],
  },
  {
    key: "marketing",
    label: "营销策略与转化路径",
    desc: "从曝光、种草、信任到转化与复购的完整路径。",
    fields: [
      { key: "exposure", label: "品牌曝光策略", type: "text", weight: 2, max: 1600, placeholder: "如何扩大品牌与内容曝光" },
      { key: "seeding", label: "产品种草策略", type: "text", weight: 2, max: 1600, placeholder: "如何通过内容与达人种草" },
      { key: "trust", label: "用户信任建设", type: "text", weight: 2, max: 1600, placeholder: "如何建立品牌信任与专业形象" },
      { key: "community", label: "社媒互动策略", type: "text", weight: 2, max: 1600, placeholder: "评论、私信、UGC 与社群互动" },
      { key: "site_traffic", label: "独立站引流策略", type: "text", weight: 2, max: 1600, placeholder: "如何把社媒流量引到独立站" },
      { key: "conversion", label: "产品转化策略", type: "text", weight: 2, max: 1600, placeholder: "落地页、优惠、套装与转化路径" },
      { key: "repurchase", label: "用户复购策略", type: "text", weight: 2, max: 1600, placeholder: "复购提醒、会员、售后与新品" },
      { key: "gifting", label: "礼品营销策略", type: "text", weight: 1, max: 1200, placeholder: "节日送礼、礼盒与场景营销" },
      { key: "holiday", label: "节日营销策略", type: "text", weight: 1, max: 1200, placeholder: "情人节、母亲节、圣诞等节点" },
      { key: "new_product", label: "新品推广策略", type: "text", weight: 2, max: 1600, placeholder: "新品预热、发布与首销节奏" },
      { key: "promotion", label: "促销活动策略", type: "text", weight: 1, max: 1200, placeholder: "折扣、满减、限时活动的表达与节奏" },
      { key: "reviews", label: "用户评价与口碑策略", type: "text", weight: 2, max: 1600, placeholder: "评价收集、展示与口碑传播" },
    ],
  },
  {
    key: "compliance",
    label: "品牌限制与内容规范",
    desc: "用于约束 AI 生成内容，避免夸大、虚构或违规表述。",
    fields: [
      { key: "confirmed_facts", label: "已确认的品牌事实", type: "text", weight: 3, max: 3000, placeholder: "品牌方已确认、可直接使用的事实" },
      { key: "no_fabrication", label: "不允许虚构的信息", type: "text", weight: 3, max: 3000, placeholder: "例如：不得编造品牌历史、资质、销量、用户评价" },
      { key: "product_claims", label: "产品宣传限制", type: "text", weight: 2, max: 2000, placeholder: "产品功能、效果与卖点的宣传边界" },
      { key: "material_craft_limits", label: "材质与工艺表达限制", type: "text", weight: 2, max: 2000, placeholder: "材质、工艺、产地的表达要求" },
      { key: "efficacy_limits", label: "功效与性能表达限制", type: "text", weight: 2, max: 2000, placeholder: "不得宣称医疗功效、不得承诺不过敏等" },
      { key: "price_promo_rules", label: "价格及优惠表达要求", type: "text", weight: 2, max: 2000, placeholder: "价格、折扣、原价与优惠的表达规范" },
      { key: "review_rules", label: "用户评价引用规范", type: "text", weight: 2, max: 2000, placeholder: "引用评价的授权、真实性与展示要求" },
      { key: "sensitive", label: "品牌敏感表达", type: "text", weight: 2, max: 2000, placeholder: "文化、宗教、政治、版权等敏感表达" },
      { key: "other", label: "其他内容创作要求", type: "text", weight: 1, max: 2000, placeholder: "其他需要 AI 遵守的要求" },
    ],
  },
];

export const BRAND_DNA_FIELD_MAP = (() => {
  const map = {};
  for (const module of BRAND_DNA_MODULES) {
    for (const field of module.fields) {
      map[`${module.key}.${field.key}`] = {
        ...field,
        module: module.key,
        moduleLabel: module.label,
        fullKey: `${module.key}.${field.key}`,
      };
    }
  }
  return map;
})();

export const BRAND_DNA_MODULE_MAP = (() => {
  const map = {};
  for (const module of BRAND_DNA_MODULES) map[module.key] = module;
  return map;
})();

export const BRAND_DNA_LEGACY_MAP = (() => {
  const map = {};
  for (const [fullKey, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    if (def.legacy) map[def.legacy] = fullKey;
  }
  return map;
})();

/** V1 full key → V2 full key */
export const BRAND_DNA_KEY_ALIASES = {
  "basic.brand_name": "basic.name_cn",
  "basic.brand_intro": "basic.intro",
  "basic.category": "basic.industry",
  "basic.markets": "basic.target_markets",
  "positioning.design_philosophy": "story.design_idea",
  "positioning.core_values": "positioning.values",
  "positioning.mission_vision": "positioning.mission",
  "product_system.product_categories": "product_system.categories",
  "product_system.core_series": "product_system.series",
  "product_system.design_features": "product_system.features",
  "product_system.weight_data": "product_system.notes",
  "audience.core_customers": "audience.summary",
  "competition.competitors": "market.competition",
  "competition.category_landscape": "market.competition",
  "competition.differentiation": "positioning.differentiation",
  "competition.advantages": "positioning.advantages",
  "competition.opportunities": "market.opportunities",
  "voice.personality": "voice.style",
  "voice.common_phrases": "voice.preferred",
  "voice.preferred_words": "voice.keywords",
  "voice.banned_words": "voice.banned",
  "voice.copy_examples": "voice.examples",
  "social.platforms": "basic.social_platforms",
  "social.accounts": "basic.social_accounts",
  "social.goals": "content_strategy.goals",
  "social.content_pillars": "content_strategy.pillars",
  "social.content_mix": "content_strategy.style",
  "social.content_formats": "content_strategy.style",
  "visual.logo_guidelines": "visual.logo_usage",
  "visual.colors": "visual.primary_colors",
  "visual.image_style": "visual.style",
  "visual.lighting_background": "visual.photography",
  "visual.visual_cautions": "visual.prohibited",
  "compliance.prohibited_claims": "compliance.product_claims",
  "compliance.product_fact_rules": "compliance.confirmed_facts",
  "compliance.content_cautions": "compliance.other",
  "provenance.source_summary": "basic.notes",
  "provenance.last_verified_note": "basic.notes",
};

export function resolveDnaKey(key) {
  if (BRAND_DNA_FIELD_MAP[key]) return key;
  return BRAND_DNA_KEY_ALIASES[key] || key;
}

export const BRAND_DNA_CORE_MODULES = ["positioning", "audience", "product_system", "voice", "content_strategy"];

export const BRAND_DNA_TASK_MODULE_MAP = {
  topic: ["basic", "positioning", "market", "audience", "product_system", "voice", "content_strategy", "compliance"],
  copy: ["basic", "voice", "content_strategy", "platform_strategy", "compliance"],
  image: ["visual", "product_system", "compliance"],
  video: ["visual", "product_system", "compliance"],
  all: null,
};

export function emptyDnaField() {
  return { value: "", status: "pending", source_ids: [], notes: "", verified_by: "", verified_at: "", updated_at: "" };
}

export function dnaFieldKey(moduleKey, fieldKey) {
  return `${moduleKey}.${fieldKey}`;
}

function asText(value, max) {
  const s = value == null ? "" : String(value).replace(/\u0000/g, "").trim();
  return max && s.length > max ? s.slice(0, max) : s;
}

function asArray(value, max) {
  if (Array.isArray(value)) {
    return value.map((v) => asText(v, 500)).filter(Boolean).slice(0, 80);
  }
  const s = asText(value, max || 5000);
  if (!s) return [];
  return s
    .split(/[\n,，;；]+/)
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, 80);
}

function asObject(value, max) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  const s = asText(value, max || 5000);
  if (!s) return {};
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return null;
  }
}

function normalizeItemValue(def, value) {
  if (def.type === "array") return asArray(value, def.max);
  return asText(value, def.max);
}

function normalizeRepeatableItem(def, item) {
  const out = {};
  const source = item && typeof item === "object" && !Array.isArray(item) ? item : {};
  for (const f of def.item_fields || []) {
    out[f.key] = normalizeItemValue(f, source[f.key]);
  }
  return out;
}

function asRepeatable(def, value) {
  let arr = value;
  if (typeof arr === "string") {
    const s = asText(arr, def.max);
    if (!s) return [];
    try {
      arr = JSON.parse(s);
    } catch {
      return null;
    }
  }
  if (arr && !Array.isArray(arr) && typeof arr === "object") arr = [arr];
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, def.max_items || 20).map((item) => normalizeRepeatableItem(def, item));
}

function asPlatform(def, value) {
  let obj = value;
  if (typeof obj === "string") {
    const s = asText(obj, def.max);
    if (!s) return {};
    try {
      obj = JSON.parse(s);
    } catch {
      return { content_direction: s };
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) obj = {};
  const keys = ["instagram", "facebook", "tiktok"];
  if (keys.includes(def.key) && obj[def.key] && typeof obj[def.key] === "object" && !Array.isArray(obj[def.key])) {
    obj = obj[def.key];
  }
  const out = {};
  for (const f of def.item_fields || []) out[f.key] = normalizeItemValue(f, obj[f.key]);
  return out;
}

export function normalizeDnaValue(def, value) {
  if (def.type === "repeatable") return asRepeatable(def, value);
  if (def.type === "platform") return asPlatform(def, value);
  if (def.type === "array") return asArray(value, def.max);
  if (def.type === "object") return asObject(value, def.max);
  return asText(value, def.max);
}

function isEmptyValue(def, value) {
  if (def.type === "repeatable") {
    return !Array.isArray(value) || !value.some((item) => Object.values(item || {}).some((v) => (Array.isArray(v) ? v.length : String(v || "").trim())));
  }
  if (def.type === "platform") {
    if (!value || typeof value !== "object") return true;
    return !(def.item_fields || []).some((f) => {
      const v = value[f.key];
      return Array.isArray(v) ? v.length : String(v == null ? "" : v).trim();
    });
  }
  if (def.type === "array") return !value.length;
  if (def.type === "object") return !value || !Object.keys(value).length;
  return !String(value || "").trim();
}

export function dnaFieldHasValue(key, field) {
  const def = BRAND_DNA_FIELD_MAP[resolveDnaKey(key)];
  if (!def || !field) return false;
  return !isEmptyValue(def, field.value);
}

function emptyFields() {
  const fields = {};
  for (const [key, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    fields[key] = { ...emptyDnaField(), value: def.type === "array" ? [] : def.type === "object" ? {} : def.type === "repeatable" ? [] : def.type === "platform" ? asPlatform(def, {}) : "" };
  }
  return fields;
}

export function ensureAllDnaFields(fields) {
  const out = { ...(fields || {}) };
  for (const [key, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    if (!out[key] || typeof out[key] !== "object") {
      out[key] = {
        ...emptyDnaField(),
        value: def.type === "array" ? [] : def.type === "object" ? {} : def.type === "repeatable" ? [] : def.type === "platform" ? asPlatform(def, {}) : "",
      };
      continue;
    }
    out[key] = { ...emptyDnaField(), ...out[key] };
    if (out[key].value === undefined || out[key].value === null) {
      out[key].value = def.type === "array" ? [] : def.type === "object" ? {} : def.type === "repeatable" ? [] : def.type === "platform" ? asPlatform(def, {}) : "";
    }
  }
  return out;
}

/**
 * 合并、校验 DNA 字段。
 * @param {object} inputFields 前端提交的 fields（未提交的字段保持原值）
 * @param {object} existingFields 现有 fields
 * @param {Set<string>} sourceIds 当前品牌可用来源 ID
 * @param {string} now ISO 时间
 */
export function normalizeDnaFields(inputFields, existingFields, sourceIds, now) {
  const fields = ensureAllDnaFields(existingFields);
  const errors = [];
  if (!inputFields || typeof inputFields !== "object") return { fields, errors };

  for (const [rawKey, rawInput] of Object.entries(inputFields)) {
    const key = resolveDnaKey(rawKey);
    const def = BRAND_DNA_FIELD_MAP[key];
    if (!def) continue;
    const raw = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : { value: rawInput };
    const existing = fields[key] || emptyDnaField();
    const value = normalizeDnaValue(def, raw.value);
    if (value === null) {
      errors.push(`${def.label}格式不正确，请填写合法 JSON。`);
      continue;
    }
    let status = BRAND_DNA_STATUSES.includes(raw.status) ? raw.status : "pending";
    if (isEmptyValue(def, value) && status !== "not_applicable" && status !== "confirmed") status = "pending";

    const sourceIdsRaw = Array.isArray(raw.source_ids) ? raw.source_ids : [];
    const fieldSourceIds = [...new Set(sourceIdsRaw.map((s) => asText(s, 80)).filter(Boolean))];
    for (const sid of fieldSourceIds) {
      if (!sourceIds.has(sid)) errors.push(`${def.label}关联了不存在的来源：${sid}`);
    }

    const next = {
      value,
      status,
      source_ids: fieldSourceIds,
      notes: asText(raw.notes, 2000),
      verified_by: asText(raw.verified_by, 200),
      verified_at: asText(raw.verified_at, 40),
      updated_at: now,
    };
    if (status === "confirmed") {
      if (isEmptyValue(def, value)) errors.push(`${def.label}标记为已确认时必须填写内容。`);
      if (!next.verified_by) errors.push(`${def.label}标记为已确认时必须填写确认人/确认记录。`);
      if (!next.verified_at) errors.push(`${def.label}标记为已确认时必须填写确认时间。`);
      if (!fieldSourceIds.length) errors.push(`${def.label}标记为已确认时必须关联至少一个来源。`);
    }
    if (status === "not_applicable") {
      next.verified_by = "";
      next.verified_at = "";
    }
    if (existing.status === "confirmed" && status === "confirmed") {
      const valueChanged = JSON.stringify(existing.value) !== JSON.stringify(next.value);
      const sameVerification = existing.verified_by === next.verified_by && existing.verified_at === next.verified_at;
      if (valueChanged && sameVerification) {
        errors.push(`${def.label}内容已修改，请重新填写确认人/确认时间后再标记为已确认。`);
      }
    }
    if (
      JSON.stringify(existing.value) === JSON.stringify(next.value) &&
      existing.status === next.status &&
      JSON.stringify(existing.source_ids) === JSON.stringify(next.source_ids) &&
      existing.notes === next.notes &&
      existing.verified_by === next.verified_by &&
      existing.verified_at === next.verified_at
    ) {
      next.updated_at = existing.updated_at || now;
    }
    fields[key] = next;
  }
  return { fields, errors };
}

function migrateStatus(status) {
  if (status === "confirmed") return "confirmed";
  if (status === "ai_suggested" || status === "inferred") return "ai_suggested";
  if (status === "not_applicable") return "not_applicable";
  return "pending";
}

function copyEnvelope(target, source, value) {
  if (!source) return target;
  target.value = value;
  target.status = migrateStatus(source.status);
  target.source_ids = Array.isArray(source.source_ids) ? [...source.source_ids] : [];
  target.notes = source.notes || "";
  target.verified_by = source.verified_by || "";
  target.verified_at = source.verified_at || "";
  target.updated_at = source.updated_at || "";
  return target;
}

function joinValues(a, b) {
  const left = String(a || "").trim();
  const right = String(b || "").trim();
  if (!left) return right;
  if (!right) return left;
  return `${left}；${right}`;
}

/**
 * V1 字段 JSON → V2 字段 JSON。
 * 保留旧值、状态、来源、确认记录；无法直接映射的旧字段合并到对应说明字段。
 */
export function migrateBrandDnaV1ToV2(fields) {
  const out = emptyFields();
  const source = fields && typeof fields === "object" ? fields : {};

  const copy = (oldKey, newKey, transform) => {
    const old = source[oldKey];
    if (!old) return;
    const def = BRAND_DNA_FIELD_MAP[newKey];
    if (!def) return;
    const target = out[newKey];
    let value = transform ? transform(old.value) : old.value;
    if (def.type === "array" && !Array.isArray(value)) value = asArray(value, def.max);
    if (def.type === "repeatable" || def.type === "platform") return;
    if (!isEmptyValue(def, target.value)) {
      value = joinValues(target.value, Array.isArray(value) ? value.join("、") : value);
      target.value = value;
      return;
    }
    copyEnvelope(target, old, value);
  };

  const text = (v) => (Array.isArray(v) ? v.join("、") : String(v == null ? "" : v));
  const array = (v) => asArray(v, 5000);

  copy("basic.brand_name", "basic.name_cn");
  copy("basic.official_url", "basic.official_url");
  copy("basic.brand_intro", "basic.intro");
  copy("basic.category", "basic.industry");
  copy("basic.markets", "basic.target_markets", array);
  copy("basic.founded_at", "basic.founded_at");
  copy("basic.notes", "basic.notes", text);

  copy("positioning.positioning", "positioning.positioning");
  copy("positioning.design_philosophy", "story.design_idea");
  copy("positioning.core_values", "positioning.values");
  copy("positioning.differentiation", "positioning.differentiation");
  copy("positioning.mission_vision", "positioning.mission");

  copy("product_system.product_categories", "product_system.categories", array);
  copy("product_system.core_series", "product_system.series", array);
  copy("product_system.design_features", "product_system.features");
  copy("product_system.materials", "product_system.materials");
  copy("product_system.crafts", "product_system.crafts");
  copy("product_system.weight_data", "product_system.notes", text);

  copy("audience.core_customers", "audience.summary");
  const persona = {};
  const personaMap = {
    "audience.age_range": "age",
    "audience.gender": "gender",
    "audience.spending_power": "spending",
    "audience.interests": "interests",
    "audience.motivations": "motivation",
    "audience.scenarios": "scenarios",
    "audience.needs": "pain_points",
  };
  let personaUsed = false;
  for (const [oldKey, subKey] of Object.entries(personaMap)) {
    const old = source[oldKey];
    if (!old || !dnaFieldHasValue(oldKey, old)) continue;
    const subDef = PERSONA_FIELDS.find((f) => f.key === subKey);
    persona[subKey] = subDef && subDef.type === "array" ? asArray(old.value, subDef.max) : text(old.value);
    personaUsed = true;
  }
  if (personaUsed) {
    const target = out["audience.personas"];
    target.value = [normalizeRepeatableItem(BRAND_DNA_FIELD_MAP["audience.personas"], persona)];
    target.status = migrateStatus((source["audience.core_customers"] || {}).status);
    target.source_ids = Array.isArray((source["audience.core_customers"] || {}).source_ids) ? [...source["audience.core_customers"].source_ids] : [];
    target.notes = "由 V1 客户字段迁移";
    target.updated_at = (source["audience.core_customers"] || {}).updated_at || "";
  }

  copy("competition.competitors", "market.competition", text);
  copy("competition.category_landscape", "market.competition", text);
  copy("competition.differentiation", "positioning.differentiation");
  copy("competition.advantages", "positioning.advantages");
  copy("competition.opportunities", "market.opportunities");

  copy("voice.tone", "voice.tone");
  copy("voice.personality", "voice.style");
  copy("voice.common_phrases", "voice.preferred");
  copy("voice.preferred_words", "voice.keywords", array);
  copy("voice.banned_words", "voice.banned");
  copy("voice.copy_examples", "voice.examples");

  copy("social.platforms", "basic.social_platforms", array);
  copy("social.accounts", "basic.social_accounts", array);
  copy("social.goals", "content_strategy.goals", array);
  copy("social.content_formats", "content_strategy.style", text);
  copy("social.content_mix", "content_strategy.style", text);

  const oldPillars = source["social.content_pillars"];
  if (oldPillars && Array.isArray(oldPillars.value) && oldPillars.value.length) {
    const target = out["content_strategy.pillars"];
    target.value = oldPillars.value.map((name) => normalizeRepeatableItem(BRAND_DNA_FIELD_MAP["content_strategy.pillars"], { name }));
    target.status = migrateStatus(oldPillars.status);
    target.source_ids = Array.isArray(oldPillars.source_ids) ? [...oldPillars.source_ids] : [];
    target.notes = "由 V1 内容支柱迁移";
    target.updated_at = oldPillars.updated_at || "";
  }

  const oldPlatforms = source["social.platform_strategies"];
  if (oldPlatforms && oldPlatforms.value && typeof oldPlatforms.value === "object") {
    for (const key of ["instagram", "facebook", "tiktok"]) {
      const raw = oldPlatforms.value[key] || oldPlatforms.value[key[0].toUpperCase() + key.slice(1)];
      if (!raw) continue;
      const target = out[`platform_strategy.${key}`];
      target.value = asPlatform(BRAND_DNA_FIELD_MAP[`platform_strategy.${key}`], { [key]: { content_direction: text(raw) } });
      target.status = migrateStatus(oldPlatforms.status);
      target.source_ids = Array.isArray(oldPlatforms.source_ids) ? [...oldPlatforms.source_ids] : [];
      target.notes = "由 V1 平台策略迁移";
      target.updated_at = oldPlatforms.updated_at || "";
    }
  }

  copy("visual.logo_guidelines", "visual.logo_usage");
  copy("visual.colors", "visual.primary_colors", array);
  copy("visual.fonts", "visual.fonts");
  copy("visual.image_style", "visual.style");
  copy("visual.composition", "visual.composition");
  copy("visual.lighting_background", "visual.photography");
  copy("visual.visual_cautions", "visual.prohibited");

  copy("compliance.prohibited_claims", "compliance.product_claims");
  copy("compliance.product_fact_rules", "compliance.confirmed_facts");
  copy("compliance.efficacy_limits", "compliance.efficacy_limits");
  copy("compliance.content_cautions", "compliance.other");

  copy("provenance.source_summary", "basic.notes", text);
  copy("provenance.last_verified_note", "basic.notes", text);

  return out;
}

export function dnaFromLegacy(row) {
  const fields = emptyFields();
  for (const [fullKey, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    if (def.type === "repeatable" || def.type === "platform" || def.type === "object") continue;
    const legacyValue = def.legacy && row ? row[def.legacy] : "";
    const value = def.type === "array" ? asArray(legacyValue, def.max) : asText(legacyValue, def.max);
    fields[fullKey] = {
      value,
      status: isEmptyValue(def, value) ? "pending" : "pending",
      source_ids: [],
      notes: "",
      verified_by: "",
      verified_at: "",
      updated_at: (row && row.updated_at) || "",
    };
  }
  return fields;
}

export function dnaStats(fields) {
  const source = ensureAllDnaFields(fields);
  const counts = { confirmed: 0, ai_suggested: 0, pending: 0, not_applicable: 0 };
  let totalWeight = 0;
  let applicableWeight = 0;
  let confirmedWeight = 0;
  let pendingValueWeight = 0;
  let aiWeight = 0;
  const moduleStats = {};
  const coreMissing = [];

  for (const module of BRAND_DNA_MODULES) {
    const stat = { key: module.key, label: module.label, total: 0, confirmed: 0, ai_suggested: 0, pending: 0, not_applicable: 0, weight: 0, applicable_weight: 0, confirmed_weight: 0, coverage_weight: 0, core: BRAND_DNA_CORE_MODULES.includes(module.key) };
    for (const def of module.fields) {
      if (def.aux) continue;
      const fullKey = `${module.key}.${def.key}`;
      const field = source[fullKey] || emptyDnaField();
      const status = BRAND_DNA_STATUSES.includes(field.status) ? field.status : "pending";
      counts[status] += 1;
      stat.total += 1;
      stat[status] += 1;
      totalWeight += def.weight;
      stat.weight += def.weight;
      if (status === "not_applicable") continue;
      applicableWeight += def.weight;
      stat.applicable_weight += def.weight;
      const hasValue = !isEmptyValue(def, field.value);
      if (status === "confirmed") {
        confirmedWeight += def.weight;
        stat.confirmed_weight += def.weight;
        stat.coverage_weight += def.weight;
      } else if (status === "pending" && hasValue) {
        pendingValueWeight += def.weight;
        stat.coverage_weight += def.weight * 0.5;
      } else if (status === "ai_suggested") {
        aiWeight += def.weight;
      }
      if (def.weight >= 3 && status !== "confirmed" && status !== "not_applicable") coreMissing.push(fullKey);
    }
    moduleStats[module.key] = {
      ...stat,
      confirmed_completeness: stat.applicable_weight ? Math.round((stat.confirmed_weight / stat.applicable_weight) * 1000) / 10 : 0,
      coverage: stat.applicable_weight ? Math.round((stat.coverage_weight / stat.applicable_weight) * 1000) / 10 : 0,
    };
  }

  const pct = (n) => (applicableWeight ? Math.round((n / applicableWeight) * 1000) / 10 : 0);
  const coreConfirmedWeight = BRAND_DNA_CORE_MODULES.reduce((sum, key) => sum + (moduleStats[key] ? moduleStats[key].confirmed_weight : 0), 0);
  const coreApplicableWeight = BRAND_DNA_CORE_MODULES.reduce((sum, key) => sum + (moduleStats[key] ? moduleStats[key].applicable_weight : 0), 0);
  const coreConfirmedScore = coreApplicableWeight ? Math.round((coreConfirmedWeight / coreApplicableWeight) * 1000) / 10 : 0;
  const coreCoverageWeight = BRAND_DNA_CORE_MODULES.reduce((sum, key) => sum + (moduleStats[key] ? moduleStats[key].coverage_weight : 0), 0);
  const coreCoverage = coreApplicableWeight ? Math.round((coreCoverageWeight / coreApplicableWeight) * 1000) / 10 : 0;

  const stats = {
    schema_version: BRAND_DNA_SCHEMA_VERSION,
    total_fields: Object.keys(BRAND_DNA_FIELD_MAP).filter((key) => !BRAND_DNA_FIELD_MAP[key].aux).length,
    ...counts,
    total_weight: totalWeight,
    applicable_weight: applicableWeight,
    confirmed_weight: confirmedWeight,
    pending_value_weight: pendingValueWeight,
    ai_weight: aiWeight,
    confirmed_completeness: pct(confirmedWeight),
    effective_coverage: pct(confirmedWeight + pendingValueWeight * 0.5),
    core_confirmed_score: coreConfirmedScore,
    core_coverage: coreCoverage,
    core_missing: coreMissing,
    modules: moduleStats,
  };
  stats.level = computeDnaLevel(source, stats);
  stats.level_label = BRAND_DNA_LEVEL_LABELS[stats.level] || stats.level;
  return stats;
}

export const BRAND_DNA_LEVEL_LABELS = {
  1: "L1 基础档案",
  2: "L2 基础完善",
  3: "L3 运营完善",
  4: "L4 完整档案",
};

function hasValueAt(fields, key) {
  const def = BRAND_DNA_FIELD_MAP[key];
  const field = fields[key];
  if (!def || !field) return false;
  if (field.status === "not_applicable") return false;
  return !isEmptyValue(def, field.value);
}

function personaCount(fields) {
  const field = fields["audience.personas"];
  return field && Array.isArray(field.value) ? field.value.filter((p) => Object.values(p || {}).some((v) => (Array.isArray(v) ? v.length : String(v || "").trim()))).length : 0;
}

function pillarCount(fields) {
  const field = fields["content_strategy.pillars"];
  return field && Array.isArray(field.value) ? field.value.filter((p) => Object.values(p || {}).some((v) => (Array.isArray(v) ? v.length : String(v || "").trim()))).length : 0;
}

function platformReadyCount(fields) {
  return ["instagram", "facebook", "tiktok"].filter((key) => hasValueAt(fields, `platform_strategy.${key}`)).length;
}

export function computeDnaLevel(fields, statsInput) {
  const stats = statsInput || dnaStats(fields);
  const source = ensureAllDnaFields(fields);
  const basicReady = hasValueAt(source, "basic.name_cn") && (hasValueAt(source, "basic.industry") || hasValueAt(source, "basic.intro"));
  const positioningReady = hasValueAt(source, "positioning.positioning");
  if (!basicReady || !positioningReady || stats.effective_coverage < 20) return 1;

  if (personaCount(source) < 1 || !hasValueAt(source, "product_system.overview") || !hasValueAt(source, "product_system.categories") || stats.core_confirmed_score < 25) {
    return 1;
  }
  let level = 2;

  if (
    hasValueAt(source, "voice.tone") &&
    hasValueAt(source, "content_strategy.overall_positioning") &&
    pillarCount(source) >= 1 &&
    hasValueAt(source, "visual.style") &&
    platformReadyCount(source) >= 2 &&
    stats.core_confirmed_score >= 50
  ) {
    level = 3;
  }

  if (
    level >= 3 &&
    hasValueAt(source, "marketing.exposure") &&
    hasValueAt(source, "compliance.confirmed_facts") &&
    platformReadyCount(source) >= 3 &&
    personaCount(source) >= 2 &&
    pillarCount(source) >= 3 &&
    stats.core_confirmed_score >= 80 &&
    stats.core_missing.length === 0
  ) {
    level = 4;
  }
  return level;
}

export function dnaLegacyMirror(fields) {
  const out = {};
  for (const [legacy, fullKey] of Object.entries(BRAND_DNA_LEGACY_MAP)) {
    const def = BRAND_DNA_FIELD_MAP[fullKey];
    const field = fields[fullKey];
    if (!field) continue;
    if (def.type === "array") {
      out[legacy] = (field.value || []).join(legacy === "social_accounts" ? "\n" : ", ");
    } else if (def.type !== "object" && def.type !== "repeatable" && def.type !== "platform") {
      out[legacy] = field.value == null ? "" : String(field.value);
    }
  }
  return out;
}

function formatFieldValue(def, field) {
  const value = field.value;
  if (def.type === "repeatable") {
    const items = Array.isArray(value) ? value : [];
    return items
      .map((item) => {
        const parts = (def.item_fields || [])
          .map((f) => {
            const v = item[f.key];
            const text = Array.isArray(v) ? v.join("、") : String(v == null ? "" : v);
            return text.trim() ? `${f.label} ${text.trim()}` : "";
          })
          .filter(Boolean);
        return parts.length ? parts.join("；") : "";
      })
      .filter(Boolean)
      .join(" ｜ ");
  }
  if (def.type === "platform") {
    const obj = value && typeof value === "object" ? value : {};
    const parts = (def.item_fields || [])
      .map((f) => {
        const v = obj[f.key];
        const text = Array.isArray(v) ? v.join("、") : String(v == null ? "" : v);
        return text.trim() ? `${f.label} ${text.trim()}` : "";
      })
      .filter(Boolean);
    return parts.join("；");
  }
  if (def.type === "array") return (Array.isArray(value) ? value : []).join("、");
  if (def.type === "object") return value && typeof value === "object" ? JSON.stringify(value) : String(value || "");
  return String(value == null ? "" : value);
}

function resolvePromptModules(options) {
  const opts = options || {};
  if (Array.isArray(opts.modules) && opts.modules.length) return new Set(opts.modules);
  if (opts.task && BRAND_DNA_TASK_MODULE_MAP[opts.task]) {
    const list = BRAND_DNA_TASK_MODULE_MAP[opts.task];
    return list ? new Set(list) : null;
  }
  return null;
}

export function buildBrandDnaPrompt(fields, options) {
  const opts = options || {};
  const limit = opts.limit || 3200;
  const allowedModules = resolvePromptModules(opts);
  const confirmed = [];
  const pending = [];
  const inferred = [];
  const missing = [];

  for (const [key, def] of Object.entries(BRAND_DNA_FIELD_MAP)) {
    if (def.aux) continue;
    if (allowedModules && !allowedModules.has(def.module)) continue;
    if (opts.platform && def.module === "platform_strategy" && def.key !== opts.platform) continue;
    const field = fields[key];
    if (!field) continue;
    if (field.status === "not_applicable") continue;
    const text = formatFieldValue(def, field).replace(/\s+/g, " ").trim();
    if (!text) {
      if (def.weight >= 2) missing.push(def.label + (field.notes ? `（${field.notes}）` : ""));
      continue;
    }
    const line = `- ${def.label}：${text.slice(0, 360)}`;
    if (field.status === "confirmed") confirmed.push(line);
    else if (field.status === "ai_suggested") inferred.push(line);
    else pending.push(line);
  }

  const lines = [];
  if (confirmed.length) {
    lines.push("【品牌知识｜已确认（可作为事实使用）】");
    lines.push(...confirmed);
  }
  if (pending.length) {
    lines.push("【品牌知识｜待确认（谨慎使用，必要时提示核实）】");
    lines.push(...pending);
  }
  if (inferred.length) {
    lines.push("【品牌知识｜AI 建议（不得表述为品牌方已确认）】");
    lines.push(...inferred);
  }
  if (missing.length) {
    lines.push("【缺失信息（不得编造）】");
    lines.push(...missing.slice(0, 16).map((x) => `- ${x}`));
  }
  const priority = "【事实优先级】具体 SKU 的价格、材料、尺寸、重量以产品资料（Product Library）为准；品牌定位、故事、设计理念、品牌声音以 Brand DNA 为主；AI 建议不得覆盖已确认事实。";
  const budget = Math.max(240, limit - priority.length - 2);
  let body = lines.join("\n");
  if (body.length > budget) {
    body = body.slice(0, budget);
    const lastBreak = body.lastIndexOf("\n");
    if (lastBreak > budget * 0.6) body = body.slice(0, lastBreak);
    body = body.replace(/\s+$/, "");
  }
  return body ? body + "\n" + priority : priority;
}
