/**
 * 首页免费课程 · 唯一配置来源
 *
 * 被以下位置共同引用，避免前后台与迁移脚本各自维护一份分类配置：
 *   - public/_worker.js（后台分类下拉、服务端分类校验、前台入口映射）
 *   - db/migrate-stage2-free-courses.mjs（增量迁移建分类）
 *   - db/rollback-stage2-free-courses.mjs（回滚校验）
 *
 * 分类名称与顺序为业务固定值，不允许在后台自行新增、改名或调整顺序。
 */

/** 内容板块标识：首页免费课程 */
export const FREE_COURSE_SCOPE = "free_course";

/** 图文实战课程板块（contents.content_scope 默认值） */
export const MEMBER_COURSE_SCOPE = "member_course";

/** 工具指南板块（如 AI 选品 SOP，仅用于板块归属标注） */
export const TOOL_GUIDE_SCOPE = "tool_guide";

/** 春哥的产品研究笔记板块（会员专享，公开页只展示摘要） */
export const PRODUCT_NOTES_SCOPE = "product_notes";

/**
 * 四个固定免费课程分类（顺序即展示顺序）
 * slug        content_categories.slug
 * navCategory 对应现有公开栏目的 nav_category，用于分类页筛选
 * path        前台分类入口
 */
export const FREE_COURSE_CATEGORIES = [
  {
    slug: "free-guide",
    name: "独立站入门",
    navCategory: "guide",
    path: "/guide/",
    sortOrder: 1,
    description: "从零理解独立站：流量、转化、交付三件事。",
  },
  {
    slug: "free-products",
    name: "选品知识库",
    navCategory: "products",
    path: "/products/",
    sortOrder: 2,
    description: "选品不是找爆款，而是找到能稳定交付、能复购的产品。",
  },
  {
    slug: "free-build",
    name: "建站教程",
    navCategory: "build",
    path: "/build/",
    sortOrder: 3,
    description: "从域名、收款到物流与信任页面，按真实上线顺序排列。",
  },
  {
    slug: "free-marketing",
    name: "营销知识",
    navCategory: "marketing",
    path: "/marketing/",
    sortOrder: 4,
    description: "付费广告、社媒内容、自然搜索三条获客路径。",
  },
];

/** 四分类 slug 列表（固定顺序） */
export const FREE_COURSE_CATEGORY_SLUGS = FREE_COURSE_CATEGORIES.map((c) => c.slug);

/**
 * 免费课程页「专题」分类（13 个，顺序即展示顺序）
 *
 * 与四个固定免费课程分类共用同一套多对多关联（content_category_links）。
 * 名称、介绍、排序可在后台分类管理中调整；初始不关联任何文章。
 */
export const FREE_COURSE_TOPICS = [
  { slug: "part-01-basics-start", name: "第一部分｜独立站基础与启动", sortOrder: 1 },
  { slug: "part-02-shopify-admin", name: "第二部分｜Shopify后台实操", sortOrder: 2 },
  { slug: "part-03-ga4-data", name: "第三部分｜GA4与数据基础", sortOrder: 3 },
  { slug: "part-04-seo", name: "第四部分｜SEO基础", sortOrder: 4 },
  { slug: "part-05-ads-basics", name: "第五部分｜广告基础", sortOrder: 5 },
  { slug: "part-06-meta-ads", name: "第六部分｜Meta广告", sortOrder: 6 },
  { slug: "part-07-google-ads", name: "第七部分｜Google Ads", sortOrder: 7 },
  { slug: "part-08-feed-product-data", name: "第八部分｜商品Feed与商品数据", sortOrder: 8 },
  { slug: "part-09-weekly-ops", name: "第九部分｜每周运营系统", sortOrder: 9 },
  { slug: "part-10-profit-review", name: "第十部分｜利润复盘", sortOrder: 10 },
  { slug: "part-11-compliance-risk", name: "第十一部分｜跨境合规与风险", sortOrder: 11 },
  { slug: "part-12-campaign-promotion", name: "第十二部分｜活动与促销", sortOrder: 12 },
  {
    slug: "part-13-social-traffic",
    name: "第十三部分丨独立站社媒引流：新手如何从0获取第一批精准访客？",
    sortOrder: 13,
  },
];

/** 专题分类 slug 列表（固定顺序） */
export const FREE_COURSE_TOPIC_SLUGS = FREE_COURSE_TOPICS.map((c) => c.slug);

/** 按分类 slug 查配置，找不到返回 null */
export function findFreeCourseCategoryBySlug(slug) {
  return FREE_COURSE_CATEGORIES.find((c) => c.slug === slug) || null;
}

/** 按 nav_category 查配置，找不到返回 null */
export function findFreeCourseCategoryByNav(nav) {
  return FREE_COURSE_CATEGORIES.find((c) => c.navCategory === nav) || null;
}

/** 按固定顺序整理数据库分类行，返回 { id, slug, name, navCategory, path, sortOrder } */
export function orderFreeCourseCategories(rows) {
  const bySlug = new Map((rows || []).map((r) => [r.slug, r]));
  return FREE_COURSE_CATEGORIES.map((cfg) => {
    const row = bySlug.get(cfg.slug);
    // 名称以后台分类管理里的自定义名称为准，未配置时回退默认名称
    const name = (row && row.name && String(row.name).trim()) || cfg.name;
    return {
      id: row ? row.id : null,
      slug: cfg.slug,
      name,
      navCategory: cfg.navCategory,
      path: cfg.path,
      sortOrder: cfg.sortOrder,
    };
  });
}
