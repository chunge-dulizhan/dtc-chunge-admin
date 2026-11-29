/**
 * 运营资料库 · 六个固定分类 · 唯一配置来源
 *
 * 被以下位置共同引用，避免后台、前台与迁移脚本各自维护一份分类配置：
 *   - public/_worker.js（后台分类下拉、服务端分类校验、前台六分类分组）
 *   - db/migrate-stage4-resources.mjs（增量迁移建分类）
 *   - db/rollback-stage4-resources.mjs（回滚校验）
 *
 * 分类名称、编号与顺序为业务固定值，不允许在后台自行新增、删除、改名或停用。
 */

/** 运营资料库分类在 content_categories 中的 type 值 */
export const RESOURCE_CATEGORY_TYPE = "resource";

/** 资料类型：图文教程 */
export const RESOURCE_TYPE_ARTICLE = "article";
/** 资料类型：文件资料 */
export const RESOURCE_TYPE_FILE = "file";

/** 两种资料类型（value=resources.resource_type，label=前后台展示文本） */
export const RESOURCE_TYPES = [
  { value: RESOURCE_TYPE_ARTICLE, label: "图文教程" },
  { value: RESOURCE_TYPE_FILE, label: "文件资料" },
];

/** 资料类型 value 列表 */
export const RESOURCE_TYPE_VALUES = RESOURCE_TYPES.map((t) => t.value);

/**
 * 六个固定分类（顺序即展示顺序）
 * slug      content_categories.slug
 * number    分类编号（展示用，与任务书编号一致）
 * name      分类名称（不含编号）
 * label     前后台展示文本：编号 + 名称
 */
export const RESOURCE_LIBRARY_CATEGORIES = [
  { slug: "res-market", number: "01", name: "选品与市场调研", sortOrder: 1, description: "选品方法、市场调研与需求验证资料" },
  { slug: "res-social", number: "02", name: "社媒内容营销", sortOrder: 2, description: "社媒平台内容运营与获客资料" },
  { slug: "res-site", number: "03", name: "独立站运营", sortOrder: 3, description: "独立站日常运营与转化优化资料" },
  { slug: "res-marketing", number: "04", name: "营销与促销", sortOrder: 4, description: "广告投放、促销活动与增长玩法资料" },
  { slug: "res-analytics", number: "05", name: "数据分析与优化", sortOrder: 5, description: "经营数据复盘、分析与优化资料" },
  { slug: "res-tools", number: "06", name: "常用工具与资源", sortOrder: 6, description: "运营常用工具、模板与资源合集" },
].map((c) => ({ ...c, label: `${c.number} ${c.name}` }));

/** 六分类 slug 列表（固定顺序） */
export const RESOURCE_LIBRARY_CATEGORY_SLUGS = RESOURCE_LIBRARY_CATEGORIES.map((c) => c.slug);

/** 按分类 slug 查配置，找不到返回 null */
export function findResourceLibraryCategoryBySlug(slug) {
  return RESOURCE_LIBRARY_CATEGORIES.find((c) => c.slug === slug) || null;
}

/** 判断分类 slug 是否属于运营资料库六个固定分类 */
export function isResourceLibraryCategorySlug(slug) {
  return RESOURCE_LIBRARY_CATEGORY_SLUGS.includes(slug);
}

/** 按资料类型 value 查配置，找不到返回 null */
export function findResourceType(value) {
  return RESOURCE_TYPES.find((t) => t.value === value) || null;
}

/** 按固定顺序整理数据库分类行，返回 { id, slug, number, name, label, sortOrder } */
export function orderResourceLibraryCategories(rows) {
  const bySlug = new Map((rows || []).map((r) => [r.slug, r]));
  return RESOURCE_LIBRARY_CATEGORIES.map((cfg) => {
    const row = bySlug.get(cfg.slug);
    // 名称以后台分类管理里的自定义名称为准，未配置时回退默认名称
    const name = (row && row.name && String(row.name).trim()) || cfg.name;
    return {
      id: row ? row.id : null,
      slug: cfg.slug,
      number: cfg.number,
      name,
      label: `${cfg.number} ${name}`,
      sortOrder: cfg.sortOrder,
    };
  });
}
