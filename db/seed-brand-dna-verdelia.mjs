/**
 * VERDELIA Brand DNA 测试档案种子
 *
 * 仅用于本地开发/测试库，不会自动写入生产。
 * 用法：
 *   node db/seed-brand-dna-verdelia.mjs --db <sqlite文件> --member-code CGDEMO2026
 *
 * 数据来源：
 *   - 品牌方确认：品牌名称/官网、植物艺术珠宝定位、美国/加拿大市场、独立站、Instagram/Facebook/TikTok、合作工坊手工制作、三款产品事实
 *   - 产品事实：三款产品的价格、材料、工艺；重量与尺寸未提供时保持为空
 *   - 分析性内容（品牌声音、视觉提炼、内容支柱、平台策略、营销策略）：统一标记 ai_suggested
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { migrateBrandDnaV1ToV2 } from "../public/_server/brand-dna.mjs";

const NOW = new Date().toISOString();
const TODAY = NOW.slice(0, 10);

const SOURCES = [
  {
    id: "vd-official-website",
    source_type: "official_website",
    source_name: "VERDELIA 品牌官网",
    source_url: "https://www.verdeliajewelry.com/",
    source_description: "品牌官网首页与 About 内容；具体产品页链接待补充",
    collected_at: TODAY,
    verified_at: TODAY,
    verified_by: "运营核对",
  },
  {
    id: "vd-user-provided",
    source_type: "brand_input",
    source_name: "品牌方确认信息",
    source_url: "",
    source_description: "品牌方确认：核心客户、社媒平台与目标、官网视觉、制作素材、花卉/自然设计灵感、重量暂缺",
    collected_at: TODAY,
    verified_at: TODAY,
    verified_by: "品牌方",
  },
  {
    id: "vd-product-library",
    source_type: "product_materials",
    source_name: "VERDELIA 产品资料",
    source_url: "https://www.verdeliajewelry.com/",
    source_description: "三款产品的价格、材料、尺寸与重量状态；具体产品页链接待补充",
    collected_at: TODAY,
    verified_at: TODAY,
    verified_by: "运营核对",
  },
  {
    id: "vd-ai-analysis",
    source_type: "ai_analysis",
    source_name: "Brand DNA 分析（AI 推断）",
    source_url: "",
    source_description: "基于官网与产品资料提炼的品牌声音、视觉风格、内容支柱比例，未经品牌方确认",
    collected_at: TODAY,
    verified_at: "",
    verified_by: "",
  },
];

function field(value, status, sourceIds, notes, verifiedBy, verifiedAt) {
  return {
    value,
    status,
    source_ids: sourceIds || [],
    notes: notes || "",
    verified_by: status === "confirmed" ? verifiedBy || "品牌方" : "",
    verified_at: status === "confirmed" ? verifiedAt || NOW : "",
    updated_at: NOW,
  };
}

function buildLegacyFields() {
  const user = ["vd-user-provided"];
  const web = ["vd-official-website"];
  const product = ["vd-product-library"];
  const ai = ["vd-ai-analysis"];
  return {
    "basic.brand_name": field("VERDELIA", "confirmed", user.concat(web), "", "品牌方", NOW),
    "basic.official_url": field("https://www.verdeliajewelry.com/", "confirmed", web, "", "运营核对", NOW),
    "basic.country_region": field("", "missing", [], "品牌方尚未提供国家/地区", ""),
    "basic.brand_intro": field(
      "VERDELIA 是一个以自然花卉形态为灵感、强调手工质感的独立首饰品牌。",
      "inferred",
      ai,
      "基于品牌方确认的花卉/自然设计灵感整理，具体品牌故事待品牌方补充确认",
      ""
    ),
    "basic.category": field("珠宝首饰", "confirmed", user.concat(web), "", "品牌方", NOW),
    "basic.markets": field([], "missing", [], "尚未提供经营市场", ""),
    "basic.founded_at": field("", "missing", [], "尚未提供品牌成立时间", ""),
    "basic.notes": field(
      "官网图片是目前主要使用的品牌视觉；品牌拥有真实制作过程照片/视频，但本期不上传。",
      "confirmed",
      user,
      "",
      "品牌方",
      NOW
    ),
    "positioning.positioning": field(
      "植物艺术珠宝品牌，以自然花卉与植物形态为设计灵感。",
      "inferred",
      ai,
      "基于品牌方确认的设计灵感与产品特征提炼，待品牌方确认",
      ""
    ),
    "positioning.design_philosophy": field(
      "产品设计主要来自花卉形态和自然灵感。",
      "confirmed",
      user,
      "",
      "品牌方",
      NOW
    ),
    "positioning.core_values": field(
      "自然灵感、手工质感、独特设计。",
      "inferred",
      ai,
      "AI 归纳，需品牌方确认",
      ""
    ),
    "positioning.differentiation": field(
      "以花卉形态为设计语言，结合桑蚕丝、铜丝等材料的手工首饰。",
      "inferred",
      ai,
      "AI 归纳，需品牌方确认",
      ""
    ),
    "positioning.mission_vision": field("", "missing", [], "尚未提供使命与愿景", ""),
    "product_system.product_categories": field(
      ["耳环", "胸针"],
      "confirmed",
      product.concat(user),
      "来自现有三款产品",
      "运营核对",
      NOW
    ),
    "product_system.core_series": field(["花卉系列"], "inferred", ai, "AI 归纳，需品牌方确认", ""),
    "product_system.design_features": field(
      "花卉形态、自然元素、手工细节。",
      "inferred",
      ai,
      "AI 从产品与品牌灵感归纳",
      ""
    ),
    "product_system.materials": field(
      "桑蚕丝、铜丝、925银、淡水珍珠、镀金合金（具体 SKU 以产品资料为准）。",
      "inferred",
      ai,
      "基于三款产品归纳；具体产品材料不得在品牌档案中替代产品资料",
      ""
    ),
    "product_system.crafts": field("手工制作", "inferred", ai, "基于品牌方确认的手工质感与产品特征", ""),
    "product_system.weight_data": field(
      "",
      "missing",
      [],
      "品牌方表示产品重量暂时没有完整数据；AI 不得编造任何重量",
      ""
    ),
    "audience.core_customers": field(
      "喜欢独特设计、自然花卉元素和精致手工质感的女性。",
      "confirmed",
      user,
      "",
      "品牌方",
      NOW
    ),
    "audience.age_range": field("", "missing", [], "品牌方尚未提供年龄范围", ""),
    "audience.gender": field("以女性为主", "inferred", ai, "由核心目标客户推断", ""),
    "audience.spending_power": field("", "missing", [], "尚未提供消费能力", ""),
    "audience.interests": field(
      ["自然美学", "手工艺", "艺术与设计"],
      "inferred",
      ai,
      "AI 推断，需品牌方确认",
      ""
    ),
    "audience.motivations": field(
      ["寻找独特设计", "表达个人风格", "支持手工创作"],
      "inferred",
      ai,
      "AI 推断，需品牌方确认",
      ""
    ),
    "audience.scenarios": field(
      ["日常佩戴", "约会与聚会", "节日礼物"],
      "inferred",
      ai,
      "AI 推断，需品牌方确认",
      ""
    ),
    "audience.needs": field(
      "希望拥有不撞款、有自然气质且适合日常佩戴的首饰。",
      "inferred",
      ai,
      "AI 推断，需品牌方确认",
      ""
    ),
    "competition.competitors": field([], "missing", [], "尚未提供主要竞争品牌", ""),
    "competition.category_landscape": field("", "missing", [], "尚未提供品类竞争信息", ""),
    "competition.differentiation": field(
      "花卉形态与手工质感结合，强调独特设计。",
      "inferred",
      ai,
      "AI 推断，需品牌方确认",
      ""
    ),
    "competition.advantages": field("", "missing", [], "尚未提供竞争优势", ""),
    "competition.opportunities": field("", "missing", [], "尚未提供市场机会", ""),
    "voice.tone": field(
      "温柔、克制、有诗意，不过度营销。",
      "inferred",
      ai,
      "AI 根据官网与产品视觉提炼，待品牌方确认",
      ""
    ),
    "voice.personality": field("细腻、自然、不张扬。", "inferred", ai, "AI 提炼，待品牌方确认", ""),
    "voice.common_phrases": field("", "missing", [], "尚未提供常用表达", ""),
    "voice.preferred_words": field("自然,手工,花卉,独特,精致", "inferred", ai, "AI 建议词，需品牌方确认", ""),
    "voice.banned_words": field("", "missing", [], "品牌方尚未提供禁用词", ""),
    "voice.copy_examples": field("", "missing", [], "尚未提供文案示例", ""),
    "social.platforms": field(
      ["Instagram", "Pinterest", "TikTok"],
      "confirmed",
      user,
      "",
      "品牌方",
      NOW
    ),
    "social.accounts": field([], "missing", [], "品牌方尚未提供具体账号", ""),
    "social.goals": field(["品牌建设", "流量", "销售"], "confirmed", user, "", "品牌方", NOW),
    "social.content_pillars": field(
      ["花卉灵感", "制作过程", "佩戴场景", "品牌故事"],
      "inferred",
      ai,
      "AI 建议的内容支柱，需品牌方确认",
      ""
    ),
    "social.content_mix": field(
      { product: 40, education: 25, brand: 20, community: 15 },
      "inferred",
      ai,
      "AI 建议比例，需品牌方确认；不得作为已确认策略",
      ""
    ),
    "social.platform_strategies": field(
      {
        Instagram: "以花卉细节、佩戴场景和制作过程为主，强调视觉与品牌故事。",
        Pinterest: "以产品细节图、灵感板和礼物场景为主，导流到官网。",
        TikTok: "以制作过程、材料细节和佩戴效果短视频为主。",
      },
      "inferred",
      ai,
      "AI 建议，需品牌方确认",
      ""
    ),
    "social.content_formats": field(
      ["图文", "Reels", "Stories", "Pinterest Pin", "短视频"],
      "inferred",
      ai,
      "AI 建议，需品牌方确认",
      ""
    ),
    "visual.logo_guidelines": field("", "missing", [], "尚未提供 Logo 规范", ""),
    "visual.colors": field([], "missing", [], "尚未提供品牌标准色", ""),
    "visual.fonts": field("", "missing", [], "尚未提供品牌字体", ""),
    "visual.image_style": field(
      "自然光、柔和、留白、突出花卉细节与手工质感。",
      "inferred",
      ai,
      "基于官网图片为主要视觉来源的说明提炼，待品牌方确认",
      ""
    ),
    "visual.composition": field("近景细节与留白结合", "inferred", ai, "AI 建议，需品牌方确认", ""),
    "visual.lighting_background": field(
      "自然光、米色或低饱和背景，避免硬阴影。",
      "inferred",
      ai,
      "AI 建议，需品牌方确认",
      ""
    ),
    "visual.visual_cautions": field("", "missing", [], "尚未提供视觉使用注意事项", ""),
    "compliance.prohibited_claims": field("", "missing", [], "品牌方尚未提供禁用宣传表述", ""),
    "compliance.product_fact_rules": field(
      "产品价格、材料、尺寸、重量必须以 Product Library 为准；缺失的重量不得编造。",
      "inferred",
      ai,
      "Brand DNA 建议规则，待品牌方确认",
      ""
    ),
    "compliance.efficacy_limits": field("", "missing", [], "尚未提供功效与性能宣传限制", ""),
    "compliance.content_cautions": field("", "missing", [], "尚未提供内容注意事项", ""),
    "provenance.source_summary": field(
      "品牌方确认信息 + 官网公开信息 + 产品资料；分析性内容标记为 AI 推断。",
      "unverified",
      user.concat(web, product),
      "整体来源说明，待品牌方最终确认",
      ""
    ),
    "provenance.last_verified_note": field(
      "2026-12-06 品牌方确认核心客户、社媒平台与目标、官网视觉、制作素材、花卉/自然设计灵感、产品重量暂缺。",
      "confirmed",
      user,
      "",
      "品牌方",
      NOW
    ),
  };
}

function buildFields() {
  const fields = migrateBrandDnaV1ToV2(buildLegacyFields());
  const user = ["vd-user-provided"];
  const web = ["vd-official-website"];
  const product = ["vd-product-library"];
  const ai = ["vd-ai-analysis"];
  const userWeb = user.concat(web);
  const productUser = product.concat(user);
  const set = (key, value, status, sourceIds, notes, by, at) => {
    fields[key] = field(value, status, sourceIds, notes, by, at);
  };
  const persona = (name, extra) => ({
    name,
    age: "",
    gender: "",
    region: "",
    occupation: "",
    interests: [],
    spending: "",
    aesthetic: "",
    motivation: [],
    scenarios: [],
    pain_points: "",
    concerns: "",
    decision_factors: "",
    social_platforms: [],
    content_interests: [],
    ...(extra || {}),
  });
  const pillar = (name, extra) => ({
    name,
    positioning: "",
    goal: "",
    audience: "",
    formats: [],
    themes: [],
    topic_directions: "",
    product_link: "",
    value: "",
    cautions: "",
    ...(extra || {}),
  });
  const platform = (extra) => ({
    goal: "",
    audience: "",
    account_positioning: "",
    content_direction: "",
    formats: [],
    style: "",
    themes: "",
    product_display: "",
    engagement: "",
    conversion: "",
    cautions: "",
    ...(extra || {}),
  });

  set("basic.name_cn", "VERDELIA", "confirmed", userWeb, "品牌英文名作为主名称", "品牌方", NOW);
  set("basic.name_en", "VERDELIA", "confirmed", userWeb, "", "品牌方", NOW);
  set("basic.business_model", "独立站 DTC", "confirmed", user, "", "品牌方", NOW);
  set("basic.sales_channels", ["独立站"], "confirmed", user, "", "品牌方", NOW);
  set("basic.target_markets", ["美国", "加拿大"], "confirmed", user, "", "品牌方", NOW);
  set("basic.social_platforms", ["Instagram", "Facebook", "TikTok"], "confirmed", user, "", "品牌方", NOW);
  set("basic.core_business", "植物艺术珠宝设计与销售", "confirmed", user, "", "品牌方", NOW);
  set("basic.intro", "VERDELIA 是一个以自然花卉形态为灵感、强调手工质感的独立首饰品牌。", "ai_suggested", ai, "基于品牌方确认的植物艺术珠宝定位整理，完整品牌简介待补充", "");

  set("positioning.positioning", "植物艺术珠宝品牌，以自然花卉与植物形态为设计灵感。", "confirmed", user, "品牌定位方向由品牌方确认", "品牌方", NOW);
  set("positioning.niche", "植物艺术珠宝", "confirmed", user, "", "品牌方", NOW);
  set("positioning.core_philosophy", "以花卉与植物形态为设计语言，强调手工质感与独特细节。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("positioning.values", "自然灵感、手工质感、独特设计。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("positioning.core_value", "自然花卉形态与手工首饰的结合。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("positioning.differentiation", "以花卉形态为设计语言，结合桑蚕丝、铜线等材料的手工首饰。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("positioning.advantages", "花卉设计辨识度、手工制作、材料细节。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("positioning.customer_value", "为消费者提供不撞款、有自然气质的首饰选择。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("positioning.keywords", ["植物艺术", "花卉", "手工", "自然", "独特"], "ai_suggested", ai, "AI 建议关键词，需品牌方确认", "");

  set("story.story", "VERDELIA 以自然花卉与植物形态为灵感，通过合作工坊手工制作首饰。", "ai_suggested", ai, "AI 整理，完整品牌故事待品牌方补充确认", "");
  set("story.design_idea", "产品设计主要来自花卉形态和自然灵感。", "confirmed", user, "", "品牌方", NOW);
  set("story.craft_heritage", "合作工坊手工制作。", "confirmed", user, "", "品牌方", NOW);
  set("story.emotional_value", "自然、精致、独特的佩戴体验。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("story.lifestyle", "亲近自然、注重细节与手工质感的生活方式。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("story.consumer_connection", "通过花卉设计、手工过程与佩戴场景建立情感连接。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");

  set("market.core_markets", ["美国", "加拿大"], "confirmed", user, "", "品牌方", NOW);
  set("market.market_traits", "美国与加拿大市场注重设计感、手工价值与礼品场景。", "ai_suggested", ai, "AI 建议，需市场验证", "");
  set("market.trends", "自然元素、手工首饰与个性化配饰持续受到关注。", "ai_suggested", ai, "AI 建议，需市场验证", "");
  set("market.purchase_habits", "消费者重视设计独特性、材质说明与佩戴场景。", "ai_suggested", ai, "AI 建议，需市场验证", "");
  set("market.culture_aesthetics", "自然、柔和、留白的审美偏好。", "ai_suggested", ai, "AI 建议，需市场验证", "");
  set("market.scenarios", ["日常佩戴", "节日送礼", "婚礼与聚会"], "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("market.opportunities", "通过花卉设计与手工制作建立差异化内容。", "ai_suggested", ai, "AI 建议，需市场验证", "");
  set("market.competition", "", "pending", [], "尚未提供主要竞争品牌与竞争格局", "");
  set("market.entry_strategy", "以美国市场为优先，通过 Instagram/TikTok 内容与独立站转化切入。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");

  set("audience.personas", [
    persona("自然审美与艺术设计爱好者", {
      region: "美国、加拿大",
      interests: ["自然美学", "艺术设计", "手工艺"],
      motivation: ["寻找独特设计", "表达审美"],
      scenarios: ["日常佩戴", "艺术展览"],
      social_platforms: ["Instagram", "Pinterest"],
      content_interests: ["花卉灵感", "手工过程", "设计师故事"],
    }),
    persona("注重穿搭的女性消费者", {
      region: "美国、加拿大",
      interests: ["时尚穿搭", "配饰搭配"],
      motivation: ["提升穿搭", "表达个人风格"],
      scenarios: ["日常通勤", "约会"],
      social_platforms: ["Instagram", "TikTok"],
      content_interests: ["穿搭示例", "佩戴效果", "新品"],
    }),
    persona("特色礼品购买者", {
      region: "美国、加拿大",
      interests: ["独特礼物", "节日送礼"],
      motivation: ["寻找有意义的礼物"],
      scenarios: ["生日", "节日", "纪念日"],
      social_platforms: ["Facebook", "Pinterest"],
      content_interests: ["礼盒", "送礼指南", "品牌故事"],
    }),
  ], "confirmed", user, "画像名称与方向由品牌方确认；年龄、职业、消费能力等细节待补充", "品牌方", NOW);

  set("product_system.overview", "以花卉与植物造型首饰为主，当前包含耳环、胸针与发夹。", "ai_suggested", ai, "基于三款产品归纳，需品牌方确认", "");
  set("product_system.materials", "桑蚕丝、铜线、925 纯银、镀金合金、电镀黄铜（具体 SKU 以产品资料为准）。", "confirmed", product, "来自三款产品资料", "运营核对", NOW);
  set("product_system.crafts", "合作工坊手工制作。", "confirmed", user, "", "品牌方", NOW);
  set("product_system.features", "花卉形态、自然元素、手工细节。", "ai_suggested", ai, "AI 从产品与品牌灵感归纳", "");
  set("product_system.differentiation", "以花卉形态与手工材料形成辨识度。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("product_system.value_proposition", "为消费者提供有自然气质与手工价值的独特首饰。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("product_system.scenarios", ["日常佩戴", "节日送礼", "婚礼与聚会"], "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("product_system.pricing", "中高客单价，当前产品价格 $139-$158（以产品资料为准）。", "confirmed", product, "", "运营核对", NOW);
  set("product_system.positioning_fit", "花卉首饰产品支撑植物艺术珠宝的品牌定位。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("product_system.categories", ["耳环", "胸针", "发夹"], "confirmed", product, "来自现有三款产品", "运营核对", NOW);
  set("product_system.series", ["花卉系列"], "ai_suggested", ai, "AI 建议系列名称，需品牌方确认", "");
  set("product_system.notes", "产品重量、尺寸等未提供信息不得推断；具体 SKU 以产品资料为准。", "confirmed", user, "", "品牌方", NOW);

  set("visual.style", "自然光、柔和、留白、突出花卉细节与手工质感。", "ai_suggested", ai, "基于官网图片为主要视觉来源的说明提炼，待品牌方确认", "");
  set("visual.photography", "自然光、米色或低饱和背景，避免硬阴影。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("visual.composition", "近景细节与留白结合。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("visual.product_shots", "突出花卉细节、材料质感与佩戴比例。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("visual.scene_shots", "自然光下的佩戴场景与生活化搭配。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("visual.social_style", "柔和、自然、有手工质感的社媒视觉。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("visual.video_style", "近距离细节、轻节奏、自然色调。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");

  set("voice.language", "英文为主，简洁、有诗意。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("voice.style", "细腻、自然、不张扬。", "ai_suggested", ai, "AI 提炼，待品牌方确认", "");
  set("voice.keywords", ["自然", "手工", "花卉", "独特", "精致"], "ai_suggested", ai, "AI 建议词，需品牌方确认", "");
  set("voice.english_style", "简短、克制、以材质和花卉细节为主。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("voice.product_copy", "产品描述以真实材料、尺寸与工艺为准，不虚构功效。", "confirmed", user, "", "品牌方", NOW);
  set("voice.story_copy", "品牌故事以品牌方确认的信息为准，不编造历史。", "confirmed", user, "", "品牌方", NOW);
  set("voice.marketing_copy", "营销文案避免夸大与虚构，价格与优惠以独立站为准。", "confirmed", user, "", "品牌方", NOW);
  set("voice.cta", "使用自然的引导语，如 Discover the collection、Shop now。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");

  set("content_strategy.overall_positioning", "围绕植物艺术珠宝的花卉灵感、手工制作与佩戴场景建立内容体系。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("content_strategy.style", "自然、克制、有细节感。", "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("content_strategy.goals", ["品牌建设", "流量", "销售"], "confirmed", user, "", "品牌方", NOW);
  set("content_strategy.pillars", [
    pillar("花卉灵感", { positioning: "以花卉与植物的自然形态为内容主线", goal: "建立品牌识别", audience: "自然审美与艺术设计爱好者", formats: ["图文", "Reels"], themes: ["花卉灵感", "植物形态"], topic_directions: "花卉设计故事、灵感来源、细节特写", product_link: "花卉系列", value: "传递品牌审美", cautions: "不得虚构花卉品种或产地" }),
    pillar("制作过程", { positioning: "展示手工制作与材料细节", goal: "建立信任与手工价值", audience: "注重手工质感的消费者", formats: ["Reels", "短视频"], themes: ["手工制作", "材料细节"], topic_directions: "制作过程、材料选择、工坊日常", product_link: "全部产品", value: "展示工艺价值", cautions: "不得编造工坊规模或产能" }),
    pillar("佩戴场景", { positioning: "帮助消费者想象佩戴与送礼场景", goal: "促进转化", audience: "注重穿搭的女性消费者、礼品购买者", formats: ["图文", "Stories", "短视频"], themes: ["日常穿搭", "节日送礼", "佩戴效果"], topic_directions: "穿搭示例、送礼指南、佩戴效果", product_link: "耳环、胸针、发夹", value: "帮助消费者想象使用场景", cautions: "不得虚构用户评价" }),
  ], "ai_suggested", ai, "AI 建议内容支柱，需品牌方确认", "");

  const instagram = platform({
    goal: "品牌认知与视觉种草",
    audience: "自然审美与艺术设计爱好者",
    account_positioning: "植物艺术珠宝视觉账号",
    content_direction: "花卉细节、佩戴场景、制作过程",
    formats: ["图文", "Reels", "Stories", "轮播"],
    style: "自然、柔和、留白",
    themes: "花卉灵感、幕后制作、佩戴效果",
    product_display: "产品细节特写 + 佩戴场景",
    engagement: "评论提问、投票、UGC 转发",
    conversion: "主页链接 + Stories 导流",
    cautions: "不得夸大材质或功效",
  });
  const facebook = platform({
    goal: "社群信任与礼品场景",
    audience: "礼品购买者与成熟消费者",
    account_positioning: "品牌官方社群账号",
    content_direction: "品牌故事、礼品指南、客户服务",
    formats: ["图文", "视频", "活动帖"],
    style: "温暖、清晰、可信",
    themes: "品牌故事、节日送礼、产品保养",
    product_display: "产品套装与礼品场景",
    engagement: "社群问答、活动、私信",
    conversion: "帖子链接 + 私信咨询",
    cautions: "不得虚构客户评价",
  });
  const tiktok = platform({
    goal: "年轻用户曝光与短视频种草",
    audience: "注重穿搭的年轻女性",
    account_positioning: "手作花卉首饰短视频账号",
    content_direction: "制作过程、材料细节、佩戴前后对比",
    formats: ["短视频", "Reels"],
    style: "节奏轻快、真实、近距离",
    themes: "制作过程、花卉细节、穿搭",
    product_display: "上手与佩戴效果",
    engagement: "评论互动、合拍、挑战",
    conversion: "主页链接 + 限时优惠",
    cautions: "不得承诺不存在的功能",
  });
  set("platform_strategy.instagram", instagram, "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("platform_strategy.facebook", facebook, "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  set("platform_strategy.tiktok", tiktok, "ai_suggested", ai, "AI 建议，需品牌方确认", "");

  const marketing = {
    exposure: "通过 Instagram/TikTok 花卉视觉内容与品牌故事扩大曝光。",
    seeding: "以花卉细节、制作过程和佩戴效果进行产品种草。",
    trust: "展示合作工坊手工制作与材料细节，建立信任。",
    community: "通过评论互动、问答与 UGC 转发建立社群。",
    site_traffic: "在社媒主页与 Stories 中引导到独立站。",
    conversion: "用产品详情、礼品场景与限时优惠促进转化。",
    repurchase: "通过新品、会员与售后内容促进复购。",
    gifting: "围绕生日、节日与纪念日设计礼品内容。",
    holiday: "结合情人节、母亲节、圣诞等节点规划内容。",
    new_product: "新品发布前进行预热、细节曝光与首销。",
    promotion: "促销表达以独立站真实价格与优惠为准。",
    reviews: "仅引用获得授权的真实用户评价。",
  };
  Object.entries(marketing).forEach(([key, value]) => {
    set(`marketing.${key}`, value, "ai_suggested", ai, "AI 建议，需品牌方确认", "");
  });

  set("compliance.confirmed_facts", "品牌名称 VERDELIA；官网；核心市场美国/加拿大；销售渠道独立站；社媒 Instagram/Facebook/TikTok；合作工坊手工制作；三款产品价格与材料以产品资料为准。", "confirmed", productUser, "", "品牌方", NOW);
  set("compliance.no_fabrication", "不得编造品牌历史、工坊规模、销量、客户评价、产品重量或材质。", "confirmed", user, "", "品牌方", NOW);
  set("compliance.product_claims", "产品宣传以产品资料为准，不得虚构功能或功效。", "confirmed", user, "", "品牌方", NOW);
  set("compliance.material_craft_limits", "不得把桑蚕丝、铜线等材料表述为其他材质；不得编造产地或工艺。", "confirmed", user, "", "品牌方", NOW);
  set("compliance.price_promo_rules", "价格与优惠以独立站为准，不得虚构原价或折扣。", "confirmed", user, "", "品牌方", NOW);
  set("compliance.review_rules", "未取得授权的用户评价不得引用或改编。", "confirmed", user, "", "品牌方", NOW);

  return fields;
}

const PRODUCTS = [
  {
    title: "Paulownia Flower Earrings",
    category: "耳环",
    series: "花卉系列",
    price: 158,
    currency: "USD",
    materials: "桑蚕丝、铜线、925纯银耳钩",
    crafts: "合作工坊手工制作",
    dimensions: "",
    weight: "",
    description: "泡桐花造型花卉耳环，桑蚕丝与铜线手工制作，925纯银耳钩。",
    selling_points: "泡桐花造型；桑蚕丝与铜线手工制作；925纯银耳钩",
    notes: "来源：品牌方提供；重量、尺寸暂缺，AI 不得编造。",
  },
  {
    title: "Cherry Blossom Brooche",
    category: "胸针",
    series: "花卉系列",
    price: 139,
    currency: "USD",
    materials: "桑蚕丝、铜线、镀金合金胸针配件",
    crafts: "合作工坊手工制作",
    dimensions: "",
    weight: "",
    description: "樱花造型胸针，桑蚕丝与铜线手工制作，镀金合金胸针配件。",
    selling_points: "樱花造型；桑蚕丝与铜线手工制作；镀金合金胸针配件",
    notes: "来源：品牌方提供；重量、尺寸暂缺，AI 不得编造。",
  },
  {
    title: "Lily Flower Hair Clip",
    category: "发夹",
    series: "花卉系列",
    price: 139,
    currency: "USD",
    materials: "桑蚕丝、铜线、电镀黄铜发夹",
    crafts: "合作工坊手工制作",
    dimensions: "",
    weight: "",
    description: "百合花造型发夹，桑蚕丝与铜线手工制作，电镀黄铜发夹。",
    selling_points: "百合花造型；桑蚕丝与铜线手工制作；电镀黄铜发夹",
    notes: "来源：品牌方提供；重量、尺寸暂缺，AI 不得编造。",
  },
];

const LEGACY_SEED_PRODUCTS = ["Iris Earrings No.001", "Peony Brooch", "Wisteria Drop Earrings"];

function upsertBrand(db, memberId) {
  const existing = db.prepare(
    "SELECT id FROM social_brands WHERE member_id = ? AND name = ? AND status != 'deleted'"
  ).get(memberId, "VERDELIA");
  if (existing) {
    db.prepare(
      `UPDATE social_brands SET
         official_url = ?, industry = ?, positioning = ?, brand_story = ?, target_audience = ?,
         tone = ?, keywords = ?, banned_words = ?, brand_colors = ?, social_accounts = ?,
         notes = ?, status = 'active', updated_at = ?
       WHERE id = ? AND member_id = ?`
    ).run(
      "https://www.verdeliajewelry.com/",
      "珠宝首饰",
      "植物艺术珠宝品牌，以自然花卉与植物形态为设计灵感。",
      "VERDELIA 是一个以自然花卉形态为灵感、强调手工质感的独立首饰品牌。",
      "喜欢独特设计、自然花卉元素和精致手工质感的女性。",
      "温柔、克制、有诗意，不过度营销。",
      "自然,手工,花卉,独特,精致",
      "",
      "",
      "Instagram / Facebook / TikTok（具体账号待补充）",
      "官网图片是目前主要使用的品牌视觉；品牌拥有真实制作过程照片/视频，但本期不上传。",
      NOW,
      existing.id,
      memberId
    );
    return existing.id;
  }
  const row = db.prepare(
    `INSERT INTO social_brands
      (member_id, name, official_url, industry, positioning, brand_story, target_audience, tone,
       keywords, banned_words, brand_colors, social_accounts, notes, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
     RETURNING id`
  ).get(
    memberId,
    "VERDELIA",
    "https://www.verdeliajewelry.com/",
    "珠宝首饰",
    "植物艺术珠宝品牌，以自然花卉与植物形态为设计灵感。",
    "VERDELIA 是一个以自然花卉形态为灵感、强调手工质感的独立首饰品牌。",
    "喜欢独特设计、自然花卉元素和精致手工质感的女性。",
    "温柔、克制、有诗意，不过度营销。",
    "自然,手工,花卉,独特,精致",
    "",
    "",
    "Instagram / Facebook / TikTok（具体账号待补充）",
    "官网图片是目前主要使用的品牌视觉；品牌拥有真实制作过程照片/视频，但本期不上传。",
    NOW,
    NOW
  );
  return row.id;
}

function upsertProducts(db, memberId, brandId) {
  for (const title of LEGACY_SEED_PRODUCTS) {
    db.prepare(
      "UPDATE social_products SET status = 'deleted', updated_at = ? WHERE member_id = ? AND brand_id = ? AND title = ? AND status != 'deleted'"
    ).run(NOW, memberId, brandId, title);
  }
  const ids = [];
  for (const p of PRODUCTS) {
    const existing = db.prepare(
      "SELECT id FROM social_products WHERE member_id = ? AND title = ? AND status != 'deleted'"
    ).get(memberId, p.title);
    if (existing) {
      db.prepare(
          `UPDATE social_products SET
             brand_id = ?, category = ?, series = ?, materials = ?, crafts = ?, dimensions = ?, weight = ?,
             price = ?, currency = 'USD', description = ?, selling_points = ?, product_url = ?, notes = ?, updated_at = ?
           WHERE id = ? AND member_id = ?`
        ).run(
          brandId,
          p.category,
          p.series,
          p.materials,
          p.crafts,
          p.dimensions,
          p.weight,
          p.price,
          p.description,
          p.selling_points,
          "https://www.verdeliajewelry.com/",
          p.notes,
          NOW,
          existing.id,
          memberId
        );
      ids.push(existing.id);
    } else {
      const row = db.prepare(
        `INSERT INTO social_products
          (member_id, brand_id, title, category, series, materials, crafts, dimensions, weight,
           price, currency, description, selling_points, product_url, notes, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, 'active', ?, ?)
         RETURNING id`
      ).get(
        memberId,
        brandId,
        p.title,
        p.category,
        p.series,
        p.materials,
        p.crafts,
        p.dimensions,
        p.weight,
        p.price,
        p.description,
        p.selling_points,
        "https://www.verdeliajewelry.com/",
        p.notes,
        NOW,
        NOW
      );
      ids.push(row.id);
    }
  }
  return ids;
}

function upsertDna(db, memberId, brandId) {
  const fields = buildFields();
  const data = JSON.stringify({ version: 2, fields, meta: { schema_version: 2, migrated_at: NOW } });
  db.prepare(
    `INSERT INTO social_brand_dna (brand_id, member_id, data, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(brand_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
  ).run(brandId, memberId, data, NOW, NOW);

  for (const s of SOURCES) {
    db.prepare(
      `INSERT INTO social_brand_sources
        (id, brand_id, member_id, source_type, source_name, source_url, source_description,
         collected_at, verified_at, verified_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         brand_id = excluded.brand_id,
         member_id = excluded.member_id,
         source_type = excluded.source_type,
         source_name = excluded.source_name,
         source_url = excluded.source_url,
         source_description = excluded.source_description,
         collected_at = excluded.collected_at,
         verified_at = excluded.verified_at,
         verified_by = excluded.verified_by,
         updated_at = excluded.updated_at`
    ).run(
      s.id,
      brandId,
      memberId,
      s.source_type,
      s.source_name,
      s.source_url,
      s.source_description,
      s.collected_at,
      s.verified_at,
      s.verified_by,
      NOW,
      NOW
    );
  }
  return fields;
}

export function seedVerdelia(db, memberId) {
  const brandId = upsertBrand(db, memberId);
  const fields = upsertDna(db, memberId, brandId);
  const productIds = upsertProducts(db, memberId, brandId);
  return { brandId, productIds, fieldCount: Object.keys(fields).length, sourceCount: SOURCES.length };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf("--" + name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
  };
  const dbFile = arg("db", process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite"));
  const memberCode = arg("member-code", "CGDEMO2026");
  const memberIdArg = Number(arg("member-id", 0));
  const db = new DatabaseSync(dbFile);
  const member = memberIdArg
    ? db.prepare("SELECT id, member_code FROM members WHERE id = ?").get(memberIdArg)
    : db.prepare("SELECT id, member_code FROM members WHERE member_code = ?").get(memberCode);
  if (!member) {
    console.error(`[seed-verdelia] 未找到会员：${memberCode}`);
    process.exit(1);
  }
  const result = seedVerdelia(db, member.id);
  console.log(`[seed-verdelia] 完成：会员 ${member.member_code}（#${member.id}）`);
  console.log(`[seed-verdelia] 品牌 #${result.brandId}，产品 ${result.productIds.join(", ")}`);
  console.log(`[seed-verdelia] 字段 ${result.fieldCount}，来源 ${result.sourceCount}`);
  console.log(`[seed-verdelia] 数据库：${dbFile}`);
}
