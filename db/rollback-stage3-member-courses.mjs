/**
 * 阶段三回滚脚本：图文实战课程五阶段固定分类
 *
 * 安全策略：
 *   - 只有当阶段分类下没有任何课程时才删除，避免课程分类归属丢失
 *   - 已存在（阶段二迁移创建）的分类同样受此保护
 *   - 不修改任何课程数据、不删除任何内容
 */

import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MEMBER_STAGE_CATEGORIES } from "../public/_config/member-stages.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

export function runRollback(db) {
  const removed = [];
  const skipped = [];
  const errors = [];

  db.exec("BEGIN");
  try {
    for (const stage of MEMBER_STAGE_CATEGORIES) {
      const row = db.prepare("SELECT id, slug FROM content_categories WHERE slug = ?").get(stage.slug);
      if (!row) {
        skipped.push(`${stage.slug}: 不存在`);
        continue;
      }
      const used = db.prepare("SELECT COUNT(*) AS n FROM contents WHERE category_id = ?").get(row.id).n;
      if (used > 0) {
        skipped.push(`${stage.slug}: ${used} 门课程仍在使用，已跳过`);
        continue;
      }
      db.prepare("DELETE FROM content_categories WHERE id = ?").run(row.id);
      removed.push(stage.slug);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务可能尚未开始 */
    }
    errors.push(String((error && error.message) || error));
  }

  return { ok: errors.length === 0, removed, skipped, errors };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const dbPath = process.argv[2] || join(__dirname, "..", ".dev-data", "chunge.sqlite");
  const db = new DatabaseSync(dbPath);
  const result = runRollback(db);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
