/**
 * 案例阅读体验优化迁移：cases 表新增三个选填维度
 *
 *   student_background  学员背景
 *   project_direction   项目方向
 *   main_features       主要特点
 *
 * 设计原则：
 *   1. 增量：只补列，不重建表、不改动任何已有字段
 *   2. 幂等：列已存在则跳过；字段已有值时不再覆盖
 *   3. 真实：只在字段为空时写入从对应案例正文中提取的信息，不编造新内容
 *   4. 可回滚：配套 db/rollback-cases-fields.mjs（仅清空三个新增列）
 *
 * 用法：
 *   node db/migrate-cases-fields.mjs <sqlite 文件路径>
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const NEW_COLUMNS = [
  { name: "student_background", ddl: "ALTER TABLE cases ADD COLUMN student_background TEXT" },
  { name: "project_direction", ddl: "ALTER TABLE cases ADD COLUMN project_direction TEXT" },
  { name: "main_features", ddl: "ALTER TABLE cases ADD COLUMN main_features TEXT" },
];

/**
 * 按 slug 归档的真实案例信息（均摘自对应案例正文，未新增任何营销描述）。
 * 仅在库中该字段为空时写入，已有内容不会被覆盖。
 */
const CASE_FACTS = {
  "dtc-student-case-study-01": {
    student_background: "35 岁程序员，遭遇裁员后决定转型跨境电商，从零开始做独立站。",
    project_direction: "小件产品独立站",
    main_features:
      "从选品、建站到社媒和广告全部从零学起，坚持每天更新社媒内容，配合少量广告测试市场反馈。",
  },
  "dtc-student-case-study-02": {
    student_background: "原从事家装设计，行业竞争加剧后转型跨境电商。",
    project_direction: "美妆品类独立站",
    main_features:
      "发挥审美与设计基础，自主拍摄并整理视觉素材，以 Instagram 为重点内容渠道，按流程测试广告。",
  },
  "dtc-student-case-study-03": {
    student_background: "全职宝妈，此前做过微商和内容引流，希望兼顾家庭并拥有自己的收入来源。",
    project_direction: "母婴相关发饰及小饰品",
    main_features:
      "结合妈妈身份选品，利用碎片时间搭建网站，并持续做 SEO 与社媒内容更新。",
  },
  "dtc-student-case-study-04": {
    student_background: "30 岁，5 年 B2B 外贸经验，希望从帮公司做订单转向经营自己的品牌。",
    project_direction: "传统外贸转型 DTC 独立站",
    main_features:
      "把英语、供应链与成本核算经验用在选品和产品页优化上，重视客户邮件收集与老客户复购。",
  },
  "dtc-student-case-study-05": {
    student_background: "3 年新媒体运营经验，辞职后全职投入独立站创业。",
    project_direction: "手工风格饰品（耳环、项链等女性配饰）",
    main_features:
      "把文案与内容策划能力用于产品页和社媒，坚持原创素材，以 Instagram 和 TikTok 为主要内容渠道。",
  },
};

export function runMigration(db) {
  const columnsAdded = [];
  const factsUpdated = [];
  const warnings = [];

  db.exec("BEGIN");
  try {
    const existing = new Set(db.prepare("PRAGMA table_info(cases)").all().map((c) => c.name));
    for (const col of NEW_COLUMNS) {
      if (!existing.has(col.name)) {
        db.exec(col.ddl);
        columnsAdded.push(col.name);
      }
    }

    const select = db.prepare(
      "SELECT id, student_background, project_direction, main_features FROM cases WHERE slug = ?"
    );
    const update = db.prepare(
      `UPDATE cases SET student_background = ?, project_direction = ?, main_features = ?, updated_at = ?
        WHERE id = ?`
    );
    const now = new Date().toISOString();

    for (const [slug, facts] of Object.entries(CASE_FACTS)) {
      const row = select.get(slug);
      if (!row) {
        warnings.push(`案例 ${slug} 不存在，已跳过`);
        continue;
      }
      const next = {
        student_background: row.student_background || facts.student_background,
        project_direction: row.project_direction || facts.project_direction,
        main_features: row.main_features || facts.main_features,
      };
      if (
        next.student_background !== row.student_background ||
        next.project_direction !== row.project_direction ||
        next.main_features !== row.main_features
      ) {
        update.run(next.student_background, next.project_direction, next.main_features, now, row.id);
        factsUpdated.push(slug);
      }
    }

    const missing = NEW_COLUMNS.filter(
      (col) => !new Set(db.prepare("PRAGMA table_info(cases)").all().map((c) => c.name)).has(col.name)
    );
    if (missing.length) throw new Error(`案例字段缺失：${missing.map((c) => c.name).join(", ")}`);

    db.exec("COMMIT");
    return { ok: true, columnsAdded, factsUpdated, warnings };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务可能尚未开始 */
    }
    return { ok: false, errors: [err.message], error: err.stack };
  }
}

const invokedAsScript =
  typeof process !== "undefined" &&
  process.argv &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  const dbFilePath = process.argv[2] || join(process.env.TEMP || ".", "chunge-dev.sqlite");
  console.log(`[migrate-cases-fields] db file: ${dbFilePath}`);
  const db = new DatabaseSync(dbFilePath);
  const result = runMigration(db);
  if (result.ok) {
    console.log("✅ 迁移成功");
    console.log(`  - 新增列：${result.columnsAdded.length ? result.columnsAdded.join(", ") : "无（均已存在）"}`);
    console.log(`  - 写入案例：${result.factsUpdated.length ? result.factsUpdated.join(", ") : "无（已有内容，未覆盖）"}`);
    result.warnings.forEach((w) => console.log(`  warning: ${w}`));
  } else {
    console.log("❌ 失败");
    (result.errors || []).forEach((e) => console.log(`  error: ${e}`));
    process.exit(1);
  }
}
