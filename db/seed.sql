-- 独立站春哥 · 会员中心演示数据
-- 用途：第三轮（会员中心）与第四轮（后台管理）功能演示。
-- 正式上线前，在后台把这些示例内容替换成真实课程即可（所有内容均可在后台编辑/下架）。
-- 使用方式：wrangler d1 execute chunge-db --file=db/seed.sql --remote

-- ------------------------------------------------------------
-- 网页工具（入口在第五轮接入并做服务端权限保护）
-- ------------------------------------------------------------
INSERT OR IGNORE INTO tools
  (name, slug, intro, usage_text, entry_url, access_level, status, sort_order, updated_at)
VALUES
(
  '独立站产品定价计算器',
  'pricing',
  '输入成本、运费、广告成本与目标毛利率，算出建议售价与保本价。',
  '先填产品成本与头程运费，再填预计广告获客成本，最后看建议售价区间。',
  '/tools/pricing/',
  'member',
  'published',
  1,
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
),
(
  'Facebook 广告计算器',
  'ads',
  '根据客单价、转化率与 CPC 估算广告投入产出，判断能否放量。',
  '填客单价与转化率，再填 CPC，得到单笔订单成本与盈亏平衡点。',
  '/tools/ads/',
  'member',
  'published',
  2,
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
),
(
  '跨境电商利润计算器',
  'profit',
  '把采购、物流、平台费、广告、退款全部算进去，看真实净利。',
  '逐项填入成本，注意不要漏掉退款率与汇损。',
  '/tools/profit/',
  'member',
  'published',
  3,
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
),
(
  '欧美全年节日营销日历',
  'calendar',
  '按月查看欧美主要节日与备货节点，提前 6-8 周排期。',
  '选中月份，查看节日、建议备货时间与素材主题。',
  '/tools/calendar/',
  'member',
  'published',
  4,
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
),
(
  'AI 选品 SOP',
  'ai-sourcing',
  '按步骤生成扩词清单、需求证据与风险提示，产出候选产品。',
  '按提示填写品类与人群，逐步生成候选清单并人工复核。',
  '/tools/ai-sourcing/',
  'member',
  'published',
  5,
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
);
