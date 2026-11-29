/**
 * 本地开发预览服务器（仅用于本地调试，不参与 Cloudflare 部署）
 * 运行：node tests/dev-server.mjs   然后打开 http://127.0.0.1:8788
 *
 * 作用：用 node:sqlite 模拟 D1、用本机文件系统模拟 Pages 静态资源，
 * 这样在没有 Cloudflare 账号时也能完整走一遍真实登录、权限与会话流程。
 */

import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const publicDir = join(root, "public");
// 支持通过 DB_FILE 指定独立数据库文件（本地镜像验收环境使用，默认仍是临时目录下的演示库）
const dbFile = process.env.DB_FILE || join(process.env.TEMP || ".", "chunge-dev.sqlite");
const port = Number(process.env.PORT || 8788);

const db = new DatabaseSync(dbFile);
db.exec(readFileSync(join(root, "db", "schema.sql"), "utf8"));

// 演示数据（可重复执行，不会重复插入）
const seedFile = join(root, "db", "seed.sql");
if (existsSync(seedFile)) db.exec(readFileSync(seedFile, "utf8"));

// 阶段二迁移脚本（课程分类六 + 导航栏目五 + 9 门课程迁移；幂等）
const { runMigration } = await import(pathToFileURL(join(root, "db", "migrate-stage2-v1.mjs")).href);
const migrationResult = runMigration(db);
if (!migrationResult.ok) {
  console.error("[dev-server] 迁移脚本执行失败:", migrationResult.errors);
  process.exit(1);
}

// 阶段二迁移脚本（首页免费课程板块：content_scope + 四个固定分类；幂等）
const { runMigration: runFreeCourseMigration } = await import(
  pathToFileURL(join(root, "db", "migrate-stage2-free-courses.mjs")).href
);
const freeCourseMigration = runFreeCourseMigration(db);
if (!freeCourseMigration.ok) {
  console.error("[dev-server] 首页免费课程迁移失败:", freeCourseMigration.errors);
  process.exit(1);
}

// 阶段三迁移脚本（图文实战课程五阶段固定分类补齐；幂等，不改动课程数据）
const { runMigration: runMemberStageMigration } = await import(
  pathToFileURL(join(root, "db", "migrate-stage3-member-courses.mjs")).href
);
const memberStageMigration = runMemberStageMigration(db);
if (!memberStageMigration.ok) {
  console.error("[dev-server] 图文实战课程五阶段迁移失败:", memberStageMigration.errors);
  process.exit(1);
}

// 阶段四迁移脚本（运营资料库：resources 表结构扩展 + 六个固定分类；幂等，不改动资料数据）
const { runMigration: runResourceLibraryMigration } = await import(
  pathToFileURL(join(root, "db", "migrate-stage4-resources.mjs")).href
);
const resourceLibraryMigration = runResourceLibraryMigration(db);
if (!resourceLibraryMigration.ok) {
  console.error("[dev-server] 运营资料库迁移失败:", resourceLibraryMigration.errors);
  process.exit(1);
}

// V2.2 补充优化迁移：多附件支持（content_files 去 UNIQUE + 新增 resource_files；幂等）
const { runMigration: runMultiAttachMigration } = await import(
  pathToFileURL(join(root, "db", "migrate-v22-multiattachments.mjs")).href
);
const multiAttachMigration = runMultiAttachMigration(db);
if (!multiAttachMigration.ok) {
  console.error("[dev-server] V2.2 多附件迁移失败:", multiAttachMigration.errors);
  process.exit(1);
}

function makeD1(handle) {
  return {
    prepare(sql) {
      const attach = (args) => ({
        sql,
        args,
        bind: (...more) => attach(more),
        first: async () => {
          const row = handle.prepare(sql).get(...args);
          return row === undefined ? null : row;
        },
        all: async () => ({ results: handle.prepare(sql).all(...args), success: true, meta: {} }),
        run: async () => {
          const r = handle.prepare(sql).run(...args);
          return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
        },
      });
      return attach([]);
    },
    // 模拟 D1 batch：同一事务内执行，任一语句失败则整体回滚
    async batch(statements) {
      handle.exec("BEGIN");
      try {
        const out = statements.map((s) => {
          const r = handle.prepare(s.sql).run(...s.args);
          return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
        });
        handle.exec("COMMIT");
        return out;
      } catch (err) {
        handle.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".pdf": "application/pdf",
};

function serveAsset(request) {
  const url = new URL(request.url);
  let pathname = decodeURIComponent(url.pathname);
  if (pathname.endsWith("/")) pathname += "index.html";
  const safe = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  const filePath = join(publicDir, safe);
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    return new Promise((resolve) => resolve(new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } })));
  }
  const body = readFileSync(filePath);
  return Promise.resolve(
    new Response(body, { status: 200, headers: { "Content-Type": MIME[extname(filePath).toLowerCase()] || "application/octet-stream" } })
  );
}

// 本地 R2 模拟：把对象写到临时目录，用于联调上传与私有下载
const r2Dir = join(process.env.TEMP || ".", "chunge-r2");

const mockR2 = {
  async put(key, value) {
    const filePath = join(r2Dir, key);
    mkdirSync(dirname(filePath), { recursive: true });
    const buf = Buffer.from(await new Response(value).arrayBuffer());
    writeFileSync(filePath, buf);
    return { key, size: buf.length };
  },
  async get(key) {
    const filePath = join(r2Dir, key);
    if (!existsSync(filePath)) return null;
    const buf = readFileSync(filePath);
    return { body: new Response(buf).body, size: buf.length };
  },
  async head(key) {
    const filePath = join(r2Dir, key);
    if (!existsSync(filePath)) return null;
    return { key, size: statSync(filePath).size };
  },
  async delete(key) {
    const filePath = join(r2Dir, key);
    if (existsSync(filePath)) {
      try { require("node:fs").unlinkSync(filePath); } catch {}
      // 空目录清理
      const dir = dirname(filePath);
      while (dir.startsWith(r2Dir)) {
        try {
          const entries = require("node:fs").readdirSync(dir);
          if (entries.length === 0) require("node:fs").rmdirSync(dir); else break;
        } catch { break; }
        break; // 一次只清一层，避免路径误删
      }
    }
    return { key };
  },
};

const env = {
  DB: makeD1(db),
  ASSETS: { fetch: serveAsset },
  R2: mockR2,
  CODE_PEPPER: process.env.CODE_PEPPER || "local-dev-pepper-change-me",
  ADMIN_SETUP_TOKEN: process.env.ADMIN_SETUP_TOKEN || "",
};

const worker = (await import(pathToFileURL(join(publicDir, "_worker.js")).href)).default;

function toRequest(req) {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  headers.set("CF-Connecting-IP", "127.0.0.1");
  const method = req.method || "GET";
  if (method === "GET" || method === "HEAD") return new Request(url, { method, headers });

  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      resolve(new Request(url, { method, headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
  });
}

http
  .createServer(async (req, res) => {
    try {
      const request = await toRequest(req);
      const ctx = { waitUntil: () => {} };
      const response = await worker.fetch(request, env, ctx);
      res.statusCode = response.status;
      const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
      for (const [key, value] of response.headers.entries()) {
        if (key.toLowerCase() === "set-cookie") continue;
        res.setHeader(key, value);
      }
      if (setCookies.length) res.setHeader("Set-Cookie", setCookies);
      else {
        const single = response.headers.get("set-cookie");
        if (single) res.setHeader("Set-Cookie", single);
      }
      const buf = Buffer.from(await response.arrayBuffer());
      res.end(buf);
    } catch (err) {
      console.error(err);
      res.statusCode = 500;
      res.end("Internal Error");
    }
  })
  .listen(port, () => {
    console.log(`dev server: http://127.0.0.1:${port}  (db: ${dbFile})`);
  });
