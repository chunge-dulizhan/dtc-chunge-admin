/**
 * 图文实战课程 · 五阶段固定分类 · 唯一配置来源
 *
 * 被以下位置共同引用，避免后台、前台与服务端各自维护一份阶段配置：
 *   - public/_worker.js（后台阶段下拉、服务端分类校验、前台五阶段分组）
 *   - public/data/roadmap.json（前台阶段名称/顺序的展示来源，number 与本配置一一对应）
 *
 * 阶段 slug 与 content_categories.slug 一致（stage-01 ~ stage-05），
 * 分类记录由 db/migrate-stage2-v1.mjs 幂等创建；本阶段不新建重复分类。
 * 阶段名称与顺序为业务固定值，不允许在后台自行新增、改名或调整顺序。
 */

/** 图文实战课程板块标识（contents.content_scope） */
export const MEMBER_COURSE_SCOPE = "member_course";

/**
 * 五个固定阶段（顺序即展示顺序）
 * slug      content_categories.slug
 * number    阶段编号，与 public/data/roadmap.json stages[].number 一致
 * name      阶段名称（不含编号）
 * label     后台下拉/列表显示文本
 */
export const MEMBER_STAGE_CATEGORIES = [
  { slug: "stage-01", number: "01", name: "产品与市场验证", sortOrder: 1 },
  { slug: "stage-02", number: "02", name: "独立站搭建与转化准备", sortOrder: 2 },
  { slug: "stage-03", number: "03", name: "社媒内容营销与自然获客", sortOrder: 3 },
  { slug: "stage-04", number: "04", name: "付费广告与精准获客", sortOrder: 4 },
  { slug: "stage-05", number: "05", name: "SEO、订单转化与持续优化", sortOrder: 5 },
].map((stage) => ({ ...stage, label: `${stage.number} ${stage.name}` }));

/** 五阶段 slug 列表（固定顺序） */
export const MEMBER_STAGE_CATEGORY_SLUGS = MEMBER_STAGE_CATEGORIES.map((s) => s.slug);

/** 按分类 slug 查阶段配置，找不到返回 null */
export function findMemberStageBySlug(slug) {
  return MEMBER_STAGE_CATEGORIES.find((s) => s.slug === slug) || null;
}

/** 按阶段编号查阶段配置（roadmap.json 的 number 对应的分类 slug 为 stage-{number}） */
export function findMemberStageByNumber(number) {
  return MEMBER_STAGE_CATEGORIES.find((s) => s.number === String(number)) || null;
}

/** 判断分类 slug 是否属于五阶段固定分类 */
export function isFixedMemberStageSlug(slug) {
  return MEMBER_STAGE_CATEGORY_SLUGS.includes(slug);
}

/** 按固定顺序整理数据库分类行，返回 { id, slug, number, name, label, sortOrder } */
export function orderMemberStageCategories(rows) {
  const bySlug = new Map((rows || []).map((r) => [r.slug, r]));
  return MEMBER_STAGE_CATEGORIES.map((cfg) => {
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
