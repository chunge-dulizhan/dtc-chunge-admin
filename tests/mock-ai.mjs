/**
 * 本地开发 / 浏览器验收用的 Workers AI 模拟绑定。
 *
 * 说明：
 *   - 仅在本地 dev-server 与自动化测试中使用，不会进入生产部署。
 *   - 返回结构与 Cloudflare Workers AI 绑定一致：{ response, usage:{prompt_tokens,completion_tokens,neurons} }
 *   - 不含任何真实外部调用，不产生费用。
 */

function trendIdsFromPrompt(text) {
  const ids = [];
  const regex = /trend_id=(\d+)/g;
  let match;
  while ((match = regex.exec(text)) && ids.length < 10) {
    const id = Number(match[1]);
    if (Number.isFinite(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function analysisResponse(prompt) {
  const ids = trendIdsFromPrompt(prompt);
  return {
    overall_summary: "所选趋势与当前品牌内容方向存在可执行的内容机会，建议优先选择匹配度较高的主题。",
    brand_match: ids.length > 1 ? "medium" : "high",
    brand_match_reason: "基于品牌定位、产品卖点与趋势主题的语义匹配（AI 判断）。",
    items: ids.map((id, index) => ({
      trend_id: id,
      theme: index === 0 ? "使用场景化内容表达产品价值" : "用户痛点与内容形式结合",
      summary: "趋势内容以场景化叙事和清晰视觉呈现为主，适合转化为品牌原创内容。",
      brand_relevance: {
        level: index === 0 ? "high" : "medium",
        reason: "主题与品牌目标受众、产品使用场景存在关联（AI 判断）。",
      },
      content_opportunity: "可围绕真实使用场景制作系列内容，突出产品细节与差异化卖点。",
      recommended_platforms: ["instagram", "tiktok"],
      recommended_formats: ["reels", "carousel"],
      related_products: [],
      recommendation: "先做 1 条短视频验证方向，再扩展为图文轮播。",
      confidence: "ai_judgment",
    })),
    caveats: ["暂无真实互动数据，热度与可行性仅为 AI 判断，不代表已验证的市场事实。"],
  };
}

function topicsResponse(prompt) {
  const ids = trendIdsFromPrompt(prompt);
  const refs = ids.slice(0, 2).map((id) => ({ trend_id: id, title: "参考趋势" }));
  return {
    topics: [
      {
        title: "真实使用场景：一天中的产品体验",
        angle: "用第一视角记录产品在真实场景中的使用过程",
        audience: "关注品质与细节的目标客户",
        platforms: ["instagram", "tiktok"],
        content_format: "reels",
        related_products: [],
        trend_refs: refs,
        why_brand: "与品牌强调的细节和质感一致，不依赖夸大宣传。",
        creation_tips: "开头 3 秒展示使用痛点，中段给产品细节特写，结尾引导收藏。",
      },
      {
        title: "产品细节放大镜：材质与工艺",
        angle: "通过微距镜头展示材质、工艺与做工细节",
        audience: "重视材质和耐用性的客户",
        platforms: ["instagram"],
        content_format: "carousel",
        related_products: [],
        trend_refs: ids.slice(1, 2).map((id) => ({ trend_id: id, title: "参考趋势" })),
        why_brand: "强化品牌可信度，与产品资料中的材料与工艺信息一致。",
        creation_tips: "用 3-5 张细节图配合短说明，最后一张放使用场景。",
      },
    ],
  };
}

export function createMockAi() {
  return {
    calls: [],
    async run(model, payload) {
      const messages = (payload && payload.messages) || [];
      const user = messages.filter((item) => item.role === "user").map((item) => item.content).join("\n");
      const result = user.includes("【分析任务】") ? analysisResponse(user) : topicsResponse(user);
      const promptTokens = Math.max(1, Math.round(user.length / 4));
      const completionTokens = 260;
      const neurons = Math.round(((model || "").includes("mistral") ? 120.5 : 9.25) * 100) / 100;
      this.calls.push({ model, promptTokens, completionTokens, neurons });
      return {
        response: JSON.stringify(result),
        usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, neurons },
      };
    },
  };
}
