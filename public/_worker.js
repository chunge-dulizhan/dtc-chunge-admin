/**
 * 独立站春哥 · 会员中心服务端（Cloudflare Pages Advanced Mode）
 *
 * 该文件位于 public/_worker.js，Cloudflare Pages 会把它作为全站入口。
 * 职责：
 *   1. 静态资源交给 env.ASSETS；
 *   2. /api/* 走本文件内的接口；
 *   3. 会员登录、会话、访问码校验、管理员鉴权全部在服务端完成。
 *
 * 需要的环境变量（在 Cloudflare Pages 项目设置里配置，不要写进前端）：
 *   CODE_PEPPER      访问码哈希用的服务端密钥（长随机字符串）
 *   ADMIN_SETUP_TOKEN 可选，一次性初始化管理员时额外校验的令牌
 */

import {
  FREE_COURSE_SCOPE,
  FREE_COURSE_CATEGORY_SLUGS,
  FREE_COURSE_TOPICS,
  PRODUCT_NOTES_SCOPE,
  findFreeCourseCategoryBySlug,
  orderFreeCourseCategories,
} from "./_config/free-courses.mjs";
import {
  MEMBER_COURSE_SCOPE,
  MEMBER_STAGE_CATEGORY_SLUGS,
  findMemberStageBySlug,
  findMemberStageByNumber,
  isFixedMemberStageSlug,
  orderMemberStageCategories,
} from "./_config/member-stages.mjs";
import {
  RESOURCE_TYPE_ARTICLE,
  RESOURCE_TYPE_FILE,
  RESOURCE_TYPE_VALUES,
  RESOURCE_LIBRARY_CATEGORY_SLUGS,
  findResourceLibraryCategoryBySlug,
  orderResourceLibraryCategories,
} from "./_config/resource-library.mjs";
import { titleToSlug } from "./_config/pinyin.mjs";
import {
  handleSocialApi,
  isSocialPage,
  renderSocialPage,
  socialPageScripts,
  listSuspectedStaleReservations,
  releaseSuspectedStaleReservation,
} from "./_server/social-api.mjs";

const MEMBER_COOKIE = "chunge_member";
const ADMIN_COOKIE = "chunge_admin";
const MEMBER_SESSION_MS = 30 * 24 * 60 * 60 * 1000; // 30 天登录保持
const ADMIN_SESSION_MS = 30 * 24 * 60 * 60 * 1000;  // 管理员会话最长空闲 30 天（活跃时滑动续期）
const ADMIN_SESSION_SLIDE_MS = 24 * 60 * 60 * 1000; // 活跃时每隔 24 小时刷新一次过期时间
const ADMIN_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;    // 浏览器侧 Cookie 保留 1 年，避免频繁重新登录

const MAX_FAILURES = 5;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 10 * 60 * 1000;

const PBKDF2_ITERATIONS = 100000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 去掉 I L O 0 1，避免抄错

// 静态资源版本号：每次部署改一次，让浏览器/边缘缓存的 js、css 立即失效
const ASSET_V = "20261208f";

// 分享（微信/社交）使用的正式域名与默认缩略图，必须是可公开访问的绝对 HTTPS 地址
const SITE_ORIGIN = "https://chunge-dtc.top";
const SHARE_IMAGE_URL = `${SITE_ORIGIN}/assets/img/share-default.jpg?v=4`;

const enc = new TextEncoder();

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

const nowIso = () => new Date().toISOString();

function hex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomHex(size) {
  return hex(crypto.getRandomValues(new Uint8Array(size)));
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(input) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(input)));
}

function hexToBytes(h) {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}

async function pbkdf2(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: hexToBytes(saltHex), iterations },
    key,
    256
  );
  return hex(bits);
}

async function hashPassword(password) {
  const salt = randomHex(16);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt}$${hash}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = parseInt(parts[1], 10);
  const expected = parts[3];
  const actual = await pbkdf2(password, parts[2], iterations);
  // 定长比较，减少时序差异
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/* ------------------------------------------------------------------ */
/* 访问码                                                              */
/* ------------------------------------------------------------------ */

function normalizeCode(input) {
  return String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function formatCode(raw) {
  return raw.match(/.{1,4}/g).join("-");
}

function generateCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let raw = "";
  for (const b of bytes) raw += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return formatCode(raw);
}

async function hashCode(code, pepper) {
  return sha256Hex(`chunge:${pepper}:${normalizeCode(code)}`);
}

function codeHint(code) {
  return `${code.slice(0, 4)}-••••-••••`;
}

/* ------------------------------------------------------------------ */
/* HTTP 工具                                                           */
/* ------------------------------------------------------------------ */

const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...BASE_HEADERS,
      ...extraHeaders,
    },
  });
}

function fail(status, error, message, extraHeaders = {}) {
  return json({ ok: false, error, message }, status, extraHeaders);
}

function withBaseHeaders(res) {
  if (res.status === 304) return res;
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(BASE_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function sessionCookie(name, value, maxAgeSeconds) {
  const parts = [`${name}=${value}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"];
  parts.push(maxAgeSeconds > 0 ? `Max-Age=${maxAgeSeconds}` : "Max-Age=0");
  return parts.join("; ");
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "0.0.0.0";
}

async function ipHash(request, pepper) {
  return (await sha256Hex(`ip:${pepper}:${clientIp(request)}`)).slice(0, 24);
}

/** 拒绝跨站发起的写操作（配合 SameSite Cookie 形成双重保护） */
function originAllowed(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // 同源表单或非浏览器客户端
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

async function readJson(request) {
  const type = request.headers.get("Content-Type") || "";
  if (!type.includes("application/json")) return null;
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 限流                                                                */
/* ------------------------------------------------------------------ */

async function checkLock(db, key) {
  const row = await db.prepare("SELECT locked_until FROM login_attempts WHERE attempt_key = ?").bind(key).first();
  if (!row || !row.locked_until) return 0;
  const left = Date.parse(row.locked_until) - Date.now();
  return left > 0 ? left : 0;
}

async function recordFailure(db, key) {
  const now = Date.now();
  const row = await db.prepare("SELECT failures, window_start FROM login_attempts WHERE attempt_key = ?").bind(key).first();
  if (!row) {
    await db
      .prepare("INSERT INTO login_attempts (attempt_key, failures, window_start, locked_until) VALUES (?, 1, ?, NULL)")
      .bind(key, new Date(now).toISOString())
      .run();
    return;
  }
  const withinWindow = now - Date.parse(row.window_start) < FAIL_WINDOW_MS;
  if (!withinWindow) {
    await db
      .prepare("UPDATE login_attempts SET failures = 1, window_start = ?, locked_until = NULL WHERE attempt_key = ?")
      .bind(new Date(now).toISOString(), key)
      .run();
    return;
  }
  const failures = row.failures + 1;
  const lockedUntil = failures >= MAX_FAILURES ? new Date(now + LOCK_MS).toISOString() : null;
  await db
    .prepare("UPDATE login_attempts SET failures = ?, locked_until = ? WHERE attempt_key = ?")
    .bind(failures, lockedUntil, key)
    .run();
}

async function clearFailures(db, keys) {
  for (const key of keys) {
    await db.prepare("DELETE FROM login_attempts WHERE attempt_key = ?").bind(key).run();
  }
}

/* ------------------------------------------------------------------ */
/* 审计日志                                                            */
/* ------------------------------------------------------------------ */

function audit(ctx, db, entry) {
  const stmt = db
    .prepare("INSERT INTO audit_logs (actor_type, actor_id, action, detail, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(entry.actorType, entry.actorId ?? null, entry.action, entry.detail ?? null, entry.ipHash ?? null, nowIso());
  const run = stmt.run().catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(run);
}

/* ------------------------------------------------------------------ */
/* 会员会话                                                            */
/* ------------------------------------------------------------------ */

async function createMemberSession(db, memberId, request, pepper) {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const stamp = nowIso();
  const expires = new Date(Date.now() + MEMBER_SESSION_MS).toISOString();
  // 两步用 db.batch 包成事务：先撤销同 member_id 所有旧会话，再插入新会话
  // batch 保证顺序执行 + 原子提交；partial unique index uq_sessions_member_active 是 DB 层最终防线
  await db
    .batch([
      db.prepare(
        "UPDATE sessions SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL"
      ).bind(stamp, memberId),
      db
        .prepare(
          `INSERT INTO sessions (member_id, token_hash, expires_at, created_at, last_seen_at, ip_hash, user_agent)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          memberId,
          tokenHash,
          expires,
          stamp,
          stamp,
          await ipHash(request, pepper),
          (request.headers.get("User-Agent") || "").slice(0, 200)
        ),
    ])
    .catch(async (err) => {
      // batch 失败时补偿：检查是不是 partial unique index 冲突（极端并发窗口）
      // 如果是，单独执行 UPDATE 把任何残留的未撤销会话清理掉，然后重试 INSERT
      // 这确保无论并发顺序如何，最终只会留下一条有效 session
      await db
        .prepare(
          "UPDATE sessions SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL"
        )
        .bind(stamp, memberId)
        .run();
      await db
        .prepare(
          `INSERT INTO sessions (member_id, token_hash, expires_at, created_at, last_seen_at, ip_hash, user_agent)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          memberId,
          tokenHash,
          expires,
          stamp,
          stamp,
          await ipHash(request, pepper),
          (request.headers.get("User-Agent") || "").slice(0, 200)
        )
        .run();
    });
  return token;
}

/**
 * 每次请求都回到数据库确认：会话有效 + 会员未被暂停/停用/删除。
 * 这样管理员一停用会员，已有 Cookie 立刻失效。
 */
async function getMemberSession(request, env) {
  const token = getCookie(request, MEMBER_COOKIE);
  if (!token) return { state: "anonymous" };

  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.id AS session_id, s.expires_at, s.last_seen_at,
            m.id AS member_id, m.member_code, m.name, m.status, m.member_type, m.deleted_at
       FROM sessions s JOIN members m ON m.id = s.member_id
      WHERE s.token_hash = ? AND s.revoked_at IS NULL`
  )
    .bind(tokenHash)
    .first();

  if (!row) return { state: "anonymous" };
  if (Date.parse(row.expires_at) < Date.now()) return { state: "expired" };
  if (row.deleted_at || row.status !== "active") {
    return { state: "blocked", member: { member_code: row.member_code, status: row.status } };
  }

  // 活跃时间刷新：5 分钟内的重复访问不重复写库，超过 5 分钟刷新 last_seen_at
  if (Date.now() - Date.parse(row.last_seen_at) > 5 * 60 * 1000) {
    const stamp = nowIso();
    await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?").bind(stamp, row.session_id).run();
  }

  return {
    state: "active",
    sessionId: row.session_id,
    member: {
      id: row.member_id,
      member_code: row.member_code,
      name: row.name,
      status: row.status,
      member_type: row.member_type,
    },
  };
}

async function revokeMemberSession(request, env) {
  const token = getCookie(request, MEMBER_COOKIE);
  if (!token) return false;
  const tokenHash = await sha256Hex(token);
  const res = await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE token_hash = ?").bind(nowIso(), tokenHash).run();
  return res.meta && res.meta.changes > 0;
}

/* ------------------------------------------------------------------ */
/* 管理员会话                                                          */
/* ------------------------------------------------------------------ */

async function getAdminSession(request, env) {
  const token = getCookie(request, ADMIN_COOKIE);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.id, s.expires_at, s.last_seen_at,
            a.id AS admin_id, a.username, a.status
       FROM admin_sessions s JOIN admins a ON a.id = s.admin_id
      WHERE s.token_hash = ? AND s.revoked_at IS NULL`
  )
    .bind(tokenHash)
    .first();
  if (!row) return null;
  if (Date.parse(row.expires_at) < Date.now()) return null;
  if (row.status !== "active") return null;

  // 滑动续期：只要管理员持续活跃，会话过期时间就不断向后推，避免每隔一段时间被迫重新登录
  if (Date.now() - Date.parse(row.last_seen_at) > ADMIN_SESSION_SLIDE_MS) {
    const stamp = nowIso();
    const expires = new Date(Date.now() + ADMIN_SESSION_MS).toISOString();
    await env.DB
      .prepare("UPDATE admin_sessions SET expires_at = ?, last_seen_at = ? WHERE id = ?")
      .bind(expires, stamp, row.id)
      .run();
  }
  return { id: row.admin_id, username: row.username };
}

async function createAdminSession(db, adminId, request) {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const expires = new Date(Date.now() + ADMIN_SESSION_MS).toISOString();
  await db
    .prepare(
      `INSERT INTO admin_sessions (admin_id, token_hash, expires_at, created_at, last_seen_at, ip_hash)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(adminId, tokenHash, expires, nowIso(), nowIso(), null)
    .run();
  return token;
}

/* ------------------------------------------------------------------ */
/* 会员登录                                                            */
/* ------------------------------------------------------------------ */

const MSG = {
  codeInvalid: "请检查访问码是否输入正确。",
  memberDisabled: "当前会员权限暂不可用，请联系管理员。",
  rateLimited: "尝试次数过多，请稍后再试。",
  serverError: "系统暂时无法验证，请稍后重试。",
};

async function handleMemberLogin(request, env, ctx) {
  const body = await readJson(request);
  const pepper = env.CODE_PEPPER || "";
  const ip = await ipHash(request, pepper);

  const rawCode = normalizeCode(body && body.code);
  const codeKey = `code:${await sha256Hex(`c:${pepper}:${rawCode.slice(0, 6)}`)}`.slice(0, 30);

  const lock = Math.max(await checkLock(env.DB, `ip:${ip}`), await checkLock(env.DB, codeKey));
  if (lock > 0) {
    return fail(429, "rate_limited", MSG.rateLimited, { "Retry-After": String(Math.ceil(lock / 1000)) });
  }
  if (rawCode.length !== 12) {
    await recordFailure(env.DB, `ip:${ip}`);
    return fail(401, "code_invalid", MSG.codeInvalid);
  }

  const codeHash = await hashCode(rawCode, pepper);
  const row = await env.DB.prepare(
    `SELECT ac.id AS code_id, ac.status AS code_status,
            m.id AS member_id, m.member_code, m.name, m.status, m.member_type, m.deleted_at
       FROM access_codes ac JOIN members m ON m.id = ac.member_id
      WHERE ac.code_hash = ?`
  )
    .bind(codeHash)
    .first();

  if (!row || row.code_status !== "active" || row.deleted_at) {
    await recordFailure(env.DB, `ip:${ip}`);
    await recordFailure(env.DB, codeKey);
    return fail(401, "code_invalid", MSG.codeInvalid);
  }

  if (row.status !== "active") {
    await recordFailure(env.DB, `ip:${ip}`);
    return fail(403, "member_disabled", MSG.memberDisabled);
  }

  const token = await createMemberSession(env.DB, row.member_id, request, pepper);
  await env.DB.prepare("UPDATE members SET last_login_at = ?, updated_at = ? WHERE id = ?")
    .bind(nowIso(), nowIso(), row.member_id)
    .run();
  await clearFailures(env.DB, [`ip:${ip}`, codeKey]);
  audit(ctx, env.DB, { actorType: "member", actorId: row.member_id, action: "member.login", ipHash: ip });

  return json(
    {
      ok: true,
      member: {
        member_code: row.member_code,
        name: row.name,
        status: row.status,
        member_type: row.member_type,
      },
    },
    200,
    { "Set-Cookie": sessionCookie(MEMBER_COOKIE, token, MEMBER_SESSION_MS / 1000) }
  );
}

/* ------------------------------------------------------------------ */
/* 管理员接口：会员管理                                                */
/* ------------------------------------------------------------------ */

function toMemberDto(row) {
  return {
    id: row.id,
    member_code: row.member_code,
    name: row.name,
    contact: row.contact || "",
    wechat_note: row.wechat_note || "",
    source: row.source || "",
    notes: row.notes || "",
    status: row.status,
    member_type: row.member_type,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_login_at: row.last_login_at || "",
    // 最近活跃：取「最近一次登录」与「最近一次访问会话刷新」中较晚的一个
    last_active_at: [row.last_login_at || "", row.last_active_at || ""].sort().pop() || "",
    code_hint: row.code_hint || "",
    has_active_code: !!row.code_hint,
  };
}

async function nextMemberCode(db) {
  // 仅统计「未删除 + 正常 CG 格式」的会员，历史 CH 编码不参与序号计算
  const rows = await db
    .prepare("SELECT member_code FROM members WHERE deleted_at IS NULL AND member_code LIKE 'CG%'")
    .all();
  const used = new Set();
  for (const r of rows.results || []) {
    const m = /^CG(\d{1,6})$/.exec(r.member_code || "");
    if (m) used.add(parseInt(m[1], 10));
  }
  // 取最小可用序号：有效会员为 0001/0002/0004 时，下一个优先用 0003
  let n = 1;
  while (used.has(n)) n++;
  return `CG${String(n).padStart(4, "0")}`;
}

async function createMemberWithCode(db, input, pepper) {
  const code = generateCode();
  const hash = await hashCode(code, pepper);
  const ts = nowIso();

  for (let attempt = 0; attempt < 3; attempt++) {
    const memberCode = await nextMemberCode(db);
    try {
      const ins = await db
        .prepare(
          `INSERT INTO members (member_code, name, contact, wechat_note, source, notes, status, member_type, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', 'lifetime', ?, ?)`
        )
        .bind(memberCode, input.name, input.contact || null, input.wechat_note || null, input.source || null, input.notes || null, ts, ts)
        .run();
      const memberId = ins.meta.last_row_id;
      await db
        .prepare(
          `INSERT INTO access_codes (member_id, code_hash, code_hint, status, created_at)
           VALUES (?, ?, ?, 'active', ?)`
        )
        .bind(memberId, hash, codeHint(code), ts)
        .run();
      return { memberId, memberCode, code };
    } catch (err) {
      if (String(err.message || err).includes("UNIQUE")) continue;
      throw err;
    }
  }
  throw new Error("member_code_conflict");
}

async function requireAdmin(request, env) {
  if (!originAllowed(request)) return { error: fail(403, "forbidden_origin", "请求来源不被允许。") };
  const admin = await getAdminSession(request, env);
  if (!admin) return { error: fail(401, "unauthorized", "请先登录管理员后台。") };
  return { admin };
}

async function listMembers(env, url) {
  const q = (url.searchParams.get("q") || "").trim();
  const status = (url.searchParams.get("status") || "").trim();
  const page = Math.max(parseInt(url.searchParams.get("page") || "1", 10), 1);
  const pageSize = Math.min(Math.max(parseInt(url.searchParams.get("page_size") || "20", 10), 1), 100);
  const offset = (page - 1) * pageSize;

  const where = ["m.deleted_at IS NULL"];
  const params = [];
  if (q) {
    where.push(
      `(${containsSql("m.name")} OR ${containsSql("m.member_code")} OR ${containsSql("m.contact")} OR ${containsSql("m.notes")})`
    );
    params.push(q, q, q, q);
  }
  if (status && ["active", "paused", "disabled"].includes(status)) {
    where.push("m.status = ?");
    params.push(status);
  }
  const whereSql = `WHERE ${where.join(" AND ")}`;

  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS total FROM members m ${whereSql}`).bind(...params).first();
  const rows = await env.DB
    .prepare(
      `SELECT m.*, (SELECT ac.code_hint FROM access_codes ac
                     WHERE ac.member_id = m.id AND ac.status = 'active'
                     ORDER BY ac.id DESC LIMIT 1) AS code_hint,
                    (SELECT MAX(s.last_seen_at) FROM sessions s WHERE s.member_id = m.id) AS last_active_at
         FROM members m ${whereSql}
        ORDER BY m.id DESC LIMIT ? OFFSET ?`
    )
    .bind(...params, pageSize, offset)
    .all();

  return {
    items: (rows.results || []).map(toMemberDto),
    total: countRow ? countRow.total : 0,
    page,
    page_size: pageSize,
  };
}

/* ------------------------------------------------------------------ */
/* 会员中心页面渲染                                                     */
/* ------------------------------------------------------------------ */

const MEMBER_STATUS_TEXT = { active: "正常", paused: "已暂停", disabled: "已停用" };

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 将用户输入的 slug 标准化为「小写字母、数字、短横线」格式：
 * 1. 转小写
 * 2. 空格、下划线、点、中文逗号等一律替换为短横线
 * 3. 连续短横线合并为一个
 * 4. 去掉首尾短横线
 * 例："Budget List" → "budget-list"，"Hello_World!" → "hello-world"
 */
function normalizeSlugInput(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_./\\,，、:：;；!！?？'"\(\)\[\]{}\u3000]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * 摘要与标题相同时返回空串，避免标题下方重复显示一遍标题。
 * 历史导入数据的摘要常与标题完全一致；比较时忽略空白与全/半角竖线差异。
 */
function visibleExcerpt(title, excerpt) {
  const text = String(excerpt || "").trim();
  if (!text) return "";
  const normalize = (value) =>
    String(value || "")
      .replace(/\s+/g, " ")
      .replace(/[｜丨|]/g, "|")
      .trim()
      .toLowerCase();
  return normalize(text) === normalize(title) ? "" : text;
}

/** 专题展示名称：文案配置自定义值优先；未自定义时使用分类管理中的名称 */
function freeCourseTopicName(copy, topic) {
  const key = `public.courses.topic.${topic.slug}`;
  const custom = copy && copy[key];
  if (custom && custom !== COPY_DEFAULT[key]) return custom;
  return String(topic.name || "").trim() || custom || "";
}

/** 手机端判断：用于免费课程分页密度（手机 8 篇 / 桌面 24 篇） */
function isMobileRequest(request) {
  const hint = request.headers.get("Sec-CH-UA-Mobile");
  if (hint === "?1") return true;
  if (hint === "?0") return false;
  const ua = request.headers.get("User-Agent") || "";
  return /Mobi|Android|iPhone|iPod|iPad|Windows Phone|HarmonyOS/i.test(ua);
}

const CN_NUMBER_DIGITS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 中文数字（一 ~ 九十九）转阿拉伯数字，用于「一、二、……十一、」这类标题编号 */
function cnNumberToInt(text) {
  if (text === "十") return 10;
  if (text.length === 1) return CN_NUMBER_DIGITS[text] || 0;
  if (text[0] === "十") return 10 + (CN_NUMBER_DIGITS[text[1]] || 0);
  if (text[1] === "十") return (CN_NUMBER_DIGITS[text[0]] || 0) * 10 + (CN_NUMBER_DIGITS[text[2]] || 0);
  return 0;
}

/**
 * 课程序号：从标题前缀解析 lesson_no（免费课程与会员课程共用同一字段）
 * - "01｜开始前…" / "01.5｜产品验证" / "01|…" → 1 / 1 / 1
 * - "一、为什么…" ~ "十一、…" → 1 ~ 11
 * - 无编号 → 0（排序时统一排在最后，不插到编号文章前面）
 */
function lessonNoFromTitle(title) {
  const text = String(title || "").trim();
  if (!text) return 0;
  const arabic = text.match(/^(\d{1,3})(?:[.．](\d{1,3}))?\s*[｜|、.．:：]/);
  if (arabic) return Math.min(999, parseInt(arabic[2] || arabic[1], 10) || 0);
  const cn = text.match(/^([一二三四五六七八九十]{1,3})\s*[、.．]/);
  if (cn) return Math.min(999, cnNumberToInt(cn[1]));
  return 0;
}

/**
 * 模糊包含匹配（替代 LIKE）：Cloudflare D1 对 LIKE 模式有长度限制，
 * 较长的中文关键词会直接报 "LIKE or GLOB pattern too complex"，
 * 改用 instr 子串匹配；SQL 里传原始关键词，不要再包 % 通配符。
 */
function containsSql(column) {
  return `instr(lower(${column}), lower(?)) > 0`;
}

/** 分页页码窗口：页数较多时只保留首尾与当前页附近，其余折叠为省略号 */
function pagerNumbers(total, current) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const keep = new Set([1, total, current - 1, current, current + 1]);
  const sorted = [...keep].filter((n) => n >= 1 && n <= total).sort((a, b) => a - b);
  const out = [];
  let prev = 0;
  for (const n of sorted) {
    if (prev && n - prev > 1) out.push("…");
    out.push(n);
    prev = n;
  }
  return out;
}

function safeHref(url) {
  const u = String(url || "").trim();
  if (/^https?:\/\//i.test(u) || u.startsWith("/") || /^mailto:/i.test(u)) return u;
  return "";
}

/**
 * 富文本 HTML 白名单过滤：只允许排版相关标签与属性，阻止脚本注入。
 * - 标签白名单：p/div/br/span/h2/h3/h4/ul/ol/li/blockquote/a/strong/em/b/i/figure/figcaption/img
 * - 属性白名单：a.href(限 http/https/mailto/站内)、img.src(限 /media/ 或站内)、alt/title、
 *   表格 colspan/rowspan/border/cellpadding/cellspacing、style 仅允许基础排版属性
 * - 移除所有 on* 事件、script/iframe/form/object/embed、javascript: 协议
 */
const SANITIZE_ALLOWED_TAGS = new Set([
  "p","div","span","br","h2","h3","h4","h5","h6",
  "ul","ol","li","blockquote","a","strong","em","b","i","u","s",
  "figure","figcaption","img","hr","pre","code",
  "table","caption","colgroup","col","thead","tbody","tfoot","tr","td","th",
  // 视频嵌入：只允许在 .video-embed 容器内出现 iframe，src 受域名白名单限制
  "iframe",
]);

// 允许出现在正文 div 上的 class 白名单（其他一律剥掉 class）
const SANITIZE_ALLOWED_DIV_CLASSES = new Set([
  "video-embed",
  "video-embed-wrap",
]);

// iframe src 域名白名单（与前端 isSafeEmbedSrc 保持一致）
const SANITIZE_IFRAME_SRCS = /^https?:\/\/(player\.bilibili\.com|www\.youtube\.com|www\.youtube-nocookie\.com|v\.qq\.com|www\.ixigua\.com)\//i;

function sanitizeHtml(input) {
  let html = String(input || "");
  if (!html) return "";
  // 去除危险协议与事件属性
  html = html.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  html = html.replace(/\s(href|src|action|formaction)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, (m, attr, val) => {
    const raw = val.replace(/^["']|["']$/g, "");
    if (/^javascript:/i.test(raw) || /^data:/i.test(raw)) return "";
    return m;
  });
  // 用正则剥离不在白名单内的标签（保留其内部文本）
  html = html.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g, (full, tag, attrs) => {
    const t = tag.toLowerCase();
    if (!SANITIZE_ALLOWED_TAGS.has(t)) return ""; // 剥除标签，保留文本
    // iframe 走专属分支：仅保留域名白名单内的 src，且必须是自闭合写法（无 body）
    if (t === "iframe") {
      let iframeSrc = "";
      const srcM = attrs.match(/\bsrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i);
      if (srcM) {
        const rawSrc = srcM[1].replace(/^["']|["']$/g, "");
        if (SANITIZE_IFRAME_SRCS.test(rawSrc)) iframeSrc = rawSrc;
      }
      // 不在白名单 → 返回 "" 把 iframe 标签剥掉（保留其下任何文本）
      if (!iframeSrc) return "";
      const allowFull = /\b(allowfullscreen|allowFullScreen)\b/i.test(attrs) ? " allowfullscreen" : "";
      return `<iframe src="${escapeHtml(iframeSrc)}" frameborder="0"${allowFull} allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"></iframe>`;
    }
    // 清理标签内危险属性，仅保留安全属性
    let cleaned = "";
    const attrRe = /([a-zA-Z-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g;
    let am;
    while ((am = attrRe.exec(attrs)) !== null) {
      const an = am[1].toLowerCase();
      const av = am[2].replace(/^["']|["']$/g, "");
      if (an === "href") {
        const safe = safeHref(av);
        if (safe) cleaned += ` href="${escapeHtml(safe)}"`;
      } else if (an === "src") {
        if (/^\/media\//.test(av) || /^https?:\/\//i.test(av)) cleaned += ` src="${escapeHtml(av)}"`;
      } else if (an === "alt" || an === "title") {
        cleaned += ` ${an}="${escapeHtml(av)}"`;
      } else if (an === "colspan" || an === "rowspan" || an === "border" || an === "cellpadding" || an === "cellspacing") {
        if (/^\d{1,3}$/.test(av)) cleaned += ` ${an}="${av}"`;
      } else if (an === "class" && t === "div") {
        // 仅保留白名单里的 class（video-embed / video-embed-wrap），其它一律剥掉
        const kept = av.split(/\s+/).filter((c) => SANITIZE_ALLOWED_DIV_CLASSES.has(c));
        if (kept.length) cleaned += ` class="${kept.join(" ")}"`;
      } else if (an === "style") {
        const allowed = av.split(";").map((s) => s.trim()).filter((s) => {
          const k = s.split(":")[0].trim().toLowerCase();
          return k === "color" || k === "background-color" || k === "border" ||
            k === "border-collapse" || k === "padding" || k === "text-align" ||
            k === "width" || k === "height" || k === "font-weight";
        });
        if (allowed.length) cleaned += ` style="${escapeHtml(allowed.join("; "))}"`;
      }
    }
    return full.startsWith("</") ? `</${t}>` : `<${t}${cleaned}>`;
  });
  // 兜底：移除任何残留的 script/object/embed/form 等块；
  // iframe 已经在白名单分支里处理（白名单外的 iframe 已被剥成 ""），
  // 但为防止出现 </iframe> 残留标签，这里只兜底剥 script 等危险块，不再碰 iframe。
  html = html.replace(/<\s*(script|object|embed|form|input|button|textarea|select|link|meta|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "");
  // 残留的孤立 </iframe>（如果有的话）也清掉
  html = html.replace(/<\s*\/\s*iframe\s*>/gi, "");
  return html;
}

function extractTocFromHtml(html) {
  const items = [];
  const used = new Set();
  const re = /<(h[234])[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const level = parseInt(m[1].slice(1), 10);
    const text = m[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    let id = text.toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "");
    if (!id) id = "heading";
    let finalId = id;
    let i = 1;
    while (used.has(finalId)) {
      finalId = `${id}-${++i}`;
    }
    used.add(finalId);
    items.push({ id: finalId, text, level });
  }
  return items;
}

function renderBodyWithAnchors(html) {
  // 为 HTML 正文中的标题注入 id，便于目录跳转
  const used = new Set();
  return html.replace(/<(h[234])([^>]*)>([\s\S]*?)<\/\1>/gi, (full, tag, attrs, inner) => {
    const text = inner.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    let id = text.toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "");
    if (!id) id = "heading";
    let finalId = id;
    let i = 1;
    while (used.has(finalId)) finalId = `${id}-${++i}`;
    used.add(finalId);
    if (/\bid=/.test(attrs)) return full;
    return `<${tag}${attrs} id="${finalId}">${inner}</${tag}>`;
  });
}

/**
 * 从正文（HTML 或 Markdown）提取纯文本，用于分享描述兜底。
 * 只做文本提取，不改变存储内容。
 */
function bodyToShareText(value) {
  return String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 分享描述：优先用摘要，没有摘要时截取正文前 60-80 字；
 * 摘要为空或与标题重复时同样走正文兜底，避免分享卡片出现「标题 + 标题」。
 */
function shareDescription({ excerpt, body, title, max = 80 }) {
  const clean = String(excerpt || "").trim();
  if (clean && clean !== title) return clean;
  const text = bodyToShareText(body);
  if (!text || text === title) return title;
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/[，。、；：,.;:\s]+$/, "") + "…";
}

function plainText(value) {
  return String(value || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>#]/g, "")
    .trim();
}

/** 把 ISO 时间按北京时间（UTC+8）格式化为 "YYYY-MM-DD HH:mm"，空值返回空串 */
function formatBeijing(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
}

/** 产品研究笔记：摘要留空时，从正文首段自动生成简短摘要（仅写入 excerpt 公开字段） */
function excerptFromBody(body) {
  const text = String(body || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>#|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  return text.length > 90 ? text.slice(0, 90) + "…" : text;
}

function inlineMd(text) {
  let s = escapeHtml(text);
  s = s.replace(/`([^`]+)`/g, (m, code) => `<code>${code}</code>`);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, href) => {
    const safe = safeHref(href);
    if (!safe) return label;
    const external = /^https?:/i.test(safe) ? ' target="_blank" rel="noopener"' : "";
    return `<a href="${safe}"${external}>${label}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return s;
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isTableSeparator(line) {
  return /^[\s|:-]+$/.test(line) && line.includes("-");
}

function isBlockStart(lines, index) {
  const line = lines[index];
  if (!line) return false;
  return (
    /^#{1,4}\s+/.test(line) ||
    /^```/.test(line.trim()) ||
    /^>\s?/.test(line) ||
    /^\s*[-*]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line) ||
    /^!\[[^\]]*\]\([^)]+\)$/.test(line.trim()) ||
    (line.trim().startsWith("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1]))
  );
}

/**
 * 极简 Markdown 渲染（先整体转义，再生成受控标签），
 * 支持标题、段落、列表、引用、表格、代码块、图片与链接。
 */
function renderMarkdown(source) {
  const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
  const html = [];
  const toc = [];
  let i = 0;
  let sectionNo = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    // 代码块
    if (/^```/.test(line.trim())) {
      const lang = line.trim().slice(3).trim();
      const code = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        code.push(lines[i]);
        i++;
      }
      i++;
      html.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    // 标题
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length <= 2 ? 2 : heading[1].length;
      const raw = heading[2].trim();
      const id = `sec-${++sectionNo}`;
      html.push(`<h${level} id="${id}">${inlineMd(raw)}</h${level}>`);
      if (level === 2 || level === 3) toc.push({ id, level, text: plainText(raw) });
      i++;
      continue;
    }

    // 表格
    if (line.trim().startsWith("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const head = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      html.push(
        `<div class="table-wrap"><table><thead><tr>${head
          .map((c) => `<th>${inlineMd(c)}</th>`)
          .join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${inlineMd(c)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`
      );
      continue;
    }

    // 列表
    const orderedMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    const unorderedMatch = line.match(/^\s*[-*]\s+(.*)$/);
    if (orderedMatch || unorderedMatch) {
      const ordered = !!orderedMatch;
      const items = [];
      while (i < lines.length) {
        const m = ordered ? lines[i].match(/^\s*\d+\.\s+(.*)$/) : lines[i].match(/^\s*[-*]\s+(.*)$/);
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      html.push(
        ordered
          ? `<ol>${items.map((t) => `<li>${inlineMd(t)}</li>`).join("")}</ol>`
          : `<ul>${items.map((t) => `<li>${inlineMd(t)}</li>`).join("")}</ul>`
      );
      continue;
    }

    // 引用
    if (/^>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      html.push(`<blockquote><p>${inlineMd(buf.join(" "))}</p></blockquote>`);
      continue;
    }

    // 独立图片
    const image = line.trim().match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (image) {
      const safe = safeHref(image[2]);
      if (safe) {
        html.push(
          `<figure><img src="${safe}" alt="${escapeHtml(image[1])}" loading="lazy">${
            image[1] ? `<figcaption>${escapeHtml(image[1])}</figcaption>` : ""
          }</figure>`
        );
      } else {
        html.push(`<p>${escapeHtml(image[1])}</p>`);
      }
      i++;
      continue;
    }

    // 段落
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      para.push(lines[i].trim());
      i++;
    }
    html.push(`<p>${inlineMd(para.join(" "))}</p>`);
  }

  return { html: html.join("\n"), toc };
}

/** 统一渲染正文：HTML 富文本直接用（已在入库时过滤），Markdown 走 renderMarkdown */
function renderBody(body, format) {
  if (format === "html") {
    const html = renderBodyWithAnchors(sanitizeHtml(body));
    return { html, toc: extractTocFromHtml(html) };
  }
  return renderMarkdown(body || "");
}

function formatDate(value) {
  return value ? String(value).slice(0, 10) : "";
}

function shortDate(value) {
  const d = formatDate(value);
  return d ? d.replace(/-/g, ".") : "—";
}

/* ------------------------------------------------------------------ */
/* 网站基础设置                                                        */
/* ------------------------------------------------------------------ */

const SITE_DEFAULT = {
  brand_name: "独立站春哥",
  tagline: "独立站出海实战教学与创业陪跑",
  intro: "帮助独立站新手从选品、建站、营销到实现第一单。",
  wechat: "ch022427",
  footer_text: "© 2026 独立站春哥（亿级操盘手）｜带教咨询微信：ch022427",
};

const SITE_LIMITS = { brand_name: 30, tagline: 60, intro: 200, wechat: 40, footer_text: 160 };

// 设置命中率极高、改动很少，按 Worker 实例缓存 60 秒，避免每个页面都查库
let siteCache = { at: 0, value: null };

async function loadSite(env) {
  const now = Date.now();
  if (siteCache.value && now - siteCache.at < 60000) return siteCache.value;

  const site = { ...SITE_DEFAULT };
  try {
    const rows = (await env.DB.prepare("SELECT key, value FROM settings").all()).results || [];
    for (const row of rows) {
      const value = typeof row.value === "string" ? row.value.trim() : "";
      if (row.key in SITE_DEFAULT && value) site[row.key] = value;
    }
  } catch {
    // settings 表尚未建立时使用默认值
  }
  siteCache = { at: now, value: site };
  return site;
}

function resetSiteCache() {
  siteCache = { at: 0, value: null };
}

function siteChanged(site) {
  return Object.keys(SITE_DEFAULT).some((key) => site[key] !== SITE_DEFAULT[key]);
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 页面文案里的品牌名、微信、定位、简介与页脚都是固定默认文案，
 * 这里按整词替换成后台设置值，静态页与 Worker 渲染页都能统一生效。
 */
function rewriteSiteText(html, site) {
  const map = new Map();
  if (site.footer_text !== SITE_DEFAULT.footer_text) map.set(SITE_DEFAULT.footer_text, site.footer_text);
  if (site.tagline !== SITE_DEFAULT.tagline) map.set(SITE_DEFAULT.tagline, site.tagline);
  if (site.intro !== SITE_DEFAULT.intro) map.set(SITE_DEFAULT.intro, site.intro);
  if (site.brand_name !== SITE_DEFAULT.brand_name) map.set(SITE_DEFAULT.brand_name, site.brand_name);
  if (site.wechat !== SITE_DEFAULT.wechat) map.set(SITE_DEFAULT.wechat, site.wechat);
  if (!map.size) return html;

  const pattern = new RegExp([...map.keys()].map(escapeRegExp).join("|"), "g");
  return html.replace(pattern, (match) => map.get(match));
}

/** 统一在出口处给 HTML 页面套用网站设置（只改文案，不改逻辑） */
async function applySiteSettings(response, request, env) {
  const type = response.headers.get("Content-Type") || "";
  if (!type.includes("text/html") || request.method === "HEAD") return response;

  let site, copy;
  try {
    site = await loadSite(env);
    copy = await loadCopy(env);
  } catch {
    return response;
  }

  let html = null;
  const needRewrite = siteChanged(site) || copyChanged(copy);
  if (!needRewrite) return response;
  html = await response.text();

  let changed = false;
  if (siteChanged(site)) {
    html = rewriteSiteText(html, site);
    changed = true;
  }
  if (copyChanged(copy)) {
    html = applyCopy(html, copy);
    changed = true;
  }
  if (!changed) return response;

  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("ETag");
  headers.delete("Last-Modified");
  return new Response(html, { status: response.status, headers });
}

function normalizeSiteInput(body) {
  const values = {};
  for (const key of Object.keys(SITE_DEFAULT)) {
    const raw = typeof body[key] === "string" ? body[key] : "";
    const value = raw.replace(/[<>]/g, "").trim();
    if (!value) {
      values[key] = SITE_DEFAULT[key];
      continue;
    }
    if (value.length > SITE_LIMITS[key]) {
      return { error: "invalid_settings", message: `字段内容过长，请控制在 ${SITE_LIMITS[key]} 个字符以内。` };
    }
    values[key] = value;
  }
  if (!values.brand_name) return { error: "invalid_settings", message: "品牌名称不能为空。" };
  if (!values.wechat) return { error: "invalid_settings", message: "咨询微信不能为空。" };
  return values;
}

/* 首页成长路线：只允许改阶段名称/简述与要点名称/说明，仍以 roadmap.json 为底板 */
const ROADMAP_LIMITS = {
  stages: 5,
  name: 60,
  summary: 200,
  link: 200,
  linkLabel: 40,
  topics: 12,
  topicName: 40,
  topicDescription: 120,
};

function cleanRoadmapText(value) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[<>]/g, "")
    .trim();
}

function normalizeRoadmapInput(body) {
  const stages = Array.isArray(body.stages) ? body.stages : null;
  if (!stages) return { error: "invalid_roadmap", message: "成长路线数据格式不正确。" };
  if (stages.length > ROADMAP_LIMITS.stages) {
    return { error: "invalid_roadmap", message: `最多只能保存 ${ROADMAP_LIMITS.stages} 个阶段。` };
  }

  const output = [];
  for (let i = 0; i < stages.length; i++) {
    const raw = stages[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { error: "invalid_roadmap", message: "成长路线数据格式不正确。" };
    }
    const id = cleanRoadmapText(raw.id).replace(/[^\w-]/g, "").slice(0, 40) || `stage-${i + 1}`;
    const name = cleanRoadmapText(raw.name);
    if (!name) return { error: "invalid_roadmap", message: `第 ${i + 1} 个阶段的名称不能为空。` };
    if (name.length > ROADMAP_LIMITS.name) {
      return { error: "invalid_roadmap", message: `阶段名称请控制在 ${ROADMAP_LIMITS.name} 个字符以内。` };
    }
    const summary = cleanRoadmapText(raw.summary);
    if (summary.length > ROADMAP_LIMITS.summary) {
      return { error: "invalid_roadmap", message: `阶段简述请控制在 ${ROADMAP_LIMITS.summary} 个字符以内。` };
    }
    // 可选内容链接：留空表示不展示；仅允许站内路径或 https 完整地址
    const link = cleanRoadmapText(raw.link).slice(0, ROADMAP_LIMITS.link);
    if (link && !/^\/(?!\/)/.test(link) && !/^https:\/\/[^\s]+$/i.test(link)) {
      return {
        error: "invalid_roadmap",
        message: `阶段「${name}」的链接需以 / 开头（站内路径）或使用 https:// 完整地址。`,
      };
    }
    const linkLabel = cleanRoadmapText(raw.link_label).slice(0, ROADMAP_LIMITS.linkLabel);

    const rawTopics = raw.topics == null ? [] : raw.topics;
    if (!Array.isArray(rawTopics)) return { error: "invalid_roadmap", message: "成长路线数据格式不正确。" };
    if (rawTopics.length > ROADMAP_LIMITS.topics) {
      return { error: "invalid_roadmap", message: `每个阶段最多 ${ROADMAP_LIMITS.topics} 个要点。` };
    }

    const topics = [];
    for (const rawTopic of rawTopics) {
      if (!rawTopic || typeof rawTopic !== "object" || Array.isArray(rawTopic)) {
        return { error: "invalid_roadmap", message: "成长路线数据格式不正确。" };
      }
      const topicId =
        cleanRoadmapText(rawTopic.id).replace(/[^\w-]/g, "").slice(0, 40) || `${id}-t${topics.length + 1}`;
      const topicName = cleanRoadmapText(rawTopic.name);
      if (!topicName) {
        return { error: "invalid_roadmap", message: `阶段「${name}」中有要点名称为空。` };
      }
      if (topicName.length > ROADMAP_LIMITS.topicName) {
        return { error: "invalid_roadmap", message: `要点名称请控制在 ${ROADMAP_LIMITS.topicName} 个字符以内。` };
      }
      const description = cleanRoadmapText(rawTopic.description);
      if (description.length > ROADMAP_LIMITS.topicDescription) {
        return { error: "invalid_roadmap", message: `要点说明请控制在 ${ROADMAP_LIMITS.topicDescription} 个字符以内。` };
      }
      topics.push({ id: topicId, name: topicName, description });
    }
    output.push({ id, name, summary, link, link_label: linkLabel, topics });
  }
  return { stages: output };
}

/* ------------------------------------------------------------------ */
/* 页面文案与导航自定义配置（复用 settings 表，key 前缀 public./member./admin.） */
/* ------------------------------------------------------------------ */

const COPY_DEFAULT = {
  // 公开网站导航
  "public.nav.home": "首页",
  "public.nav.courses": "免费课程",
  "public.nav.roadmap": "成长路线",
  "public.nav.about": "关于春哥",
  "public.nav.coaching": "一对一带教",
  "public.nav.guide": "独立站入门",
  "public.nav.products": "选品知识库",
  "public.nav.build": "建站教程",
  "public.nav.marketing": "营销知识",
  "public.nav.cases": "学员案例",
  "public.nav.member": "会员中心",
  // 首页 · 首屏
  "public.home.hero.tagline": "独立站实战 · 免费课程 · 一对一带教",
  "public.home.hero.title": "从产品选择到订单转化，陪你跑通独立站全流程。",
  "public.home.hero.description":
    "春哥专注独立站（DTC 出海）实战，覆盖选品验证、独立站搭建、社媒内容获客、付费广告投放、SEO 与订单转化。免费课程帮你打好基础，一对一实战带教结合你自己的产品和项目推进落地。",
  "public.home.hero.cta.roadmap": "了解成长路线",
  "public.home.hero.cta.courses": "查看免费课程",
  "public.home.hero.cta.wechat": "微信咨询带教",
  "public.home.hero.cta.coaching": "了解一对一带教",
  // 服务对象定位（可选，留空不占位）
  "public.home.hero.audience": "",
  "public.home.hero.stat1.title": "选品→建站→获客→转化",
  "public.home.hero.stat1.description": "完整业务闭环",
  "public.home.hero.stat2.title": "免费实战课程",
  "public.home.hero.stat2.description": "访客可直接学习",
  "public.home.hero.stat3.title": "5 个实操工具",
  "public.home.hero.stat3.description": "定价 · 广告 · 利润等",
  "public.home.hero.stat4.title": "一对一实战带教",
  "public.home.hero.stat4.description": "结合你的项目推进",
  // 首页 · 关于春哥
  "public.home.about.title": "关于春哥",
  "public.home.about.description": "专注独立站出海实战，不讲概念，只做能落地的事。",
  "public.home.about.intro":
    "春哥专注独立站（DTC 出海）实战，教学覆盖选品验证、Shopify 建站、社媒内容获客、Meta 广告投放、SEO 与订单转化的完整业务链路。本站课程、工具与带教内容都围绕这条链路展开，强调照着做、做得完。",
  "public.home.about.coaching":
    "除免费课程外，春哥提供一对一实战带教，结合学员自己的产品、项目基础和实际进度进行指导。",
  // 关于春哥 · 三个独立内容区（文本留空，由后台按需填写；三区全空时回退上方两段介绍）
  "public.home.about.exp.title": "行业经历",
  "public.home.about.exp.text": "",
  "public.home.about.field.title": "专业领域",
  "public.home.about.field.text": "",
  "public.home.about.service.title": "目前服务",
  "public.home.about.service.text": "",
  // 原有正式补充说明（个人经历），始终独立渲染，不受三区新增内容影响
  "public.home.about.note":
    "曾任深圳知名女装品牌电商负责人、社交电商平台美咕网运营总监，拥有15年电商行业从业经验，其中5年专注独立站实战操盘。长期深耕电商运营、营销推广与业务增长，熟悉从产品运营到流量获取、转化优化的业务环节。目前专注于 DTC 独立站实战与一对一带教，结合实际项目经验，为学员提供针对性的运营指导与项目支持。",
  "public.home.about.button": "更多关于春哥",
  // 首页 · 成长路线（阶段内容来自 roadmap.json，不在此配置）
  "public.home.roadmap.title": "独立站 0-1 成长路线",
  "public.home.roadmap.description":
    "从产品选择、独立站搭建、流量获取到订单转化的完整业务过程。路线是学习与执行的参考框架，实际一对一带教会结合你的产品、项目基础和进度灵活调整。",
  "public.home.roadmap.footnote":
    "成长路线会随教学体系持续优化调整，学员在带教中会获得结合个人项目的执行方案。",
  // 路线顶部会员权益说明（独立配置，留空不展示；不再在每个阶段重复 VIP 徽标）
  "public.home.roadmap.member_note":
    "以下为独立站各阶段涉及的主要实操工作，会员中心提供配套内容和工具，一对一带教根据实际项目情况安排指导重点。",
  // 首页 · 春哥的产品研究笔记
  "public.home.product_research.title": "春哥的产品研究笔记",
  "public.home.product_research.description":
    "我持续研究自己感兴趣、曾经考虑经营的海外产品方向，从市场需求、竞品分析到产品筛选与商业可行性判断，把真正有价值的研究成果分享给会员。我负责研究和筛选，你负责选择和执行。",
  "public.home.product_research.cta": "了解产品研究笔记",
  // 公开介绍页 /product-research/ · 春哥的产品研究笔记
  "public.product_research.kicker": "PRODUCT RESEARCH · MEMBER ONLY",
  "public.product_research.title": "春哥的产品研究笔记",
  "public.product_research.subtitle": "发现值得关注的海外产品机会",
  "public.product_research.description":
    "我会持续关注不同国家和市场、不同产品品类，从中寻找有市场需求、具备差异化潜力的产品方向。\n结合产品特点、市场需求、竞品情况和经营空间，分享经过筛选和研究的产品方向，以及背后的选品思路和市场判断。",
  "public.product_research.hero_image": "",
  "public.product_research.hero.tag1": "跨市场",
  "public.product_research.hero.tag2": "跨品类",
  "public.product_research.hero.tag3": "产品机会研究",
  "public.product_research.hero.tag4": "会员专享",
  "public.product_research.research.section.title": "我会研究哪些内容？",
  "public.product_research.research.section.desc": "每一期围绕一个具体的产品方向展开，从市场、产品到经营可行性，进行多维度研究。",
  "public.product_research.research.card1.title": "产品方向与市场定位",
  "public.product_research.research.card1.desc": "研究具体产品的功能、特点、使用场景、目标市场和消费群体，明确产品面向谁、解决什么需求。",
  "public.product_research.research.card2.title": "市场需求与发展空间",
  "public.product_research.research.card2.desc": "分析目标市场的消费需求、市场表现、搜索趋势及相关行业信息，判断产品是否具备值得进一步关注的市场空间。",
  "public.product_research.research.card3.title": "竞品分析与竞争格局",
  "public.product_research.research.card3.desc": "研究市场上的主要竞争品牌和产品，了解竞品的价格、功能、设计、卖点、销售表现及用户反馈。",
  "public.product_research.research.card4.title": "产品差异化与组合策略",
  "public.product_research.research.card4.desc": "分析现有产品的优势与不足，从功能、设计、材质、使用场景和产品组合等方面，寻找可能的差异化切入点。",
  "public.product_research.research.card5.title": "售价、成本与经营模型",
  "public.product_research.research.card5.desc": "研究目标市场的产品售价、预估采购成本、物流及其他经营费用，结合毛利和营销成本，初步评估产品的经营空间。",
  "public.product_research.research.card6.title": "风险评估与综合判断",
  "public.product_research.research.card6.desc": "综合市场竞争、供应链、产品质量、物流、合规及运营难度等因素，分析潜在风险，并给出春哥自己的研究结论和是否值得进一步尝试的判断。",
  "public.product_research.value.section.title": "会员可以获得什么？",
  "public.product_research.value.card1.title": "直接获得已经完成的产品研究",
  "public.product_research.value.card1.desc": "不只是分享一个产品名称，而是提供围绕具体产品方向展开的市场分析、竞品情况、产品定位、售价空间和经营判断。",
  "public.product_research.value.card2.title": "获得经过前期筛选的产品方向",
  "public.product_research.value.card2.desc": "这些方向来自春哥自己感兴趣、愿意投入时间研究的产品。会员可以直接了解研究成果，不必每次都从零开始寻找和筛选产品。",
  "public.product_research.value.card3.title": "了解真实的市场与竞争情况",
  "public.product_research.value.card3.desc": "通过市场需求、目标消费者、竞品表现、产品特点及市场反馈等信息，了解一个产品方向目前面临的机会与竞争。",
  "public.product_research.value.card4.title": "发现产品差异化与切入机会",
  "public.product_research.value.card4.desc": "了解现有产品有哪些特点和不足，以及可以从功能、设计、材质、使用场景或产品组合等方面寻找哪些差异化空间。",
  "public.product_research.value.card5.title": "参考售价、成本与经营空间分析",
  "public.product_research.value.card5.desc": "了解目标市场的产品售价、预估成本、潜在费用和利润空间，提前认识可能影响经营结果的关键因素。",
  "public.product_research.value.card6.title": "获得春哥的研究结论与下一步建议",
  "public.product_research.value.card6.desc": "每期研究都会给出春哥自己的分析判断，包括为什么关注这个方向、值得进一步研究的地方、存在的风险，以及如果自己准备尝试，下一步应该重点确认什么。",
  "public.product_research.value.note": "这些研究成果是帮助你判断和选择产品方向的参考，不代表产品已经完成供应链验证或实际销售验证。",
  "public.product_research.notes.section.title": "最新产品研究",
  "public.product_research.notes.section.desc": "持续分享不同市场、不同品类的产品机会与研究判断。",
  "public.product_research.cta.login": "登录会员查看完整笔记",
  "public.product_research.cta.coaching": "了解一对一带教",
  "public.product_research.disclaimer":
    "本栏目不是产品调研教学栏目，不是每日爆品推荐，也不承诺出单或盈利。研究结论仅作为会员选择产品方向的参考，实际经营结果取决于你的供应链、成本、质量与执行验证。",
  "public.product_research.notes.card.locked_label": "会员专享全文",
  "public.product_research.notes.card.read_cta": "登录后阅读",
  // 首页 · 一对一带教
  "public.home.coaching.title": "一对一实战带教",
  "public.home.coaching.description":
    "课程和资料解决的是「知识学习」；一对一带教解决的是结合你自己的项目，如何执行、如何判断、如何调整、如何推进。",
  "public.home.coaching.compare.free.title": "免费课程与资料",
  "public.home.coaching.compare.free.description": "帮你建立系统认知：知道每一步该做什么、怎么做。",
  "public.home.coaching.compare.free.item1": "按成长路线组织的实战课程",
  "public.home.coaching.compare.free.item2": "清单、SOP 与实操工具",
  "public.home.coaching.compare.free.item3": "适合自学打基础",
  "public.home.coaching.compare.solo.title": "一对一实战带教",
  "public.home.coaching.compare.solo.description": "结合你的产品与项目，把每一步真正做出来。",
  "public.home.coaching.compare.solo.item1": "根据你的产品和项目制定执行方案",
  "public.home.coaching.compare.solo.item2": "指导完成独立站搭建和关键配置",
  "public.home.coaching.compare.solo.item3": "协助分析市场、产品和竞品",
  "public.home.coaching.compare.solo.item4": "指导社媒内容获客和付费广告执行",
  "public.home.coaching.compare.solo.item5": "审核关键环节并诊断实际问题",
  "public.home.coaching.compare.solo.item6": "帮你逐步推动首单和订单闭环",
  // 带教五步流程：属固定服务过程结构，默认值来自需求确认文案，可在后台改写
  "public.home.coaching.steps.title": "带教流程",
  "public.home.coaching.step1.title": "了解项目情况",
  "public.home.coaching.step1.description":
    "通过微信沟通，了解你的产品、目标市场、预算、项目基础和当前遇到的问题。",
  "public.home.coaching.step2.title": "明确当前重点",
  "public.home.coaching.step2.description":
    "根据项目实际情况，判断当前阶段应该优先解决什么问题，而不是机械地按照固定课程学习。",
  "public.home.coaching.step3.title": "通过会员中心开展实操",
  "public.home.coaching.step3.description":
    "根据当前任务，使用对应的图文内容、操作资料和工具辅助执行。",
  "public.home.coaching.step4.title": "微信沟通解决问题",
  "public.home.coaching.step4.description":
    "在实际操作过程中遇到问题，可以通过微信沟通，获得针对性的分析和指导。",
  "public.home.coaching.step5.title": "根据进展调整方向",
  "public.home.coaching.step5.description":
    "结合实际执行情况和项目反馈，确定下一步的工作重点。",
  // 服务边界说明（留空不展示；多行内容按行拆成条目）
  "public.home.coaching.boundary.title": "服务边界说明",
  "public.home.coaching.boundary.text":
    "春哥提供方向、方法、分析和针对性指导。\n学员根据自己的实际项目情况执行相关操作。\n会员中心提供辅助学习和实操资源。\n微信是主要沟通和带教渠道。\n不承诺固定时间内获得订单或盈利。\n不将服务包装成代运营或全程代替学员操作。",
  "public.home.coaching.detail.button": "了解带教方式",
  "public.home.coaching.wechat.button": "微信咨询",
  // 首页 · 学员案例（案例数据来自数据库，不在此配置）
  "public.home.cases.heading": "学员实战案例",
  "public.home.cases.description": "真实学员的独立站实战记录。",
  "public.home.cases.button": "查看全部案例",
  // 首页 · 免费知识库
  "public.home.knowledge.title": "免费知识库",
  "public.home.knowledge.description": "全部免费公开、无需登录，按主题持续更新。",
  "public.home.knowledge.guide.title": "独立站入门",
  "public.home.knowledge.guide.description": "从 0 认识独立站：模式、成本与起步顺序",
  "public.home.knowledge.products.title": "选品知识库",
  "public.home.knowledge.products.description": "需求验证、竞品分析与定价测算方法",
  "public.home.knowledge.build.title": "建站教程",
  "public.home.knowledge.build.description": "Shopify 搭建、页面结构与基础配置",
  "public.home.knowledge.marketing.title": "营销知识",
  "public.home.knowledge.marketing.description": "社媒内容、付费广告与 SEO 入门实操",
  "public.home.knowledge.courses.title": "最新免费课程",
  "public.home.knowledge.courses.button": "查看全部免费课程",
  // 精选文章：逗号分隔的文章 slug，留空时按四个栏目各取最新 2 篇兜底
  "public.home.knowledge.picks.title": "精选文章",
  // 由后台「首页免费课程」列表勾选维护（最多 8 篇，按序号排序），留空自动兜底
  "public.home.knowledge.picks": "",
  // 首页 · 实操工具（工具数据来自数据库，不在此配置）
  "public.home.tools.title": "实操工具与学习资源",
  "public.home.tools.description":
    "配合课程使用的在线工具。标注「VIP 会员」的工具需登录会员中心后使用，权限规则不变。",
  // 工具适用场景：按工具 slug 独立配置，留空则该行不展示
  "public.home.tools.scene.pricing": "",
  "public.home.tools.scene.profit": "",
  "public.home.tools.scene.ads": "",
  "public.home.tools.scene.calendar": "",
  "public.home.tools.scene.ai-sourcing": "",
  // 首页 · 常见问题（含链接或品牌元素的回答保留在模板中）
  "public.home.faq.title": "常见问题",
  "public.home.faq.description": "关于独立站、免费课程与一对一带教，你可能关心的问题。",
  "public.home.faq.q1": "什么是独立站？",
  "public.home.faq.a1":
    "独立站是属于你自己的电商网站：自己的域名、自己的页面、自己收款。和平台店铺相比，你掌握用户、数据和品牌资产，也需要自己解决流量与转化。独立站（DTC）适合希望长期经营自己品牌的卖家。",
  "public.home.faq.q2": "没有建站经验可以开始吗？",
  "public.home.faq.a2":
    "可以。免费课程和成长路线都是从零基础视角设计的，配合清单和工具按步骤执行即可。遇到具体问题可以微信咨询。",
  "public.home.faq.q3": "独立站从 0 到 1 主要有哪些步骤？",
  "public.home.faq.a3":
    "先确认市场与选品：判断需求、竞品和利润空间，再决定要不要做。\n然后搭建独立站：域名、主题、支付、物流与政策页一次配好。\n上线后开始获客：社媒内容、付费广告或自然搜索先跑通一条。\n最后做数据复盘：看转化率与获客成本，按结果调整下一步。\n会员中心提供配套课程、资料和工具，一对一带教会结合你的项目给出具体执行顺序。",
  "public.home.faq.q4": "免费课程包含哪些内容？",
  "public.home.faq.a4":
    "免费课程覆盖独立站入门、选品知识、建站教程与营销知识四条主线，都是可以直接照着做的图文教程。\n配合成长路线、清单和工具使用；需要针对自己项目做判断时，可以微信咨询一对一实战带教。",
  "public.home.faq.q5": "一对一实战带教和普通课程有什么区别？",
  "public.home.faq.a5":
    "课程解决「知识学习」问题：告诉你每一步怎么做。一对一带教解决「结合你的项目怎么做」的问题：根据你的产品、基础和进度制定执行方案，审核关键环节，诊断实际问题，陪你推进到出单。",
  "public.home.faq.q6": "可以根据我自己的产品和项目进行指导吗？",
  "public.home.faq.a6":
    "可以，这正是一对一实战带教的核心方式。带教不是按固定课程顺序上课，而是围绕你的实际项目推进。",
  "public.home.faq.q7": "如何联系春哥咨询？",
  "public.home.faq.a7":
    "加微信 ch022427，简单说明你的产品方向和当前进度。\n春哥会结合你的实际情况回复是否适合做独立站、适合从哪一步开始，以及一对一带教如何开展。\n带教名额与服务细节在微信沟通，公开页面不展示价格。",
  // 可选问答位：问题留空则该组不展示
  "public.home.faq.q8": "",
  "public.home.faq.a8": "",
  "public.home.faq.q9": "",
  "public.home.faq.a9": "",
  "public.home.faq.q10": "",
  "public.home.faq.a10": "",
  // 首页 · 微信咨询（微信号与品牌信息由 SITE_DEFAULT 机制管理）
  "public.home.wechat.title": "微信咨询一对一实战带教",
  "public.home.wechat.description":
    "想评估自己的产品适不适合做独立站，或了解一对一带教如何进行，加微信直接聊。添加时请简单说明你的产品方向和当前进度。",
  "public.home.wechat.copy.button": "复制微信号",
  "public.home.wechat.hint": "带教名额与服务细节请微信沟通，公开页面不展示带教价格。",
  // 二维码图片地址：留空不展示二维码区域，填入站内路径或 https 图片地址后展示
  "public.home.wechat.qr": "",
  // 免费课程页（专题名称默认取分类配置，可在后台覆盖）
  "public.courses.title": "免费课程",
  "public.courses.intro": "不用注册、不用登录，付费课程与工具另有会员入口。这里只列出已发布的免费公开课程。",
  "public.courses.topics.title": "专题学习路径",
  "public.courses.topics.description": "按专题顺序系统学习；每个专题内的文章仍可单独阅读。",
  "public.courses.list.title": "全部免费文章",
  "public.courses.count": "共 {count} 门免费课程 · 无需登录即可阅读",
  "public.courses.empty.title": "暂时还没有发布免费课程",
  "public.courses.empty.description":
    '免费课程正在整理中，可以先去<a href="/guide/">独立站入门</a>栏目看看。',
  ...Object.fromEntries(FREE_COURSE_TOPICS.map((t) => [`public.courses.topic.${t.slug}`, t.name])),
  // 公开内容栏目 · 独立站入门
  "public.guide.title": "独立站入门",
  "public.guide.description":
    "在动手之前，先把方向和成本想清楚。这里回答新手最常问的三个问题：独立站是什么、要花多少钱、第一步到底该做什么。",
  "public.guide.section.title": "全部文章",
  // 公开内容栏目 · 选品知识库
  "public.products.title": "选品知识库",
  "public.products.description":
    '选品不是选"看起来会爆"的产品，而是选你能打赢的战场。这里用需求、差异化、利润三条标准，把判断从感觉变成流程。',
  "public.products.section.title": "全部文章",
  // 公开内容栏目 · 建站教程（/build/ 与 /tutorials/ 共用）
  "public.tutorials.title": "建站教程",
  "public.tutorials.description":
    '建站的目标不是"好看"，而是让陌生人敢下单。从域名、收款到物流和信任页面，这份教程按真实上线顺序排列。',
  "public.tutorials.section.title": "全部文章",
  // 公开内容栏目 · 营销知识
  "public.marketing.title": "营销知识",
  "public.marketing.description":
    "独立站的流量只有三条路：付费广告、社媒内容、自然搜索。先把一条跑通，再考虑放大，不然预算只会变成学费。",
  "public.marketing.section.title": "全部文章",
  // 案例列表与详情
  "public.cases.title": "学员案例",
  "public.cases.description": "真实学员的独立站实战记录：从选品、建站到出单的全过程复盘。",
  "public.cases.list.title": "全部案例",
  "public.cases.empty.title": "案例正在整理中",
  "public.cases.empty.description": "学员案例正在整理中，可以先去免费课程看看。",
  "public.cases.detail.back": "返回学员案例",
  "public.cases.detail.wechat.title": "想结合自己的产品聊聊？",
  "public.cases.detail.wechat.description":
    "带上你的产品、当前进度和遇到的问题，通过微信说明情况，再一起判断下一步该做什么。",
  "public.cases.detail.wechat.button": "复制微信号",
  // 关于春哥页面
  "public.about.title": "关于春哥",
  "public.about.intro": "专注独立站（DTC 出海）实战，提供免费课程、实操工具与一对一实战带教。",
  "public.about.doing.title": "在做什么",
  "public.about.doing.p1":
    "春哥围绕独立站出海的完整业务链路开展教学与带教：选品验证、独立站搭建（Shopify）、社媒内容获客、付费广告投放、SEO 与订单转化。本站所有课程、工具与带教内容都围绕这条链路展开。",
  "public.about.doing.p2":
    "内容风格强调实战与落地：每个方法配套操作步骤、清单或工具，目标是让学员能照着做、做得完。",
  "public.about.exp.title": "个人经历",
  "public.about.exp.text": "待补充：个人经历与实战背景介绍正在整理中，确认后再补充到本页。",
  "public.about.philosophy.title": "带教理念",
  "public.about.philosophy.item1": "结合真实项目：带教围绕学员自己的产品与项目推进，不是按固定课件上课。",
  "public.about.philosophy.item2": "重视执行反馈：每个阶段都看实际数据和结果，根据反馈调整打法。",
  "public.about.philosophy.item3": "不夸大承诺：不保证销量、不承诺效果，把方法讲清楚、把执行做扎实。",
  "public.about.start.title": "从这里开始",
  "public.about.start.btn1": "先看免费课程",
  "public.about.start.btn2": "了解成长路线",
  "public.about.start.btn3": "了解一对一带教",
  "public.about.note": "添加时请说明产品方向与当前进度。",
  // 一对一带教页面
  "public.coaching.title": "一对一实战带教",
  "public.coaching.intro": "结合你自己的产品、项目基础和实际进度，把独立站从 0 到 1 真正做出来。",
  "public.coaching.compare.title": "带教和买课有什么不同",
  "public.coaching.compare.course.title": "课程与资料",
  "public.coaching.compare.course.desc": "解决「知识学习」问题。",
  "public.coaching.compare.course.li1": "告诉你每一步是什么、怎么做",
  "public.coaching.compare.course.li2": "按通用路径组织内容",
  "public.coaching.compare.course.li3": "遇到问题需要自己判断和调整",
  "public.coaching.compare.coach.title": "一对一实战带教",
  "public.coaching.compare.coach.desc": "解决「结合你的项目怎么做」的问题。",
  "public.coaching.compare.coach.item1": "项目规划与执行方案",
  "public.coaching.compare.coach.item2": "独立站搭建指导",
  "public.coaching.compare.coach.item3": "产品与市场分析",
  "public.coaching.compare.coach.item4": "营销推广指导",
  "public.coaching.compare.coach.item5": "运营诊断与优化",
  "public.coaching.compare.coach.item6": "项目推进与订单转化",
  "public.coaching.steps.title": "带教包含哪些环节",
  "public.coaching.service.1.title": "执行方案",
  "public.coaching.service.1.description": "根据你的产品和项目制定执行方案",
  "public.coaching.service.2.title": "建站指导",
  "public.coaching.service.2.description": "指导完成独立站搭建和关键配置",
  "public.coaching.service.3.title": "市场分析",
  "public.coaching.service.3.description": "协助分析市场、产品和竞品",
  "public.coaching.service.4.title": "获客执行",
  "public.coaching.service.4.description": "指导社媒内容获客和付费广告执行",
  "public.coaching.service.5.title": "环节审核",
  "public.coaching.service.5.description": "审核关键环节并诊断实际问题",
  "public.coaching.service.6.title": "推进闭环",
  "public.coaching.service.6.description": "帮你逐步推动首单和订单闭环",
  "public.coaching.how.title": "带教如何进行",
  "public.coaching.how.text":
    "首页的独立站成长路线是学习与执行的参考框架。实际带教不是按固定课程顺序上课，而是结合你的产品、项目基础和当前进度，从路线中选取对你最有价值的环节优先推进。",
  "public.coaching.notes.title": "需要先了解的几点",
  "public.coaching.notes.item1": "带教价格与服务细节不在公开页面展示，请微信沟通。",
  "public.coaching.notes.item2": "不承诺销量或效果保证，带教解决的是方法、执行与判断问题。",
  "public.coaching.notes.item3": "本站不售卖录播课程套餐，免费课程长期开放。",
  "public.coaching.contact.title": "微信咨询",
  "public.coaching.contact.text1": "添加微信",
  "public.coaching.contact.text2": "，说明你的产品方向和当前进度，春哥会回复是否适合带教以及如何开始。",
  "public.coaching.contact.copy": "复制微信号",
  "public.coaching.contact.courses": "先看免费课程",
  // 会员中心导航
  "member.nav.home": "会员首页",
  "member.nav.social": "社媒工作台",
  "member.nav.courses": "图文实战课程",
  "member.nav.product-research": "产品研究笔记",
  "member.nav.tools": "网页工具库",
  "member.nav.resources": "运营资料库",
  "member.nav.updates": "更新内容",
  "member.nav.back": "返回公开站",
  // 会员首页
  "member.home.welcome.title": "欢迎回来",
  "member.home.welcome.description":
    "这里整理了从产品市场验证、独立站搭建，到内容获客、广告投放和持续优化的学习内容。你可以按照五阶段路线系统学习，也可以根据自己当前项目的问题，直接找到对应内容。",
  "member.home.tools.title": "常用工具入口",
  "member.home.tools.description": "定价、广告、利润计算器与节日日历，边算边做决策。",
  "member.home.resources.title": "课程配套资料",
  "member.home.resources.description": "SOP、模板、参考资料与课程配套文件统一入口。",
  // 会员课程页面
  "member.courses.title": "图文实战课程",
  "member.courses.description":
    "按照独立站从 0 到 1 的成长路径，分阶段学习实操内容。免费课程请前往公开网站免费课程页查看。",
  "member.courses.list.title": "全部课程",
  "member.courses.empty.title": "暂无课程",
  "member.courses.empty.description": "课程正在整理中，稍后再来看看。",
  "member.courses.detail.back": "返回课程列表",
  "member.courses.detail.cta.title": "需要帮助",
  "member.courses.detail.cta.description": "实操卡住了，直接微信联系带教，说明你卡在哪一步。",
  "member.courses.detail.cta.button": "复制微信号",
  // 会员工具库
  "member.tools.title": "网页工具库",
  "member.tools.description": "把定价、广告、利润这些重复计算做成网页工具，填几个数字就能得到结论。",
  "member.tools.section.title": "全部工具",
  "member.tools.empty.title": "暂无工具",
  "member.tools.empty.description": "工具正在上线中，稍后再来看看。",
  // 运营资料库
  "member.resources.title": "运营资料库",
  "member.resources.description": "SOP、清单、表格与提示词模板，下载后改成自己的版本直接使用。",
  "member.resources.download.button": "阅读并下载",
  "member.resources.nav.all": "全部资料",
  "member.resources.search.button": "搜索",
  "member.resources.list.title": "资料列表",
  "member.resources.detail.more.title": "同分类其他资料",
  "member.resources.detail.more.all": "查看该分类全部资料",
  "member.resources.detail.back": "返回本分类资料列表",
  // 更新内容
  "member.updates.title": "更新内容",
  "member.updates.description": "课程与资料的最近更新，按更新时间倒序排列。",
  "member.updates.section.title": "最近更新",
  "member.updates.empty.title": "暂无更新",
  "member.updates.empty.description": "课程或资料更新后会出现在这里。",
  // 会员登录页
  "member.login.title": "欢迎进入春哥独立站会员中心",
  "member.login.description": "请输入购买会员后获得的专属访问码，即可进入会员专属学习空间。",
  "member.login.input.placeholder": "例如 VG8K-29PX-QM7D",
  "member.login.submit.button": "进入会员中心",
  "member.login.help.text":
    "会员由管理员一对一开通，不需要注册账号、不绑定邮箱。添加微信说明「会员」，开通后会获得一组独立访问码。",
  // 会员登录页 · 左侧区域
  "member.aside.badge": "Member Only",
  "member.aside.title": "会员不是买课，是买一套能照着做的系统。",
  "member.aside.feature.1": "10 大模块图文实战课程，按顺序学",
  "member.aside.feature.2": "定价、广告、利润计算器等会员工具",
  "member.aside.feature.3": "SOP、清单、表格与提示词，直接下载",
  "member.aside.foot.left": "付费会员专享",
  "member.aside.foot.right": "带教咨询微信 ch022427",
  // 会员中心侧栏
  "member.side.badge": "Member Only",
  "member.side.owner": "付费会员专享<br>带教咨询微信 ch022427",
  "member.side.status.vip": "VIP会员",
  "member.side.logout": "退出登录",
  "member.side.contact": "带教咨询微信 ch022427",
  // 会员中心顶栏
  "member.topbar.title": "会员中心",
  // 会员中心 · 产品研究笔记页
  "member.product_research.eyebrow": "Member Only / 产品研究笔记",
  "member.product_research.title": "春哥的产品研究笔记",
  "member.product_research.description":
    "我持续研究自己感兴趣、曾经考虑经营的海外产品方向，从市场需求、竞品分析到产品筛选与商业可行性判断，把真正有价值的研究成果分享给会员。我负责研究和筛选，你负责选择和执行。",
  // 会员首页 新增板块与按钮
  "member.home.hero.eyebrow": "Member Center / 会员学习中心",
  "member.home.meta.normal": "正常 · VIP会员",
  "member.home.cta.stage1": "从阶段 01 开始",
  "member.home.cta.courses": "进入课程中心",
  "member.home.start.title": "从这里开始",
  "member.home.start.description": "先判断自己卡在哪一步，再进入对应阶段，不必从头按顺序学。",
  "member.home.roadmap.title": "独立站 0-1 成长路线",
  "member.home.roadmap.description": "从产品验证到订单转化，按照实际项目情况选择当前需要的学习内容。",
  "member.home.roadmap.all": "全部课程",
  "member.home.tools.all": "进入工具库",
  "member.home.resources.all": "进入学习资料库",
  "member.home.resources.intro": "查看 SOP、模板和课程配套资料",
  "member.home.updates.title": "最近更新",
  "member.home.updates.description": "最近更新的课程与资料，按更新时间倒序。",
  "member.home.updates.all": "全部更新",
  "member.home.coach.title": "学习路线是通用框架，不是所有学员都必须按照固定顺序完成的任务。",
  "member.home.coach.description": "一对一带教会结合你的产品、网站、流量和订单情况，判断当前最需要解决的问题，再安排对应的学习内容和实操任务。",
  "member.home.coach.button": "了解实战带教",
  // 会员课程列表 新增
  "member.courses.note.title": "学习建议：",
  "member.courses.note.description": "五个阶段是学习框架，不要求严格按顺序。找到当前最卡的那一步，先把该阶段的课程做完再往后走。",
  "member.courses.other.title": "其他课程",
  "member.courses.other.description": "暂未归入五个阶段的会员课程，同样可以进入学习。",
  "member.courses.all.title": "全部课程",
  "member.courses.all.description": "学习路线配置暂不可用，先按课程列表查看。",
  "member.courses.stage.empty": "课程内容持续完善中",
  // 阶段课程列表：搜索、分页、返回入口
  "member.courses.search.placeholder": "搜索课程标题",
  "member.courses.search.button": "搜索",
  "member.courses.nav.all": "全部课程",
  "member.courses.pager.prev": "上一页",
  "member.courses.pager.next": "下一页",
  "member.courses.stage.count": "门课程",
  "member.courses.stage.none": "暂无课程",
  // 课程详情页 新增
  "member.courses.detail.404.title": "内容不存在或尚未发布",
  "member.courses.detail.404.description": "这篇内容可能已下架，或链接不正确。",
  "member.courses.detail.unavailable.title": "内容尚未开放",
  "member.courses.detail.unavailable.description": "这篇内容尚未发布或已下架，请从课程列表进入已开放的内容。",
  "member.courses.detail.stage.link": "返回本阶段课程列表",
  "member.courses.detail.body.empty": "内容整理中",
  "member.courses.detail.prev": "上一篇",
  "member.courses.detail.next": "下一篇",
  "member.courses.detail.more.title": "同阶段其他课程",
  "member.courses.detail.more.all": "查看该阶段全部课程",
  "member.courses.detail.meta.type": "会员课程 · 图文",
  "member.courses.detail.attachment.title": "课程附件",
  "member.courses.detail.attachment.button": "下载附件",
  "member.courses.detail.attachment.unavailable": "附件暂不可用",
  "member.courses.detail.toc.title": "本篇目录",
  "member.courses.detail.chapter.title": "章节目录",
  "member.courses.detail.chapter.prev": "← 上一章",
  "member.courses.detail.chapter.next": "下一章 →",
  "member.courses.detail.stage.back": "回到五阶段路线",
  "member.courses.detail.goals.title": "学习目标",
  "member.courses.detail.goals.note": "读完这门课，你应该能：",
  "member.courses.detail.tasks.title": "课程实操任务",
  "member.courses.detail.tasks.note": "任务不需要在线提交，按正文里的判断标准自己核对即可。",
  "member.courses.detail.tools.title": "配套工具",
  "member.courses.detail.tools.open": "打开工具 →",
  "member.courses.detail.resources.title": "配套学习资料",
  "member.courses.detail.resources.unavailable": "资料整理中",
  "member.courses.detail.next.title": "下一步学习建议",
  "member.courses.detail.next.hint": "按五阶段顺序，建议接着读：",
  "member.courses.detail.next.continue": "继续学习 →",
  "member.courses.detail.next.note": "路线只是建议，也可以回到课程中心按当前问题选择。",
  "member.courses.detail.next.none": "这门课暂时没有明确的下一个节点，建议回到课程中心，按当前项目阶段选择。",
  // 会员中心通用 404
  "member.app.404.title": "页面不存在",
  "member.app.404.description": "请从左侧导航重新进入会员中心。",
  "member.app.404.button": "返回会员首页",
  // 管理员后台导航
  "admin.nav.overview": "概览",
  "admin.nav.members": "会员管理",
  "admin.nav.content": "图文实战课程",
  "admin.nav.categories": "分类管理",
  "admin.nav.tools": "工具管理",
  "admin.nav.cases": "案例管理",
  "admin.nav.settings": "网站设置",
  "admin.nav.audit": "操作日志",
  // 管理员后台页面标题与描述
  "admin.pages.members.title": "会员管理",
  "admin.pages.members.description": "添加会员后系统会生成唯一编号与访问码。明文访问码只在生成时显示一次。",
  "admin.pages.content.title": "图文实战课程",
  "admin.pages.content.description": "只管理会员专属图文实战课程。阶段固定五选一，权限固定 VIP会员，草稿与下架课程不对会员展示。",
  "admin.pages.resources.title": "资料管理",
  "admin.pages.resources.description": "登记资料元数据与 R2 文件路径。付费文件必须放在私有存储，由服务端校验会员后下载。",
  "admin.pages.tools.title": "工具管理",
  "admin.pages.tools.description":
    "维护会员工具库的入口、说明与上下架状态。工具核心计算逻辑在服务端，页面入口必须使用站内受保护路径。",
  "admin.pages.cases.title": "案例管理",
  "admin.pages.cases.description": "学员案例与首页、/cases/ 栏目共用同一套数据。草稿与下架案例普通访客不可见。",
  "admin.pages.settings.title": "网站设置",
  "admin.pages.settings.description":
    "这里修改的是全站文案（品牌名、定位、简介、微信与页脚），保存后约 1 分钟内对所有页面生效。页面结构与权限不受影响。",
  "admin.pages.audit.title": "操作日志",
  "admin.pages.audit.description": "会员登录、管理员操作与资料下载都会记录。IP 只保存哈希，用于异常排查。",
};

const COPY_KEYS = Object.keys(COPY_DEFAULT);
const COPY_KEY_SET = new Set(COPY_KEYS);
// 由专门的后台界面维护、不在「页面文案」表单中展示的配置项
const COPY_MANAGED_KEYS = new Set(["public.home.knowledge.picks"]);
// 首页精选文章最多展示篇数（后台勾选同样受此限制）
const HOME_PICKS_LIMIT = 8;
const COPY_MAX_LEN = 200;
const COPY_MAX_LEN_LONG = 1200;

// 短文本 key：标题、导航、按钮、徽章等仍为 200 字；其余正文/内容类文案统一放宽到 1200
const COPY_SHORT_KEY_RE =
  /\.(?:title|subtitle|tagline|kicker|eyebrow|label|name|badge|button|tag)$|\.cta(?:\.|$)|^(?:public|member|admin)\.nav\.|^member\.(?:side|topbar)\./;

/** 按 key 返回最大长度：标题等短文本 200，正文内容 1200 */
function copyMaxLen(key) {
  return COPY_SHORT_KEY_RE.test(key) ? COPY_MAX_LEN : COPY_MAX_LEN_LONG;
}

let copyCache = { at: 0, value: null };

async function loadCopy(env) {
  const now = Date.now();
  if (copyCache.value && now - copyCache.at < 60000) return copyCache.value;
  const copy = { ...COPY_DEFAULT };
  try {
    const rows = (await env.DB.prepare("SELECT key, value FROM settings").all()).results || [];
    for (const row of rows) {
      if (row.key in COPY_DEFAULT) {
        const v = typeof row.value === "string" ? row.value.trim() : "";
        if (v) copy[row.key] = v;
      }
    }
  } catch {
    // settings 表不存在时使用默认值
  }
  copyCache = { at: now, value: copy };
  return copy;
}

function resetCopyCache() {
  copyCache = { at: 0, value: null };
}

/** 公网可暴露的配置（仅 public.*，绝不返回会员/后台专属文案） */
function publicCopy(copy) {
  const out = {};
  for (const k of COPY_KEYS) {
    if (k.startsWith("public.")) out[k] = copy[k];
  }
  return out;
}

/**
 * 服务端替换带 data-copy="key" 的元素文本。
 * 仅当配置值非空且与默认值不同时，用转义后的纯文本替换元素内容；
 * 未自定义时保留原始 HTML（含 <em>、<br> 等富文本结构）。
 * 多行文本（\n）在转义后转为 <br>，保证前台换行显示。
 */
function applyCopy(html, copy) {
  if (!html || typeof html !== "string") return html;
  const toHtmlText = (v) => escapeHtml(v).replace(/\r\n|\r|\n/g, "<br>");
  const out = html.replace(
    /<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)\sdata-copy="([^"]+)"([^>]*)>([\s\S]*?)<\/\1>/g,
    (match, tag, pre, key, post) => {
      const val = copy[key];
      if (!val || val === COPY_DEFAULT[key]) return match;
      return `<${tag}${pre} data-copy="${key}"${post}>${toHtmlText(val)}</${tag}>`;
    }
  );
  // 输入框 placeholder 属于属性文案，单独处理（仅在同一标签内替换 placeholder 值）
  return out.replace(
    /<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)\sdata-copy-placeholder="([^"]+)"([^>]*)>/g,
    (match, tag, pre, key, post) => {
      const val = copy[key];
      if (!val || val === COPY_DEFAULT[key]) return match;
      const attrs = `${pre} data-copy-placeholder="${key}"${post}`;
      const replaced = attrs.replace(/\splaceholder="[^"]*"/, ` placeholder="${escapeHtml(val)}"`);
      if (replaced === attrs) return match; // 没有 placeholder 属性则不插入
      return `<${tag}${replaced}>`;
    }
  );
}

function copyChanged(copy) {
  return COPY_KEYS.some((k) => copy[k] !== COPY_DEFAULT[k]);
}

/** 校验并清洗管理员提交的文案：只允许已知 key，去掉 HTML，空值恢复默认（删除自定义记录） */
function normalizeCopyInput(body) {
  const values = {};
  const remove = [];
  for (const key of Object.keys(body)) {
    if (!COPY_KEY_SET.has(key)) {
      return { error: "unknown_copy_key", message: `未知的配置项：${key}` };
    }
    const raw = body[key];
    if (typeof raw !== "string") {
      return { error: "invalid_copy", message: `「${key}」的内容格式不正确。` };
    }
    const value = raw.replace(/[<>]/g, "").trim();
    if (!value) {
      remove.push(key); // 空值：删除自定义记录，回退默认
      continue;
    }
    if (value.length > copyMaxLen(key)) {
      return { error: "invalid_copy", message: `「${key}」内容过长，请控制在 ${copyMaxLen(key)} 个字符以内。` };
    }
    values[key] = value;
  }
  return { values, remove };
}

/** 文案配置写入：优先使用 D1 batch 原子提交，避免部分写入或部分删除 */
async function applyCopyWrites(db, statements) {
  if (!statements.length) return;
  if (typeof db.batch === "function") {
    await db.batch(statements);
    return;
  }
  for (const stmt of statements) await stmt.run();
}

function accessTag(level) {
  return level === "free"
    ? '<span class="m-tag free">免费</span>'
    : '<span class="m-tag member">会员</span>';
}

function memberInitial(name) {
  const s = String(name || "").trim();
  return s ? s.slice(0, 1) : "春";
}

/* --------------------------- 会员学习路线：服务端专属映射 ---------------------------
 * 说明：阶段目标/简介/成果来自 public/data/roadmap.json（公开安全内容）；
 * 会员专属的课程 slug、工具 slug 与阶段 03 实操方法只放在 Worker 服务端，
 * 避免被 /data/roadmap.json 公开 URL 直接读取。
 */
const MEMBER_STAGE_MAP = {
  s1: {
    courses: [],
    courseNotes: {},
    tools: ["pricing", "profit", "ai-sourcing"],
  },
  s2: {
    courses: [],
    courseNotes: {},
    tools: [],
  },
  s3: {
    courses: [],
    courseNotes: {},
    tools: ["calendar"],
    sopBlocks: [
      {
        title: "爆款内容收集与分享",
        points: [
          "日常寻找与目标市场、产品及用户群体相关的爆款视频或图文。",
          "分析内容选题、开头、表达方式和互动情况。",
          "将值得参考的内容分享给学员。",
          "指导学员结合自己的产品重新制作，而不是简单搬运。",
        ],
      },
      {
        title: "评论互动与用户引导",
        points: [
          "关注相关账号和内容下的评论区。",
          "研究用户提出的问题、需求及购买顾虑。",
          "指导学员撰写自然、有效的评论回复。",
          "在合适的情况下引导用户访问网站或了解产品。",
        ],
      },
      {
        title: "Bio 及主页转化优化",
        points: [
          "根据当前促销活动更新 Bio。",
          "有活动时展示折扣信息和折扣码。",
          "检查主页链接是否正确。",
          "让用户能够清楚找到独立站入口。",
        ],
      },
      {
        title: "日常运营复盘",
        points: [
          "记录内容发布情况。",
          "观察粉丝增长和互动情况。",
          "观察网站访问及引流情况。",
          "根据表现调整下一阶段的内容方向。",
        ],
      },
    ],
  },
  s4: {
    courses: [],
    courseNotes: {},
    tools: ["ads", "profit", "calendar"],
  },
  s5: {
    courses: [],
    courseNotes: {},
    tools: ["profit"],
  },
};

// 生产库中的测试/验收费课程：仅从会员中心展示中排除，不改动任何数据
const MEMBER_EXCLUDED_COURSE_SLUGS = ["acceptance-free-test", "acceptance-member-test", "accept-pdf-free"];

// 工具库中的 AI 工具指南：内容与权限保持不变，仅不作为课程卡片与课程数量统计
const MEMBER_TOOL_GUIDE_SLUGS = ["ai-sourcing-sop"];

// 会员中心只展示会员专属课程：免费课程与测试课程一律从展示中排除（不改动数据与权限）
function isMemberCourse(item) {
  return item.access_level === "member" && !MEMBER_EXCLUDED_COURSE_SLUGS.includes(item.slug);
}

// 会员中心只展示会员专属课程：免费课程与测试课程一律从展示中排除（不改动数据与权限）
function memberCourseItems(items) {
  return items.filter(
    (item) =>
      item.content_scope === MEMBER_COURSE_SCOPE &&
      isMemberCourse(item) &&
      !MEMBER_TOOL_GUIDE_SLUGS.includes(item.slug)
  );
}

// 首页新增引导卡（跳转会员首页内的阶段锚点）
const MEMBER_GUIDE_CARDS = [
  { anchor: "stage-01", kicker: "A", title: "我还没有确定卖什么产品", desc: "从市场需求、竞品和利润空间开始，先用 3 天验证再决定要不要做。" },
  { anchor: "stage-02", kicker: "B", title: "我已经有产品，准备搭建独立站", desc: "把产品落到能接单的网站，并完成支付、物流与数据追踪。" },
  { anchor: "stage-03", kicker: "C", title: "我的网站已经上线，想获取流量", desc: "先做社媒内容拿到自然流量，再按需开启付费广告测试。", extraAnchor: "stage-04" },
  { anchor: "stage-05", kicker: "D", title: "我已经有流量或订单，想进一步优化", desc: "用 SEO 与周复盘定位瓶颈，每次只改一件最影响订单的事。" },
];

// 课程学习看板：学习目标与实操任务为展示层静态配置，内容依据现有课程正文归纳，不写入数据库
// 注：9 门早期临时课程已清理，仅保留 AI 选品 SOP
const MEMBER_COURSE_GUIDES = {
  "ai-sourcing-sop": {
    objectives: [
      "用固定流程让 AI 扩词，2 小时内产出 20 个候选方向。",
      "按需求强度、竞争程度、物流友好度、合规风险四维归类。",
      "人工复核 AI 结论，输出可直接测试的候选清单。",
    ],
    tasks: [
      { title: "跑一轮扩词", desc: "按品类 + 人群、品类 + 问题、品类 + 场景三组组合，生成搜索词清单。" },
      { title: "复核 3 条需求证据", desc: "对候选逐条核实：平台上是否有人卖、近 30 天有无自然内容、供应商能否稳定供货。" },
      { title: "输出候选清单", desc: "每个候选只保留产品、需求证据、竞争情况、风险、下一步 5 个字段。" },
    ],
  },
};

// 课程配套资料：9 门早期临时课程已清理，暂无课程专属资料关联
const MEMBER_COURSE_RESOURCES = {};

// 课程配套工具：仅 AI 选品 SOP 保留专属工具关联
const MEMBER_COURSE_TOOLS = {
  "ai-sourcing-sop": ["ai-sourcing"],
};

// 运营资料库前台分组：统一使用 _config/resource-library.mjs 的六个固定分类（见 renderResourceCenter）

function memberNav(active) {
  const items = [
    ["home", "/member/app/", "会员首页"],
    ["social", "/member/app/social/", "社媒工作台"],
    ["courses", "/member/app/courses/", "图文实战课程"],
    ["product-research", "/member/app/product-research/", "产品研究笔记"],
    ["tools", "/member/app/tools/", "网页工具库"],
    ["resources", "/member/app/resources/", "运营资料库"],
    ["updates", "/member/app/updates/", "更新内容"],
  ];
  return items
    .map(
      ([key, href, label]) =>
        `<a class="${active === key ? "is-active" : ""}" href="${href}"${
          active === key ? ' aria-current="page"' : ""
        }><span data-copy="member.nav.${key}">${label}</span></a>`
    )
    .join("");
}


function memberShell({ title, active, member, body, styles = [], scripts = [] }) {
  const statusText = MEMBER_STATUS_TEXT[member.status] || "正常";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}｜会员中心｜独立站春哥</title>
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0e1318">
<link rel="icon" href="/favicon.svg?v=20261201" type="image/svg+xml">
<link rel="stylesheet" href="/assets/css/style.css?v=${ASSET_V}">
<link rel="stylesheet" href="/assets/css/member.css?v=${ASSET_V}">
${(styles || []).map((href) => `<link rel="stylesheet" href="${href}?v=${ASSET_V}">`).join("\n")}
</head>
<body class="member-page">
<div class="m-overlay" id="m-overlay"></div>
<div class="m-shell">
  <aside class="m-side">
    <a class="brand" href="/member/app/" aria-label="会员中心首页">
      <span class="brand-mark">春</span>
      <span class="brand-text">
        <span class="brand-name">独立站春哥</span>
        <span class="brand-sub">MEMBER CENTER</span>
      </span>
    </a>
    <p class="m-side-badge" data-copy="member.side.badge">Member Only</p>
    <p class="m-side-owner" data-copy="member.side.owner">付费会员专享<br>带教咨询微信 ch022427</p>
    <nav class="m-nav" aria-label="会员中心导航">${memberNav(active)}</nav>
    <div class="m-side-foot">
      <div class="m-identity">
        <div class="m-identity-top">
          <span class="m-avatar" aria-hidden="true">${escapeHtml(memberInitial(member.name))}</span>
          <div>
            <div class="m-identity-name">${escapeHtml(member.name)}</div>
            <div class="m-identity-code">${escapeHtml(member.member_code)}</div>
          </div>
        </div>
        <span class="m-status"><i aria-hidden="true"></i>${statusText} · <span class="m-vip-badge" data-copy="member.side.status.vip">VIP会员</span></span>
        <div class="m-side-actions">
          <button class="m-linkbtn" type="button" data-logout data-copy="member.side.logout">退出登录</button>
          <a class="m-linkbtn" href="/" data-copy="member.nav.back">返回公开站</a>
        </div>
        <p class="m-side-contact" data-copy="member.side.contact">带教咨询微信 ch022427</p>
      </div>
    </div>
  </aside>

  <main class="m-main">
    <div class="m-topbar">
      <button class="m-burger" id="m-burger" type="button" aria-label="打开会员导航" aria-expanded="false">
        <span></span><span></span><span></span>
      </button>
      <span class="m-topbar-title" data-copy="member.topbar.title">会员中心</span>
      <span class="m-topbar-code">${escapeHtml(member.member_code)}</span>
    </div>
    <div class="m-page">
      <div class="m-container">
${body}
      </div>
    </div>
  </main>
</div>
<script src="/assets/js/member.js?v=${ASSET_V}" defer></script>
<script src="/assets/js/lightbox.js?v=${ASSET_V}" defer></script>
${(scripts || []).map((src) => `<script src="${src}?v=${ASSET_V}" defer></script>`).join("\n")}
</body>
</html>`;
}

function requestPath(request) {
  return new URL(request.url).pathname;
}

/**
 * 判断某个导航链接是否对应当前路径，用于统一渲染 aria-current。
 * 详情页（/library/、/cases/）归入其所属列表栏目。
 */
function navCurrentAttr(href, path) {
  if (!path) return "";
  const p = path.split("?")[0].split("#")[0];
  let hit = false;
  if (href === "/") hit = p === "/" || p === "/index.html";
  else if (href === "/courses/") hit = p === "/courses/" || p === "/library/" || p.startsWith("/library/");
  else if (href === "/cases/") hit = p === "/cases/" || p.startsWith("/cases/");
  else if (href === "/about/") hit = p === "/about/" || p === "/about";
  else if (href === "/coaching/") hit = p === "/coaching/" || p === "/coaching";
  else hit = p === href || p === href.replace(/\/$/, "");
  return hit ? ' aria-current="page"' : "";
}

function publicShell({ title, description, body, bare = false, path = "", wide = false, ogImage = "", ogType = "website" }) {
  const pagePath = path && path.startsWith("/") ? path : `/${String(path || "").replace(/^\//, "")}`;
  const pageUrl = `${SITE_ORIGIN}${pagePath}`;
  const shareTitle = `${title}｜独立站春哥`;
  const shareDesc = String(description || title || "").slice(0, 200);
  const shareImage = ogImage || SHARE_IMAGE_URL;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}｜独立站春哥</title>
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:type" content="${escapeHtml(ogType)}">
<meta property="og:site_name" content="独立站春哥">
<meta property="og:title" content="${escapeHtml(shareTitle)}">
<meta property="og:description" content="${escapeHtml(shareDesc)}">
<meta property="og:image" content="${escapeHtml(shareImage)}">
<meta property="og:url" content="${escapeHtml(pageUrl)}">
<link rel="canonical" href="${escapeHtml(pageUrl)}">
<meta name="impact-site-verification" value="c1ca5be5-1a0b-44a5-a565-0dc48d142fde">
<meta name="theme-color" content="#0e1318">
<link rel="icon" href="/favicon.svg?v=20261201" type="image/svg+xml">
<link rel="stylesheet" href="/assets/css/style.css?v=${ASSET_V}">
<link rel="stylesheet" href="/assets/css/member.css?v=${ASSET_V}">
<script>document.documentElement.classList.add("js");</script>
</head>
<body>
<header class="site-header">
  <div class="container header-inner">
    <a class="brand" href="/" aria-label="独立站春哥 首页">
      <span class="brand-mark">春</span>
      <span class="brand-text">
        <span class="brand-name">独立站春哥</span>
        <span class="brand-sub">CHUNGE · DTC</span>
      </span>
    </a>
    <nav class="nav" aria-label="主导航">
      <a href="/"${navCurrentAttr("/", path)}><span data-copy="public.nav.home">首页</span></a>
      <a href="/courses/"${navCurrentAttr("/courses/", path)}><span data-copy="public.nav.courses">免费课程</span></a>
      <a href="/roadmap/"${navCurrentAttr("/roadmap/", path)}><span data-copy="public.nav.roadmap">独立站 0-1 实战规划</span></a>
      <a href="/about/"${navCurrentAttr("/about/", path)}><span data-copy="public.nav.about">关于春哥</span></a>
      <a href="/coaching/"${navCurrentAttr("/coaching/", path)}><span data-copy="public.nav.coaching">一对一带教</span></a>
      <a href="/cases/"${navCurrentAttr("/cases/", path)}><span data-copy="public.nav.cases">学员案例</span></a>
    </nav>
    <a class="btn btn-dark btn-sm header-cta" href="/member/"><span data-copy="public.nav.member">会员中心</span></a>
    <button class="nav-toggle" type="button" aria-label="打开菜单" aria-expanded="false" aria-controls="mobile-nav">
      <span></span><span></span><span></span>
    </button>
  </div>
</header>
<div class="mobile-nav" id="mobile-nav">
  <a href="/"><span data-copy="public.nav.home">首页</span> <small>01</small></a>
  <a href="/courses/"><span data-copy="public.nav.courses">免费课程</span> <small>02</small></a>
  <a href="/roadmap/"><span data-copy="public.nav.roadmap">独立站 0-1 实战规划</span> <small>03</small></a>
  <a href="/about/"><span data-copy="public.nav.about">关于春哥</span> <small>04</small></a>
  <a href="/coaching/"><span data-copy="public.nav.coaching">一对一带教</span> <small>05</small></a>
  <a href="/cases/"><span data-copy="public.nav.cases">学员案例</span> <small>06</small></a>
  <div class="mobile-nav-divider">免费知识库</div>
  <a href="/guide/"><span data-copy="public.nav.guide">独立站入门</span> <small>07</small></a>
  <a href="/products/"><span data-copy="public.nav.products">选品知识库</span> <small>08</small></a>
  <a href="/build/"><span data-copy="public.nav.build">建站教程</span> <small>09</small></a>
  <a href="/marketing/"><span data-copy="public.nav.marketing">营销知识</span> <small>10</small></a>
  <a class="btn btn-primary btn-block" href="/member/">进入会员中心</a>
  <p class="mobile-nav-foot">付费会员专享｜带教咨询微信 ch022427</p>
</div>
<main>${bare ? body : `
  <div class="m-page">
    <div class="m-container${wide ? " m-container-wide" : ""}">
${body}
    </div>
  </div>`}
</main>
<footer class="site-footer">
  <div class="container">
    <div class="footer-grid">
      <div class="footer-brand">
        <a class="brand" href="/" aria-label="独立站春哥 首页">
          <span class="brand-mark">春</span>
          <span class="brand-text">
            <span class="brand-name">独立站春哥</span>
            <span class="brand-sub">CHUNGE · DTC</span>
          </span>
        </a>
        <p>帮助独立站新手从选品、建站、营销到实现第一单。</p>
      </div>
      <div class="footer-col">
        <h4>免费知识库</h4>
        <ul>
          <li><a href="/guide/"><span data-copy="public.nav.guide">独立站入门</span></a></li>
          <li><a href="/products/"><span data-copy="public.nav.products">选品知识库</span></a></li>
          <li><a href="/build/"><span data-copy="public.nav.build">建站教程</span></a></li>
          <li><a href="/marketing/"><span data-copy="public.nav.marketing">营销知识</span></a></li>
        </ul>
      </div>
      <div class="footer-col">
        <h4>服务</h4>
        <ul>
          <li><a href="/#roadmap"><span data-copy="public.nav.roadmap">成长路线</span></a></li>
          <li><a href="/coaching/"><span data-copy="public.nav.coaching">一对一带教</span></a></li>
          <li><a href="/about/"><span data-copy="public.nav.about">关于春哥</span></a></li>
          <li><a href="/cases/"><span data-copy="public.nav.cases">学员案例</span></a></li>
          <li><a href="/member/"><span data-copy="public.nav.member">会员中心</span></a></li>
        </ul>
      </div>
      <div class="footer-col">
        <h4>联系与说明</h4>
        <p class="footer-contact">带教咨询微信<br><b>ch022427</b></p>
        <p class="footer-contact">会员开通 / 内容合作<br>请通过微信联系</p>
      </div>
    </div>
    <div class="footer-bottom">
      <span>© 2026 独立站春哥（亿级操盘手）｜带教咨询微信：ch022427</span>
    </div>
  </div>
</footer>
<script src="/assets/js/site.js?v=${ASSET_V}" defer></script>
<script src="/assets/js/lightbox.js?v=${ASSET_V}" defer></script>
</body>
</html>`;
}

function statePage({ title, heading, message, memberCode, actionHref, actionText, status = 403 }) {
  return new Response(
    `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}｜独立站春哥</title>
<meta name="robots" content="noindex, nofollow">
<link rel="icon" href="/favicon.svg?v=20261201" type="image/svg+xml">
<link rel="stylesheet" href="/assets/css/style.css?v=${ASSET_V}">
<link rel="stylesheet" href="/assets/css/member.css?v=${ASSET_V}">
</head>
<body class="member-page">
<div class="m-state-page">
  <div class="m-state-card">
    <span class="m-state-ico" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>
    </span>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(message)}</p>
    ${memberCode ? `<p class="m-state-code">会员编号 ${escapeHtml(memberCode)}</p>` : ""}
    <a class="btn btn-primary" href="${actionHref}">${escapeHtml(actionText)}</a>
    <p style="margin-top:18px;font-size:12px;">带教咨询微信 ch022427</p>
  </div>
</div>
</body>
</html>`,
    {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    }
  );
}

/* --------------------------- 管理后台页面 --------------------------- */

function adminAuthPage({ needsSetup }) {
  const setupBlock = needsSetup
    ? `<div class="a-auth-note">首次部署：请创建管理员账号。初始化完成后，本入口会自动关闭。</div>`
    : "";
  const fields = needsSetup
    ? `<label class="a-field"><span>管理员账号</span><input name="username" autocomplete="username" placeholder="3-20 位字母、数字或下划线" required></label>
       <label class="a-field"><span>管理员密码</span><input name="password" type="password" autocomplete="new-password" placeholder="至少 10 位" required></label>
       <label class="a-field"><span>初始化令牌（可选）</span><input name="setup_token" placeholder="如已配置 ADMIN_SETUP_TOKEN 请填写"></label>`
    : `<label class="a-field"><span>管理员账号</span><input name="username" autocomplete="username" placeholder="请输入管理员账号" required></label>
       <label class="a-field"><span>管理员密码</span><input name="password" type="password" autocomplete="current-password" placeholder="请输入管理员密码" required></label>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${needsSetup ? "初始化管理员" : "管理员登录"}｜独立站春哥</title>
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0e1318">
<link rel="icon" href="/favicon.svg?v=20261201" type="image/svg+xml">
<link rel="stylesheet" href="/assets/css/style.css?v=${ASSET_V}">
<link rel="stylesheet" href="/assets/css/admin.css?v=${ASSET_V}">
</head>
<body class="admin-page" data-page="${needsSetup ? "setup" : "login"}">
<div class="a-auth">
  <div class="a-auth-card">
    <a class="a-brand" href="/">
      <span class="brand-mark">春</span>
      <span class="brand-text">
        <span class="brand-name">独立站春哥</span>
        <span class="brand-sub">ADMIN CONSOLE</span>
      </span>
    </a>
    <h1>${needsSetup ? "初始化管理员账号" : "管理员登录"}</h1>
    <p class="a-auth-desc">${needsSetup ? "该入口只在系统没有任何管理员时出现。初始化完成后，请妥善保存账号密码。" : "后台只允许管理员进入，会员账号无法访问。"}</p>
    ${setupBlock}
    <form id="admin-auth-form" class="a-form" novalidate>
      ${fields}
      <p class="a-form-alert" id="admin-auth-alert" hidden></p>
      <button class="btn btn-primary btn-block" type="submit" id="admin-auth-submit">${needsSetup ? "创建管理员" : "登录后台"}</button>
    </form>
    <p class="a-auth-foot">© 2026 独立站春哥（亿级操盘手）｜带教咨询微信：ch022427</p>
  </div>
</div>
<script src="/assets/js/admin.js?v=${ASSET_V}" defer></script>
</body>
</html>`;
}

function adminShell({ title, active, admin, page, body }) {
  // 后台导航：图文实战课程、首页免费课程、运营资料库并列；分类管理用于维护三个板块的二级分类名称
  const nav = [
    ["overview", "/admin/", "概览"],
    ["members", "/admin/members/", "会员管理"],
    ["content", "/admin/content/", "图文实战课程"],
    ["free-courses", "/admin/free-courses/", "首页免费课程"],
    ["product-notes", "/admin/product-notes/", "产品研究笔记"],
    ["resources", "/admin/resources/", "运营资料库"],
    ["categories", "/admin/categories/", "分类管理"],
    ["tools", "/admin/tools/", "工具管理"],
    ["cases", "/admin/cases/", "案例管理"],
    ["settings", "/admin/settings/", "网站设置"],
    ["audit", "/admin/audit/", "操作日志"],
  ]
    .map(
      ([key, href, label]) =>
        `<a class="${active === key ? "is-active" : ""}" href="${href}"${
          active === key ? ' aria-current="page"' : ""
        }><span data-copy="admin.nav.${key}">${label}</span></a>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}｜管理后台｜独立站春哥</title>
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0e1318">
<link rel="icon" href="/favicon.svg?v=20261201" type="image/svg+xml">
<link rel="stylesheet" href="/assets/css/style.css?v=${ASSET_V}">
<link rel="stylesheet" href="/assets/css/member.css?v=${ASSET_V}">
<link rel="stylesheet" href="/assets/css/admin.css?v=${ASSET_V}">
</head>
<body class="admin-page" data-page="${page}">
<header class="a-top">
  <div class="a-top-inner">
    <a class="a-brand" href="/admin/" aria-label="管理后台首页">
      <span class="brand-mark">春</span>
      <span class="brand-text">
        <span class="brand-name">独立站春哥</span>
        <span class="brand-sub">ADMIN CONSOLE</span>
      </span>
    </a>
    <nav class="a-nav" aria-label="后台导航">${nav}</nav>
    <div class="a-top-right">
      <a class="a-top-link" href="/member/app/" target="_blank" rel="noopener">会员中心</a>
      <button class="a-logout" type="button" data-admin-logout>退出</button>
    </div>
  </div>
</header>
<main class="a-wrap">
${body}
</main>
<div class="a-toast" id="a-toast" role="status" aria-live="polite"></div>
<script src="/assets/js/admin.js?v=${ASSET_V}" defer></script>
</body>
</html>`;
}

function adminOverviewBody() {
  return `
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Dashboard</span>
    <h1>后台概览</h1>
    <p>会员、课程与资料的整体状态。所有操作都会记录到安全日志。</p>
  </div>
  <a class="btn btn-ghost btn-sm" href="/admin/members/">去添加会员</a>
</div>
<div class="a-stats" id="overview-stats">
  <div class="a-stat"><span>加载中</span><b>—</b></div>
</div>
<div class="a-two-col">
  <section class="a-panel">
    <div class="a-panel-head"><h2>最近操作</h2><a href="/admin/audit/">查看全部</a></div>
    <div id="overview-audit" class="a-panel-body"><p class="a-empty">加载中…</p></div>
  </section>
  <section class="a-panel">
    <div class="a-panel-head"><h2>常用操作</h2></div>
    <div class="a-panel-body a-quick">
      <a href="/admin/members/"><b>添加会员</b><span>生成会员编号与专属访问码</span></a>
      <a href="/admin/content/"><b>写一篇课程</b><span>支持图文与章节，可存草稿或发布</span></a>
      <a href="/admin/audit/"><b>查看安全日志</b><span>登录、重置访问码与内容操作记录</span></a>
    </div>
  </section>
</div>`;
}

function adminMembersBody(stats = {}) {
  return `
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Members</span>
    <h1 data-copy="admin.pages.members.title">会员管理</h1>
    <p data-copy="admin.pages.members.description">添加会员后系统会生成唯一编号与访问码。明文访问码只在生成时显示一次。</p>
    <p class="a-count">共 <b>${Number(stats.members) || 0}</b> 名会员 · 正常 <b>${Number(stats.members_active) || 0}</b> 名</p>
  </div>
  <button class="btn btn-primary btn-sm" type="button" data-open-member>添加会员</button>
</div>
<div class="a-toolbar">
  <input class="a-input" id="member-search" type="search" placeholder="搜索姓名、编号、联系方式或备注">
  <select class="a-input" id="member-status">
    <option value="">全部状态</option>
    <option value="active">正常</option>
    <option value="paused">已暂停</option>
    <option value="disabled">已停用</option>
  </select>
  <button class="btn btn-ghost btn-sm" type="button" id="member-search-btn">筛选</button>
  <div class="a-toolbar-spacer"></div>
  <a class="btn btn-ghost btn-sm" href="/api/admin/members/export">导出 CSV</a>
</div>
<div class="a-table-wrap">
  <table class="a-table">
    <thead>
      <tr>
        <th>会员编号</th><th>会员</th><th>访问码</th><th>状态</th>
        <th>添加时间</th><th>最近活跃</th><th class="a-right">操作</th>
      </tr>
    </thead>
    <tbody id="member-rows">
      <tr><td colspan="7" class="a-empty">加载中…</td></tr>
    </tbody>
  </table>
</div>
<div class="a-pager" id="member-pager"></div>

<dialog class="a-dialog" id="member-dialog">
  <form id="member-form" class="a-form">
    <div class="a-dialog-head"><h2>添加会员</h2><button type="button" class="a-close" data-close-dialog aria-label="关闭">×</button></div>
    <div class="a-form-grid">
      <label class="a-field"><span>会员姓名或昵称 *</span><input name="name" maxlength="60" required placeholder="例如：张三 / 阿 May"></label>
      <label class="a-field"><span>联系方式</span><input name="contact" maxlength="120" placeholder="手机号或邮箱，选填"></label>
      <label class="a-field"><span>微信备注</span><input name="wechat_note" maxlength="120" placeholder="微信号或备注名，选填"></label>
      <label class="a-field"><span>会员来源</span><input name="source" maxlength="60" placeholder="例如：老学员介绍 / 直播"></label>
    </div>
    <label class="a-field"><span>管理员备注</span><textarea name="notes" rows="3" maxlength="500" placeholder="选填"></textarea></label>
    <p class="a-form-alert" id="member-alert" hidden></p>
    <div class="a-dialog-foot">
      <button class="btn btn-ghost btn-sm" type="button" data-close-dialog>取消</button>
      <button class="btn btn-primary btn-sm" type="submit" id="member-submit">生成会员访问码</button>
    </div>
  </form>
</dialog>

<dialog class="a-dialog" id="member-edit-dialog">
  <form id="member-edit-form" class="a-form">
    <div class="a-dialog-head"><h2>编辑会员</h2><button type="button" class="a-close" data-close-dialog aria-label="关闭">×</button></div>
    <div class="a-form-grid">
      <label class="a-field"><span>会员编号</span><input id="member-edit-code" disabled></label>
      <label class="a-field"><span>会员状态</span><input id="member-edit-status" disabled></label>
    </div>
    <label class="a-field"><span>会员姓名或昵称 *</span><input name="name" maxlength="60" required placeholder="例如：张三 / 阿 May"></label>
    <div class="a-form-grid">
      <label class="a-field"><span>联系方式</span><input name="contact" maxlength="120" placeholder="手机号或邮箱，选填"></label>
      <label class="a-field"><span>微信备注</span><input name="wechat_note" maxlength="120" placeholder="微信号或备注名，选填"></label>
      <label class="a-field"><span>来源</span><input name="source" maxlength="60" placeholder="例如：老学员介绍 / 直播"></label>
    </div>
    <label class="a-field"><span>管理员备注</span><textarea name="notes" rows="3" maxlength="500" placeholder="选填"></textarea></label>
    <p class="a-hint">会员编号、访问码、状态与权限不可在此修改。</p>
    <p class="a-form-alert" id="member-edit-alert" hidden></p>
    <div class="a-dialog-foot">
      <button class="btn btn-ghost btn-sm" type="button" data-close-dialog>取消</button>
      <button class="btn btn-primary btn-sm" type="submit" id="member-edit-submit">保存</button>
    </div>
  </form>
</dialog>

<dialog class="a-dialog" id="code-dialog">
  <div class="a-dialog-head"><h2>访问码已生成</h2><button type="button" class="a-close" data-close-dialog aria-label="关闭">×</button></div>
  <div class="a-code-box">
    <p>请立即把下面的访问码发给会员。为安全起见，后台只保存哈希，之后无法再次查看明文。</p>
    <div class="a-code-value" id="code-value">—</div>
    <p class="a-code-meta" id="code-meta"></p>
    <div class="a-dialog-foot">
      <button class="btn btn-ghost btn-sm" type="button" id="code-copy">复制访问码</button>
      <button class="btn btn-primary btn-sm" type="button" data-close-dialog>我已保存</button>
    </div>
  </div>
</dialog>`;
}

function adminContentBody(opts = {}) {
  const free = opts.scope === FREE_COURSE_SCOPE;
  const isProductNotes = !!opts.productNotes;
  const member = !free && !isProductNotes; // 课程内容板块只有「图文实战课程」与「首页免费课程」两个入口
  const stats = opts.stats || {};
  const categories = opts.categories || [];
  const topics = opts.topics || [];
  // 免费课程的栏目归属统一由下方「栏目与专题」多选决定，不再单独提供必选下拉
  // 图文课程的阶段保持单选必填，仅把下拉改为勾选样式
  const categoryField = member
    ? `<div class="a-field">
        <span>所属阶段 *</span>
        <input type="hidden" name="category_id" id="content-category" data-fixed="1" value="">
        <div class="a-check-grid a-check-grid-2" id="content-stage-checks">
          ${categories
            .filter((c) => c.id)
            .map(
              (c) =>
                `<label class="a-check"><input type="checkbox" data-stage-check value="${c.id}"><span>${escapeHtml(
                  c.label || c.name
                )}</span></label>`
            )
            .join("")}
        </div>
        <span class="a-hint">单选：勾选其中一个阶段；勾选其他阶段会自动替换当前选择。</span>
      </div>`
    : "";
  const scopeFields = (member || isProductNotes)
    ? `<input type="hidden" name="nav_category" value="member">
      <input type="hidden" name="access_level" value="member">
      <label class="a-field"><span>内容类型</span><select name="content_type"><option value="article">图文课程</option><option value="chapter">章节</option></select></label>
      <label class="a-field"><span>会员权限</span><input value="VIP会员" readonly></label>${
        isProductNotes
          ? `<label class="a-field"><span>市场标签（可选）</span><input name="note_market" maxlength="20" placeholder="例如：北美市场"></label>
      <label class="a-field"><span>品类标签（可选）</span><input name="note_category" maxlength="20" placeholder="例如：时尚饰品"></label>`
          : ""
      }`
    : `<input type="hidden" name="nav_category" value="">
      <input type="hidden" name="content_type" value="article">
      <input type="hidden" name="access_level" value="free">`;
  // 分类关联（多选）：四个固定免费分类 + 13 个专题，一篇文章可同时出现在多个专题
  const linkOptions = [...categories, ...topics].filter((c) => c.id);
  const linkField = free
    ? `<div class="a-field" id="content-links-field">
      <span>栏目与专题（可多选）</span>
      <div class="a-check-grid">
        ${linkOptions
          .map(
            (c) =>
              `<label class="a-check"><input type="checkbox" name="category_ids" value="${c.id}"><span>${escapeHtml(
                c.name || c.label
              )}</span></label>`
          )
          .join("")}
      </div>
      <span class="a-hint">勾选决定文章出现在哪些栏目页与专题页，可同时勾选多个。不勾选时文章只出现在免费课程总列表与详情页，不进入任何栏目或专题。</span>
    </div>`
    : "";
  const stageFilter = member
    ? `<select class="a-input" id="content-stage">
    <option value="">全部阶段</option>
    ${categories
      .map((c) => `<option value="${c.slug}">${escapeHtml(c.label)}</option>`)
      .join("")}
  </select>`
    : isProductNotes
      ? ""
      : `<select class="a-input" id="content-category-filter">
    <option value="">全部分类</option>
    <optgroup label="栏目">
    ${categories
      .map((c) => `<option value="${c.id}">${escapeHtml(c.name || c.label)}</option>`)
      .join("")}
    </optgroup>
    <optgroup label="专题">
    ${topics
      .map((c) => `<option value="${c.id}">${escapeHtml(c.label || c.name)}</option>`)
      .join("")}
    </optgroup>
  </select>`;
  const listBlock = (member || isProductNotes)
    ? `<div class="a-table-wrap">
  <table class="a-table">
    <thead><tr><th>封面</th><th>${isProductNotes ? "研究笔记标题" : "课程名称"}</th><th>${isProductNotes ? "发布时间" : "所属阶段"}</th><th>${isProductNotes ? "正文长度" : "课程类型"}</th><th>会员权限</th><th>状态</th><th>排序</th><th>更新时间</th><th class="a-right">操作</th></tr></thead>
    <tbody id="content-rows"><tr><td colspan="9" class="a-empty">加载中…</td></tr></tbody>
  </table>
</div>`
    : `<div class="a-accordion" id="content-accordion">
  <!-- 分组在 JS renderContents 中动态渲染；默认占位 -->
  <div class="a-empty-row">加载中…</div>
</div>`;
  const pageTitle = isProductNotes ? "春哥的产品研究笔记" : (member ? "图文实战课程" : "首页免费课程");
  const pageDesc = isProductNotes
    ? "会员专享产品研究笔记。公开介绍页只展示标题、摘要、封面与发布时间；正文仅会员可见。"
    : member
      ? "只管理会员专属图文实战课程。阶段固定五选一，权限固定 VIP会员，草稿与下架课程不对会员展示。"
      : "只管理首页与免费课程页公开展示的免费课程。栏目与专题可多选，权限固定免费公开，发布后无需登录即可阅读。";
  const titleKey = isProductNotes ? "admin.pages.product-notes.title" : (free ? "admin.pages.free-courses.title" : "admin.pages.content.title");
  const descKey = isProductNotes ? "admin.pages.product-notes.description" : (free ? "admin.pages.free-courses.description" : "admin.pages.content.description");
  const eyebrowText = isProductNotes ? "Product Notes" : (member ? "Member Courses" : "Free Courses");
  const newBtnText = isProductNotes ? "新建研究笔记" : (member ? "新建图文实战课程" : "新建免费课程");
  const itemCountLabel = isProductNotes ? "笔记" : (member ? "课程" : "免费课程");
  return `
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">${eyebrowText}</span>
    <h1 data-copy="${titleKey}">${pageTitle}</h1>
    <p data-copy="${descKey}">${pageDesc}</p>
    <p class="a-count">共 <b>${Number(isProductNotes ? stats.product_notes : (member ? stats.member_courses : stats.free_courses)) || 0}</b> 篇${itemCountLabel} · 已发布 <b>${Number(isProductNotes ? stats.product_notes_published : (member ? stats.member_courses_published : stats.free_courses_published)) || 0}</b> 篇</p>
  </div>
  <button class="btn btn-primary btn-sm" type="button" data-new-content>${newBtnText}</button>
</div>
<div class="a-toolbar">
  <input class="a-input" id="content-search" type="search" placeholder="搜索课程标题或 slug">
  <select class="a-input" id="content-status">
    <option value="">全部状态</option>
    <option value="published">已发布</option>
    <option value="draft">草稿</option>
    <option value="archived">已下架</option>
  </select>
  ${stageFilter}
  <button class="btn btn-ghost btn-sm" type="button" id="content-search-btn">筛选</button>
  <div class="a-toolbar-spacer"></div>
  <span class="a-hint">${
    member
      ? "阶段固定五选一，权限固定 VIP会员；草稿与下架不会出现在会员中心。"
      : isProductNotes
        ? "权限固定 VIP会员；草稿与下架不会出现在公开页与会员中心。"
        : "栏目与专题可多选，权限固定免费公开；草稿与下架不会出现在前台。"
  }</span>
</div>

${
  member || isProductNotes
    ? ""
    : `<div class="a-pick-bar">
  <span class="a-hint">首页精选：在列表「首页精选」列勾选，最多 ${HOME_PICKS_LIMIT} 篇，序号小的显示在前；全部取消则自动取四个栏目各最新 2 篇，不足时用最新文章补足。草稿与已下架文章不可选。</span>
  <button class="btn btn-ghost btn-sm" type="button" id="featured-save">保存首页精选</button>
</div>`
}

${listBlock}

<dialog class="a-dialog a-dialog-wide" id="content-dialog">
  <form id="content-form" class="a-form">
    <div class="a-dialog-head">
      <h2 id="content-dialog-title">新建课程</h2>
      <button type="button" class="a-close" data-close-dialog aria-label="关闭">×</button>
    </div>
    <div class="a-form-grid">
      <label class="a-field"><span>标题 *</span><input name="title" maxlength="120" required placeholder="例如：90 天从 0 到第一单"></label>
      <label class="a-field"><span>访问路径（slug）</span><input name="slug" maxlength="80" placeholder="留空将根据标题自动生成，可手动修改"></label>
      ${categoryField}
      ${scopeFields}
      <label class="a-field"><span>状态</span><select name="status"><option value="draft">草稿</option><option value="published">发布</option><option value="archived">下架</option></select></label>
      <label class="a-field"><span>排序（越小越靠前）</span><input name="sort_order" type="number" min="0" max="9999" value="0"></label>
    </div>
    ${linkField}
    <p class="a-hint" id="content-visibility-hint" role="note"></p>
    <div class="a-field">
      <span>封面图</span>
      <div class="a-cover-row">
        <input name="cover_image" id="content-cover-url" maxlength="300" placeholder="/media/xxx.jpg 或 https://…，可选">
        <input type="file" id="content-cover-file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
        <button class="btn btn-ghost btn-sm" type="button" id="content-cover-upload">上传封面</button>
        <button class="btn btn-ghost btn-sm" type="button" id="content-cover-remove" hidden>清除封面</button>
      </div>
      <div class="a-cover-preview" id="content-cover-preview" hidden>
        <img alt="封面预览">
        <span class="a-hint" id="content-cover-hint"></span>
      </div>
    </div>
    <label class="a-field"><span>摘要（列表与搜索结果用）</span><textarea name="excerpt" rows="2" maxlength="300" placeholder="一句话说明这篇内容解决什么问题"></textarea></label>
    <div class="a-field">
      <span>正文格式</span>
      <div class="a-seg" id="content-format-seg">
        <button type="button" class="a-seg-btn is-active" data-format="markdown">Markdown</button>
        <button type="button" class="a-seg-btn" data-format="html">富文本</button>
      </div>
    </div>
    <div id="content-rt-toolbar-wrap" hidden>
      <div class="a-rt-toolbar" id="content-rt-toolbar"></div>
    </div>
    <div id="content-body-markdown">
      <label class="a-field"><span>正文（Markdown）*</span><textarea name="body" rows="16" class="a-code-input" placeholder="## 小节标题&#10;&#10;正文段落…"></textarea></label>
    </div>
    <div id="content-body-html" hidden>
      <label class="a-field"><span>正文（富文本）*</span>
        <div id="content-rt" class="a-rt-editor" contenteditable="true"></div>
      </label>
    </div>
    <div class="a-image-preview" id="content-body-preview" hidden></div>
    <div id="content-chapters" hidden>
      <div class="a-field">
        <span>章节目录</span>
        <button type="button" class="btn btn-ghost btn-sm" id="chapter-add">+ 添加章节</button>
      </div>
      <div id="chapter-list"></div>
    </div>
    ${free ? "" : `<div class="a-media-bar">
      <span>课程附件</span>
      <input type="file" id="content-attach">
      <button class="btn btn-ghost btn-sm" type="button" id="content-attach-upload">上传附件</button>
      <button class="btn btn-ghost btn-sm" type="button" id="content-attach-remove" hidden>删除附件</button>
      <span class="a-hint" id="content-attach-hint">保存课程后可上传，≤200 MB，存 R2 私有存储，仅授权用户可下载。</span>
    </div>`}
    <p class="a-form-alert" id="content-alert" hidden></p>
    <div class="a-dialog-foot">
      <span class="a-hint" id="content-meta"></span>
      <button class="btn btn-ghost btn-sm" type="button" data-close-dialog>取消</button>
      <button class="btn btn-primary btn-sm" type="submit" id="content-submit">保存</button>
    </div>
  </form>
</dialog>`;
}

function adminCategoriesBody(stats = {}) {
  return `<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Categories</span>
    <h1>课程分类管理</h1>
    <p>维护课程分类的名称、标识、排序与状态。删除有关联课程的分类前需先迁移课程；五阶段、免费课程与资料库的固定分类仅名称可自定义。</p>
    <p class="a-count">共 <b>${Number(stats.categories) || 0}</b> 个分类 · 固定分类 15 个</p>
  </div>
  <a class="btn btn-ghost btn-sm" href="/admin/content/">返回图文实战课程</a>
</div>

<div class="a-table-wrap">
  <div class="a-cat-toolbar">
    <input class="a-input" id="cat-name" placeholder="分类名称" maxlength="60">
    <input class="a-input" id="cat-slug" placeholder="标识 slug" maxlength="60">
    <select class="a-input" id="cat-type">
      <option value="course">课程分类</option>
      <option value="resource">资料分类</option>
      <option value="tool">工具分类</option>
      <option value="topic">专题分类</option>
    </select>
    <input class="a-input" id="cat-sort" type="number" min="0" max="9999" value="0" placeholder="排序">
    <select class="a-input" id="cat-status">
      <option value="active">启用</option>
      <option value="disabled">禁用</option>
    </select>
    <button class="btn btn-primary btn-sm" type="button" id="cat-create">添加分类</button>
  </div>
  <table class="a-table">
    <thead><tr><th>名称</th><th>标识</th><th>类型</th><th>状态</th><th>排序</th><th class="a-right">操作</th></tr></thead>
    <tbody id="category-rows"><tr><td colspan="6" class="a-empty">加载中…</td></tr></tbody>
  </table>
</div>`;
}

function adminToolsBody(stats = {}) {
  return `
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Tools</span>
    <h1 data-copy="admin.pages.tools.title">工具管理</h1>
    <p data-copy="admin.pages.tools.description">维护会员工具库的入口、说明与上下架状态。工具核心计算逻辑在服务端，页面入口必须使用站内受保护路径。</p>
    <p class="a-count">共 <b>${Number(stats.tools) || 0}</b> 个工具 · 已发布 <b>${Number(stats.tools_published) || 0}</b> 个</p>
  </div>
  <button class="btn btn-primary btn-sm" type="button" data-new-tool>添加工具</button>
</div>
<div class="a-toolbar">
  <span class="a-hint">新增工具前，先在 <code>public/tools/</code> 下准备好页面，再把入口填成 <code>/tools/工具标识/</code>。</span>
</div>
<div class="a-table-wrap">
  <table class="a-table">
    <thead>
      <tr><th>工具</th><th>入口</th><th>权限</th><th>状态</th><th>更新时间</th><th class="a-right">操作</th></tr>
    </thead>
    <tbody id="tool-rows">
      <tr><td colspan="6" class="a-empty">加载中…</td></tr>
    </tbody>
  </table>
</div>

<dialog class="a-dialog a-dialog-wide" id="tool-dialog">
  <form id="tool-form" class="a-form">
    <div class="a-dialog-head">
      <h2 id="tool-dialog-title">添加工具</h2>
      <button type="button" class="a-close" data-close-dialog aria-label="关闭">×</button>
    </div>
    <div class="a-form-grid">
      <label class="a-field"><span>工具名称 *</span><input name="name" maxlength="80" required placeholder="例如：物流成本计算器"></label>
      <label class="a-field"><span>工具标识（slug）*</span><input name="slug" maxlength="64" required placeholder="例如：logistics"></label>
      <label class="a-field"><span>入口路径 *</span><input name="entry_url" maxlength="200" required placeholder="例如：/tools/logistics/"></label>
      <label class="a-field"><span>权限</span><select name="access_level"><option value="member">会员专属</option><option value="free">免费公开</option></select></label>
      <label class="a-field"><span>状态</span><select name="status"><option value="draft">草稿</option><option value="published">发布</option><option value="archived">下架</option></select></label>
      <label class="a-field"><span>排序（越小越靠前）</span><input name="sort_order" type="number" min="0" max="9999" value="0"></label>
    </div>
    <label class="a-field"><span>工具介绍</span><textarea name="intro" rows="3" maxlength="300" placeholder="一句话说明这个工具解决什么问题"></textarea></label>
    <label class="a-field"><span>使用说明</span><textarea name="usage_text" rows="2" maxlength="300" placeholder="例如：填入采购成本与目标毛利，得到建议售价"></textarea></label>
    <p class="a-form-alert" id="tool-alert" hidden></p>
    <div class="a-dialog-foot">
      <button class="btn btn-ghost btn-sm" type="button" data-close-dialog>取消</button>
      <button class="btn btn-primary btn-sm" type="submit" id="tool-submit">保存</button>
    </div>
  </form>
</dialog>`;
}

function adminCasesBody(stats = {}) {
  return `
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Cases</span>
    <h1 data-copy="admin.pages.cases.title">案例管理</h1>
    <p data-copy="admin.pages.cases.description">学员案例与首页、/cases/ 栏目共用同一套数据。草稿与下架案例普通访客不可见。</p>
    <p class="a-count">共 <b>${Number(stats.cases) || 0}</b> 个案例 · 已发布 <b>${Number(stats.cases_published) || 0}</b> 个</p>
  </div>
  <button class="btn btn-primary btn-sm" type="button" data-new-case>新建案例</button>
</div>
<div class="a-toolbar">
  <input class="a-input" id="case-search" type="search" placeholder="搜索案例标题或 slug">
  <select class="a-input" id="case-status">
    <option value="">全部状态</option>
    <option value="published">已发布</option>
    <option value="draft">草稿</option>
    <option value="archived">已下架</option>
  </select>
  <button class="btn btn-ghost btn-sm" type="button" id="case-search-btn">筛选</button>
</div>
<div class="a-table-wrap">
  <table class="a-table">
    <thead>
      <tr><th>案例</th><th>分类</th><th>状态</th><th>首页展示</th><th>排序</th><th>更新时间</th><th class="a-right">操作</th></tr>
    </thead>
    <tbody id="case-rows">
      <tr><td colspan="7" class="a-empty">加载中…</td></tr>
    </tbody>
  </table>
</div>

<dialog class="a-dialog a-dialog-wide" id="case-dialog">
  <form id="case-form" class="a-form">
    <div class="a-dialog-head">
      <h2 id="case-dialog-title">新建案例</h2>
      <button type="button" class="a-close" data-close-dialog aria-label="关闭">×</button>
    </div>
    <div class="a-form-grid">
      <label class="a-field"><span>案例标题 *</span><input name="title" maxlength="120" required placeholder="例如：宠物用品店 3 个月做到月销 5 万美金"></label>
      <label class="a-field"><span>访问路径（slug）*</span><input name="slug" maxlength="80" required placeholder="例如：pet-store-case"></label>
      <label class="a-field"><span>案例分类</span><input name="category" maxlength="60" placeholder="例如：宠物用品 / 家居"></label>
      <label class="a-field"><span>状态</span><select name="status"><option value="draft">草稿</option><option value="published">发布</option><option value="archived">下架</option></select></label>
      <label class="a-field"><span>排序（越小越靠前）</span><input name="sort_order" type="number" min="0" max="9999" value="0"></label>
      <label class="a-field"><span>首页展示</span><select name="show_on_home"><option value="0">不在首页展示</option><option value="1">在首页展示</option></select></label>
      <label class="a-field"><span>发布时间</span><input name="published_at" type="datetime-local"></label>
      <label class="a-field"><span>外部链接（选填）</span><input name="external_link" maxlength="300" placeholder="https://…"></label>
    </div>
    <label class="a-field"><span>摘要（列表与首页卡片用）</span><textarea name="summary" rows="2" maxlength="300" placeholder="一句话说明这个案例的亮点"></textarea></label>
    <div class="a-form-grid">
      <label class="a-field"><span>学员背景（选填）</span><input name="student_background" maxlength="120" placeholder="例如：35 岁程序员，裁员后转型跨境电商"></label>
      <label class="a-field"><span>项目方向（选填）</span><input name="project_direction" maxlength="60" placeholder="例如：小件产品独立站"></label>
      <label class="a-field"><span>主要特点（选填）</span><input name="main_features" maxlength="200" placeholder="例如：从零学习选品、建站与社媒，坚持每日更新"></label>
    </div>
    <p class="a-hint">以上三项留空时前台不展示，不会出现空白占位。</p>
    <div class="a-media-bar">
      <span>封面图片</span>
      <input type="file" id="case-cover" accept="image/png,image/jpeg,image/webp,image/gif">
      <button class="btn btn-ghost btn-sm" type="button" id="case-cover-upload">上传封面</button>
      <span class="a-hint" id="case-cover-hint">支持 JPG / PNG / WebP / GIF，5 MB 以内。</span>
    </div>
    <label class="a-field"><span>封面地址</span><input name="cover_image" id="case-cover-url" maxlength="300" placeholder="上传后自动填入，也可手动填写 /media/… 地址"></label>
    <div class="a-field">
      <span>正文格式</span>
      <div class="a-seg" id="case-format-seg">
        <button type="button" class="a-seg-btn is-active" data-format="markdown">Markdown</button>
        <button type="button" class="a-seg-btn" data-format="html">富文本</button>
      </div>
    </div>
    <div id="case-body-markdown">
      <label class="a-field"><span>正文（Markdown）*</span><textarea name="body" rows="14" class="a-code-input" placeholder="## 背景&#10;&#10;案例正文…"></textarea></label>
    </div>
    <div id="case-body-html" hidden>
      <div class="a-rt-toolbar" id="case-rt-toolbar"></div>
      <div id="case-rt" class="a-rt-editor" contenteditable="true"></div>
    </div>
    <p class="a-form-alert" id="case-alert" hidden></p>
    <div class="a-dialog-foot">
      <span class="a-hint" id="case-meta"></span>
      <button class="btn btn-ghost btn-sm" type="button" data-close-dialog>取消</button>
      <button class="btn btn-primary btn-sm" type="submit" id="case-submit">保存</button>
    </div>
  </form>
</dialog>`;
}

function adminResourcesBody(stats = {}) {
  return `
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Resource Library</span>
    <h1 data-copy="admin.pages.resources.title">运营资料库</h1>
    <p data-copy="admin.pages.resources.description">管理 VIP 会员专属的运营资料：正文与附件可自由组合。六个分类为固定结构，资料权限固定为 VIP会员，文件放在 R2 私有存储由服务端鉴权下载。</p>
    <p class="a-count">共 <b>${Number(stats.resources) || 0}</b> 条资料 · 已发布 <b>${Number(stats.resources_published) || 0}</b> 条 · 含附件 <b>${Number(stats.resource_files) || 0}</b> 条</p>
  </div>
  <button class="btn btn-primary btn-sm" type="button" data-new-resource>新建资料</button>
</div>
<div class="a-toolbar">
  <input class="a-input" id="resource-q" type="search" placeholder="搜索资料标题或 slug" maxlength="60">
  <select class="a-input" id="resource-filter-category"><option value="">全部分类</option></select>
  <select class="a-input" id="resource-filter-type">
    <option value="">全部内容</option>
    <option value="article">仅正文</option>
    <option value="file">含附件</option>
  </select>
  <select class="a-input" id="resource-filter-status">
    <option value="">全部状态</option>
    <option value="draft">草稿</option>
    <option value="published">已发布</option>
    <option value="archived">已下架</option>
  </select>
  <button class="btn btn-ghost btn-sm" type="button" id="resource-search-btn">筛选</button>
  <div class="a-toolbar-spacer"></div>
  <span class="a-hint">分类固定六选一，权限固定 VIP会员；草稿与下架不会出现在会员中心。</span>
</div>
<div class="a-table-wrap">
  <table class="a-table">
    <thead>
      <tr><th>封面</th><th>资料名称</th><th>所属分类</th><th>附件</th><th>权限</th><th>发布状态</th><th>排序</th><th>更新时间</th><th class="a-right">操作</th></tr>
    </thead>
    <tbody id="resource-rows">
      <tr><td colspan="9" class="a-empty">加载中…</td></tr>
    </tbody>
  </table>
</div>

<dialog class="a-dialog a-dialog-wide" id="resource-dialog">
  <form id="resource-form" class="a-form">
    <div class="a-dialog-head">
      <h2 id="resource-dialog-title">新建资料</h2>
      <button type="button" class="a-close" data-close-dialog aria-label="关闭">×</button>
    </div>
    <div class="a-form-grid">
      <label class="a-field"><span>资料标题 *</span><input name="title" maxlength="120" required placeholder="例如：独立站 90 天执行清单"></label>
      <label class="a-field"><span>URL Slug</span><input name="slug" maxlength="80" placeholder="留空将根据标题自动生成，可手动修改"></label>
      <div class="a-field"><span>所属分类 *</span>
        <input type="hidden" name="category_id" id="resource-category" data-fixed="1" value="">
        <div class="a-check-grid a-check-grid-2" id="resource-category-checks"></div>
        <span class="a-hint">单选：勾选其中一个分类；勾选其他分类会自动替换当前选择。</span>
      </div>
      <label class="a-field"><span>权限</span><input value="VIP会员" disabled title="运营资料库统一为 VIP 会员专属，服务端强制校验"></label>
      <label class="a-field"><span>发布状态</span><select name="status"><option value="draft">草稿</option><option value="published">已发布</option><option value="archived">已下架</option></select></label>
      <label class="a-field"><span>排序（越小越靠前）</span><input name="sort_order" type="number" min="0" max="9999" value="0"></label>
      <label class="a-field"><span>标签</span><input name="tags" maxlength="200" placeholder="多个标签用逗号分隔，例如：选品,市场调研"></label>
    </div>
    <div class="a-field">
      <span>封面图片<em class="a-field-tip">（可选）</em></span>
      <div class="a-cover-row">
        <input name="cover_image" id="resource-cover-url" maxlength="300" placeholder="/media/xxx.jpg 或 https://…">
        <input type="file" id="resource-cover-file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
        <button class="btn btn-ghost btn-sm" type="button" id="resource-cover-upload">上传封面</button>
        <button class="btn btn-ghost btn-sm" type="button" id="resource-cover-remove" hidden>清除</button>
      </div>
      <div class="a-cover-preview" id="resource-cover-preview" hidden>
        <img alt="封面预览">
        <span class="a-hint" id="resource-cover-hint"></span>
      </div>
    </div>

    <div id="resource-article-fields">
      <label class="a-field"><span>内容摘要</span><textarea name="excerpt" rows="2" maxlength="300" placeholder="一句话说明这篇教程解决什么问题（列表与搜索用）"></textarea></label>
      <div class="a-field">
        <span>正文内容（可选，可与附件单独或同时提供）</span>
        <div class="a-rt-toolbar" data-rt-toolbar="resource"></div>
        <div id="resource-body-editor" class="a-rt-editor" contenteditable="true" spellcheck="false" data-placeholder="在此输入正文，可直接粘贴文字或图片…"></div>
        <input type="hidden" name="body" id="resource-body-input">
      </div>
    </div>

    <div id="resource-file-fields">
      <label class="a-field"><span>附件说明（可选）</span><textarea name="description" rows="3" maxlength="500" placeholder="这份附件能帮会员解决什么问题"></textarea></label>
      <div class="a-form-grid">
        <label class="a-field"><span>R2 文件路径</span><input name="file_key" maxlength="200" placeholder="保存后可在下方上传自动生成"></label>
        <label class="a-field"><span>文件名称</span><input name="file_name" maxlength="200" placeholder="会员下载时看到的文件名"></label>
        <label class="a-field"><span>文件类型</span><input name="file_type" maxlength="12" placeholder="pdf / xlsx / docx / zip"></label>
        <label class="a-field"><span>文件大小（字节）</span><input name="file_size" type="number" min="0" value="0"></label>
        <label class="a-field"><span>版本</span><input name="version" maxlength="30" value="v1.0"></label>
      </div>
      <div class="a-upload" id="resource-upload-box">
        <div class="a-upload-head">
          <b>上传附件到 R2 私有存储（可选）</b>
          <span>支持常见文档、表格、演示文稿、PDF 与压缩包。新建资料可先选择文件，点击保存后自动创建并上传；编辑已有资料也可直接点击上传。上传后自动更新文件路径、名称、类型与大小。</span>
        </div>
        <div class="a-upload-actions">
          <input type="file" id="resource-file">
          <button class="btn btn-ghost btn-sm" type="button" id="resource-upload">上传并保存</button>
        </div>
        <p class="a-hint" id="resource-upload-hint">单个文件不超过 200 MB；文件只对已登录且状态正常的 VIP 会员开放下载，下载行为会记录到安全日志。</p>
      </div>
    </div>

    <p class="a-form-alert" id="resource-alert" hidden></p>
    <div class="a-dialog-foot">
      <button class="btn btn-ghost btn-sm" type="button" data-close-dialog>取消</button>
      <button class="btn btn-primary btn-sm" type="submit" id="resource-submit">保存</button>
    </div>
  </form>
</dialog>`;
}

function adminAuditBody() {
  return `
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Security Log</span>
    <h1 data-copy="admin.pages.audit.title">操作日志</h1>
    <p data-copy="admin.pages.audit.description">会员登录、管理员操作与资料下载都会记录。IP 只保存哈希，用于异常排查。</p>
  </div>
  <button class="btn btn-ghost btn-sm" type="button" id="audit-refresh">刷新</button>
</div>
<div class="a-table-wrap">
  <table class="a-table">
    <thead><tr><th>时间</th><th>身份</th><th>操作</th><th>详情</th><th>IP 哈希</th></tr></thead>
    <tbody id="audit-rows"><tr><td colspan="5" class="a-empty">加载中…</td></tr></tbody>
  </table>
</div>`;
}

function adminSettingsBody(site, copy, roadmap) {
  const copyVisibleCount = COPY_KEYS.length - COPY_MANAGED_KEYS.size;
  const field = (name, label, hint, maxlength, tag) => {
    const value = escapeHtml(site[name] || SITE_DEFAULT[name]);
    const control =
      tag === "textarea"
        ? `<textarea name="${name}" rows="3" maxlength="${maxlength}">${value}</textarea>`
        : `<input name="${name}" maxlength="${maxlength}" value="${value}">`;
    return `<label class="a-field"><span>${label}</span>${control}<small class="a-hint">${hint}</small></label>`;
  };

  const roadmapStages = (roadmap && Array.isArray(roadmap.stages) ? roadmap.stages : [])
    .filter((s) => s && typeof s.name === "string")
    .slice()
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  const roadmapCards = roadmapStages
    .map((stage, stageIndex) => {
      const index = stageIndex + 1;
      const number = String(stage.number || String(index).padStart(2, "0"));
      const topics = (Array.isArray(stage.topics) ? stage.topics : [])
        .filter((t) => t && typeof t.name === "string")
        .slice()
        .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      const topicFields = topics
        .map((topic, topicIndex) => {
          const topicNo = topicIndex + 1;
          return `<div class="a-form-grid" data-roadmap-topic data-topic-id="${escapeHtml(
            topic.id || `stage-${index}-topic-${topicNo}`
          )}" data-topic-index="${topicNo}">
        <label class="a-field"><span>要点 ${String(topicNo).padStart(2, "0")} 名称</span><input name="stage-${index}-topic-${topicNo}-name" maxlength="40" value="${escapeHtml(
            topic.name || ""
          )}"></label>
        <label class="a-field"><span>要点说明</span><input name="stage-${index}-topic-${topicNo}-description" maxlength="120" value="${escapeHtml(
            topic.description || ""
          )}"></label>
      </div>`;
        })
        .join("");
      return `<details class="a-copy-group" data-roadmap-stage data-stage-id="${escapeHtml(
        stage.id || `stage-${index}`
      )}" data-stage-index="${index}"${stageIndex === 0 ? " open" : ""}>
      <summary><span>阶段 ${escapeHtml(number)} · ${escapeHtml(stage.name)}</span><small class="a-hint">${topics.length} 个要点</small></summary>
      <div class="a-form-grid">
        <label class="a-field"><span>阶段名称</span><input name="stage-${index}-name" maxlength="60" value="${escapeHtml(
        stage.name || ""
      )}" required></label>
        <label class="a-field"><span>阶段序号（只读）</span><input value="${escapeHtml(number)}" readonly></label>
      </div>
      <label class="a-field"><span>阶段简述</span><textarea name="stage-${index}-summary" rows="2" maxlength="200">${escapeHtml(
        stage.summary || ""
      )}</textarea></label>
      <div class="a-form-grid">
        <label class="a-field"><span>阶段链接（可选）</span><input name="stage-${index}-link" maxlength="200" value="${escapeHtml(
        stage.link || ""
      )}" placeholder="留空不显示；/courses/ 或 https://..."></label>
        <label class="a-field"><span>链接文字（可选）</span><input name="stage-${index}-link-label" maxlength="40" value="${escapeHtml(
        stage.link_label || ""
      )}" placeholder="留空显示「查看相关内容」"></label>
      </div>
      ${topicFields}
    </details>`;
    })
    .join("");

  return `
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Site Settings</span>
    <h1 data-copy="admin.pages.settings.title">网站设置</h1>
    <p data-copy="admin.pages.settings.description">这里修改的是全站文案（品牌名、定位、简介、微信与页脚），保存后约 1 分钟内对所有页面生效。页面结构与权限不受影响。</p>
  </div>
</div>
<form class="a-form a-settings-form" id="settings-form">
  <div class="a-form-grid">
    ${field("brand_name", "品牌名称", "显示在导航、页脚与浏览器标题。", 30)}
    ${field("wechat", "带教咨询微信", "页脚、会员中心与工具页都会使用这个微信号。", 40)}
  </div>
  <div class="a-form-grid">
    ${field("tagline", "网站定位", "首页标题与简介中出现的定位语。", 60)}
  </div>
  ${field("intro", "网站简介", "首页介绍文案，一句话说明帮谁解决什么问题。", 200, "textarea")}
  ${field("footer_text", "页脚版权与联系方式", "整行替换页脚文案，包含年份与微信。", 160)}
  <p class="a-form-alert" id="settings-alert" hidden></p>
  <div class="a-dialog-foot">
    <span class="a-hint">留空会恢复为默认文案；请勿填写 HTML 标签。</span>
    <button class="btn btn-primary btn-sm" type="submit" id="settings-submit">保存设置</button>
  </div>
</form>

<hr class="a-divider">
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Home Roadmap</span>
    <h2>首页成长路线</h2>
    <p>修改首页与会员中心展示的阶段名称、简述与要点；不影响课程、权限与 URL。</p>
  </div>
</div>
<form class="a-form a-settings-form" id="roadmap-form">
  ${roadmapCards || `<p class="a-hint">成长路线数据暂不可用，请稍后刷新重试。</p>`}
  <p class="a-form-alert" id="roadmap-alert" hidden></p>
  <div class="a-dialog-foot">
    <span class="a-hint">最多 5 个阶段；请勿填写 HTML 标签，会被自动清除。</span>
    <button class="btn btn-primary btn-sm" type="submit" id="roadmap-submit">保存成长路线</button>
  </div>
</form>

<hr class="a-divider">
<div class="a-page-head">
  <div>
    <span class="a-eyebrow">Page Copy &amp; Navigation</span>
    <h2>页面文案与导航配置</h2>
    <p>修改各页面的标题、描述与导航显示名称。只改展示文案，不改变 URL、权限与业务逻辑。留空回退默认值。当前共 <b>${copyVisibleCount}</b> 项配置。</p>
  </div>
</div>
<div class="a-copy-search">
  <input type="search" id="copy-search" placeholder="搜索配置项：名称、key 或当前文案，例如「带教」" autocomplete="off">
  <span class="a-hint" id="copy-search-hint">共 ${copyVisibleCount} 项配置</span>
</div>
<p class="a-hint" id="copy-search-empty" hidden>没有匹配的配置项，换个关键词试试。</p>
<form class="a-form a-copy-form" id="copy-form" data-defaults='${escapeHtml(JSON.stringify(COPY_DEFAULT))}'>
  ${copyFormGroups(copy)}
  <p class="a-form-alert" id="copy-alert" hidden></p>
  <div class="a-dialog-foot">
    <span class="a-hint">留空即使用默认文案；请勿填写 HTML 标签，会被自动清除。</span>
    <button class="btn btn-ghost btn-sm" type="button" id="copy-reset">恢复默认文案</button>
    <button class="btn btn-primary btn-sm" type="submit" id="copy-submit">保存文案</button>
  </div>
</form>`;
}

const COPY_LABELS = {
  "public.nav.home": "首页",
  "public.nav.courses": "免费课程",
  "public.nav.roadmap": "成长路线",
  "public.nav.about": "关于春哥",
  "public.nav.coaching": "一对一带教",
  "public.nav.guide": "独立站入门",
  "public.nav.products": "选品知识库",
  "public.nav.build": "建站教程",
  "public.nav.marketing": "营销知识",
  "public.nav.cases": "学员案例",
  "public.nav.member": "会员入口",
  "public.home.hero.tagline": "首页 · 首屏标签",
  "public.home.hero.title": "首页 · 首屏主标题",
  "public.home.hero.description": "首页 · 首屏介绍",
  "public.home.hero.cta.roadmap": "首页 · 首屏按钮（了解成长路线）",
  "public.home.hero.cta.courses": "首页 · 首屏按钮（查看免费课程）",
  "public.home.hero.cta.wechat": "首页 · 首屏按钮（微信咨询带教）",
  "public.home.hero.cta.coaching": "首页 · 首屏按钮（了解一对一带教）",
  "public.home.hero.audience": "首页 · 首屏服务对象说明（留空不展示）",
  "public.home.hero.stat1.title": "首页 · 首屏数据条 1 标题",
  "public.home.hero.stat1.description": "首页 · 首屏数据条 1 说明",
  "public.home.hero.stat2.title": "首页 · 首屏数据条 2 标题",
  "public.home.hero.stat2.description": "首页 · 首屏数据条 2 说明",
  "public.home.hero.stat3.title": "首页 · 首屏数据条 3 标题",
  "public.home.hero.stat3.description": "首页 · 首屏数据条 3 说明",
  "public.home.hero.stat4.title": "首页 · 首屏数据条 4 标题",
  "public.home.hero.stat4.description": "首页 · 首屏数据条 4 说明",
  "public.home.about.title": "首页 · 关于春哥标题",
  "public.home.about.description": "首页 · 关于春哥板块介绍",
  "public.home.about.intro": "首页 · 关于春哥正文一（三区未填写时的回退）",
  "public.home.about.coaching": "首页 · 关于春哥正文二（三区未填写时的回退）",
  "public.home.about.exp.title": "首页 · 关于春哥（行业经历）标题",
  "public.home.about.exp.text": "首页 · 关于春哥（行业经历）内容",
  "public.home.about.field.title": "首页 · 关于春哥（专业领域）标题",
  "public.home.about.field.text": "首页 · 关于春哥（专业领域）内容",
  "public.home.about.service.title": "首页 · 关于春哥（目前服务）标题",
  "public.home.about.service.text": "首页 · 关于春哥（目前服务）内容",
  "public.home.about.note": "首页 · 关于春哥补充说明（个人经历）",
  "public.home.about.button": "首页 · 关于春哥按钮",
  "public.home.roadmap.title": "首页 · 成长路线标题",
  "public.home.roadmap.description": "首页 · 成长路线介绍",
  "public.home.roadmap.footnote": "首页 · 成长路线脚注",
  "public.home.roadmap.member_note": "首页 · 成长路线顶部会员权益说明",
  "public.home.product_research.title": "首页 · 产品研究笔记标题",
  "public.home.product_research.description": "首页 · 产品研究笔记介绍",
  "public.home.product_research.cta": "首页 · 产品研究笔记按钮",
  "public.product_research.kicker": "产品研究介绍页 · 顶部小标",
  "public.product_research.title": "产品研究介绍页 · 主标题",
  "public.product_research.subtitle": "产品研究介绍页 · 副标题",
  "public.product_research.description": "产品研究介绍页 · 主介绍",
  "public.product_research.hero_image": "产品研究介绍页 · 首屏图片地址",
  "public.product_research.hero.tag1": "产品研究介绍页 · 首屏标签 1",
  "public.product_research.hero.tag2": "产品研究介绍页 · 首屏标签 2",
  "public.product_research.hero.tag3": "产品研究介绍页 · 首屏标签 3",
  "public.product_research.hero.tag4": "产品研究介绍页 · 首屏标签 4",
  "public.product_research.research.section.title": "产品研究介绍页 · 研究内容板块标题",
  "public.product_research.research.section.desc": "产品研究介绍页 · 研究内容板块说明",
  "public.product_research.research.card1.title": "产品研究介绍页 · 研究卡片 1 标题",
  "public.product_research.research.card1.desc": "产品研究介绍页 · 研究卡片 1 说明",
  "public.product_research.research.card2.title": "产品研究介绍页 · 研究卡片 2 标题",
  "public.product_research.research.card2.desc": "产品研究介绍页 · 研究卡片 2 说明",
  "public.product_research.research.card3.title": "产品研究介绍页 · 研究卡片 3 标题",
  "public.product_research.research.card3.desc": "产品研究介绍页 · 研究卡片 3 说明",
  "public.product_research.research.card4.title": "产品研究介绍页 · 研究卡片 4 标题",
  "public.product_research.research.card4.desc": "产品研究介绍页 · 研究卡片 4 说明",
  "public.product_research.research.card5.title": "产品研究介绍页 · 研究卡片 5 标题",
  "public.product_research.research.card5.desc": "产品研究介绍页 · 研究卡片 5 说明",
  "public.product_research.research.card6.title": "产品研究介绍页 · 研究卡片 6 标题",
  "public.product_research.research.card6.desc": "产品研究介绍页 · 研究卡片 6 说明",
  "public.product_research.value.section.title": "产品研究介绍页 · 会员价值板块标题",
  "public.product_research.value.card1.title": "产品研究介绍页 · 会员价值 1 标题",
  "public.product_research.value.card1.desc": "产品研究介绍页 · 会员价值 1 说明",
  "public.product_research.value.card2.title": "产品研究介绍页 · 会员价值 2 标题",
  "public.product_research.value.card2.desc": "产品研究介绍页 · 会员价值 2 说明",
  "public.product_research.value.card3.title": "产品研究介绍页 · 会员价值 3 标题",
  "public.product_research.value.card3.desc": "产品研究介绍页 · 会员价值 3 说明",
  "public.product_research.value.card4.title": "产品研究介绍页 · 会员价值 4 标题",
  "public.product_research.value.card4.desc": "产品研究介绍页 · 会员价值 4 说明",
  "public.product_research.value.card5.title": "产品研究介绍页 · 会员价值 5 标题",
  "public.product_research.value.card5.desc": "产品研究介绍页 · 会员价值 5 说明",
  "public.product_research.value.card6.title": "产品研究介绍页 · 会员价值 6 标题",
  "public.product_research.value.card6.desc": "产品研究介绍页 · 会员价值 6 说明",
  "public.product_research.value.note": "产品研究介绍页 · 会员价值底部说明",
  "public.product_research.notes.section.title": "产品研究介绍页 · 文章列表标题",
  "public.product_research.notes.section.desc": "产品研究介绍页 · 文章列表说明",
  "public.product_research.cta.login": "产品研究介绍页 · 登录会员按钮",
  "public.product_research.cta.coaching": "产品研究介绍页 · 了解带教按钮",
  "public.product_research.disclaimer": "产品研究介绍页 · 免责声明",
  "public.product_research.notes.card.locked_label": "产品研究介绍页 · 卡片会员专享提示",
  "public.product_research.notes.card.read_cta": "产品研究介绍页 · 卡片阅读按钮",
  "public.home.coaching.title": "首页 · 一对一带教标题",
  "public.home.coaching.description": "首页 · 一对一带教介绍",
  "public.home.coaching.compare.free.title": "首页 · 带教对比卡（自学）标题",
  "public.home.coaching.compare.free.description": "首页 · 带教对比卡（自学）说明",
  "public.home.coaching.compare.free.item1": "首页 · 带教对比卡（自学）条目 1",
  "public.home.coaching.compare.free.item2": "首页 · 带教对比卡（自学）条目 2",
  "public.home.coaching.compare.free.item3": "首页 · 带教对比卡（自学）条目 3",
  "public.home.coaching.compare.solo.title": "首页 · 带教对比卡（带教）标题",
  "public.home.coaching.compare.solo.description": "首页 · 带教对比卡（带教）说明",
  "public.home.coaching.compare.solo.item1": "首页 · 带教对比卡（带教）条目 1",
  "public.home.coaching.compare.solo.item2": "首页 · 带教对比卡（带教）条目 2",
  "public.home.coaching.compare.solo.item3": "首页 · 带教对比卡（带教）条目 3",
  "public.home.coaching.compare.solo.item4": "首页 · 带教对比卡（带教）条目 4",
  "public.home.coaching.compare.solo.item5": "首页 · 带教对比卡（带教）条目 5",
  "public.home.coaching.compare.solo.item6": "首页 · 带教对比卡（带教）条目 6",
  "public.home.coaching.steps.title": "首页 · 带教流程标题",
  "public.home.coaching.step1.title": "首页 · 带教流程第 1 步标题",
  "public.home.coaching.step1.description": "首页 · 带教流程第 1 步说明",
  "public.home.coaching.step2.title": "首页 · 带教流程第 2 步标题",
  "public.home.coaching.step2.description": "首页 · 带教流程第 2 步说明",
  "public.home.coaching.step3.title": "首页 · 带教流程第 3 步标题",
  "public.home.coaching.step3.description": "首页 · 带教流程第 3 步说明",
  "public.home.coaching.step4.title": "首页 · 带教流程第 4 步标题",
  "public.home.coaching.step4.description": "首页 · 带教流程第 4 步说明",
  "public.home.coaching.step5.title": "首页 · 带教流程第 5 步标题",
  "public.home.coaching.step5.description": "首页 · 带教流程第 5 步说明",
  "public.home.coaching.boundary.title": "首页 · 服务边界说明标题",
  "public.home.coaching.boundary.text": "首页 · 服务边界说明内容（每行一条）",
  "public.home.coaching.detail.button": "首页 · 带教按钮（了解带教方式）",
  "public.home.coaching.wechat.button": "首页 · 带教按钮（微信咨询）",
  "public.home.cases.heading": "首页 · 学员案例标题",
  "public.home.cases.description": "首页 · 学员案例板块描述",
  "public.home.cases.button": "首页 · 学员案例按钮",
  "public.home.knowledge.title": "首页 · 免费知识库标题",
  "public.home.knowledge.description": "首页 · 免费知识库介绍",
  "public.home.knowledge.guide.title": "首页 · 知识卡（独立站入门）标题",
  "public.home.knowledge.guide.description": "首页 · 知识卡（独立站入门）说明",
  "public.home.knowledge.products.title": "首页 · 知识卡（选品知识库）标题",
  "public.home.knowledge.products.description": "首页 · 知识卡（选品知识库）说明",
  "public.home.knowledge.build.title": "首页 · 知识卡（建站教程）标题",
  "public.home.knowledge.build.description": "首页 · 知识卡（建站教程）说明",
  "public.home.knowledge.marketing.title": "首页 · 知识卡（营销知识）标题",
  "public.home.knowledge.marketing.description": "首页 · 知识卡（营销知识）说明",
  "public.home.knowledge.courses.title": "首页 · 最新免费课程标题",
  "public.home.knowledge.courses.button": "首页 · 最新免费课程按钮",
  "public.home.knowledge.picks.title": "首页 · 精选文章标题",
  "public.home.knowledge.picks": "首页 · 精选文章（逗号分隔的 slug，留空自动取各栏目最新）",
  "public.home.tools.title": "首页 · 实操工具标题",
  "public.home.tools.description": "首页 · 实操工具介绍",
  "public.home.tools.scene.pricing": "首页 · 工具适用场景（定价计算器）",
  "public.home.tools.scene.profit": "首页 · 工具适用场景（利润计算器）",
  "public.home.tools.scene.ads": "首页 · 工具适用场景（广告计算器）",
  "public.home.tools.scene.calendar": "首页 · 工具适用场景（节日日历）",
  "public.home.tools.scene.ai-sourcing": "首页 · 工具适用场景（AI 选品）",
  "public.home.faq.title": "首页 · 常见问题标题",
  "public.home.faq.description": "首页 · 常见问题介绍",
  "public.home.faq.q1": "首页 · FAQ 问题 1",
  "public.home.faq.a1": "首页 · FAQ 回答 1",
  "public.home.faq.q2": "首页 · FAQ 问题 2",
  "public.home.faq.a2": "首页 · FAQ 回答 2",
  "public.home.faq.q3": "首页 · FAQ 问题 3",
  "public.home.faq.a3": "首页 · FAQ 回答 3",
  "public.home.faq.q4": "首页 · FAQ 问题 4",
  "public.home.faq.a4": "首页 · FAQ 回答 4",
  "public.home.faq.q5": "首页 · FAQ 问题 5",
  "public.home.faq.a5": "首页 · FAQ 回答 5",
  "public.home.faq.q6": "首页 · FAQ 问题 6",
  "public.home.faq.a6": "首页 · FAQ 回答 6",
  "public.home.faq.q7": "首页 · FAQ 问题 7",
  "public.home.faq.a7": "首页 · FAQ 回答 7",
  "public.home.faq.q8": "首页 · FAQ 问题 8（留空不展示）",
  "public.home.faq.a8": "首页 · FAQ 回答 8",
  "public.home.faq.q9": "首页 · FAQ 问题 9（留空不展示）",
  "public.home.faq.a9": "首页 · FAQ 回答 9",
  "public.home.faq.q10": "首页 · FAQ 问题 10（留空不展示）",
  "public.home.faq.a10": "首页 · FAQ 回答 10",
  "public.home.wechat.title": "首页 · 微信咨询标题",
  "public.home.wechat.description": "首页 · 微信咨询介绍",
  "public.home.wechat.copy.button": "首页 · 微信咨询复制按钮",
  "public.home.wechat.hint": "首页 · 微信咨询提示",
  "public.home.wechat.qr": "首页 · 微信二维码图片地址（留空不展示）",
  "public.courses.title": "免费课程页 · 主标题",
  "public.courses.intro": "免费课程页 · 介绍描述",
  "public.courses.topics.title": "免费课程页 · 专题区标题",
  "public.courses.topics.description": "免费课程页 · 专题区说明",
  "public.courses.list.title": "免费课程页 · 文章列表标题",
  "public.courses.count": "免费课程页 · 数量文案（{count} 为课程数占位符）",
  "public.courses.empty.title": "免费课程页 · 空态标题",
  "public.courses.empty.description": "免费课程页 · 空态说明",
  ...Object.fromEntries(
    FREE_COURSE_TOPICS.map((t, i) => [
      `public.courses.topic.${t.slug}`,
      `免费课程页 · 专题名称 ${String(i + 1).padStart(2, "0")}（覆盖分类管理中的名称）`,
    ])
  ),
  "public.guide.title": "独立站入门 · 页面主标题",
  "public.guide.description": "独立站入门 · 页面描述",
  "public.guide.section.title": "独立站入门 · 列表标题",
  "public.products.title": "选品知识库 · 页面主标题",
  "public.products.description": "选品知识库 · 页面描述",
  "public.products.section.title": "选品知识库 · 列表标题",
  "public.tutorials.title": "建站教程 · 页面主标题",
  "public.tutorials.description": "建站教程 · 页面描述",
  "public.tutorials.section.title": "建站教程 · 列表标题",
  "public.marketing.title": "营销知识 · 页面主标题",
  "public.marketing.description": "营销知识 · 页面描述",
  "public.marketing.section.title": "营销知识 · 列表标题",
  "public.cases.title": "案例列表 · 页面主标题",
  "public.cases.description": "案例列表 · 页面描述",
  "public.cases.list.title": "案例列表 · 列表区域标题",
  "public.cases.empty.title": "案例列表 · 空状态标题",
  "public.cases.empty.description": "案例列表 · 空状态描述",
  "public.cases.detail.back": "案例详情 · 返回按钮",
  "public.cases.detail.wechat.title": "案例详情 · 文末微信引导标题",
  "public.cases.detail.wechat.description": "案例详情 · 文末微信引导描述",
  "public.cases.detail.wechat.button": "案例详情 · 文末微信引导按钮",
  "public.about.title": "关于春哥页 · 页面主标题",
  "public.about.intro": "关于春哥页 · 页头介绍",
  "public.about.doing.title": "关于春哥页 · 在做什么标题",
  "public.about.doing.p1": "关于春哥页 · 在做什么第一段",
  "public.about.doing.p2": "关于春哥页 · 在做什么第二段",
  "public.about.exp.title": "关于春哥页 · 个人经历标题",
  "public.about.exp.text": "关于春哥页 · 个人经历说明",
  "public.about.philosophy.title": "关于春哥页 · 带教理念标题",
  "public.about.philosophy.item1": "关于春哥页 · 带教理念条目 1",
  "public.about.philosophy.item2": "关于春哥页 · 带教理念条目 2",
  "public.about.philosophy.item3": "关于春哥页 · 带教理念条目 3",
  "public.about.start.title": "关于春哥页 · 从这里开始标题",
  "public.about.start.btn1": "关于春哥页 · 按钮（先看免费课程）",
  "public.about.start.btn2": "关于春哥页 · 按钮（了解成长路线）",
  "public.about.start.btn3": "关于春哥页 · 按钮（了解一对一带教）",
  "public.about.note": "关于春哥页 · 底部补充说明",
  "public.coaching.title": "一对一带教页 · 页面主标题",
  "public.coaching.intro": "一对一带教页 · 页头介绍",
  "public.coaching.compare.title": "一对一带教页 · 带教和买课有什么不同标题",
  "public.coaching.compare.course.title": "一对一带教页 · 对比卡（课程与资料）标题",
  "public.coaching.compare.course.desc": "一对一带教页 · 对比卡（课程与资料）说明",
  "public.coaching.compare.course.li1": "一对一带教页 · 对比卡（课程与资料）条目 1",
  "public.coaching.compare.course.li2": "一对一带教页 · 对比卡（课程与资料）条目 2",
  "public.coaching.compare.course.li3": "一对一带教页 · 对比卡（课程与资料）条目 3",
  "public.coaching.compare.coach.title": "一对一带教页 · 对比卡（带教）标题",
  "public.coaching.compare.coach.desc": "一对一带教页 · 对比卡（带教）说明",
  "public.coaching.compare.coach.item1": "一对一带教页 · 对比卡（带教）条目 1",
  "public.coaching.compare.coach.item2": "一对一带教页 · 对比卡（带教）条目 2",
  "public.coaching.compare.coach.item3": "一对一带教页 · 对比卡（带教）条目 3",
  "public.coaching.compare.coach.item4": "一对一带教页 · 对比卡（带教）条目 4",
  "public.coaching.compare.coach.item5": "一对一带教页 · 对比卡（带教）条目 5",
  "public.coaching.compare.coach.item6": "一对一带教页 · 对比卡（带教）条目 6",
  "public.coaching.steps.title": "一对一带教页 · 带教环节标题",
  "public.coaching.service.1.title": "一对一带教页 · 带教条目 1 名称（用于「带教包含哪些环节」）",
  "public.coaching.service.1.description": "一对一带教页 · 带教条目 1 描述（用于「带教包含哪些环节」）",
  "public.coaching.service.2.title": "一对一带教页 · 带教条目 2 名称（用于「带教包含哪些环节」）",
  "public.coaching.service.2.description": "一对一带教页 · 带教条目 2 描述（用于「带教包含哪些环节」）",
  "public.coaching.service.3.title": "一对一带教页 · 带教条目 3 名称（用于「带教包含哪些环节」）",
  "public.coaching.service.3.description": "一对一带教页 · 带教条目 3 描述（用于「带教包含哪些环节」）",
  "public.coaching.service.4.title": "一对一带教页 · 带教条目 4 名称（用于「带教包含哪些环节」）",
  "public.coaching.service.4.description": "一对一带教页 · 带教条目 4 描述（用于「带教包含哪些环节」）",
  "public.coaching.service.5.title": "一对一带教页 · 带教条目 5 名称（用于「带教包含哪些环节」）",
  "public.coaching.service.5.description": "一对一带教页 · 带教条目 5 描述（用于「带教包含哪些环节」）",
  "public.coaching.service.6.title": "一对一带教页 · 带教条目 6 名称（用于「带教包含哪些环节」）",
  "public.coaching.service.6.description": "一对一带教页 · 带教条目 6 描述（用于「带教包含哪些环节」）",
  "public.coaching.how.title": "一对一带教页 · 带教如何进行标题",
  "public.coaching.how.text": "一对一带教页 · 带教如何进行（整段说明）",
  "public.coaching.notes.title": "一对一带教页 · 需要先了解标题",
  "public.coaching.notes.item1": "一对一带教页 · 需要先了解条目 1",
  "public.coaching.notes.item2": "一对一带教页 · 需要先了解条目 2",
  "public.coaching.notes.item3": "一对一带教页 · 需要先了解条目 3",
  "public.coaching.contact.title": "一对一带教页 · 微信咨询标题",
  "public.coaching.contact.text1": "一对一带教页 · 微信咨询（添加微信）",
  "public.coaching.contact.text2": "一对一带教页 · 微信咨询（说明文字）",
  "public.coaching.contact.copy": "一对一带教页 · 复制微信号按钮",
  "public.coaching.contact.courses": "一对一带教页 · 先看免费课程按钮",
  "member.nav.home": "会员导航 · 会员首页",
  "member.nav.courses": "会员导航 · 图文实战课程",
  "member.nav.product-research": "会员导航 · 产品研究笔记",
  "member.nav.tools": "会员导航 · 网页工具库",
  "member.nav.resources": "会员导航 · 运营资料库",
  "member.nav.updates": "会员导航 · 更新内容",
  "member.nav.back": "会员导航 · 返回公开站",
  "member.home.welcome.title": "会员首页 · 欢迎标题",
  "member.home.welcome.description": "会员首页 · 欢迎描述",
  "member.home.tools.title": "会员首页 · 网页工具库标题",
  "member.home.tools.description": "会员首页 · 网页工具库描述",
  "member.home.resources.title": "会员首页 · 运营资料库标题",
  "member.home.resources.description": "会员首页 · 运营资料库描述",
  "member.courses.title": "会员课程页 · 主标题",
  "member.courses.description": "会员课程页 · 页面描述",
  "member.courses.list.title": "会员课程页 · 列表标题",
  "member.courses.empty.title": "会员课程页 · 空状态标题",
  "member.courses.empty.description": "会员课程页 · 空状态描述",
  "member.courses.detail.back": "会员课程详情 · 返回按钮",
  "member.courses.detail.cta.title": "会员课程详情 · 侧栏引导标题",
  "member.courses.detail.cta.description": "会员课程详情 · 侧栏引导描述",
  "member.courses.detail.cta.button": "会员课程详情 · 侧栏按钮",
  "member.tools.title": "会员工具库 · 主标题",
  "member.tools.description": "会员工具库 · 页面描述",
  "member.tools.section.title": "会员工具库 · 列表标题",
  "member.tools.empty.title": "会员工具库 · 空状态标题",
  "member.tools.empty.description": "会员工具库 · 空状态描述",
  "member.resources.title": "运营资料库 · 主标题",
  "member.resources.description": "运营资料库 · 页面描述",
  "member.resources.download.button": "运营资料库 · 阅读并下载按钮",
  "member.resources.nav.all": "运营资料库 · 全部资料标签",
  "member.resources.search.button": "运营资料库 · 搜索按钮",
  "member.resources.list.title": "运营资料库 · 列表标题",
  "member.resources.detail.more.title": "运营资料库 · 同分类其他资料标题",
  "member.resources.detail.more.all": "运营资料库 · 查看该分类全部资料按钮",
  "member.resources.detail.back": "运营资料库 · 返回本分类资料列表按钮",
  "member.updates.title": "更新内容 · 主标题",
  "member.updates.description": "更新内容 · 页面描述",
  "member.updates.section.title": "更新内容 · 列表标题",
  "member.updates.empty.title": "更新内容 · 空状态标题",
  "member.updates.empty.description": "更新内容 · 空状态描述",
  "member.login.title": "会员登录页 · 欢迎标题",
  "member.login.description": "会员登录页 · 欢迎描述",
  "member.login.input.placeholder": "会员登录页 · 输入框提示文字",
  "member.login.submit.button": "会员登录页 · 提交按钮",
  "member.login.help.text": "会员登录页 · 开通说明",
  "member.aside.badge": "登录页左侧 · Member Only 徽章",
  "member.aside.title": "登录页左侧 · 主标题",
  "member.aside.feature.1": "登录页左侧 · 特色条目 1",
  "member.aside.feature.2": "登录页左侧 · 特色条目 2",
  "member.aside.feature.3": "登录页左侧 · 特色条目 3",
  "member.aside.foot.left": "登录页左侧 · 底部左",
  "member.aside.foot.right": "登录页左侧 · 底部右",
  "member.side.badge": "会员侧栏 · Member Only 徽章",
  "member.side.owner": "会员侧栏 · 付费会员专享提示",
  "member.side.status.vip": "会员侧栏 · VIP会员状态标签",
  "member.side.logout": "会员侧栏 · 退出登录按钮",
  "member.side.contact": "会员侧栏 · 带教咨询联系方式",
  "member.topbar.title": "会员顶栏 · 页面标题",
  "member.product_research.eyebrow": "会员产品研究页 · 顶部小标",
  "member.product_research.title": "会员产品研究页 · 主标题",
  "member.product_research.description": "会员产品研究页 · 主介绍",
  "member.home.hero.eyebrow": "会员首页 · Hero 副标签",
  "member.home.meta.normal": "会员首页 · 会员状态标签",
  "member.home.cta.stage1": "会员首页 · 阶段01 CTA按钮",
  "member.home.cta.courses": "会员首页 · 进入课程中心按钮",
  "member.home.start.title": "会员首页 · 从这里开始板块标题",
  "member.home.start.description": "会员首页 · 从这里开始板块描述",
  "member.home.roadmap.title": "会员首页 · 成长路线板块标题",
  "member.home.roadmap.description": "会员首页 · 成长路线板块描述",
  "member.home.roadmap.all": "会员首页 · 成长路线全部课程按钮",
  "member.home.tools.all": "会员首页 · 常用工具进入工具库按钮",
  "member.home.resources.all": "会员首页 · 学习资料进入资料库按钮",
  "member.home.resources.intro": "会员首页 · 学习资料板块说明",
  "member.home.updates.title": "会员首页 · 最近更新板块标题",
  "member.home.updates.description": "会员首页 · 最近更新板块描述",
  "member.home.updates.all": "会员首页 · 最近更新全部按钮",
  "member.home.coach.title": "会员首页 · coach note 标题",
  "member.home.coach.description": "会员首页 · coach note 描述",
  "member.home.coach.button": "会员首页 · coach note CTA按钮",
  "member.courses.note.title": "会员课程页 · 学习建议标题",
  "member.courses.note.description": "会员课程页 · 学习建议描述",
  "member.courses.other.title": "会员课程页 · 其他课程标题",
  "member.courses.other.description": "会员课程页 · 其他课程描述",
  "member.courses.all.title": "会员课程页 · 全部课程标题（无路线时）",
  "member.courses.all.description": "会员课程页 · 全部课程描述（无路线时）",
  "member.courses.stage.empty": "会员课程页 · 阶段空状态提示",
  "member.courses.search.placeholder": "阶段课程列表 · 搜索框占位文字",
  "member.courses.search.button": "阶段课程列表 · 搜索按钮",
  "member.courses.nav.all": "阶段课程列表 · 全部课程标签",
  "member.courses.pager.prev": "阶段课程列表 · 上一页按钮",
  "member.courses.pager.next": "阶段课程列表 · 下一页按钮",
  "member.courses.stage.count": "阶段课程列表 · 课程数量单位",
  "member.courses.stage.none": "阶段课程列表 · 暂无课程提示",
  "member.courses.detail.404.title": "课程详情 · 404标题",
  "member.courses.detail.404.description": "课程详情 · 404描述",
  "member.courses.detail.unavailable.title": "课程详情 · 未开放标题",
  "member.courses.detail.unavailable.description": "课程详情 · 未开放描述",
  "member.courses.detail.stage.link": "课程详情 · 返回本阶段课程列表",
  "member.courses.detail.body.empty": "课程详情 · 正文为空提示",
  "member.courses.detail.prev": "课程详情 · 上一篇按钮",
  "member.courses.detail.next": "课程详情 · 下一篇按钮",
  "member.courses.detail.more.title": "课程详情 · 同阶段其他课程标题",
  "member.courses.detail.more.all": "课程详情 · 查看该阶段全部课程",
  "member.courses.detail.meta.type": "课程详情 · 类型标签",
  "member.courses.detail.attachment.title": "课程详情 · 附件标题",
  "member.courses.detail.attachment.button": "课程详情 · 下载附件按钮",
  "member.courses.detail.attachment.unavailable": "课程详情 · 附件不可用提示",
  "member.courses.detail.toc.title": "课程详情 · 本篇目录标题",
  "member.courses.detail.chapter.title": "课程详情 · 章节目录标题",
  "member.courses.detail.chapter.prev": "课程详情 · 上一章按钮",
  "member.courses.detail.chapter.next": "课程详情 · 下一章按钮",
  "member.courses.detail.stage.back": "课程详情 · 回到五阶段路线链接",
  "member.courses.detail.goals.title": "课程详情 · 学习目标标题",
  "member.courses.detail.goals.note": "课程详情 · 学习目标说明",
  "member.courses.detail.tasks.title": "课程详情 · 实操任务标题",
  "member.courses.detail.tasks.note": "课程详情 · 实操任务说明",
  "member.courses.detail.tools.title": "课程详情 · 配套工具标题",
  "member.courses.detail.tools.open": "课程详情 · 打开工具按钮",
  "member.courses.detail.resources.title": "课程详情 · 配套学习资料标题",
  "member.courses.detail.resources.unavailable": "课程详情 · 资料整理中提示",
  "member.courses.detail.next.title": "课程详情 · 下一步学习标题",
  "member.courses.detail.next.hint": "课程详情 · 下一步学习提示",
  "member.courses.detail.next.continue": "课程详情 · 继续学习按钮",
  "member.courses.detail.next.note": "课程详情 · 下一步学习说明",
  "member.courses.detail.next.none": "课程详情 · 下一步学习无节点提示",
  "member.app.404.title": "会员中心 · 通用404标题",
  "member.app.404.description": "会员中心 · 通用404描述",
  "member.app.404.button": "会员中心 · 通用404返回首页按钮",
  "admin.nav.overview": "后台导航 · 概览",
  "admin.nav.members": "后台导航 · 会员管理",
  "admin.nav.content": "后台导航 · 课程管理",
  "admin.nav.categories": "后台导航 · 分类管理",
  "admin.nav.tools": "后台导航 · 工具管理",
  "admin.nav.cases": "后台导航 · 案例管理",
  "admin.nav.settings": "后台导航 · 网站设置",
  "admin.nav.audit": "后台导航 · 操作日志",
  "admin.pages.members.title": "后台页面 · 会员管理标题",
  "admin.pages.members.description": "后台页面 · 会员管理描述",
  "admin.pages.content.title": "后台页面 · 课程管理标题",
  "admin.pages.content.description": "后台页面 · 课程管理描述",
  "admin.pages.resources.title": "后台页面 · 资料管理标题",
  "admin.pages.resources.description": "后台页面 · 资料管理描述",
  "admin.pages.tools.title": "后台页面 · 工具管理标题",
  "admin.pages.tools.description": "后台页面 · 工具管理描述",
  "admin.pages.cases.title": "后台页面 · 案例管理标题",
  "admin.pages.cases.description": "后台页面 · 案例管理描述",
  "admin.pages.settings.title": "后台页面 · 网站设置标题",
  "admin.pages.settings.description": "后台页面 · 网站设置描述",
  "admin.pages.audit.title": "后台页面 · 操作日志标题",
  "admin.pages.audit.description": "后台页面 · 操作日志描述",
};

const COPY_GROUPS = [
  { title: "公开网站导航", prefixes: ["public.nav."] },
  { title: "公开网站首页", prefixes: ["public.home."] },
  { title: "免费课程页面", prefixes: ["public.courses."] },
  {
    title: "公开内容栏目页面",
    prefixes: ["public.guide.", "public.products.", "public.tutorials.", "public.marketing."],
  },
  { title: "案例列表与详情", prefixes: ["public.cases."] },
  { title: "关于春哥页面", prefixes: ["public.about."] },
  { title: "一对一带教页面", prefixes: ["public.coaching."] },
  { title: "产品研究介绍页", prefixes: ["public.product_research."] },
  { title: "会员中心通用壳", prefixes: ["member.side.", "member.topbar.", "member.app."] },
  { title: "会员中心产品研究页", prefixes: ["member.product_research."] },
  { title: "会员中心导航", prefixes: ["member.nav."] },
  { title: "会员中心首页", prefixes: ["member.home."] },
  { title: "会员课程页面", prefixes: ["member.courses."] },
  { title: "会员工具库", prefixes: ["member.tools."] },
  { title: "运营资料库", prefixes: ["member.resources."] },
  { title: "更新内容", prefixes: ["member.updates."] },
  { title: "会员登录页", prefixes: ["member.login.", "member.aside."] },
  { title: "管理员后台导航", prefixes: ["admin.nav."] },
  { title: "管理员后台页面", prefixes: ["admin.pages."] },
];

function copyFormGroups(copy) {
  return COPY_GROUPS.map((g) => {
    const keys = COPY_KEYS.filter(
      (k) => !COPY_MANAGED_KEYS.has(k) && g.prefixes.some((p) => k.startsWith(p))
    );
    const rows = keys
      .map((k) => {
        const value = escapeHtml(copy[k] || "");
        const def = escapeHtml(COPY_DEFAULT[k] || "");
        // placeholder 属性中的换行会被折叠，统一换成空格，避免源码里出现断行
        const defAttr = def.replace(/\s*\r?\n\s*/g, " ");
        const maxLen = copyMaxLen(k);
        const isLong = maxLen > COPY_MAX_LEN;
        const isTextarea =
          isLong || k.includes(".description") || k.includes(".intro") || k.includes(".help.text");
        // 微信二维码：复用现有图片上传能力，提供地址输入、上传、预览与清空
        if (k === "public.home.wechat.qr") {
          const preview = copy[k] || "";
          return `<div class="a-field a-copy-field a-qr-field" data-key="${k}">
          <span>${escapeHtml(COPY_LABELS[k] || k)}<small class="a-hint" style="margin-left:6px;">key: ${k}</small></span>
          <input name="${k}" maxlength="${maxLen}" value="${value}" placeholder="/media/xxx.png 或 https://…" autocomplete="off">
          <span class="a-qr-tools">
            <button class="btn btn-ghost btn-sm" type="button" data-qr-upload>上传二维码图片</button>
            <button class="btn btn-ghost btn-sm" type="button" data-qr-clear>清空</button>
            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" data-qr-file hidden>
          </span>
          <span class="a-qr-preview" data-qr-preview${preview ? "" : " hidden"}><img src="${value}" alt="当前微信二维码预览"></span>
          <small class="a-hint">支持 JPG / PNG / WebP / GIF，单张不超过 5 MB。上传成功后自动填入地址，保存文案后首页生效；留空则首页不展示二维码。</small>
        </div>`;
        }
        const control = isTextarea
          ? `<textarea name="${k}" rows="${isLong ? 4 : 2}" maxlength="${maxLen}" placeholder="${defAttr}">${value}</textarea>`
          : `<input name="${k}" maxlength="${maxLen}" value="${value}" placeholder="${defAttr}">`;
        return `<label class="a-field a-copy-field" data-key="${k}">
          <span>${escapeHtml(COPY_LABELS[k] || k)}<small class="a-hint" style="margin-left:6px;">key: ${k}</small></span>
          ${control}
          <small class="a-hint">默认：${def}　·　最多 ${maxLen} 字</small>
        </label>`;
      })
      .join("");
    // 使用 <details> 折叠分组，配置项较多时避免页面过长；默认全部折叠，需要时再点开
    return `<details class="a-copy-group">
      <summary><span>${g.title}</span><small class="a-hint">${keys.length} 项</small></summary>
      <div class="a-form-grid">${rows}</div>
      <div class="a-copy-group-foot">
        <span class="a-hint">修改本组后点保存，整页文案一起提交生效。</span>
        <button class="btn btn-primary btn-sm" type="submit">保存本组文案</button>
      </div>
    </details>`;
  }).join("");
}

/** 后台各管理页标题下的总量统计 */
async function loadAdminCounts(env) {
  const row = await env.DB.prepare(`
    SELECT
      (SELECT COUNT(*) FROM contents WHERE content_scope = 'member_course' AND status != 'deleted') AS member_courses,
      (SELECT COUNT(*) FROM contents WHERE content_scope = 'member_course' AND status = 'published') AS member_courses_published,
      (SELECT COUNT(*) FROM contents WHERE content_scope = 'free_course' AND status != 'deleted') AS free_courses,
      (SELECT COUNT(*) FROM contents WHERE content_scope = 'free_course' AND status = 'published') AS free_courses_published,
      (SELECT COUNT(*) FROM contents WHERE content_scope = 'product_notes' AND status != 'deleted') AS product_notes,
      (SELECT COUNT(*) FROM contents WHERE content_scope = 'product_notes' AND status = 'published') AS product_notes_published,
      (SELECT COUNT(*) FROM resources WHERE status != 'deleted') AS resources,
      (SELECT COUNT(*) FROM resources WHERE status = 'published') AS resources_published,
      (SELECT COUNT(*) FROM resources WHERE status != 'deleted' AND file_key IS NOT NULL) AS resource_files,
      (SELECT COUNT(*) FROM tools WHERE status != 'deleted') AS tools,
      (SELECT COUNT(*) FROM tools WHERE status = 'published') AS tools_published,
      (SELECT COUNT(*) FROM cases) AS cases,
      (SELECT COUNT(*) FROM cases WHERE status = 'published') AS cases_published,
      (SELECT COUNT(*) FROM members WHERE deleted_at IS NULL) AS members,
      (SELECT COUNT(*) FROM members WHERE deleted_at IS NULL AND status = 'active') AS members_active,
      (SELECT COUNT(*) FROM content_categories) AS categories
  `).first();
  return row || {};
}

async function handleAdminPage(request, env, url, admin) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const path = url.pathname;
  const stats = await loadAdminCounts(env);
  const pages = {
    "/admin/": { title: "后台概览", active: "overview", page: "overview", body: adminOverviewBody() },
    "/admin/members/": { title: "会员管理", active: "members", page: "members", body: adminMembersBody(stats) },
    "/admin/content/": { title: "图文实战课程", active: "content", page: "content", body: "" },
    "/admin/free-courses/": { title: "首页免费课程", active: "free-courses", page: "free-courses", body: "" },
    "/admin/product-notes/": { title: "产品研究笔记", active: "product-notes", page: "product-notes", body: "" },
    "/admin/categories/": { title: "课程分类", active: "categories", page: "categories", body: adminCategoriesBody(stats) },
    "/admin/resources/": { title: "运营资料库", active: "resources", page: "resources", body: adminResourcesBody(stats) },
    "/admin/tools/": { title: "工具管理", active: "tools", page: "tools", body: adminToolsBody(stats) },
    "/admin/cases/": { title: "案例管理", active: "cases", page: "cases", body: adminCasesBody(stats) },
    "/admin/settings/": { title: "网站设置", active: "settings", page: "settings", body: "" },
    "/admin/audit/": { title: "操作日志", active: "audit", page: "audit", body: adminAuditBody() },
  };
  if (path === "/admin/settings/") pages[path].body = adminSettingsBody(await loadSite(env), await loadCopy(env), await loadRoadmapData(env, request));
  if (path === "/admin/content/") {
    pages[path].body = adminContentBody({
      scope: MEMBER_COURSE_SCOPE,
      categories: await loadMemberStageCategories(env),
      stats,
    });
  }
  if (path === "/admin/free-courses/") {
    pages[path].body = adminContentBody({
      scope: FREE_COURSE_SCOPE,
      categories: await loadFreeCourseCategories(env),
      topics: await loadFreeCourseTopics(env),
      stats,
    });
  }
  if (path === "/admin/product-notes/") {
    pages[path].body = adminContentBody({
      scope: PRODUCT_NOTES_SCOPE,
      categories: [],
      topics: [],
      stats,
      productNotes: true,
    });
  }
  const page = pages[path];
  if (!page) {
    return new Response(
      adminShell({ title: "页面不存在", active: "", admin, page: "notfound", body: `<div class="a-page-head"><h1>页面不存在</h1></div><a class="btn btn-primary" href="/admin/">返回后台首页</a>` }),
      { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", ...BASE_HEADERS } }
    );
  }
  return new Response(adminShell({ ...page, admin }), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
  });
}

/* --------------------------- 数据查询 --------------------------- */

async function loadCourseData(env) {
  const cats = (await env.DB.prepare(
    "SELECT id, name, slug, description, sort_order FROM content_categories WHERE type = 'course' AND status = 'active' ORDER BY sort_order, id"
  ).all()).results || [];
  const items = (await env.DB.prepare(
    `SELECT c.id, c.title, c.slug, c.excerpt, c.cover_image, c.access_level, c.content_scope,
            c.sort_order, c.lesson_no, c.published_at, c.updated_at, c.category_id, cat.slug AS category_slug
       FROM contents c LEFT JOIN content_categories cat ON cat.id = c.category_id
      WHERE c.status = 'published'
      ORDER BY cat.slug, c.lesson_no, c.sort_order, c.id`
  ).all()).results || [];
  const grouped = new Map();
  for (const item of items) {
    const key = item.category_id;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  }
  return { cats, items, grouped };
}

/** 校验分类是否属于四固定免费课程分类；返回 { id, slug, name, navCategory } 或 null */
async function resolveFreeCourseCategory(env, categoryId) {
  if (categoryId === null || categoryId === undefined || categoryId === "") return null;
  const id = asInt(categoryId, -1);
  if (id < 1) return null;
  const row = await env.DB.prepare(
    "SELECT id, slug, name FROM content_categories WHERE id = ? AND type = 'course' AND status = 'active'"
  )
    .bind(id)
    .first();
  if (!row) return null;
  const cfg = findFreeCourseCategoryBySlug(row.slug);
  if (!cfg) return null;
  return { id: row.id, slug: row.slug, name: (row.name && String(row.name).trim()) || cfg.name, navCategory: cfg.navCategory };
}

/** 首页免费课程四分类（按共享配置顺序，附带数据库 id） */
async function loadFreeCourseCategories(env) {
  const placeholders = FREE_COURSE_CATEGORY_SLUGS.map(() => "?").join(",");
  const rows =
    (
      await env.DB.prepare(
        `SELECT id, slug, name, sort_order FROM content_categories WHERE slug IN (${placeholders})`
      )
        .bind(...FREE_COURSE_CATEGORY_SLUGS)
        .all()
    ).results || [];
  return orderFreeCourseCategories(rows);
}

/** 免费课程专题分类（13 个，含后台已维护的名称/介绍/排序） */
async function loadFreeCourseTopics(env) {
  return (
    (
      await env.DB.prepare(
        `SELECT id, slug, name, description, sort_order, status
           FROM content_categories WHERE type = 'topic' AND status = 'active'
          ORDER BY sort_order, id`
      ).all()
    ).results || []
  );
}

/** 校验多选关联分类：只允许四个固定免费课程分类与启用中的专题分类 */
async function resolveFreeCourseLinkIds(env, ids) {
  const cleaned = [...new Set(ids.map((v) => asInt(v, 0)).filter((v) => v > 0))];
  if (!cleaned.length) return { ok: true, ids: [] };
  const placeholders = cleaned.map(() => "?").join(",");
  const rows =
    (
      await env.DB.prepare(
        `SELECT id, slug, type FROM content_categories WHERE id IN (${placeholders}) AND status = 'active'`
      )
        .bind(...cleaned)
        .all()
    ).results || [];
  const valid = rows.filter(
    (row) =>
      row.type === "topic" || (row.type === "course" && FREE_COURSE_CATEGORY_SLUGS.includes(String(row.slug || "")))
  );
  if (valid.length !== cleaned.length) return { ok: false, ids: [] };
  return { ok: true, ids: cleaned };
}

/** 从多选关联里取第一个固定课程分类，作为内容的主分类（用于卡片标签、相关推荐等兼容字段） */
async function resolvePrimaryCategoryFromLinks(env, ids) {
  if (!Array.isArray(ids) || !ids.length) return null;
  const placeholders = ids.map(() => "?").join(",");
  const rows =
    (
      await env.DB.prepare(
        `SELECT id, slug, type FROM content_categories WHERE id IN (${placeholders}) AND status = 'active'`
      )
        .bind(...ids)
        .all()
    ).results || [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const id of ids) {
    const row = byId.get(Number(id));
    if (row && row.type === "course" && FREE_COURSE_CATEGORY_SLUGS.includes(String(row.slug || ""))) {
      return resolveFreeCourseCategory(env, id);
    }
  }
  return null;
}

/** 重建一篇文章的分类关联（先删后插，保持提交顺序） */
async function replaceContentCategoryLinks(db, contentId, categoryIds) {
  await db.prepare("DELETE FROM content_category_links WHERE content_id = ?").bind(contentId).run();
  if (!categoryIds.length) return;
  const now = nowIso();
  const stmt = db.prepare(
    "INSERT INTO content_category_links (content_id, category_id, sort_order, created_at) VALUES (?, ?, ?, ?)"
  );
  for (let i = 0; i < categoryIds.length; i++) {
    await stmt.bind(contentId, categoryIds[i], i + 1, now).run();
  }
}

/** 校验分类是否属于五阶段固定分类；返回 { id, slug, number, name, label } 或 null */
async function resolveMemberStageCategory(env, categoryId) {
  if (categoryId === null || categoryId === undefined || categoryId === "") return null;
  const id = asInt(categoryId, -1);
  if (id < 1) return null;
  const row = await env.DB.prepare(
    "SELECT id, slug, name FROM content_categories WHERE id = ? AND type = 'course' AND status = 'active'"
  )
    .bind(id)
    .first();
  if (!row) return null;
  const cfg = findMemberStageBySlug(row.slug);
  if (!cfg) return null;
  const name = (row.name && String(row.name).trim()) || cfg.name;
  return { id: row.id, slug: row.slug, number: cfg.number, name, label: `${cfg.number} ${name}` };
}

/** 五阶段固定分类（按共享配置顺序，附带数据库 id） */
async function loadMemberStageCategories(env) {
  const placeholders = MEMBER_STAGE_CATEGORY_SLUGS.map(() => "?").join(",");
  const rows =
    (
      await env.DB.prepare(
        `SELECT id, slug, name, sort_order FROM content_categories WHERE slug IN (${placeholders})`
      )
        .bind(...MEMBER_STAGE_CATEGORY_SLUGS)
        .all()
    ).results || [];
  return orderMemberStageCategories(rows);
}

/** 按分类 slug 取阶段展示名（用于后台列表「所属阶段」列） */
function memberStageLabelBySlug(slug) {
  const cfg = findMemberStageBySlug(slug);
  return cfg ? cfg.label : "未归阶段";
}

/** 校验分类是否属于运营资料库六个固定分类；返回 { id, slug, number, name, label } 或 null */
async function resolveResourceLibraryCategory(env, categoryId) {
  if (categoryId === null || categoryId === undefined || categoryId === "") return null;
  const id = asInt(categoryId, -1);
  if (id < 1) return null;
  const row = await env.DB.prepare(
    "SELECT id, slug, name FROM content_categories WHERE id = ? AND type = 'resource' AND status = 'active'"
  )
    .bind(id)
    .first();
  if (!row) return null;
  const cfg = findResourceLibraryCategoryBySlug(row.slug);
  if (!cfg) return null;
  const name = (row.name && String(row.name).trim()) || cfg.name;
  return { id: row.id, slug: row.slug, number: cfg.number, name, label: `${cfg.number} ${name}` };
}

/** 运营资料库六个固定分类（按共享配置顺序，附带数据库 id） */
async function loadResourceLibraryCategories(env) {
  const placeholders = RESOURCE_LIBRARY_CATEGORY_SLUGS.map(() => "?").join(",");
  const rows =
    (
      await env.DB.prepare(
        `SELECT id, slug, name, sort_order FROM content_categories WHERE slug IN (${placeholders})`
      )
        .bind(...RESOURCE_LIBRARY_CATEGORY_SLUGS)
        .all()
    ).results || [];
  return orderResourceLibraryCategories(rows);
}

/** 按分类 slug 取资料库分类展示名（用于后台列表与前台分组） */
function resourceLibraryLabelBySlug(slug) {
  const cfg = findResourceLibraryCategoryBySlug(slug);
  return cfg ? cfg.label : null;
}

async function loadPublishedTools(env) {
  const rows = await env.DB.prepare(
    "SELECT id, name, slug, intro, usage_text, entry_url, access_level, updated_at FROM tools WHERE status = 'published' ORDER BY sort_order, id"
  ).all();
  return rows.results || [];
}

async function loadPublishedResources(env, slugs) {
  let sql = `SELECT r.*, c.name AS category_name, c.slug AS category_slug
               FROM resources r LEFT JOIN content_categories c ON c.id = r.category_id
              WHERE r.status = 'published'`;
  const params = [];
  if (slugs && slugs.length) {
    sql += ` AND c.slug IN (${slugs.map(() => "?").join(",")})`;
    params.push(...slugs);
  }
  sql += " ORDER BY c.sort_order, r.sort_order, r.id";
  const rows = await env.DB.prepare(sql).bind(...params).all();
  return rows.results || [];
}

/* --------------------------- 页面内容 --------------------------- */

/* --------------------------- 会员学习首页（第四阶段子任务 3） --------------------------- */

/**
 * 成长路线数据：静态 roadmap.json 为底板，settings 中的 roadmap_json 只覆盖
 * 阶段名称/简述与要点名称/说明，其余字段（goal/outcome/deliverables/order/visible 等）保持静态值。
 * 任何异常都回退静态数据，避免影响首页与会员中心渲染。
 */
async function loadRoadmapData(env, request) {
  let base = null;
  try {
    const text = await fetchAssetText(env, request, "/data/roadmap.json");
    if (!text) return null;
    const data = JSON.parse(text);
    if (data && Array.isArray(data.stages)) base = data;
  } catch {
    return null;
  }
  if (!base) return null;

  let override = null;
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind("roadmap_json").first();
    const raw = row && typeof row.value === "string" ? row.value.trim() : "";
    if (raw) {
      const data = JSON.parse(raw);
      if (data && Array.isArray(data.stages)) override = data;
    }
  } catch {
    override = null;
  }
  if (!override) return base;

  const stages = base.stages.map((stage) => {
    const patch = override.stages.find((s) => s && String(s.id) === String(stage.id));
    if (!patch) return stage;
    const merged = { ...stage };
    if (typeof patch.name === "string" && patch.name.trim()) {
      merged.name = patch.name.trim();
      // 会员中心阶段标题优先取 member_name，同步覆盖以保证两处展示一致
      if (Object.prototype.hasOwnProperty.call(stage, "member_name")) merged.member_name = merged.name;
    }
    if (typeof patch.summary === "string") merged.summary = patch.summary.trim();
    // 可选内容链接由后台维护，未配置时保持为空（首页不渲染链接）
    if (typeof patch.link === "string") merged.link = patch.link.trim();
    if (typeof patch.link_label === "string") merged.link_label = patch.link_label.trim();
    const topics = Array.isArray(stage.topics) ? stage.topics : [];
    const topicPatches = Array.isArray(patch.topics) ? patch.topics : [];
    merged.topics = topics.map((topic) => {
      const topicPatch = topicPatches.find((t) => t && String(t.id) === String(topic.id));
      if (!topicPatch) return topic;
      const item = { ...topic };
      if (typeof topicPatch.name === "string" && topicPatch.name.trim()) item.name = topicPatch.name.trim();
      if (typeof topicPatch.description === "string") item.description = topicPatch.description.trim();
      return item;
    });
    return merged;
  });
  return { ...base, stages };
}

async function loadRoadmapConfig(env, request) {
  return await loadRoadmapData(env, request);
}

/**
 * 五阶段分类改名后同步写入 settings.roadmap_json 的名称覆盖，
 * 让「网站设置 → 成长路线」与「课程分类管理」保持同一份阶段名称。
 */
async function syncStageNameToRoadmap(env, stageSlug, name) {
  const cfg = findMemberStageBySlug(stageSlug);
  if (!cfg) return;
  const stageId = `s${Number(cfg.number)}`;
  let stages = [];
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind("roadmap_json").first();
    const raw = row && typeof row.value === "string" ? row.value.trim() : "";
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.stages)) stages = parsed.stages;
    }
  } catch {
    stages = [];
  }
  const patch = stages.find((s) => s && String(s.id) === stageId);
  if (patch) {
    patch.name = name;
  } else {
    stages.push({ id: stageId, name });
  }
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  )
    .bind("roadmap_json", JSON.stringify({ stages }), nowIso())
    .run();
}

/** 阶段基础信息全部来自配置；配置不可用时返回空数组，由页面显示降级提示 */
function memberStageList(roadmap) {
  const raw = roadmap && Array.isArray(roadmap.stages) ? roadmap.stages : [];
  return raw
    .filter((s) => s && s.visible !== false)
    .slice()
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
    .map((s, i) => ({
      id: String(s.id || `stage-${i + 1}`),
      number: String(s.number || String(i + 1).padStart(2, "0")),
      title: String(s.member_name || s.name || ""),
      summary: String(s.summary || ""),
      goal: String(s.goal || ""),
      description: String(s.description || ""),
      outcome: String(s.outcome || ""),
      deliverables: Array.isArray(s.deliverables) ? s.deliverables.map((d) => String(d)) : [],
    }))
    .filter((s) => s.title);
}

// 阶段内课程：以课程所属阶段分类（content_categories.slug = stage-0N）为准，按现有排序展示
function stageCategorySlug(stage) {
  const cfg = findMemberStageByNumber(stage && stage.number);
  return cfg ? cfg.slug : null;
}

function resolvedStageCourses(stage, items) {
  const slug = stageCategorySlug(stage);
  if (!slug) return [];
  return items.filter((it) => it.category_slug === slug);
}

// 按课程所属阶段分类反查阶段配置（未归阶段返回 null）
function stageOfCourse(stages, item) {
  return (stages || []).find((s) => stageCategorySlug(s) === item.category_slug) || null;
}

// 阶段卡片：编号、阶段名称、业务说明、最近更新的 4 门课程、已发布课程数量、进入阶段课程列表
function stageCardHtml(stage, items) {
  const courses = resolvedStageCourses(stage, items);
  // 阶段下最多展示 4 门，按 lesson_no 升序（与阶段课程列表一致）
  const topCourses = courses.slice(0, 4);
  const listHref = `/member/app/courses/?stage=${encodeURIComponent(stage.number)}`;
  return `<div class="m-stage m-stage-card" id="stage-${escapeHtml(stage.number)}">
  <span class="m-stage-num" aria-hidden="true">${escapeHtml(stage.number)}</span>
  <div class="m-stage-body">
    <h3><a class="m-stage-name" href="${listHref}"><span class="m-stage-no">阶段 ${escapeHtml(stage.number)}</span>${escapeHtml(
      stage.title
    )}</a></h3>
    ${stage.summary ? `<p class="m-stage-desc">${escapeHtml(stage.summary)}</p>` : ""}
    ${
      topCourses.length
        ? `<ul class="m-stage-courses">${topCourses
            .map(
              (it) =>
                `<li><a href="/member/app/courses/${escapeHtml(it.slug)}">${escapeHtml(it.title)}</a>${
                  it.updated_at ? `<span class="m-stage-course-date">更新 ${formatDate(it.updated_at)}</span>` : ""
                }</li>`
            )
            .join("")}</ul>`
        : ""
    }
    <span class="m-stage-count">${
      courses.length
        ? `<a href="${listHref}">共 <b>${courses.length}</b> <span data-copy="member.courses.stage.count">门课程</span></a>`
        : `<span data-copy="member.courses.stage.none">暂无课程</span>`
    }</span>
  </div>
  <a class="m-stage-go" href="${listHref}" aria-label="查看阶段 ${escapeHtml(stage.number)} 全部课程">→</a>
</div>`;
}

// 课程卡片：整卡可点击；只显示真实存在的标题、阶段、更新时间、封面
function courseCardHtml(item, stage) {
  const stageText = stage ? `阶段 ${stage.number} · ${stage.title}` : "未归阶段";
  const cover = item.cover_image
    ? `<img class="m-res-cover" src="${escapeHtml(item.cover_image)}" alt="" loading="lazy">`
    : "";
  const updated = item.updated_at ? `<span>更新 ${formatDate(item.updated_at)}</span>` : "";
  return `<a class="m-res m-res-course" href="/member/app/courses/${escapeHtml(item.slug)}">
  ${cover}
  <div class="m-res-main">
    <h3>${escapeHtml(item.title)}</h3>
    ${item.excerpt ? `<p>${escapeHtml(item.excerpt)}</p>` : ""}
    <div class="m-res-meta"><span>${escapeHtml(stageText)}</span>${updated}</div>
  </div>
  <span class="m-res-go">进入学习</span>
</a>`;
}

function toolCardHtml(tool, stageNumbers) {
  const chips = stageNumbers.length
    ? stageNumbers.map((n) => `<span class="m-chip">阶段 ${escapeHtml(n)}</span>`).join("")
    : `<span class="m-chip">通用</span>`;
  return `<a class="m-tool-card" href="${escapeHtml(tool.entry_url)}">
  <span class="m-tool-name">${escapeHtml(tool.name)}</span>
  <span class="m-tool-desc">${escapeHtml(tool.intro || "打开工具直接使用。")}</span>
  <span class="m-tool-chips">${chips}</span>
</a>`;
}

// 更新流：图文实战课程 + 运营资料库已发布内容，统一按真实更新时间倒序
async function loadUpdateEntries(env, stages, items) {
  const entries = [];
  for (const course of memberCourseItems(items)) {
    if (!course.updated_at) continue;
    const stage = stageOfCourse(stages, course);
    entries.push({
      title: course.title,
      updated_at: course.updated_at,
      lesson_no: Number(course.lesson_no) || 0,
      href: `/member/app/courses/${escapeHtml(course.slug)}`,
      label: stage ? `阶段 ${stage.number} · ${stage.title}` : "未归阶段",
      isFile: false,
    });
  }
  const rows =
    (
      await env.DB.prepare(
        `SELECT r.title, r.slug, r.updated_at, r.file_key, c.slug AS category_slug, c.name AS category_name
           FROM resources r LEFT JOIN content_categories c ON c.id = r.category_id
          WHERE r.status = 'published'`
      ).all()
    ).results || [];
  for (const row of rows) {
    const catCfg = findResourceLibraryCategoryBySlug(row.category_slug);
    if (!catCfg || !row.updated_at) continue;
    entries.push({
      title: row.title,
      updated_at: row.updated_at,
      lesson_no: 0,
      href: `/member/app/resources/${escapeHtml(row.slug)}`,
      label: (row.category_name && String(row.category_name).trim()) || catCfg.name,
      isFile: Boolean(row.file_key),
    });
  }
  // 会员课程按 lesson_no 升序；运营资料库无 lesson_no，排在最后，组内均按更新时间倒序
  return entries.sort((a, b) => {
    if (a.lesson_no !== b.lesson_no) return a.lesson_no - b.lesson_no;
    return String(b.updated_at).localeCompare(String(a.updated_at));
  });
}

// ============================================================
// 春哥的产品研究笔记 · 会员列表/详情渲染
// ============================================================
async function renderMemberProductNotesList(env, member) {
  const rows = (
    await env.DB.prepare(
      `SELECT c.id, c.title, c.slug, c.excerpt, c.cover_image, c.published_at, c.updated_at, c.nav_category
         FROM contents c
        WHERE c.content_scope = ? AND c.status = 'published' AND c.access_level = 'member'
        ORDER BY COALESCE(c.published_at, c.updated_at) DESC, c.id DESC
        LIMIT 200`
    )
      .bind(PRODUCT_NOTES_SCOPE)
      .all()
  ).results || [];

  const pnLock = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="10" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg>`;
  const pnCover = (row, cls) =>
    row.cover_image
      ? `<div class="${cls}"><img src="${escapeHtml(row.cover_image)}" alt="${escapeHtml(row.title)}" loading="lazy"></div>`
      : `<div class="${cls} pn-cover-empty"><svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="10" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg></div>`;
  const pnTags = (row) => {
    const nav = parseNoteNav(row.nav_category);
    return [nav.market, nav.category]
      .filter(Boolean)
      .map((t) => `<span class="pn-chip">${escapeHtml(t)}</span>`)
      .join("");
  };

  const [featured, ...restRows] = rows;
  const featuredHref = featured ? `/member/app/product-research/${escapeHtml(featured.slug)}` : "";
  const featuredHtml = featured
    ? `<a class="pn-featured" href="${featuredHref}">
    ${pnCover(featured, "pn-featured-media")}
    <div class="pn-featured-body">
      <div class="pn-meta-row">${pnTags(featured)}<span class="pn-date">${shortDate(featured.published_at || featured.updated_at)}</span></div>
      <h2 class="pn-featured-title">${escapeHtml(featured.title)}</h2>
      <p class="pn-featured-excerpt">${escapeHtml(featured.excerpt || "")}</p>
      <div class="pn-featured-foot">
        <span class="pn-lock">${pnLock}会员专享全文</span>
        <span class="pn-read">阅读全文 →</span>
      </div>
    </div>
  </a>`
    : "";

  const restHtml = restRows.length
    ? `<div class="pn-grid">${restRows
        .map(
          (row) => `<a class="pn-card" href="/member/app/product-research/${escapeHtml(row.slug)}">
    ${pnCover(row, "pn-card-cover")}
    <div class="pn-card-body">
      <div class="pn-meta-row">${pnTags(row)}<span class="pn-date">${shortDate(row.published_at || row.updated_at)}</span></div>
      <h3 class="pn-card-title">${escapeHtml(row.title)}</h3>
      <p class="pn-card-excerpt">${escapeHtml(row.excerpt || "")}</p>
    </div>
  </a>`
        )
        .join("")}</div>`
    : "";

  const cards = rows.length
    ? `${featuredHtml}${restHtml}`
    : `<div class="m-note"><span class="m-note-ico" aria-hidden="true">i</span><div><b>暂无已发布的研究笔记。</b>春哥会持续更新，发布后会出现在这里。</div></div>`;

  const latestDate = rows.length ? shortDate(rows[0].published_at || rows[0].updated_at) : "";
  const statsLine = rows.length
    ? `<p class="pn-stats">共 ${rows.length} 篇 · 最近更新 ${latestDate}</p>`
    : "";

  return memberShell({
    title: "产品研究笔记",
    active: "product-research",
    member,
    body: `
<div class="m-hero m-hero-compact">
  <span class="m-eyebrow" data-copy="member.product_research.eyebrow">Member Only / 产品研究笔记</span>
  <h1 data-copy="member.product_research.title">春哥的产品研究笔记</h1>
  <p class="m-hero-lead" data-copy="member.product_research.description">我持续研究自己感兴趣、曾经考虑经营的海外产品方向，从市场需求、竞品分析到产品筛选与商业可行性判断，把真正有价值的研究成果分享给会员。我负责研究和筛选，你负责选择和执行。</p>
  ${statsLine}
</div>
<section class="m-section">
  ${cards}
</section>`,
  });
}

async function renderMemberProductNoteDetail(env, member, slug) {
  const row = await env.DB.prepare(
    `SELECT * FROM contents WHERE slug = ? AND content_scope = ? AND status = 'published' AND access_level = 'member'`
  )
    .bind(slug, PRODUCT_NOTES_SCOPE)
    .first();

  if (!row) {
    return {
      status: 404,
      html: memberShell({
        title: "研究笔记不存在",
        active: "product-research",
        member,
        body: `<div class="m-note"><span class="m-note-ico" aria-hidden="true">!</span><div><b>研究笔记不存在或已下架。</b><p><a class="btn btn-ghost" href="/member/app/product-research/">返回研究笔记列表</a></p></div></div>`,
      }),
    };
  }

  const date = shortDate(row.published_at || row.updated_at);
  const cover = row.cover_image
    ? `<div class="pn-detail-cover"><img src="${escapeHtml(row.cover_image)}" alt="${escapeHtml(row.title)}"></div>`
    : "";
  const bodyHtml = row.content_format === "html" ? row.body : renderMarkdown(row.body);

  return {
    status: 200,
    html: memberShell({
      title: row.title,
      active: "product-research",
      member,
      body: `
<article class="pn-detail">
  <nav class="pn-breadcrumb"><a href="/member/app/product-research/">← 返回研究笔记列表</a></nav>
  <header class="pn-detail-head">
    <span class="pn-detail-kicker">Member Only · ${date}</span>
    <h1>${escapeHtml(row.title)}</h1>
  </header>
  ${cover}
  <div class="prose pn-detail-body">${bodyHtml}</div>
  <div class="pn-detail-foot">
    <a class="btn btn-ghost" href="/member/app/product-research/">← 返回研究笔记列表</a>
  </div>
</article>`,
    }),
  };
}

async function renderMemberHome(env, request, member) {
  const { items } = await loadCourseData(env);
  const tools = await loadPublishedTools(env);
  const roadmap = await loadRoadmapConfig(env, request);
  const stages = memberStageList(roadmap);

  // 会员中心只展示会员专属课程；测试/验收费课程与免费课程均不进入展示
  const memberItems = memberCourseItems(items);

  // 产品研究笔记：仅统计已发布数量（草稿与下架不计入）
  const productNotesRow = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM contents WHERE content_scope = ? AND status = 'published'"
  )
    .bind(PRODUCT_NOTES_SCOPE)
    .first();
  const productNotesCount = Number((productNotesRow && productNotesRow.cnt) || 0);

  // 最近更新：图文实战课程 + 运营资料库已发布内容，按真实更新时间倒序，首页最多 5 条，同一日期只显示一次
  const latest = (await loadUpdateEntries(env, stages, items)).slice(0, 5);

  const latestGroups = [];
  for (const item of latest) {
    const date = shortDate(item.updated_at);
    let group = latestGroups.find((g) => g.date === date);
    if (!group) {
      group = { date, rows: [] };
      latestGroups.push(group);
    }
    group.rows.push(`<div class="m-update">
  <div class="m-update-main">
    <a class="m-update-title" href="${item.href}">${escapeHtml(item.title)}</a>
    <div class="m-row-title" style="gap:6px;margin-top:4px;"><span class="m-tag soon">${escapeHtml(item.label)}</span>${
      item.isFile ? `<span class="m-tag new">包含文件资料</span>` : ""
    }</div>
  </div>
</div>`);
  }
  const latestRows = latestGroups
    .map(
      (g) =>
        `<div class="m-update-group"><div class="m-update-date">${escapeHtml(g.date)}</div><div class="m-update-rows">${g.rows.join("")}</div></div>`
    )
    .join("");

  // 五阶段路线：只展示阶段编号、名称、说明、已发布课程数量与进入入口
  const stageCards = stages.length
    ? `<div class="m-stages">${stages.map((s) => stageCardHtml(s, memberItems)).join("")}</div>`
    : `<div class="m-note"><span class="m-note-ico" aria-hidden="true">i</span><div><b>学习路线配置暂时不可用：</b>你仍可以直接进入课程中心、工具库与学习资料继续学习。</div></div>`;

  // 从这里开始：直接进入对应阶段的课程列表
  const guideCards = MEMBER_GUIDE_CARDS.map(
    (card) => `<a class="m-guide-card" href="/member/app/courses/?stage=${encodeURIComponent(
      (stages.find((s) => `stage-${s.number}` === card.anchor) || {}).number || ""
    )}">
    <span class="m-guide-kicker">${escapeHtml(card.kicker)}</span>
    <span class="m-guide-title">${escapeHtml(card.title)}</span>
    <span class="m-guide-desc">${escapeHtml(card.desc)}</span>
    <span class="m-guide-foot">进入阶段 ${escapeHtml(
      (stages.find((s) => `stage-${s.number}` === card.anchor) || {}).number || ""
    )} →</span>
  </a>`
  ).join("");

  // 常用工具：每个工具只渲染一张卡，阶段以标签展示
  const toolStageNumbers = new Map();
  for (const stage of stages) {
    for (const slug of (MEMBER_STAGE_MAP[stage.id] || {}).tools || []) {
      if (!toolStageNumbers.has(slug)) toolStageNumbers.set(slug, []);
      toolStageNumbers.get(slug).push(stage.number);
    }
  }
  const toolCards = tools
    .map((t) => toolCardHtml(t, toolStageNumbers.get(t.slug) || []))
    .join("");

  // 学习资料板块：真实分类与已发布资料数量（六固定分类内的资料）
  const libraryCategories = await loadResourceLibraryCategories(env);
  const libraryRows =
    (
      await env.DB.prepare(
        `SELECT r.file_key, c.slug AS category_slug
           FROM resources r JOIN content_categories c ON c.id = r.category_id
          WHERE r.status = 'published'`
      ).all()
    ).results || [];
  const libraryCounts = new Map();
  let resourceCount = 0;
  let fileCount = 0;
  for (const row of libraryRows) {
    if (!findResourceLibraryCategoryBySlug(row.category_slug)) continue;
    resourceCount += 1;
    if (row.file_key) fileCount += 1;
    libraryCounts.set(row.category_slug, (libraryCounts.get(row.category_slug) || 0) + 1);
  }
  const resourceStatus = resourceCount
    ? `当前有 <b>${resourceCount}</b> 条资料${fileCount ? `，含 <b>${fileCount}</b> 份文件资料` : ""}。`
    : `资料正在整理，即将上线。`;
  const resourceChips = libraryCategories
    .map(
      (c) =>
        `<a class="m-chip" href="/member/app/resources/?category=${encodeURIComponent(c.slug)}">${escapeHtml(
          c.name
        )} <b>${libraryCounts.get(c.slug) || 0}</b></a>`
    )
    .join("");

  return memberShell({
    title: "会员首页",
    active: "home",
    member,
    body: `
<div class="m-hero">
  <span class="m-eyebrow" data-copy="member.home.hero.eyebrow">Member Center / 会员学习中心</span>
  <h1><span data-copy="member.home.welcome.title">欢迎回来</span>，${escapeHtml(member.name)}</h1>
  <p class="m-hero-lead" data-copy="member.home.welcome.description">这里整理了从产品市场验证、独立站搭建，到内容获客、广告投放和持续优化的学习内容。你可以按照五阶段路线系统学习，也可以根据自己当前项目的问题，直接找到对应内容。</p>
  <div class="m-hero-meta">
    <span>会员编号 <b>${escapeHtml(member.member_code)}</b></span>
    <span class="m-tag-ok"><span data-copy="member.home.meta.normal">正常 · </span><span class="m-vip-badge">VIP会员</span></span>
    <span>会员课程 <b>${memberItems.length}</b> 门 · 运营资料 <b>${resourceCount}</b> 条 · <a href="/member/app/product-research/" class="m-meta-link">产品研究笔记 <b>${productNotesCount}</b> 篇</a></span>
  </div>
  <div class="m-hero-actions">
    <a class="btn btn-primary" href="/member/app/courses/?stage=01" data-copy="member.home.cta.stage1">从阶段 01 开始</a>
    <a class="btn btn-ghost-light" href="/member/app/courses/" data-copy="member.home.cta.courses">进入课程中心</a>
  </div>
</div>

<section class="m-section" id="start-here">
  <div class="m-section-head">
    <div>
      <h2 data-copy="member.home.start.title">从这里开始</h2>
      <p data-copy="member.home.start.description">先判断自己卡在哪一步，再进入对应阶段，不必从头按顺序学。</p>
    </div>
  </div>
  <div class="m-guide">${guideCards}</div>
</section>

<section class="m-section" id="roadmap">
  <div class="m-section-head">
    <div>
      <h2 data-copy="member.home.roadmap.title">独立站 0-1 成长路线</h2>
      <p data-copy="member.home.roadmap.description">从产品验证到订单转化，按照实际项目情况选择当前需要的学习内容。</p>
    </div>
    <div class="m-section-actions">
      <span class="m-section-count">共 <b>${memberItems.length}</b> 门课程</span>
      <a class="m-section-link" href="/member/app/courses/" data-copy="member.home.roadmap.all">全部课程</a>
    </div>
  </div>
  <div class="m-note m-coach">
    <span class="m-note-ico" aria-hidden="true">i</span>
    <div>
      <b data-copy="member.home.coach.title">学习路线是通用框架，不是所有学员都必须按照固定顺序完成的任务。</b>
      <p data-copy="member.home.coach.description">一对一带教会结合你的产品、网站、流量和订单情况，判断当前最需要解决的问题，再安排对应的学习内容和实操任务。</p>
      <a class="btn btn-ghost-light" href="/coaching/" data-copy="member.home.coach.button">了解实战带教</a>
    </div>
  </div>
  ${stageCards}
</section>

<section class="m-section" id="tools">
  <div class="m-section-head">
    <div>
      <h2 data-copy="member.home.tools.title">常用工具入口</h2>
      <p data-copy="member.home.tools.description">定价、广告、利润计算器与节日日历，边算边做决策。</p>
    </div>
    <a class="m-section-link" href="/member/app/tools/" data-copy="member.home.tools.all">进入工具库</a>
  </div>
  <div class="m-tools">${toolCards || '<p class="m-empty-row">暂无已发布工具。</p>'}</div>
</section>

<section class="m-section" id="resources">
  <div class="m-section-head">
    <div>
      <h2 data-copy="member.home.resources.title">课程配套资料</h2>
      <p data-copy="member.home.resources.description">SOP、模板、参考资料与课程配套文件统一入口。</p>
    </div>
    <a class="m-section-link" href="/member/app/resources/" data-copy="member.home.resources.all">进入学习资料库</a>
  </div>
  <div class="m-resource-card">
    <span class="m-resource-kicker">RESOURCE</span>
    <h3 data-copy="member.home.resources.intro">查看 SOP、模板和课程配套资料</h3>
    <p>${resourceStatus}</p>
    <div class="m-resource-chips">${resourceChips}</div>
    <a class="btn btn-primary" href="/member/app/resources/" data-copy="member.home.resources.all">进入学习资料库</a>
  </div>
</section>

${
  latestRows
    ? `<section class="m-section" id="updates">
  <div class="m-section-head">
    <div>
      <h2 data-copy="member.home.updates.title">最近更新</h2>
      <p data-copy="member.home.updates.description">最近更新的课程，按更新时间倒序。</p>
    </div>
    <a class="m-section-link" href="/member/app/updates/" data-copy="member.home.updates.all">全部更新</a>
  </div>
  <div class="m-panel">
    <div class="m-panel-body">${latestRows}</div>
  </div>
</section>`
    : ""
}
`,
  });
}


async function renderCourseIndex(env, request, member) {
  const url = new URL(request.url);
  const roadmap = await loadRoadmapConfig(env, request);
  const stages = memberStageList(roadmap);
  const { items } = await loadCourseData(env);
  // 会员课程中心只展示会员专属课程，免费课程仅在公开网站展示
  const memberItems = memberCourseItems(items);

  const PAGE_SIZE = 12;
  const stageParam = (url.searchParams.get("stage") || "").trim();
  const keyword = (url.searchParams.get("q") || "").trim().slice(0, 40);
  const pageNo = Math.max(1, asInt(url.searchParams.get("page"), 1) || 1);

  // 阶段分组：阶段顺序、名称来自 roadmap 配置；课程归属以课程所选阶段分类为准
  const stageRows = stages.map((stage) => ({ ...stage, courses: resolvedStageCourses(stage, memberItems) }));
  const activeStage = stageRows.find((s) => s.number === stageParam || s.id === stageParam) || null;

  const basePool = activeStage ? activeStage.courses : memberItems;
  const pool = keyword
    ? basePool.filter((it) => `${it.title || ""} ${it.excerpt || ""}`.toLowerCase().includes(keyword.toLowerCase()))
    : basePool;

  const total = pool.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const current = Math.min(pageNo, pages);
  const pageItems = pool.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  const pageHref = (p) => {
    const params = [];
    if (activeStage) params.push(`stage=${encodeURIComponent(activeStage.number)}`);
    if (keyword) params.push(`q=${encodeURIComponent(keyword)}`);
    if (p > 1) params.push(`page=${p}`);
    return `/member/app/courses/${params.length ? `?${params.join("&")}` : ""}`;
  };

  // 阶段快捷导航（全部 + 五阶段，附各阶段已发布课程数量）
  const stageNav = stageRows.length
    ? `<nav class="m-stage-nav" aria-label="阶段快捷导航">
  <a class="${activeStage ? "" : "is-active"}" href="/member/app/courses/"><span data-copy="member.courses.nav.all">全部课程</span></a>
  ${stageRows
    .map(
      (stage) =>
        `<a class="${activeStage && activeStage.id === stage.id ? "is-active" : ""}" href="/member/app/courses/?stage=${encodeURIComponent(
          stage.number
        )}"><span>${escapeHtml(stage.number)}</span>${escapeHtml(stage.title)}<em>${stage.courses.length}</em></a>`
    )
    .join("")}
</nav>`
    : "";

  const searchHtml = `<form class="m-course-search" method="get" action="/member/app/courses/">
  ${activeStage ? `<input type="hidden" name="stage" value="${escapeHtml(activeStage.number)}">` : ""}
  <input type="search" name="q" value="${escapeHtml(keyword)}" placeholder="搜索课程标题" maxlength="40" aria-label="搜索课程标题">
  <button class="btn btn-ghost btn-sm" type="submit" data-copy="member.courses.search.button">搜索</button>
</form>`;

  const listHtml = pageItems.length
    ? `<div class="m-res-list">${pageItems
        .map((it) => courseCardHtml(it, stageOfCourse(stages, it)))
        .join("")}</div>`
    : activeStage
      ? `<p class="m-empty-row" data-copy="member.courses.stage.none">暂无课程</p>`
      : `<div class="m-empty-block" style="padding:40px 0;text-align:center;">
        <h2 data-copy="member.courses.empty.title" style="font-size:18px;margin:0 0 8px;">暂无课程</h2>
        <p data-copy="member.courses.empty.description" style="color:var(--muted);font-size:13px;margin:0;">课程正在整理中，稍后再来看看。</p>
      </div>`;

  const pagerHtml =
    pages > 1
      ? `<div class="m-pager">
  ${
    current > 1
      ? `<a class="btn btn-ghost btn-sm" href="${pageHref(current - 1)}" data-copy="member.courses.pager.prev">上一页</a>`
      : `<span class="btn btn-ghost btn-sm is-disabled" data-copy="member.courses.pager.prev">上一页</span>`
  }
  <span class="m-pager-info">${current} / ${pages}</span>
  ${
    current < pages
      ? `<a class="btn btn-ghost btn-sm" href="${pageHref(current + 1)}" data-copy="member.courses.pager.next">下一页</a>`
      : `<span class="btn btn-ghost btn-sm is-disabled" data-copy="member.courses.pager.next">下一页</span>`
  }
</div>`
      : "";

  const headHtml = activeStage
    ? `<div class="m-page-head">
  <div class="m-crumb"><a href="/member/app/" data-copy="member.nav.home">会员首页</a><span>/</span><a href="/member/app/courses/" data-copy="member.nav.courses">图文实战课程</a><span>/</span><span>阶段 ${escapeHtml(activeStage.number)}</span></div>
  <h1><span class="m-stage-no">阶段 ${escapeHtml(activeStage.number)}</span>${escapeHtml(activeStage.title)}</h1>
  ${activeStage.summary ? `<p>${escapeHtml(activeStage.summary)}</p>` : ""}
  <p class="m-course-count"><b>${activeStage.courses.length}</b> <span data-copy="member.courses.stage.count">门课程</span>${
    keyword ? ` · 搜索结果 <b>${total}</b>` : ""
  }</p>
</div>`
    : `<div class="m-page-head">
  <div class="m-crumb"><a href="/member/app/" data-copy="member.nav.home">会员首页</a><span>/</span><span data-copy="member.nav.courses">图文实战课程</span></div>
  <h1 data-copy="member.courses.title">图文实战课程</h1>
  <p data-copy="member.courses.description">按照独立站从 0 到 1 的成长路径，分阶段学习实操内容。免费课程请前往公开网站免费课程页查看。</p>
  <p class="m-course-count"><b>${total}</b> <span data-copy="member.courses.stage.count">门课程</span></p>
</div>`;

  const noteHtml = activeStage
    ? ""
    : `<div class="m-note">
  <span class="m-note-ico" aria-hidden="true">i</span>
  <div><b data-copy="member.courses.note.title">学习建议：</b><span data-copy="member.courses.note.description">五个阶段是学习框架，不要求严格按顺序。找到当前最卡的那一步，先把该阶段的课程做完再往后走。</span></div>
</div>`;

  const backHtml = activeStage
    ? `<p class="m-course-back"><a class="btn btn-ghost btn-sm" href="/member/app/#roadmap"><span data-copy="member.courses.detail.stage.back">回到五阶段路线</span></a></p>`
    : "";

  return memberShell({
    title: activeStage ? `阶段 ${activeStage.number} · ${activeStage.title}` : "图文实战课程",
    active: "courses",
    member,
    body: `
${headHtml}
${noteHtml}
${stageNav}
${searchHtml}
<div class="m-section-head" style="margin:26px 0 12px;font-size:12.5px;letter-spacing:.08em;color:var(--muted);text-transform:uppercase;"><span data-copy="member.courses.list.title">全部课程</span></div>
${listHtml}
${pagerHtml}
${backHtml}`,
  });
}

/* ---------------- 章节同页切换（会员页与公开页共用） ---------------- */

/**
 * 统一的章节切换脚本：
 * - 只在页面内切换章节面板，不刷新页面
 * - 目录仅负责显示与选择，滚动目标始终是章节正文面板（不是目录）
 * - 同步目录选中态，首章禁用上一章、末章禁用下一章
 */
function chapterSwitchScript() {
  return `<script>
(function(){
  var nav = document.getElementById('chapter-nav');
  var panels = Array.prototype.slice.call(document.querySelectorAll('.chapter-panel'));
  if (!panels.length) return;
  var prevBtn = document.getElementById('ch-prev');
  var nextBtn = document.getElementById('ch-next');
  var current = 0;

  function headerOffset() {
    var h = document.querySelector('.site-header') || document.querySelector('.m-topbar') || document.querySelector('.a-top');
    return h ? (h.getBoundingClientRect().height || 0) : 0;
  }

  function sync(idx) {
    current = idx;
    panels.forEach(function (p, i) {
      p.style.display = i === idx ? '' : 'none';
      p.classList.toggle('is-current', i === idx);
      p.setAttribute('aria-hidden', i === idx ? 'false' : 'true');
    });
    if (nav) {
      Array.prototype.forEach.call(nav.querySelectorAll('a[data-ch]'), function (a) {
        var isCur = Number(a.getAttribute('data-ch')) === idx;
        a.classList.toggle('is-current', isCur);
        if (isCur) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
      });
    }
    if (prevBtn) { prevBtn.disabled = idx === 0; }
    if (nextBtn) { nextBtn.disabled = idx === panels.length - 1; }
  }

  function scrollToPanel(idx) {
    var p = panels[idx];
    if (!p) return;
    var target = p.querySelector('.chapter-title') || p;
    var top = target.getBoundingClientRect().top + window.pageYOffset - headerOffset() - 16;
    window.scrollTo({ top: top < 0 ? 0 : top, behavior: 'smooth' });
  }

  function select(idx, scroll) {
    if (idx < 0) idx = 0;
    if (idx > panels.length - 1) idx = panels.length - 1;
    sync(idx);
    if (scroll) scrollToPanel(idx);
  }

  if (nav) {
    nav.addEventListener('click', function (e) {
      var a = e.target.closest ? e.target.closest('a[data-ch]') : null;
      if (!a) return;
      e.preventDefault();
      select(Number(a.getAttribute('data-ch')), true);
    });
  }
  if (prevBtn) prevBtn.addEventListener('click', function () { select(current - 1, true); });
  if (nextBtn) nextBtn.addEventListener('click', function () { select(current + 1, true); });
  select(0, false);
})();
</script>`;
}

function humanSize(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return "";
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

// R2 对象存在性：true 存在 / false 不存在或无法判断（异常一律按不可用处理）
async function r2ObjectExists(env, fileKey) {
  if (!env.R2 || typeof env.R2.head !== "function" || !fileKey) return false;
  try {
    return Boolean(await env.R2.head(fileKey));
  } catch {
    return false;
  }
}

// 彻底删除某课程的全部附件：先删 R2 对象，成功后再删记录；失败则保留记录便于重试
async function purgeContentAttachments(env, contentId) {
  const files = await env.DB.prepare("SELECT id, file_key FROM content_files WHERE content_id = ?")
    .bind(contentId)
    .all();
  let storageDeleted = 0;
  let storageFailed = 0;
  for (const f of files.results) {
    if (env.R2) {
      try {
        await env.R2.delete(f.file_key);
        storageDeleted += 1;
      } catch {
        storageFailed += 1;
        continue;
      }
    }
    await env.DB.prepare("DELETE FROM content_files WHERE id = ?").bind(f.id).run();
  }
  return { total: files.results.length, storageDeleted, storageFailed };
}

// 图片引用检查：正文或封面仍在使用该图片时返回引用清单（只统计未删除的内容）
async function findMediaReferences(env, key) {
  const like = `%${key}%`;
  const refs = [];

  const contents = await env.DB.prepare(
    "SELECT id, title FROM contents WHERE status != 'deleted' AND (body LIKE ? OR cover_image LIKE ?) LIMIT 50"
  ).bind(like, like).all();
  for (const r of contents.results) refs.push({ kind: "课程/文章", id: r.id, title: r.title || "" });

  const chapters = await env.DB.prepare(
    "SELECT cc.id, cc.title FROM content_chapters cc JOIN contents c ON c.id = cc.content_id " +
    "WHERE c.status != 'deleted' AND cc.body LIKE ? LIMIT 50"
  ).bind(like).all();
  for (const r of chapters.results) refs.push({ kind: "课程章节", id: r.id, title: r.title || "" });

  const resources = await env.DB.prepare(
    "SELECT id, title FROM resources WHERE status != 'deleted' AND (body LIKE ? OR cover_image LIKE ?) LIMIT 50"
  ).bind(like, like).all();
  for (const r of resources.results) refs.push({ kind: "运营资料", id: r.id, title: r.title || "" });

  const cases = await env.DB.prepare(
    "SELECT id, title FROM cases WHERE status != 'deleted' AND (body LIKE ? OR cover_image LIKE ?) LIMIT 50"
  ).bind(like, like).all();
  for (const r of cases.results) refs.push({ kind: "学员案例", id: r.id, title: r.title || "" });

  return refs;
}

// 正文图片图库：媒体文件列表缓存（isolate 级，60 秒；上传图片后立即失效）
let mediaListCache = null;
const MEDIA_LIST_TTL = 60 * 1000;

async function listMediaObjects(env) {
  const now = Date.now();
  if (mediaListCache && now - mediaListCache.at < MEDIA_LIST_TTL) return mediaListCache.objects;

  // R2 只能按 key 正序分页列出；媒体 key 以 base36 时间戳开头，因此字典序≈上传时间序
  const objects = [];
  let cursor;
  for (let page = 0; page < 20; page++) {
    const res = await env.R2.list({ prefix: "media/", limit: 1000, cursor });
    objects.push(...res.objects);
    if (!res.truncated) break;
    cursor = res.cursor;
  }
  objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  mediaListCache = { at: now, objects };
  return objects;
}

function memberStageForCategory(stages, categorySlug) {
  if (!categorySlug) return null;
  return stages.find((stage) => stageCategorySlug(stage) === categorySlug) || null;
}

async function renderCourseDetail(env, request, member, slug) {
  // 先按 slug 查记录（不限状态），用于区分「不存在」与「未发布 / 已下架」
  const row = await env.DB.prepare(
    `SELECT c.*, cat.name AS category_name, cat.slug AS category_slug
       FROM contents c LEFT JOIN content_categories cat ON cat.id = c.category_id
      WHERE c.slug = ?`
  )
    .bind(slug)
    .first();

  // 会员课程详情只允许会员专属课程；免费、测试课程一律 404
  if (!row || !isMemberCourse(row)) {
    return {
      status: 404,
      html: memberShell({
        title: "内容不存在",
        active: "courses",
        member,
        body: `<div class="m-page-head"><h1 data-copy="member.courses.detail.404.title">内容不存在或尚未发布</h1><p data-copy="member.courses.detail.404.description">这篇内容可能已下架，或链接不正确。</p></div><a class="btn btn-primary" href="/member/app/courses/"><span data-copy="member.courses.detail.back">返回课程列表</span></a>`,
      }),
    };
  }

  // 草稿与已下架课程不返回正文，统一显示未开放提示
  if (row.status !== "published") {
    return {
      status: 404,
      html: memberShell({
        title: "内容尚未开放",
        active: "courses",
        member,
        body: `<div class="m-page-head"><h1 data-copy="member.courses.detail.unavailable.title">内容尚未开放</h1><p data-copy="member.courses.detail.unavailable.description">这篇内容尚未发布或已下架，请从课程列表进入已开放的内容。</p></div><a class="btn btn-primary" href="/member/app/courses/"><span data-copy="member.courses.detail.back">返回课程列表</span></a>`,
      }),
    };
  }

  const roadmap = await loadRoadmapConfig(env, request);
  const stages = memberStageList(roadmap);
  const tools = await loadPublishedTools(env);
  const resources = await loadPublishedResources(env);
  const { items: allItems } = await loadCourseData(env);
  const memberItems = memberCourseItems(allItems);

  const guide = MEMBER_COURSE_GUIDES[row.slug] || null;
  const stage = memberStageForCategory(stages, row.category_slug);
  const stageCourses = stage ? resolvedStageCourses(stage, memberItems) : [];
  const stageIndex = stageCourses.findIndex((it) => it.id === row.id);
  const prevCourse = stageIndex > 0 ? stageCourses[stageIndex - 1] : null;
  const nextCourse =
    stageIndex >= 0 && stageIndex < stageCourses.length - 1 ? stageCourses[stageIndex + 1] : null;
  const stageListHref = stage ? `/member/app/courses/?stage=${encodeURIComponent(stage.number)}` : "/member/app/courses/";

  const rendered = renderBody(row.body, row.content_format);

  // 附件：当前表结构为一课一附件，按列表渲染以兼容未来扩展；不存在的对象不提供下载
  const attachmentRows = ((await env.DB.prepare(
    "SELECT id, file_key, file_name, file_size, file_type FROM content_files WHERE content_id = ? ORDER BY id"
  )
    .bind(row.id)
    .all()).results) || [];
  const attachmentStates = [];
  for (const a of attachmentRows) attachmentStates.push({ ...a, exists: await r2ObjectExists(env, a.file_key) });
  const attachmentHtml = attachmentStates.length
    ? `<div class="m-attach-list">${attachmentStates
        .map(
          (a) => `<div class="m-attach">
      <div>
        <b data-copy="member.courses.detail.attachment.title">课程附件</b>
        <span>${escapeHtml(a.file_name)}${a.exists && a.file_size ? ` · ${humanSize(a.file_size)}` : ""}${
          a.exists && a.file_type ? ` · ${escapeHtml(String(a.file_type).toUpperCase())}` : ""
        }</span>
      </div>
      ${
        a.exists
          ? `<a class="btn btn-ghost btn-sm" href="/courses/${escapeHtml(row.slug)}/attachment" data-copy="member.courses.detail.attachment.button">下载附件</a>`
          : `<span class="m-res-state" data-copy="member.courses.detail.attachment.unavailable">附件暂不可用</span>`
      }
    </div>`
        )
        .join("")}</div>`
    : "";

  // 章节：只有真实存在章节数据时才启用章节模式，没有章节不伪造
  const chapterRows = row.content_type === "chapter"
    ? (((await env.DB.prepare(
        "SELECT id, title, body, sort_order FROM content_chapters WHERE content_id = ? ORDER BY sort_order, id"
      )
        .bind(row.id)
        .all()).results) || [])
    : [];
  const isChapter = chapterRows.length > 0;

  // 章节 = 同一篇课程文章内部的分区：全部按顺序在同一页面连续展示，不做章节跳转
  const chapterPanelsHtml = isChapter
    ? chapterRows
        .map(
          (c, i) =>
            `<section class="chapter-section" id="chapter-${i}"><h2 class="chapter-title">${escapeHtml(c.title)}</h2><article class="prose m-article-body">${renderBody(c.body, row.content_format).html}</article></section>`
        )
        .join("")
    : "";

  // 正文为空（无章节且正文只有空白）时显示「内容整理中」，不渲染空白容器
  const bodyPlainText = String(row.body || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .trim();
  const hasBody = isChapter || bodyPlainText.length > 0;
  const bodyHtml = isChapter
    ? chapterPanelsHtml
    : hasBody
      ? `<article class="prose m-article-body">${rendered.html}</article>`
      : `<div class="m-detail-block m-detail-empty"><p class="m-detail-note" data-copy="member.courses.detail.body.empty">内容整理中</p></div>`;

  const goalsHtml = guide
    ? `<section class="m-detail-block" id="goals">
  <h2 data-copy="member.courses.detail.goals.title">学习目标</h2>
  <p class="m-detail-note" data-copy="member.courses.detail.goals.note">读完这门课，你应该能：</p>
  <ul class="m-check-list">${guide.objectives.map((o) => `<li>${escapeHtml(o)}</li>`).join("")}</ul>
</section>`
    : "";

  const tasksHtml = guide && guide.tasks.length
    ? `<section class="m-detail-block" id="tasks">
  <h2 data-copy="member.courses.detail.tasks.title">课程实操任务</h2>
  <div class="m-task-list">${guide.tasks
    .map(
      (t, i) =>
        `<div class="m-task"><span class="m-task-num">${String(i + 1).padStart(2, "0")}</span><div><b>${escapeHtml(
          t.title
        )}</b><p>${escapeHtml(t.desc)}</p></div></div>`
    )
    .join("")}</div>
  <p class="m-detail-note" data-copy="member.courses.detail.tasks.note">任务不需要在线提交，按正文里的判断标准自己核对即可。</p>
</section>`
    : "";

  const toolSlugs = Array.isArray(MEMBER_COURSE_TOOLS[row.slug])
    ? MEMBER_COURSE_TOOLS[row.slug]
    : stage
      ? (MEMBER_STAGE_MAP[stage.id] || {}).tools || []
      : [];
  const courseTools = tools.filter((t) => toolSlugs.includes(t.slug));
  const toolsHtml = courseTools.length
    ? `<section class="m-detail-block" id="course-tools">
  <h2 data-copy="member.courses.detail.tools.title">配套工具</h2>
  <div class="m-related-cards">${courseTools
    .map(
      (t) => `<a class="m-related-card" href="${escapeHtml(t.entry_url)}"><span class="m-related-kicker">${escapeHtml(
        t.name
      )}</span><span class="m-related-desc">${escapeHtml(t.intro || "")}</span><i data-copy="member.courses.detail.tools.open">打开工具 →</i></a>`
    )
    .join("")}</div>
</section>`
    : "";

  const resIds = MEMBER_COURSE_RESOURCES[row.slug] || [];
  const courseResources = resources.filter((r) => resIds.includes(r.id));
  const resourceStates = [];
  for (const r of courseResources) resourceStates.push({ ...r, exists: await r2ObjectExists(env, r.file_key) });
  const resourcesHtml = resourceStates.length
    ? `<section class="m-detail-block" id="course-resources">
  <h2 data-copy="member.courses.detail.resources.title">配套学习资料</h2>
  <div class="m-res-list">${resourceStates
    .map(
      (r) => `<div class="m-res">
  <span class="m-file" aria-hidden="true">${escapeHtml(String(r.file_type || "FILE").toUpperCase())}</span>
  <div class="m-res-main">
    <h3>${escapeHtml(r.title)}</h3>
    ${r.excerpt || r.description ? `<p>${escapeHtml(r.excerpt || r.description)}</p>` : ""}
    <div class="m-res-meta"><span>${r.file_size ? humanSize(r.file_size) : "文件信息待补充"}</span></div>
  </div>
  <a class="btn btn-ghost btn-sm" href="/member/app/resources/${escapeHtml(r.slug)}/"><span data-copy="member.resources.download.button">阅读并下载</span></a>
</div>`
    )
    .join("")}</div>
</section>`
    : "";

  // 同阶段其他课程：排除当前课程，按后台 order（sort_order）排序，固定展示 3 篇
  const sameStageCourses = stageCourses.filter((it) => it.id !== row.id);
  const sameStageHtml =
    stage && sameStageCourses.length
      ? `<section class="m-detail-block" id="same-stage">
  <h2 data-copy="member.courses.detail.more.title">同阶段其他课程</h2>
  <div class="m-res-list">${sameStageCourses
    .slice(0, 3)
    .map((it) => courseCardHtml(it, stage))
    .join("")}</div>
  <p class="m-detail-note"><a href="${stageListHref}" data-copy="member.courses.detail.more.all">查看该阶段全部课程</a></p>
</section>`
      : "";

  // 上一篇 / 下一篇：仅在同一阶段内按 order 排序生成，草稿与下架课程不参与
  const prevHtml = prevCourse
    ? `<a class="m-course-nav-item" href="/member/app/courses/${escapeHtml(prevCourse.slug)}"><span data-copy="member.courses.detail.prev">上一篇</span><b>${escapeHtml(
        prevCourse.title
      )}</b></a>`
    : "";
  const nextHtml = nextCourse
    ? `<a class="m-course-nav-item is-next" href="/member/app/courses/${escapeHtml(nextCourse.slug)}"><span data-copy="member.courses.detail.next">下一篇</span><b>${escapeHtml(
        nextCourse.title
      )}</b></a>`
    : "";
  const courseNavHtml =
    prevHtml || nextHtml
      ? `<nav class="m-course-nav" aria-label="同阶段课程导航">${
          nextHtml && !prevHtml ? "<span></span>" : ""
        }${prevHtml}${nextHtml}${prevHtml && !nextHtml ? "<span></span>" : ""}</nav>`
      : "";

  const body = `
<div class="m-article-layout is-single">
  <div>
    <div class="m-crumb" style="margin-bottom:18px;">
      <a href="/member/app/" data-copy="member.nav.home">会员首页</a><span>/</span>
      <a href="/member/app/courses/" data-copy="member.nav.courses">图文实战课程</a><span>/</span>
      ${
        stage
          ? `<a href="${stageListHref}">阶段 ${escapeHtml(stage.number)}</a><span>/</span><span>${escapeHtml(stage.title)}</span>`
          : `<span>课程</span>`
      }
    </div>
    <div class="m-article-head">
      <div class="m-tag-row">${
        stage ? `<span class="m-tag soon">阶段 ${escapeHtml(stage.number)} · ${escapeHtml(stage.title)}</span>` : ""
      }</div>
      <h1>${escapeHtml(row.title)}</h1>
      <div class="m-article-meta">
        ${row.updated_at ? `<span>更新 ${formatDate(row.updated_at)}</span>` : ""}
        ${row.excerpt ? `<span>${escapeHtml(row.excerpt)}</span>` : ""}
      </div>
    </div>
    ${row.cover_image ? `<figure class="m-cover"><img src="${escapeHtml(row.cover_image)}" alt="${escapeHtml(row.title)}" loading="lazy"></figure>` : ""}
    ${bodyHtml}
    ${goalsHtml}
    ${tasksHtml}
    ${toolsHtml}
    ${attachmentHtml}
    ${resourcesHtml}
    ${courseNavHtml}
    ${sameStageHtml}
    <p class="m-course-back" style="margin-top:22px;"><a class="btn btn-ghost btn-sm" href="${stageListHref}"><span data-copy="member.courses.detail.stage.link">返回本阶段课程列表</span></a></p>
  </div>
</div>`;

  return { status: 200, html: memberShell({ title: row.title, active: "courses", member, body }) };
}

async function renderToolsPage(env, member) {
  const tools = await loadPublishedTools(env);
  const cards = tools
    .map(
      (tool, index) => `<div class="m-tool">
  <span class="m-tool-ico" aria-hidden="true">${String(index + 1).padStart(2, "0")}</span>
  <h3>${escapeHtml(tool.name)}</h3>
  <p>${escapeHtml(tool.intro || "")}</p>
  ${tool.usage_text ? `<div class="m-tool-usage"><b>怎么用：</b>${escapeHtml(tool.usage_text)}</div>` : ""}
  <div class="m-tool-foot">
    ${accessTag(tool.access_level)}
    <span>更新 ${formatDate(tool.updated_at)}</span>
  </div>
  <a class="m-tool-go" href="${escapeHtml(tool.entry_url)}">打开工具 <span aria-hidden="true">→</span></a>
</div>`
    )
    .join("");

  return memberShell({
    title: "网页工具库",
    active: "tools",
    member,
    body: `
<div class="m-page-head">
  <div class="m-crumb"><a href="/member/app/" data-copy="member.nav.home">会员首页</a><span>/</span><span data-copy="member.nav.tools">网页工具库</span></div>
  <h1 data-copy="member.tools.title">网页工具库</h1>
  <p data-copy="member.tools.description">把定价、广告、利润这些重复计算做成网页工具，填几个数字就能得到结论。</p>
</div>
<div class="m-section-head" style="margin:26px 0 12px;font-size:12.5px;letter-spacing:.08em;color:var(--muted);text-transform:uppercase;"><span data-copy="member.tools.section.title">全部工具</span></div>
<div class="m-tools">${cards || `<div class="m-empty-block" style="padding:40px 0;text-align:center;"><h2 data-copy="member.tools.empty.title" style="font-size:18px;margin:0 0 8px;">暂无工具</h2><p data-copy="member.tools.empty.description" style="color:var(--muted);font-size:13px;margin:0;">工具正在上线中，稍后再来看看。</p></div>`}</div>`,
  });
}

// 运营资料库前台：六个固定分类分组展示，支持标题搜索与分类/类型/标签筛选
async function renderResourceCenter(env, member, url) {
  const categories = await loadResourceLibraryCategories(env);
  const resources = await loadPublishedResources(env, RESOURCE_LIBRARY_CATEGORY_SLUGS);
  const d = (k) => COPY_DEFAULT[k] || "";

  const rawCategory = String((url && url.searchParams.get("category")) || "").trim();
  const rawType = String((url && url.searchParams.get("type")) || "").trim();
  const filterCategory = RESOURCE_LIBRARY_CATEGORY_SLUGS.includes(rawCategory) ? rawCategory : "";
  const filterType = RESOURCE_TYPE_VALUES.includes(rawType) ? rawType : "";
  const q = String((url && url.searchParams.get("q")) || "").trim().toLowerCase();
  const filterTag = String((url && url.searchParams.get("tag")) || "").trim().toLowerCase();
  const filtering = Boolean(q || filterCategory || filterType || filterTag);

  const tagList = (item) =>
    String(item.tags || "")
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);

  // 是否含附件由实际 file_key 判断；R2 状态仅用于展示文件信息，详情页仍会再次鉴权
  const states = [];
  for (const item of resources) {
    const hasFile = Boolean(item.file_key);
    states.push({ ...item, hasFile, exists: hasFile ? await r2ObjectExists(env, item.file_key) : false });
  }

  const matched = states.filter((item) => {
    if (filterCategory && item.category_slug !== filterCategory) return false;
    if (filterType === RESOURCE_TYPE_FILE && !item.hasFile) return false;
    if (filterType === RESOURCE_TYPE_ARTICLE && item.hasFile) return false;
    if (q && !String(item.title || "").toLowerCase().includes(q)) return false;
    if (filterTag && !tagList(item).some((t) => t.toLowerCase() === filterTag)) return false;
    return true;
  });

  const typeBadge = (item) => (item.hasFile ? `<span class="m-tag soon">包含文件资料</span>` : "");

  const cardHtml = (item) => {
    const tags = tagList(item);
    const desc = item.excerpt || item.description;
    const detailHref = item.slug ? `/member/app/resources/${escapeHtml(item.slug)}/` : "";
    const thumb = item.cover_image
      ? `<img class="m-res-cover" src="${escapeHtml(item.cover_image)}" alt="" loading="lazy">`
      : "";
    const titleHtml = detailHref ? `<a href="${detailHref}">${escapeHtml(item.title)}</a>` : escapeHtml(item.title);
    const action = !detailHref
      ? ""
      : item.hasFile
        ? `<a class="btn btn-ghost btn-sm" href="${detailHref}"><span data-copy="member.resources.download.button">${escapeHtml(
            d("member.resources.download.button")
          )}</span></a>`
        : `<a class="btn btn-ghost btn-sm" href="${detailHref}">阅读全文</a>`;
    return `<div class="m-res" id="r${item.id}">
  ${thumb}
  <div class="m-res-main">
    <h3>${titleHtml}${typeBadge(item)}</h3>
    ${desc ? `<p>${escapeHtml(desc)}</p>` : ""}
    <div class="m-res-meta"><span>${escapeHtml(item.category_name || (findResourceLibraryCategoryBySlug(item.category_slug) || {}).name || "")}</span>${
      item.hasFile && item.exists && item.file_size ? `<span>${humanSize(item.file_size)}</span>` : ""
    }<span>更新 ${formatDate(item.updated_at)}</span></div>
    ${tags.length ? `<div class="m-resource-chips" style="margin-top:8px;">${tags.map((t) => `<span class="m-chip">${escapeHtml(t)}</span>`).join("")}</div>` : ""}
  </div>
  ${action}
</div>`;
  };

  // 分类数量统计：与分类导航、列表使用同一份已发布资料
  const categoryCounts = new Map();
  for (const item of states) {
    categoryCounts.set(item.category_slug, (categoryCounts.get(item.category_slug) || 0) + 1);
  }

  const PAGE_SIZE = 12;
  const pageNo = Math.max(1, asInt(url && url.searchParams.get("page"), 1) || 1);
  const total = matched.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const current = Math.min(pageNo, pages);
  const pageItems = matched.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const activeCategory = categories.find((c) => c.slug === filterCategory) || null;

  const pageHref = (p) => {
    const params = [];
    if (filterCategory) params.push(`category=${encodeURIComponent(filterCategory)}`);
    if (q) params.push(`q=${encodeURIComponent(q)}`);
    if (p > 1) params.push(`page=${p}`);
    return `/member/app/resources/${params.length ? `?${params.join("&")}` : ""}`;
  };

  // 分类快捷导航（全部 + 六个固定分类，附已发布资料数量）
  const categoryNav = `<nav class="m-stage-nav" aria-label="资料分类导航">
  <a class="${filterCategory ? "" : "is-active"}" href="/member/app/resources/"><span data-copy="member.resources.nav.all">全部资料</span></a>
  ${categories
    .map(
      (c) =>
        `<a class="${filterCategory === c.slug ? "is-active" : ""}" href="/member/app/resources/?category=${encodeURIComponent(
          c.slug
        )}">${escapeHtml(c.name)}<em>${categoryCounts.get(c.slug) || 0}</em></a>`
    )
    .join("")}
</nav>`;

  const searchHtml = `<form class="m-course-search" method="get" action="/member/app/resources/">
  ${filterCategory ? `<input type="hidden" name="category" value="${escapeHtml(filterCategory)}">` : ""}
  <input type="search" name="q" value="${escapeHtml(q)}" placeholder="搜索资料标题" maxlength="40" aria-label="搜索资料标题">
  <button class="btn btn-ghost btn-sm" type="submit" data-copy="member.resources.search.button">搜索</button>
</form>`;

  const listHtml = pageItems.length
    ? `<div class="m-res-list">${pageItems.map(cardHtml).join("")}</div>`
    : activeCategory
      ? `<p class="m-empty-row">该分类资料正在整理，即将上线。</p>`
      : `<p class="m-empty-row">${filtering ? "没有符合筛选条件的资料。" : "资料正在整理，即将上线。"}</p>`;

  const pagerHtml =
    pages > 1
      ? `<div class="m-pager">
  ${
    current > 1
      ? `<a class="btn btn-ghost btn-sm" href="${pageHref(current - 1)}" data-copy="member.courses.pager.prev">上一页</a>`
      : `<span class="btn btn-ghost btn-sm is-disabled" data-copy="member.courses.pager.prev">上一页</span>`
  }
  <span class="m-pager-info">${current} / ${pages}</span>
  ${
    current < pages
      ? `<a class="btn btn-ghost btn-sm" href="${pageHref(current + 1)}" data-copy="member.courses.pager.next">下一页</a>`
      : `<span class="btn btn-ghost btn-sm is-disabled" data-copy="member.courses.pager.next">下一页</span>`
  }
</div>`
      : "";

  return memberShell({
    title: "运营资料库",
    active: "resources",
    member,
    body: `
<div class="m-page-head">
  <div class="m-crumb"><a href="/member/app/" data-copy="member.nav.home">会员首页</a><span>/</span><span data-copy="member.nav.resources">运营资料库</span></div>
  <h1 data-copy="member.resources.title">${escapeHtml(d("member.resources.title"))}</h1>
  <p data-copy="member.resources.description">${escapeHtml(d("member.resources.description"))}</p>
  <p class="m-course-count"><b>${total}</b> 条资料${activeCategory ? ` · ${escapeHtml(activeCategory.name)}` : ""}</p>
</div>
${categoryNav}
${searchHtml}
<div class="m-section-head" style="margin:26px 0 12px;font-size:12.5px;letter-spacing:.08em;color:var(--muted);text-transform:uppercase;"><span data-copy="member.resources.list.title">资料列表</span></div>
${listHtml}
${pagerHtml}
  `,
  });
}

// 运营资料库 · 资料详情页：正文与附件可独立或同时展示，下载经服务端鉴权
async function renderResourceDetail(env, member, slug) {
  const row = await env.DB.prepare(
    `SELECT r.*, c.name AS category_name, c.slug AS category_slug
       FROM resources r LEFT JOIN content_categories c ON c.id = r.category_id
      WHERE r.slug = ? AND r.status = 'published'`
  )
    .bind(slug)
    .first();

  const catCfg = row ? findResourceLibraryCategoryBySlug(row.category_slug) : null;
  // 草稿、已下架与历史未归类（非六固定分类）资料一律 404，不能通过详情接口绕过状态限制
  if (!row || !catCfg) {
    return {
      status: 404,
      html: memberShell({
        title: "资料不存在",
        active: "resources",
        member,
        body: `<div class="m-page-head"><h1>资料不存在或尚未发布</h1><p>这份资料可能已下架，或链接不正确。</p></div><a class="btn btn-primary" href="/member/app/resources/"><span>返回运营资料库</span></a>`,
      }),
    };
  }

  const hasBody = hasResourceBody(row.body);
  const hasFile = Boolean(row.file_key);
  const summary = row.excerpt || row.description;
  // 分类展示名以后台自定义名称为准（数据库 name），旧数据缺失时回退默认配置
  const catName = (row.category_name && String(row.category_name).trim()) || catCfg.name;
  const listHref = `/member/app/resources/?category=${encodeURIComponent(catCfg.slug)}`;

  // 运营资料库正文由后台富文本编辑器统一产出 HTML，按 HTML 渲染（含表格）
  const rendered = hasBody ? renderBody(row.body || "", "html") : { html: "", toc: [] };

  // 正文与附件可同时展示；服务端确认文件有效后才展示下载入口，下载本身再过一次完整鉴权
  let filePanel = "";
  if (hasFile) {
    const exists = await r2ObjectExists(env, row.file_key);
    const meta = [
      row.file_type ? String(row.file_type).toUpperCase() : "",
      exists && row.file_size ? humanSize(row.file_size) : "",
      row.version || "",
    ]
      .filter(Boolean)
      .join(" · ");
    filePanel = `<section class="m-detail-block">
  <h2>文件下载</h2>
  <div class="m-attach-list"><div class="m-attach">
      <div>
        <b>${escapeHtml(row.file_name || "资料文件")}</b>
        <span>${escapeHtml(meta || "文件信息待补充")}</span>
      </div>
      ${
        exists
          ? `<a class="btn btn-ghost btn-sm" href="/member/app/resources/${row.id}/download">下载文件</a>`
          : `<span class="m-res-state">资料整理中</span>`
      }
  </div></div>
</section>`;
  }

  // 同分类已发布资料：用于上一篇 / 下一篇与「同分类其他资料」
  const siblings =
    (
      await env.DB.prepare(
        `SELECT r.*, c.name AS category_name, c.slug AS category_slug
           FROM resources r LEFT JOIN content_categories c ON c.id = r.category_id
          WHERE r.category_id = ? AND r.status = 'published'
          ORDER BY r.sort_order, r.id`
      )
        .bind(row.category_id)
        .all()
    ).results || [];
  const currentIndex = siblings.findIndex((it) => it.id === row.id);
  const prevResource = currentIndex > 0 ? siblings[currentIndex - 1] : null;
  const nextResource = currentIndex >= 0 && currentIndex < siblings.length - 1 ? siblings[currentIndex + 1] : null;
  const otherResources = siblings.filter((it) => it.id !== row.id).slice(0, 3);
  for (const it of otherResources) {
    if (it.file_key) it.exists = await r2ObjectExists(env, it.file_key);
  }

  const articleHtml =
    `${hasBody ? `<article class="prose m-article-body">${rendered.html}</article>` : ""}${filePanel}` ||
    `<div class="m-detail-block m-detail-empty"><p class="m-detail-note">内容整理中</p></div>`;

  // 上一篇 / 下一篇：仅同分类内按 sort_order 排序生成，草稿与下架资料不参与
  const prevHtml = prevResource
    ? `<a class="m-course-nav-item" href="/member/app/resources/${escapeHtml(prevResource.slug)}"><span>上一篇</span><b>${escapeHtml(
        prevResource.title
      )}</b></a>`
    : "";
  const nextHtml = nextResource
    ? `<a class="m-course-nav-item is-next" href="/member/app/resources/${escapeHtml(nextResource.slug)}"><span>下一篇</span><b>${escapeHtml(
        nextResource.title
      )}</b></a>`
    : "";
  const navHtml =
    prevHtml || nextHtml
      ? `<nav class="m-course-nav" aria-label="同分类资料导航">${nextHtml && !prevHtml ? "<span></span>" : ""}${prevHtml}${nextHtml}${
          prevHtml && !nextHtml ? "<span></span>" : ""
        }</nav>`
      : "";

  // 同分类其他资料：排除当前资料，按 sort_order 排序，最多 6 条
  const othersHtml = otherResources.length
    ? `<section class="m-detail-block" id="same-category">
  <h2 data-copy="member.resources.detail.more.title">同分类其他资料</h2>
  <div class="m-res-list">${otherResources
    .map((it) => {
      const isFile = Boolean(it.file_key);
      const desc = it.excerpt || it.description;
      const href = `/member/app/resources/${escapeHtml(it.slug)}`;
      return `<div class="m-res" id="r${it.id}">
  <div class="m-res-main">
    <h3><a href="${href}">${escapeHtml(it.title)}</a></h3>
    ${desc ? `<p>${escapeHtml(desc)}</p>` : ""}
    <div class="m-res-meta"><span>${escapeHtml(catName)}</span>${it.updated_at ? `<span>更新 ${formatDate(it.updated_at)}</span>` : ""}</div>
  </div>
  <a class="btn btn-ghost btn-sm" href="${href}">${isFile ? "阅读并下载" : "阅读全文"}</a>
</div>`;
    })
    .join("")}</div>
  <p class="m-detail-note"><a href="${listHref}" data-copy="member.resources.detail.more.all">查看该分类全部资料</a></p>
</section>`
    : "";

  const body = `
<div class="m-article-layout is-single">
  <div>
    <div class="m-crumb" style="margin-bottom:18px;">
      <a href="/member/app/" data-copy="member.nav.home">会员首页</a><span>/</span>
      <a href="/member/app/resources/" data-copy="member.nav.resources">运营资料库</a><span>/</span>
      <a href="${listHref}">${escapeHtml(catName)}</a>
    </div>
    <div class="m-article-head">
      <div class="m-tag-row"><span class="m-tag soon">${escapeHtml(catName)}</span>${hasFile ? `<span class="m-tag soon">包含文件资料</span>` : ""}</div>
      <h1>${escapeHtml(row.title)}</h1>
      <div class="m-article-meta">
        ${row.updated_at ? `<span>更新 ${formatDate(row.updated_at)}</span>` : ""}
        ${summary ? `<span>${escapeHtml(summary)}</span>` : ""}
      </div>
    </div>
    ${row.cover_image ? `<figure class="m-cover"><img src="${escapeHtml(row.cover_image)}" alt="${escapeHtml(row.title)}" loading="lazy"></figure>` : ""}
    ${articleHtml}
    ${navHtml}
    ${othersHtml}
    <p class="m-course-back" style="margin-top:22px;"><a class="btn btn-ghost btn-sm" href="${listHref}"><span data-copy="member.resources.detail.back">返回本分类资料列表</span></a></p>
  </div>
</div>`;

  return { status: 200, html: memberShell({ title: row.title, active: "resources", member, body }) };
}

async function renderUpdates(env, request, member) {
  const roadmap = await loadRoadmapConfig(env, request);
  const stages = memberStageList(roadmap);
  const { items } = await loadCourseData(env);

  // 更新内容：图文实战课程 + 运营资料库已发布内容，按真实更新时间倒序，同一日期只显示一次
  const entries = await loadUpdateEntries(env, stages, items);

  const groups = [];
  for (const item of entries) {
    const date = shortDate(item.updated_at);
    let group = groups.find((g) => g.date === date);
    if (!group) {
      group = { date, rows: [] };
      groups.push(group);
    }
    group.rows.push(`<div class="m-update">
  <div class="m-update-main">
    <a class="m-update-title" href="${item.href}">${escapeHtml(item.title)}</a>
    <div class="m-row-title" style="gap:6px;margin-top:4px;"><span class="m-tag soon">${escapeHtml(item.label)}</span>${
      item.isFile ? `<span class="m-tag new">包含文件资料</span>` : ""
    }</div>
  </div>
</div>`);
  }

  const rows = groups
    .map(
      (g) =>
        `<div class="m-update-group"><div class="m-update-date">${escapeHtml(g.date)}</div><div class="m-update-rows">${g.rows.join("")}</div></div>`
    )
    .join("");

  return memberShell({
    title: "更新内容",
    active: "updates",
    member,
    body: `
<div class="m-page-head">
  <div class="m-crumb"><a href="/member/app/" data-copy="member.nav.home">会员首页</a><span>/</span><span data-copy="member.nav.updates">更新内容</span></div>
  <h1 data-copy="member.updates.title">更新内容</h1>
  <p data-copy="member.updates.description">课程的最近更新，按更新时间倒序排列。</p>
</div>
<div class="m-section-head" style="margin:0 0 12px;font-size:12.5px;letter-spacing:.08em;color:var(--muted);text-transform:uppercase;"><span data-copy="member.updates.section.title">最近更新</span></div>
<div class="m-panel" style="padding:24px 26px;">
  <div class="m-updates">${
    rows ||
    `<div class="m-empty-block" style="padding:40px 0;text-align:center;"><h2 data-copy="member.updates.empty.title" style="font-size:18px;margin:0 0 8px;">暂无更新</h2><p data-copy="member.updates.empty.description" style="color:var(--muted);font-size:13px;margin:0;">课程更新后会出现在这里。</p></div>`
  }</div>
</div>`,
  });
}

async function handleMemberApp(request, env, ctx, url, session) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const path = url.pathname;
  const member = session.member;

  // 社媒内容策划工作台（第一阶段）
  if (isSocialPage(path)) {
    const page = renderSocialPage(path, member);
    return new Response(
      memberShell({
        title: page.title,
        active: "social",
        member,
        body: page.body,
        styles: ["/assets/css/social.css"],
        scripts: socialPageScripts(path),
      }),
      { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS } }
    );
  }

  if (path === "/member/app" || path === "/member/app/") {
    return new Response(await renderMemberHome(env, request, member), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    });
  }

  if (path === "/member/app/courses/") {
    return new Response(await renderCourseIndex(env, request, member), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    });
  }

  // 春哥的产品研究笔记：会员列表页
  if (path === "/member/app/product-research/") {
    return new Response(await renderMemberProductNotesList(env, member), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    });
  }

  // 春哥的产品研究笔记：会员详情页
  const productNoteMatch = path.match(/^\/member\/app\/product-research\/([a-z0-9][a-z0-9-]*)\/?$/);
  if (productNoteMatch) {
    const page = await renderMemberProductNoteDetail(env, member, productNoteMatch[1]);
    return new Response(page.html, {
      status: page.status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    });
  }

  const courseMatch = path.match(/^\/member\/app\/courses\/([a-z0-9][a-z0-9-]*)\/?$/);
  if (courseMatch) {
    const page = await renderCourseDetail(env, request, member, courseMatch[1]);
    return new Response(page.html, {
      status: page.status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    });
  }

  if (path === "/member/app/tools/") {
    return new Response(await renderToolsPage(env, member), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    });
  }

  if (path === "/member/app/resources/") {
    return new Response(await renderResourceCenter(env, member, url), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    });
  }

  // 资料详情页：图文教程在线阅读 / 文件资料说明与下载入口（会话与会员状态已在上方统一校验）
  const resourceMatch = path.match(/^\/member\/app\/resources\/([a-z0-9][a-z0-9-]*)\/?$/);
  if (resourceMatch) {
    const page = await renderResourceDetail(env, member, resourceMatch[1]);
    return new Response(page.html, {
      status: page.status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    });
  }

  // 旧 SOP 入口保留兼容：统一跳转到运营资料库首页
  if (path === "/member/app/sop/") {
    return Response.redirect(`${url.origin}/member/app/resources/`, 302);
  }

  if (path === "/member/app/updates/") {
    return new Response(await renderUpdates(env, request, member), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    });
  }

  const downloadMatch = path.match(/^\/member\/app\/resources\/(\d+)\/download$/);
  if (downloadMatch) {
    return handleResourceDownload(request, env, ctx, parseInt(downloadMatch[1], 10), session);
  }

  return new Response(
    memberShell({
      title: "页面不存在",
      active: "",
      member,
      body: `<div class="m-page-head"><h1 data-copy="member.app.404.title">页面不存在</h1><p data-copy="member.app.404.description">请从左侧导航重新进入会员中心。</p></div><a class="btn btn-primary" href="/member/app/"><span data-copy="member.app.404.button">返回会员首页</span></a>`,
    }),
    { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS } }
  );
}

async function handleResourceDownload(request, env, ctx, resourceId, session) {
  const row = await env.DB.prepare("SELECT * FROM resources WHERE id = ? AND status = 'published'").bind(resourceId).first();
  if (!row) {
    return statePage({
      title: "资料不存在",
      heading: "资料不存在或已下架",
      message: "该资料可能已被管理员下架，请返回资料库查看最新版本。",
      actionHref: "/member/app/resources/",
      actionText: "返回资料库",
      status: 404,
    });
  }
  if (row.access_level === "member" && session.state !== "active") {
    return statePage({
      title: "需要会员权限",
      heading: "当前账号无权下载该资料",
      message: "请确认会员状态正常后再试。",
      actionHref: "/member/app/resources/",
      actionText: "返回资料库",
    });
  }
  // 是否可下载由实际附件决定，正文与附件可同时存在
  if (!row.file_key) {
    return statePage({
      title: "文件尚未上传",
      heading: "文件尚未上传到私有存储",
      message: "管理员在后台上传文件后即可下载，请稍后再试。",
      actionHref: "/member/app/resources/",
      actionText: "返回资料库",
      status: 404,
    });
  }
  if (!env.R2) {
    return statePage({
      title: "文件尚未上传",
      heading: "文件尚未上传到私有存储",
      message: "当前为演示数据。管理员在后台把真实文件上传到 R2 私有存储后，会员即可在此下载。",
      memberCode: session.member ? session.member.member_code : "",
      actionHref: "/member/app/resources/",
      actionText: "返回资料库",
      status: 404,
    });
  }

  const object = await env.R2.get(row.file_key);
  if (!object) {
    return statePage({
      title: "文件不存在",
      heading: "文件暂不可用",
      message: "文件可能正在更新，请稍后再试或联系管理员。",
      actionHref: "/member/app/resources/",
      actionText: "返回资料库",
      status: 404,
    });
  }

  audit(ctx, env.DB, {
    actorType: "member",
    actorId: session.member.id,
    action: "resource.download",
    detail: `${row.id} ${row.title}`,
  });

  const asciiName = String(row.file_name || "download").replace(/[^\x20-\x7e]/g, "_");
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(row.file_name || "download")}`,
      "Cache-Control": "private, no-store",
      ...BASE_HEADERS,
    },
  });
}

/* --------------------------- 公开免费内容 --------------------------- */

async function handlePublicLibrary(request, env, ctx, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const slug = url.pathname.replace(/^\/library\//, "").replace(/\/$/, "");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    return new Response("页面不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  const row = await env.DB.prepare(
    `SELECT c.*, cat.name AS category_name
       FROM contents c LEFT JOIN content_categories cat ON cat.id = c.category_id
      WHERE c.slug = ? AND c.status = 'published'`
  )
    .bind(slug)
    .first();

  if (!row) {
    return new Response(
      publicShell({
        title: "内容不存在",
        description: "内容不存在或尚未发布。",
        path: requestPath(request),
        body: `<div class="m-page-head"><h1>内容不存在或尚未发布</h1><p>可以返回首页浏览免费知识库。</p></div><a class="btn btn-primary" href="/">返回首页</a>`,
      }),
      { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS } }
    );
  }

  // 会员专属内容不允许通过公开路径绕过登录
  if (row.access_level !== "free") {
    return Response.redirect(`${url.origin}/member/?next=${encodeURIComponent(`/member/app/courses/${row.slug}`)}`, 302);
  }

  // 公开详情页只展示「首页免费课程」板块内容；其他板块内容不通过公开路径展示
  if (row.content_scope !== FREE_COURSE_SCOPE) {
    return new Response(
      publicShell({
        title: "内容不存在",
        description: "内容不存在或尚未发布。",
        path: requestPath(request),
        body: `<div class="m-page-head"><h1>内容不存在或尚未发布</h1><p>可以返回首页浏览免费知识库。</p></div><a class="btn btn-primary" href="/">返回首页</a>`,
      }),
      { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS } }
    );
  }

  const rendered = renderBody(row.body, row.content_format);

  // 相关免费课程：只取同类（栏目或分类）的已发布免费内容，最多 3 篇
  let relatedRows = [];
  {
    const conds = [];
    const args = [row.id];
    if (row.nav_category) {
      conds.push("nav_category = ?");
      args.push(row.nav_category);
    }
    if (row.category_id !== null && row.category_id !== undefined) {
      conds.push("category_id = ?");
      args.push(row.category_id);
    }
    // 共享归属：同属一个栏目或专题的其他文章也算相关（栏目与专题同权）
    const linkRows =
      (
        await env.DB.prepare("SELECT category_id FROM content_category_links WHERE content_id = ?")
          .bind(row.id)
          .all()
      ).results || [];
    if (linkRows.length) {
      const placeholders = linkRows.map(() => "?").join(",");
      conds.push(`id IN (SELECT content_id FROM content_category_links WHERE category_id IN (${placeholders}))`);
      args.push(...linkRows.map((item) => item.category_id));
    }
    if (conds.length) {
      relatedRows =
        (
          await env.DB.prepare(
            `SELECT slug, title, excerpt FROM contents
              WHERE status = 'published' AND content_scope = '${FREE_COURSE_SCOPE}' AND access_level = 'free' AND id <> ?
                AND (${conds.join(" OR ")})
              ORDER BY sort_order ASC, COALESCE(published_at, created_at) DESC, id DESC
              LIMIT 3`
          )
            .bind(...args)
            .all()
        ).results || [];
    }
  }
  const relatedHtml = relatedRows.length
    ? `<div class="course-related">
    <h2 class="course-related-title">继续学习</h2>
    <div class="course-related-grid">${relatedRows
      .map(
        (r) => `<a class="course-related-card" href="/library/${escapeHtml(r.slug)}/">
      <h3>${escapeHtml(r.title)}</h3>
      ${visibleExcerpt(r.title, r.excerpt) ? `<span class="course-related-desc">${escapeHtml(visibleExcerpt(r.title, r.excerpt))}</span>` : ""}
      <span class="course-related-go">免费阅读 →</span>
    </a>`
      )
      .join("")}</div>
  </div>`
    : "";

  const isChapter = row.content_type === "chapter";
  let realChapters = [];
  if (isChapter) {
    realChapters = ((await env.DB.prepare(
      "SELECT id, title, body, sort_order FROM content_chapters WHERE content_id = ? ORDER BY sort_order, id"
    ).bind(row.id).all()).results) || [];
    if (realChapters.length === 0) {
      realChapters = [{ id: 0, title: row.title, body: row.body }];
    }
  }
  const chapterPanelsHtml = isChapter
    ? realChapters.map((c, i) => `<section class="chapter-panel${i === 0 ? " is-current" : ""}" id="chapter-panel-${i}" data-ch="${i}"${i === 0 ? "" : ' style="display:none;" aria-hidden="true"'}><h2 class="chapter-title">${escapeHtml(c.title)}</h2><article class="prose m-article-body">${renderBody(c.body, row.content_format).html}</article></section>`).join("")
    : `<article class="prose m-article-body">${rendered.html}</article>`;
  const chapterFoot = isChapter
    ? `<div class="m-article-foot"><span><button id="ch-prev" class="btn btn-ghost btn-sm" type="button" disabled>← 上一章</button></span><span><button id="ch-next" class="btn btn-ghost btn-sm" type="button"${realChapters.length <= 1 ? " disabled" : ""}>下一章 →</button></span></div>`
    : "";
  const chapterScript = isChapter ? chapterSwitchScript() : "";

  const body = `
<div class="m-article-layout is-single library-detail">
  <div>
    <div class="m-crumb" style="margin-bottom:18px;">
      <a href="/">首页</a><span>/</span><a href="/courses/">免费课程</a><span>/</span><span>${escapeHtml(row.category_name || "文章")}</span>
    </div>
    <div class="m-article-head">
      <div style="display:flex;gap:8px;align-items:center;"><span class="m-tag free">免费</span><span class="m-tag soon">${escapeHtml(
        row.category_name || "知识库"
      )}</span></div>
      <h1>${escapeHtml(row.title)}</h1>
      <div class="m-article-meta">
        <span>发布 ${formatDate(row.published_at || row.created_at)}</span>
        <span>更新 ${formatDate(row.updated_at)}</span>
        ${visibleExcerpt(row.title, row.excerpt) ? `<span>${escapeHtml(visibleExcerpt(row.title, row.excerpt))}</span>` : ""}
      </div>
    </div>
    ${row.cover_image ? `<figure class="m-cover"><img src="${escapeHtml(row.cover_image)}" alt="${escapeHtml(row.title)}" loading="lazy"></figure>` : ""}
    ${chapterPanelsHtml}
    ${chapterFoot}
    ${relatedHtml}
    <p style="margin-top:28px;"><a class="btn btn-ghost btn-sm" href="/courses/">← 返回免费课程</a></p>
  </div>
</div>${chapterScript}`;

  // 分享描述：摘要优先，缺失时取正文前 60-80 字（仅渲染时提取，不改数据）
  const articleShareDesc = shareDescription({
    excerpt: row.excerpt,
    body: row.body || (realChapters[0] && realChapters[0].body),
    title: row.title,
  });
  return new Response(publicShell({ title: row.title, description: articleShareDesc, path: requestPath(request), body, wide: true }), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
  });
}

/* --------------------------- 公开课程列表 --------------------------- */

/**
 * 公开免费课程列表：只展示「已发布 + 免费公开」的内容。
 * 会员专属课程不会出现在这里，必须登录会员中心才能看到。
 */
async function handlePublicCourseList(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const copy = await loadCopy(env);
  const pageUrl = new URL(request.url);
  const basePath = pageUrl.pathname.startsWith("/library") ? "/library/" : "/courses/";
  // 每页篇数：per=8/24 显式指定；否则按 UA 预判（手机 8 篇、电脑 24 篇），
  // 页面脚本会再按实际视口宽度校准一次，保证窄窗口预览也按手机密度分页。
  const perParam = pageUrl.searchParams.get("per");
  const pageHref = (n) => {
    const params = new URLSearchParams();
    if (perParam === "8" || perParam === "24") params.set("per", perParam);
    if (n > 1) params.set("page", String(n));
    const qs = params.toString();
    return qs ? `${basePath}?${qs}` : basePath;
  };

  const rows =
    (
      await env.DB.prepare(
        `SELECT c.id, c.slug, c.title, c.excerpt, c.cover_image, c.access_level, c.content_type,
                c.sort_order, c.lesson_no, c.published_at, c.created_at, c.updated_at, cat.name AS category_name,
                (SELECT cc.name FROM content_category_links l
                   JOIN content_categories cc ON cc.id = l.category_id
                  WHERE l.content_id = c.id AND cc.status = 'active'
                  ORDER BY l.sort_order, l.category_id LIMIT 1) AS link_name
           FROM contents c LEFT JOIN content_categories cat ON cat.id = c.category_id
          WHERE c.status = 'published' AND c.content_scope = '${FREE_COURSE_SCOPE}' AND c.access_level = 'free'
          ORDER BY CASE WHEN c.lesson_no > 0 THEN 0 ELSE 1 END, c.lesson_no ASC, c.sort_order ASC, c.id ASC`
      ).all()
    ).results || [];

  // 文章较多时分页展示：电脑每页 24 篇，手机每页 8 篇；非法页码自动回落到有效范围
  const PAGE_SIZE = perParam === "8" ? 8 : perParam === "24" ? 24 : isMobileRequest(request) ? 8 : 24;
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const requestedPage = asInt(pageUrl.searchParams.get("page"), 1);
  const page = Math.min(Math.max(1, requestedPage || 1), totalPages);
  const pageRows = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  // 数量文案支持 {count} 占位符，未自定义时与默认完全一致
  const countText = String(copy["public.courses.count"] || "").split("{count}").join(String(rows.length));

  const listHtml = rows.length
    ? `<div class="course-list-grid" data-course-page-size="${PAGE_SIZE}">${pageRows
        .map((item) => {
          const date = shortDate(item.updated_at || item.published_at || item.created_at);
          const excerpt = visibleExcerpt(item.title, item.excerpt);
          // 卡片标签取第一个归属（栏目或专题同权），历史数据回退到主分类
          const tagName = item.link_name || item.category_name;
          const cover = item.cover_image
            ? `<span class="course-card-cover"><img src="${escapeHtml(item.cover_image)}" alt="${escapeHtml(
                item.title
              )}" loading="lazy"></span>`
            : "";
          return `<a class="course-card" href="/library/${escapeHtml(item.slug)}/">
  ${cover}
  <span class="course-card-body">
    <span class="course-card-tags"><span class="m-tag free">免费</span>${
      tagName ? `<span class="m-tag soon">${escapeHtml(tagName)}</span>` : ""
    }</span>
    <h2 class="course-card-title">${escapeHtml(item.title)}</h2>
    ${excerpt ? `<span class="course-card-desc">${escapeHtml(excerpt)}</span>` : ""}
    <span class="course-card-foot"><span class="course-card-date">更新 ${date}</span><span class="course-card-go">开始学习 →</span></span>
  </span>
</a>`;
        })
        .join("")}</div>`
    : `<div class="home-empty">
        <h2 data-copy="public.courses.empty.title">暂时还没有发布免费课程</h2>
        <p data-copy="public.courses.empty.description">免费课程正在整理中，可以先去<a href="/guide/">独立站入门</a>栏目看看。</p>
      </div>`;

  // 分页：上一页 / 页码 / 下一页；只有一页时不渲染
  const pagerHtml =
    totalPages > 1
      ? `<nav class="course-pager" aria-label="免费文章分页">
  ${
    page > 1
      ? `<a class="course-pager-btn" href="${pageHref(page - 1)}" rel="prev">上一页</a>`
      : `<span class="course-pager-btn is-disabled" aria-disabled="true">上一页</span>`
  }
  <span class="course-pager-pages">
    ${pagerNumbers(totalPages, page)
      .map((n) =>
        n === "…"
          ? `<span class="course-pager-gap" aria-hidden="true">…</span>`
          : n === page
            ? `<span class="course-pager-num is-current" aria-current="page">${n}</span>`
            : `<a class="course-pager-num" href="${pageHref(n)}" aria-label="第 ${n} 页">${n}</a>`
      )
      .join("")}
  </span>
  ${
    page < totalPages
      ? `<a class="course-pager-btn" href="${pageHref(page + 1)}" rel="next">下一页</a>`
      : `<span class="course-pager-btn is-disabled" aria-disabled="true">下一页</span>`
  }
</nav>`
      : "";

  // 视口校准：窄屏（≤860px）按 8 篇/页，宽屏按 24 篇/页；只在密度不一致时跳转一次
  const pageSizeSyncScript = rows.length
    ? `<script>(function(){var el=document.querySelector("[data-course-page-size]");if(!el)return;var cur=el.getAttribute("data-course-page-size");var want=window.matchMedia("(max-width:860px)").matches?"8":"24";if(cur!==want){var u=new URL(location.href);u.searchParams.set("per",want);location.replace(u.toString());}})();</script>`
    : "";

  // 专题入口：只展示启用中的专题分类，篇数为已发布免费文章数
  const topicRows =
    (
      await env.DB.prepare(
        `SELECT cat.id, cat.slug, cat.name, cat.description, cat.sort_order,
                COUNT(c.id) AS article_count
           FROM content_categories cat
           LEFT JOIN content_category_links l ON l.category_id = cat.id
           LEFT JOIN contents c ON c.id = l.content_id
                AND c.status = 'published' AND c.content_scope = '${FREE_COURSE_SCOPE}' AND c.access_level = 'free'
          WHERE cat.type = 'topic' AND cat.status = 'active'
          GROUP BY cat.id
          ORDER BY cat.sort_order, cat.id`
      ).all()
    ).results || [];

  const topicsHtml = topicRows.length
    ? `<div class="course-topics">${topicRows
        .map((topic, index) => {
          const name = freeCourseTopicName(copy, topic);
          const count = Number(topic.article_count) || 0;
          return `<a class="course-topic-card${count ? "" : " is-empty"}" href="/topics/${escapeHtml(topic.slug)}/">
  <span class="course-topic-top">
    <span class="course-topic-num">${String(index + 1).padStart(2, "0")}</span>
    <span class="course-topic-count${count ? "" : " is-empty"}">${count ? `${count} 篇` : "筹备中"}</span>
  </span>
  <span class="course-topic-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
  ${topic.description ? `<span class="course-topic-desc">${escapeHtml(topic.description)}</span>` : ""}
  <span class="course-topic-go">${count ? "进入专题 →" : "查看专题 →"}</span>
</a>`;
        })
        .join("")}</div>`
    : "";

  const body = `
<div class="m-page-head">
  <span class="section-kicker">FREE COURSES</span>
  <h1 data-copy="public.courses.title">免费课程</h1>
  <p data-copy="public.courses.intro">不用注册、不用登录，付费课程与工具另有会员入口。这里只列出已发布的免费公开课程。</p>
  ${rows.length ? `<p class="course-list-count">${escapeHtml(countText)}</p>` : ""}
</div>
${
  topicsHtml
    ? `<section class="course-topics-section">
  <div class="course-topics-head">
    <h2 data-copy="public.courses.topics.title">专题学习路径</h2>
    <p data-copy="public.courses.topics.description">按专题顺序系统学习；每个专题内的文章仍可单独阅读。</p>
  </div>
  ${topicsHtml}
</section>`
    : ""
}
<div style="margin-top:${topicsHtml ? 40 : 28}px;">
  ${topicsHtml && page === 1 ? '<h2 class="course-list-title" data-copy="public.courses.list.title">全部免费文章</h2>' : ""}
  ${listHtml}
  ${pagerHtml}
</div>
${pageSizeSyncScript}`;

  return new Response(publicShell({ title: "免费课程", description: "独立站春哥免费课程，无需登录即可阅读。", path: requestPath(request), body }), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
  });
}

/* --------------------------- 免费课程专题列表 --------------------------- */

/**
 * 免费课程专题页：只展示该专题关联的「已发布 + 免费公开」文章。
 * 文章本体仍只有一条记录，同一篇文章可以出现在多个专题中。
 */
async function handlePublicTopicDetail(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const slug = url.pathname.replace(/^\/topics\//, "").replace(/\/$/, "");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    return new Response("页面不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  const topic = await env.DB.prepare(
    "SELECT id, name, slug, description FROM content_categories WHERE slug = ? AND type = 'topic' AND status = 'active'"
  )
    .bind(slug)
    .first();
  if (!topic) {
    return new Response(
      publicShell({
        title: "专题不存在",
        description: "专题不存在或尚未开放。",
        path: requestPath(request),
        body: `<div class="m-page-head"><h1>专题不存在或尚未开放</h1><p>可以返回免费课程页查看全部专题。</p></div><a class="btn btn-primary" href="/courses/">返回免费课程</a>`,
      }),
      { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS } }
    );
  }

  const copy = await loadCopy(env);
  const topicName = freeCourseTopicName(copy, topic);
  const rows =
    (
      await env.DB.prepare(
        `SELECT c.id, c.slug, c.title, c.excerpt, c.content_type, c.sort_order, c.lesson_no,
                c.published_at, c.created_at, c.updated_at, cat.name AS category_name
           FROM contents c
           JOIN content_category_links l ON l.content_id = c.id
           LEFT JOIN content_categories cat ON cat.id = c.category_id
          WHERE l.category_id = ? AND c.status = 'published'
            AND c.content_scope = '${FREE_COURSE_SCOPE}' AND c.access_level = 'free'
          ORDER BY l.sort_order ASC, CASE WHEN c.lesson_no > 0 THEN 0 ELSE 1 END, c.lesson_no ASC,
                   c.sort_order ASC, c.id ASC`
      )
        .bind(topic.id)
        .all()
    ).results || [];

  const listHtml = rows.length
    ? rows
        .map((item, index) => {
          const date = shortDate(item.published_at || item.created_at);
          const typeTag = item.content_type === "chapter" ? `<span class="m-tag">章节</span>` : "";
          return `<div class="m-row">
  <span class="m-row-num">${String(index + 1).padStart(2, "0")}</span>
  <div class="m-row-main">
    <a class="m-row-title" href="/library/${escapeHtml(item.slug)}/">${escapeHtml(item.title)} <span class="m-tag free">免费</span>${typeTag}</a>
    ${visibleExcerpt(item.title, item.excerpt) ? `<p class="m-row-desc">${escapeHtml(visibleExcerpt(item.title, item.excerpt))}</p>` : ""}
  </div>
  <div class="m-row-meta"><span>${escapeHtml(item.category_name || "免费课程")}</span><span>${date}</span></div>
  <span class="m-row-arrow" aria-hidden="true">→</span>
</div>`;
        })
        .join("")
    : `<div class="home-empty">
        <h2>该分类暂时还没有关联文章</h2>
        <p>可以先返回<a href="/courses/">免费课程</a>查看全部专题与文章。</p>
      </div>`;

  const body = `
<div class="m-crumb" style="margin-bottom:18px;">
  <a href="/">首页</a><span>/</span><a href="/courses/">免费课程</a><span>/</span><span>${escapeHtml(topicName)}</span>
</div>
<div class="m-page-head">
  <span class="section-kicker">TOPIC</span>
  <h1>${escapeHtml(topicName)}</h1>
  ${topic.description ? `<p>${escapeHtml(topic.description)}</p>` : ""}
  <p class="course-list-count">共 ${rows.length} 篇免费文章 · 无需登录即可阅读</p>
</div>
<div style="margin-top:24px;">
  <h2 style="font-size:18px;margin:0 0 12px;">专题文章</h2>
  ${listHtml}
</div>
<p style="margin-top:28px;"><a class="btn btn-ghost btn-sm" href="/courses/">← 返回免费课程</a></p>`;

  // 专题分享描述：有描述用描述，否则生成含篇数的说明，避免与标题重复
  const topicShareDesc =
    String(topic.description || "").trim() ||
    `${topicName}专题：共 ${rows.length} 篇独立站实操文章，从选品、建站到营销推广，逐篇讲透可落地的做法。`;
  return new Response(publicShell({ title: topicName, description: topicShareDesc, path: requestPath(request), body }), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
  });
}

/* -------------- 公开栏目页（导航分类动态课程列表） -------------- */

const NAV_SECTIONS = {
  guide: { prefix: "public.guide.", categorySlug: "free-guide", defaultTitle: "独立站入门", defaultDesc: "从零理解独立站：流量、转化、交付三件事，先建立全局地图，再动手。" },
  products: { prefix: "public.products.", categorySlug: "free-products", defaultTitle: "选品知识库", defaultDesc: "选品不是找爆款，而是找到能稳定交付、能复购、能投广告的产品。" },
  build: { prefix: "public.tutorials.", categorySlug: "free-build", defaultTitle: "建站教程", defaultDesc: "建站的目标不是好看，而是让陌生人敢下单。从域名、收款到物流和信任页面，按真实上线顺序排列。" },
  marketing: { prefix: "public.marketing.", categorySlug: "free-marketing", defaultTitle: "营销知识", defaultDesc: "独立站的流量只有三条路：付费广告、社媒内容、自然搜索。先把一条跑通，再考虑放大。" },
};

/**
 * 公开栏目页：根据 nav_category 动态读取「已发布 + 免费公开」课程。
 * 会员课程不会出现在公开栏目，必须登录会员中心才能访问，避免绕过鉴权。
 */
async function handleNavSection(request, env, navKey) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }
  const cfg = NAV_SECTIONS[navKey];
  if (!cfg) return fail(404, "not_found", "栏目不存在。");

  const copy = await loadCopy(env);
  const t = (k, d) => copy[cfg.prefix + k] || d;

  // 栏目归属：多选关联命中的栏目，或历史数据的主栏目字段，二者取并集（支持一稿多栏目）
  const rows = (
    await env.DB.prepare(
      `SELECT c.id, c.slug, c.title, c.excerpt, c.access_level, c.content_type,
              c.sort_order, c.lesson_no, c.published_at, c.created_at, cat.name AS category_name
         FROM contents c LEFT JOIN content_categories cat ON cat.id = c.category_id
        WHERE c.status = 'published' AND c.content_scope = '${FREE_COURSE_SCOPE}' AND c.access_level = 'free'
          AND (
            c.nav_category = ?
            OR EXISTS (
              SELECT 1 FROM content_category_links l
                JOIN content_categories cc ON cc.id = l.category_id
               WHERE l.content_id = c.id AND cc.status = 'active'
                 AND cc.type = 'course' AND cc.slug = ?
            )
          )
        ORDER BY CASE WHEN c.lesson_no > 0 THEN 0 ELSE 1 END, c.lesson_no ASC, c.sort_order ASC, c.id ASC`
    )
      .bind(navKey, cfg.categorySlug)
      .all()
  ).results || [];

  const listHtml = rows.length
    ? rows
        .map((item, index) => {
          const date = shortDate(item.published_at || item.created_at);
          const typeTag = item.content_type === "chapter" ? `<span class="m-tag">章节</span>` : "";
          return `<div class="m-row">
  <span class="m-row-num">${String(index + 1).padStart(2, "0")}</span>
  <div class="m-row-main">
    <a class="m-row-title" href="/library/${escapeHtml(item.slug)}/">${escapeHtml(item.title)} <span class="m-tag free">免费</span>${typeTag}</a>
    ${visibleExcerpt(item.title, item.excerpt) ? `<p class="m-row-desc">${escapeHtml(visibleExcerpt(item.title, item.excerpt))}</p>` : ""}
  </div>
  <div class="m-row-meta">${item.category_name ? `<span>${escapeHtml(item.category_name)}</span>` : ""}<span>${date}</span></div>
  <span class="m-row-arrow" aria-hidden="true">→</span>
</div>`;
        })
        .join("")
    : `<p style="color:var(--muted);font-size:13px;">该栏目暂无免费公开课程，可以先去<a href="/courses/" style="color:var(--orange-deep);">免费课程</a>看看。</p>`;

  const title = t("title", cfg.defaultTitle);
  const desc = t("description", cfg.defaultDesc);
  const sectionTitle = t("section.title", "全部文章");

  const body = `
<div class="m-page-head">
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(desc)}</p>
</div>
<div style="margin-top:24px;">
  <h2 style="font-size:18px;margin:0 0 12px;">${escapeHtml(sectionTitle)}</h2>
  ${listHtml}
</div>`;

  return new Response(publicShell({ title, description: desc, path: requestPath(request), body }), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
  });
}

/* --------------------------- 公开学员案例 --------------------------- */

/** 案例卡片 · 三个真实维度（空值不渲染，避免占位与编造） */
function caseFactsHtml(item) {
  const facts = [
    ["学员背景", item.student_background],
    ["项目方向", item.project_direction],
    ["主要特点", item.main_features],
  ].filter(([, value]) => String(value || "").trim());
  if (!facts.length) return "";
  return `<dl class="case-facts">${facts
    .map(([label, value]) => `<div><dt>${label}</dt><dd>${escapeHtml(String(value).trim())}</dd></div>`)
    .join("")}</dl>`;
}

function caseCardHtml(item) {
  const cover = item.cover_image
    ? `<img src="${escapeHtml(item.cover_image)}" alt="${escapeHtml(item.title)}" loading="lazy">`
    : `<span class="case-cover-placeholder" aria-hidden="true">案例</span>`;
  return `<a class="case-card" href="/cases/${escapeHtml(item.slug)}/">
  <div class="case-top">${cover}</div>
  <span class="case-niche">${escapeHtml(item.category || "学员案例")}</span>
  <h3>${escapeHtml(item.title)}</h3>
  ${caseFactsHtml(item)}
  ${item.summary ? `<p class="case-quote">${escapeHtml(item.summary)}</p>` : ""}
  <span class="case-card-go">查看案例 →</span>
</a>`;
}

async function handlePublicCaseList(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const rows =
    (
      await env.DB.prepare(
        `SELECT title, slug, cover_image, summary, student_background, project_direction, main_features,
                category, published_at, created_at
           FROM cases WHERE status = 'published'
          ORDER BY sort_order ASC, COALESCE(published_at, created_at) DESC, id DESC`
      ).all()
    ).results || [];

  const listHtml = rows.length
    ? `<div class="list-head" style="display:flex;align-items:baseline;justify-content:space-between;margin:0 0 18px;"><h2 data-copy="public.cases.list.title" style="margin:0;">全部案例</h2><span style="color:var(--muted);font-size:12px;">共 ${rows.length} 篇</span></div><div class="case-grid">${rows.map(caseCardHtml).join("")}</div>`
    : `<div class="case-empty" style="padding:24px 0;">
        <h2 data-copy="public.cases.empty.title" style="font-size:18px;margin:0 0 8px;">案例正在整理中</h2>
        <p data-copy="public.cases.empty.description" style="color:var(--muted);font-size:13px;margin:0;">学员案例正在整理中，可以先去<a href="/courses/" style="color:var(--orange-deep);">免费课程</a>看看。</p>
      </div>`;

  const body = `
<div class="m-page-head">
  <h1 data-copy="public.cases.title">学员案例</h1>
  <p data-copy="public.cases.description">真实学员的独立站实战记录：从选品、建站到出单的全过程复盘。</p>
</div>
<div style="margin-top:24px;">${listHtml}</div>`;

  return new Response(
    publicShell({ title: "学员案例", description: "独立站春哥学员案例，真实独立站实战复盘。", path: requestPath(request), body }),
    {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
    }
  );
}

async function handlePublicCaseDetail(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const slug = url.pathname.replace(/^\/cases\//, "").replace(/\/$/, "");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    return new Response("页面不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  const row = await env.DB.prepare("SELECT * FROM cases WHERE slug = ? AND status = 'published'").bind(slug).first();
  if (!row) {
    return new Response(
      publicShell({
        title: "案例不存在",
        description: "案例不存在或尚未发布。",
        path: requestPath(request),
        body: `<div class="m-page-head"><h1>案例不存在或尚未发布</h1><p>可以返回案例列表查看其他学员案例。</p></div><a class="btn btn-primary" href="/cases/"><span data-copy="public.cases.detail.back">返回学员案例</span></a>`,
      }),
      { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS } }
    );
  }

  const rendered = renderBody(row.body, row.content_format);
  const coverHtml = row.cover_image
    ? `<img class="case-detail-cover" src="${escapeHtml(row.cover_image)}" alt="${escapeHtml(row.title)}">`
    : "";
  const linkHtml = row.external_link
    ? `<p style="margin-top:20px;"><a class="btn btn-ghost btn-sm" href="${escapeHtml(row.external_link)}" target="_blank" rel="noopener nofollow">查看相关链接 ↗</a></p>`
    : "";
  const tocHtml = rendered.toc.length >= 2
    ? `<div class="m-aside-card"><h3>本篇目录</h3><div class="m-toc">${rendered.toc
        .map((t) => `<a class="lv${t.level}" href="#${t.id}">${escapeHtml(t.text)}</a>`)
        .join("")}</div></div>`
    : "";

  const factsHtml = caseFactsHtml(row);

  const body = `
<div class="m-article-layout${tocHtml ? "" : " is-single"}">
  <div>
    <div class="m-crumb" style="margin-bottom:18px;">
      <a href="/">首页</a><span>/</span><a href="/cases/">学员案例</a><span>/</span><span>${escapeHtml(row.category || "案例")}</span>
    </div>
    <div class="m-article-head">
      <div style="display:flex;gap:8px;align-items:center;"><span class="m-tag soon">${escapeHtml(row.category || "学员案例")}</span></div>
      <h1>${escapeHtml(row.title)}</h1>
      <div class="m-article-meta">
        <span>发布 ${formatDate(row.published_at || row.created_at)}</span>
        <span>更新 ${formatDate(row.updated_at)}</span>
      </div>
    </div>
    ${row.summary ? `<p class="case-detail-summary">${escapeHtml(row.summary)}</p>` : ""}
    ${factsHtml ? `<div class="case-detail-facts">${factsHtml}</div>` : ""}
    ${coverHtml}
    <article class="prose m-article-body">${rendered.html}</article>
    <div class="case-wechat-cta">
      <div class="case-wechat-cta-text">
        <h3 data-copy="public.cases.detail.wechat.title">想结合自己的产品聊聊？</h3>
        <p data-copy="public.cases.detail.wechat.description">带上你的产品、当前进度和遇到的问题，通过微信说明情况，再一起判断下一步该做什么。</p>
      </div>
      <button class="btn btn-primary" type="button" data-copy-text="ch022427" data-copy="public.cases.detail.wechat.button">复制微信号</button>
    </div>
    ${linkHtml}
    <p style="margin-top:28px;"><a class="btn btn-ghost btn-sm" href="/cases/"><span data-copy="public.cases.detail.back">返回学员案例</span></a></p>
  </div>
  ${tocHtml ? `<aside class="m-aside">${tocHtml}</aside>` : ""}
</div>`;

  return new Response(publicShell({ title: row.title, description: row.summary || row.title, path: requestPath(request), body }), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
  });
}

/* --------------------------- 后台输入校验 --------------------------- */

function asInt(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** 生成最终的访问路径：按标题转拼音；冲突时依次追加 -2、-3… 不覆盖已有内容 */
async function uniqueSlug(db, table, base, excludeId) {
  const safeBase = String(base || "").replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "") || "course";
  for (let i = 1; i <= 500; i++) {
    const candidate = i === 1 ? safeBase : `${safeBase}-${i}`;
    const row = excludeId
      ? await db.prepare(`SELECT id FROM ${table} WHERE slug = ? AND id <> ?`).bind(candidate, excludeId).first()
      : await db.prepare(`SELECT id FROM ${table} WHERE slug = ?`).bind(candidate).first();
    if (!row) return candidate;
  }
  return `${safeBase}-${Date.now().toString(36)}`;
}

function normalizeContentInput(body) {
  const title = String(body.title || "").trim();
  if (!title || title.length > 120) {
    return { error: "invalid_title", message: "标题不能为空，且不超过 120 个字。" };
  }

  // 允许留空：保存时由服务端按标题自动生成拼音 slug，并做唯一性处理
  // 用户输入时自动标准化为小写+短横线（如 "Budget List" → "budget-list"）
  const slug = normalizeSlugInput(body.slug);
  if (slug && !/^[a-z0-9][a-z0-9-]{0,80}$/.test(slug)) {
    return { error: "invalid_slug", message: "访问路径只能使用小写字母、数字和短横线。" };
  }

  const accessLevel = ["free", "member"].includes(body.access_level) ? body.access_level : "member";
  const status = ["draft", "published", "archived"].includes(body.status) ? body.status : "draft";
  const contentType = ["article", "chapter"].includes(body.content_type) ? body.content_type : "article";
  const navCategory = ["guide", "products", "build", "marketing", "member"].includes(body.nav_category)
    ? body.nav_category
    : null;
  const contentFormat = body.content_format === "html" ? "html" : "markdown";

  const rawBody = String(body.body || "");
  if (rawBody.length > 500000) {
    return { error: "body_too_long", message: "正文超过 50 万字符，请拆分为多篇。" };
  }
  // 富文本必须经白名单过滤；Markdown 保持原样
  const bodyText = contentFormat === "html" ? sanitizeHtml(rawBody) : rawBody;

  const excerpt = String(body.excerpt || "").trim().slice(0, 300);
  const categoryId = body.category_id === null || body.category_id === "" || body.category_id === undefined
    ? null
    : asInt(body.category_id, -1);
  if (categoryId !== null && categoryId < 1) {
    return { error: "invalid_category", message: "请选择有效的课程分类。" };
  }

  const sortOrder = Math.max(0, Math.min(9999, asInt(body.sort_order, 0)));
  const coverImage = String(body.cover_image || "").trim();
  const safeCover = coverImage && (/^\/media\//.test(coverImage) || /^https?:\/\//i.test(coverImage))
    ? coverImage
    : coverImage
      ? null
      : "";

  // 章节：仅 chapter 类型使用；每章校验标题、正文、排序
  let chapters = [];
  if (contentType === "chapter" && Array.isArray(body.chapters)) {
    const rawChapters = body.chapters;
    if (rawChapters.length === 0) {
      return { error: "chapters_required", message: "章节类型至少需要一个章节。" };
    }
    if (rawChapters.length > 200) {
      return { error: "too_many_chapters", message: "章节数量不能超过 200。" };
    }
    for (let i = 0; i < rawChapters.length; i++) {
      const ch = rawChapters[i] || {};
      const chTitle = String(ch.title || "").trim();
      if (!chTitle || chTitle.length > 200) {
        return { error: "invalid_chapter_title", message: `第 ${i + 1} 章标题不能为空且不超过 200 字。` };
      }
      const chBody = String(ch.body || "");
      if (chBody.length > 500000) {
        return { error: "chapter_body_too_long", message: `第 ${i + 1} 章正文超过 50 万字符。` };
      }
      const chBodySafe = contentFormat === "html" ? sanitizeHtml(chBody) : chBody;
      const chSort = Math.max(0, Math.min(9999, asInt(ch.sort_order, i)));
      chapters.push({ title: chTitle, body: chBodySafe, sortOrder: chSort });
    }
  }

  return {
    title,
    slug,
    categoryId,
    contentType,
    navCategory,
    contentFormat,
    excerpt,
    body: bodyText,
    coverImage: safeCover,
    accessLevel,
    status,
    sortOrder,
    chapters,
  };
}

function normalizeCategoryInput(body) {
  const name = String(body.name || "").trim();
  if (!name || name.length > 60) {
    return { error: "invalid_name", message: "分类名称不能为空且不超过 60 字。" };
  }
  const slug = normalizeSlugInput(body.slug);
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(slug)) {
    return { error: "invalid_slug", message: "分类标识只能使用小写字母、数字和短横线。" };
  }
  const type = ["course", "resource", "tool", "topic"].includes(body.type) ? body.type : "course";
  const status = ["active", "disabled"].includes(body.status) ? body.status : "active";
  const description = String(body.description || "").trim().slice(0, 300);
  const sortOrder = Math.max(0, Math.min(9999, asInt(body.sort_order, 0)));
  return { name, slug, type, status, description, sortOrder };
}

async function replaceChapters(db, contentId, chapters) {
  await db.prepare("DELETE FROM content_chapters WHERE content_id = ?").bind(contentId).run();
  const now = nowIso();
  const stmt = db.prepare(
    "INSERT INTO content_chapters (content_id, title, body, sort_order, created_at) VALUES (?, ?, ?, ?, ?)"
  );
  for (const ch of chapters) {
    await stmt.bind(contentId, ch.title, ch.body, ch.sortOrder, now).run();
  }
}

function hasResourceBody(value) {
  const html = String(value || "").trim();
  return Boolean(html && (bodyToShareText(html) || /<(img|video|audio|iframe|table)\b/i.test(html)));
}

function normalizeResourceInput(body) {
  const title = String(body.title || "").trim();
  if (!title || title.length > 120) {
    return { error: "invalid_title", message: "资料标题不能为空，且不超过 120 个字。" };
  }

  // 历史类型字段仅用于兼容旧数据；新资料不再要求选择，正文与附件可自由组合
  const requestedResourceType = String(body.resource_type || "").trim();
  if (requestedResourceType && !RESOURCE_TYPE_VALUES.includes(requestedResourceType)) {
    return { error: "invalid_resource_type", message: "资料类型不正确。" };
  }
  const resourceType = requestedResourceType || RESOURCE_TYPE_ARTICLE;

  // URL Slug：可选；留空时由创建接口按 id 自动生成
  // 用户输入时自动标准化为小写+短横线
  const slugRaw = normalizeSlugInput(body.slug);
  if (slugRaw && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slugRaw)) {
    return { error: "invalid_slug", message: "URL Slug 只能使用小写字母、数字与短横线。" };
  }
  const slug = slugRaw || null;

  // 所属分类：必填，且必须是六个固定分类之一（六分类有效性由接口异步校验）
  const categoryId = asInt(body.category_id, -1);
  if (categoryId < 1) {
    return { error: "category_required", message: "请选择所属分类（六个固定分类之一），分类不能为空。" };
  }

  // 权限固定为 VIP 会员：忽略请求中的 access_level，服务端强制写入 member
  const accessLevel = "member";
  const status = ["draft", "published", "archived"].includes(body.status) ? body.status : "draft";
  const coverImage = String(body.cover_image || "").trim().slice(0, 300) || null;
  const excerpt = String(body.excerpt || "").trim().slice(0, 300) || null;
  const bodyText = String(body.body || "").trim().slice(0, 100000) || null;
  const description = String(body.description || "").trim().slice(0, 500) || null;
  const version = String(body.version || "v1.0").trim().slice(0, 30);
  const sortOrder = Math.max(0, Math.min(9999, asInt(body.sort_order, 0)));

  // 标签：逗号（中英文）分隔，去重去空，单个不超过 20 字，最多 10 个
  const tags =
    String(body.tags || "")
      .split(/[,，]/)
      .map((t) => t.trim().slice(0, 20))
      .filter(Boolean)
      .filter((t, i, arr) => arr.indexOf(t) === i)
      .slice(0, 10)
      .join(",") || null;

  const fileKey = String(body.file_key || "").trim() || null;
  if (fileKey && (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(fileKey) || fileKey.includes(".."))) {
    return { error: "invalid_file_key", message: "R2 文件路径不正确，只能包含字母、数字、点、下划线与斜杠。" };
  }
  const fileName = (String(body.file_name || "").trim() || (fileKey ? fileKey.split("/").pop() : "")) || null;
  if (fileName && fileName.length > 200) {
    return { error: "invalid_file_name", message: "文件名过长。" };
  }
  const fileTypeRaw = String(body.file_type || "").trim().toLowerCase();
  if (fileTypeRaw && !/^[a-z0-9]{1,12}$/.test(fileTypeRaw)) {
    return { error: "invalid_file_type", message: "文件类型只能使用字母或数字，例如 pdf、xlsx。" };
  }
  const fileType = fileTypeRaw || (fileKey ? "file" : null);
  const sizeRaw = Math.max(0, asInt(body.file_size, 0));
  const fileSize = fileKey || fileName ? sizeRaw : null;
  if (status === "published" && !fileKey && !hasResourceBody(bodyText)) {
    return { error: "content_required", message: "发布前请填写正文或上传附件，至少保留一项。" };
  }

  return {
    title,
    slug,
    resourceType,
    categoryId,
    accessLevel,
    status,
    coverImage,
    excerpt,
    bodyText,
    description,
    tags,
    fileKey,
    fileName,
    fileType,
    fileSize,
    version,
    sortOrder,
  };
}

function normalizeToolInput(body) {
  const name = String(body.name || "").trim();
  if (!name || name.length > 80) {
    return { error: "invalid_name", message: "工具名称不能为空，且不超过 80 个字。" };
  }

  const slug = normalizeSlugInput(body.slug);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) {
    return { error: "invalid_slug", message: "工具标识只能使用小写字母、数字与短横线。" };
  }

  const entryUrl = String(body.entry_url || "").trim();
  if (!entryUrl.startsWith("/tools/") || entryUrl.length > 200 || entryUrl.includes("..")) {
    return { error: "invalid_entry_url", message: "入口路径必须以 /tools/ 开头，例如 /tools/pricing/。" };
  }

  const intro = String(body.intro || "").trim().slice(0, 300);
  const usageText = String(body.usage_text || "").trim().slice(0, 300);
  const accessLevel = ["free", "member"].includes(body.access_level) ? body.access_level : "member";
  const status = ["draft", "published", "archived"].includes(body.status) ? body.status : "draft";
  const sortOrder = Math.max(0, Math.min(9999, asInt(body.sort_order, 0)));

  return { name, slug, entryUrl, intro, usageText, accessLevel, status, sortOrder };
}

function normalizeCaseInput(body) {
  const title = String(body.title || "").trim();
  if (!title || title.length > 120) {
    return { error: "invalid_title", message: "案例标题不能为空，且不超过 120 个字。" };
  }

  const slug = normalizeSlugInput(body.slug);
  if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(slug)) {
    return { error: "invalid_slug", message: "访问路径只能使用小写字母、数字和短横线。" };
  }

  const coverImage = String(body.cover_image || "").trim();
  if (coverImage && (!/^\/media\/[a-z0-9-]+\.(jpg|jpeg|png|webp|gif)$/.test(coverImage) || coverImage.length > 300)) {
    return { error: "invalid_cover", message: "封面图片必须是站内 /media/ 图片地址，请先上传封面。" };
  }

  const externalLink = String(body.external_link || "").trim();
  if (externalLink && (!/^https?:\/\//i.test(externalLink) || externalLink.length > 300)) {
    return { error: "invalid_link", message: "外部链接必须以 http:// 或 https:// 开头。" };
  }

  const contentFormat = body.content_format === "html" ? "html" : "markdown";
  const rawBody = String(body.body || "");
  if (rawBody.length > 500000) {
    return { error: "body_too_long", message: "正文超过 50 万字符，请拆分为多篇。" };
  }
  const bodyText = contentFormat === "html" ? sanitizeHtml(rawBody) : rawBody;

  const summary = String(body.summary || "").trim().slice(0, 300);
  const category = String(body.category || "").trim().slice(0, 60);
  // 案例三个展示维度：均为选填，空值时不展示，不做任何默认填充
  const studentBackground = String(body.student_background || "").trim().slice(0, 120);
  const projectDirection = String(body.project_direction || "").trim().slice(0, 60);
  const mainFeatures = String(body.main_features || "").trim().slice(0, 200);
  const status = ["draft", "published", "archived"].includes(body.status) ? body.status : "draft";
  const sortOrder = Math.max(0, Math.min(9999, asInt(body.sort_order, 0)));
  const showOnHome = body.show_on_home === 1 || body.show_on_home === "1" || body.show_on_home === true ? 1 : 0;

  let publishedAt = String(body.published_at || "").trim();
  if (publishedAt) {
    const parsed = Date.parse(publishedAt);
    publishedAt = Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
  }

  return {
    title,
    slug,
    coverImage,
    summary,
    studentBackground,
    projectDirection,
    mainFeatures,
    body: bodyText,
    contentFormat,
    category,
    externalLink,
    status,
    sortOrder,
    showOnHome,
    publishedAt,
  };
}

/* ------------------------------------------------------------------ */
/* 会员工具计算（全部在服务端完成，前端只拿结果）                        */
/* ------------------------------------------------------------------ */

const CURRENCY_SYMBOLS = { USD: "$", EUR: "€", GBP: "£", CNY: "¥" };

function currencyOf(body) {
  const code = String((body && body.currency) || "USD").toUpperCase();
  return CURRENCY_SYMBOLS[code] ? code : "USD";
}

function moneyValue(value, currency) {
  const symbol = CURRENCY_SYMBOLS[currency] || "$";
  const num = Number(value);
  const safe = Number.isFinite(num) ? num : 0;
  const sign = safe < 0 ? "-" : "";
  return `${sign}${symbol}${Math.abs(safe).toFixed(2)}`;
}

function pctValue(value) {
  const num = Number(value);
  return `${(Number.isFinite(num) ? num : 0).toFixed(1)}%`;
}

function pickNumbers(body, spec) {
  const values = {};
  for (const [key, min, max, label] of spec) {
    const raw = body ? body[key] : undefined;
    const num = Number(raw);
    if (raw === "" || raw === null || raw === undefined || !Number.isFinite(num) || num < min || num > max) {
      return { error: "invalid_input", message: `请填写有效的${label}（范围 ${min} 到 ${max}）。` };
    }
    values[key] = num;
  }
  return { values };
}

function pickText(body, key, label, maxLength) {
  const value = String((body && body[key]) || "").trim();
  if (!value) return { error: "invalid_input", message: `请填写${label}。` };
  if (value.length > maxLength) {
    return { error: "invalid_input", message: `${label}不能超过 ${maxLength} 个字。` };
  }
  return { value };
}

function calcPricing(body, currency) {
  const picked = pickNumbers(body, [
    ["product_cost", 0, 1000000, "产品成本"],
    ["shipping_cost", 0, 1000000, "物流成本"],
    ["ad_cost", 0, 1000000, "广告获客成本"],
    ["fee_rate", 0, 50, "交易费率"],
    ["target_margin", 0, 90, "目标毛利率"],
  ]);
  if (picked.error) return picked;
  const v = picked.values;

  const feeRate = v.fee_rate / 100;
  const margin = v.target_margin / 100;
  if (feeRate + margin >= 1) {
    return { error: "invalid_margin", message: "目标毛利率与交易费率之和必须小于 100%。" };
  }

  const unitCost = v.product_cost + v.shipping_cost + v.ad_cost;
  const breakeven = unitCost / (1 - feeRate);
  const suggested = unitCost / (1 - feeRate - margin);
  const feeAtPrice = suggested * feeRate;
  const grossProfit = suggested - unitCost - feeAtPrice;
  const adShare = suggested > 0 ? (v.ad_cost / suggested) * 100 : 0;

  const advice = [];
  if (adShare > 30) {
    advice.push(`广告获客成本占售价 ${pctValue(adShare)}，占比偏高；先用小预算验证素材与转化率，再考虑放量。`);
  } else {
    advice.push(`广告获客成本占售价 ${pctValue(adShare)}，在可接受区间；放量时仍需盯住 CPA 变化。`);
  }
  if (v.target_margin < 20) {
    advice.push("目标毛利率低于 20%，退款、汇损或运费上涨就可能吃掉利润，建议留出更高安全垫。");
  }
  if (suggested < 20) {
    advice.push("建议售价偏低，低价品的物流与客服成本占比更高，优先考虑提高客单价或做组合销售。");
  }
  advice.push(`定价前再用利润计算器复核一遍：按 ${moneyValue(suggested, currency)} 售价，退款与广告波动会直接影响净利。`);

  return {
    ok: true,
    data: {
      headline: {
        label: "建议售价",
        value: moneyValue(suggested, currency),
        note: `保本价 ${moneyValue(breakeven, currency)} · 单件毛利 ${moneyValue(grossProfit, currency)}`,
      },
      items: [
        { label: "到手成本", value: moneyValue(unitCost, currency), note: "产品 + 物流 + 广告获客" },
        { label: "保本售价", value: moneyValue(breakeven, currency), note: "不含目标毛利，低于此价即亏损" },
        { label: "交易费（按建议售价）", value: moneyValue(feeAtPrice, currency), note: `${pctValue(v.fee_rate)} 费率` },
        { label: "单件毛利", value: moneyValue(grossProfit, currency), note: `实际毛利率 ${pctValue(suggested > 0 ? (grossProfit / suggested) * 100 : 0)}` },
        { label: "广告占售价", value: pctValue(adShare), note: "高于 30% 时放量风险较大" },
      ],
      advice,
    },
  };
}

function calcAds(body, currency) {
  const picked = pickNumbers(body, [
    ["aov", 0.01, 1000000, "客单价"],
    ["cvr", 0.01, 100, "转化率"],
    ["cpc", 0.001, 10000, "CPC"],
    ["gross_margin", 0, 100, "毛利率"],
  ]);
  if (picked.error) return picked;
  const v = picked.values;

  const cvr = v.cvr / 100;
  const grossMargin = v.gross_margin / 100;
  const cpa = v.cpc / cvr;
  const grossProfitPerOrder = v.aov * grossMargin;
  const allowedCpc = grossProfitPerOrder * cvr;
  const roas = cpa > 0 ? v.aov / cpa : 0;
  const profitPerOrder = grossProfitPerOrder - cpa;
  const adShare = v.aov > 0 ? (cpa / v.aov) * 100 : 0;
  const clicksPerOrder = 1 / cvr;
  const breakevenRoas = grossMargin > 0 ? 1 / grossMargin : 0;

  const money = (n) => moneyValue(n, currency);
  const advice = [];
  if (cpa > grossProfitPerOrder) {
    advice.push(`当前 CPA 已高于每单毛利，直接放量会放大亏损；先优化转化率、素材与落地页，或提高客单价。`);
  } else {
    advice.push(`当前结构每单可剩 ${money(profitPerOrder)}，具备放量空间；把 CPA 上限设为 ${money(grossProfitPerOrder)}，超过就降预算。`);
  }
  if (allowedCpc > v.cpc) {
    advice.push(`按当前转化率，CPC 可承受上限为 ${money(allowedCpc)}，还有 ${pctValue(allowedCpc > 0 ? ((allowedCpc - v.cpc) / allowedCpc) * 100 : 0)} 的空间。`);
  } else {
    advice.push(`当前 CPC 已超过可承受上限 ${money(allowedCpc)}，优先换素材或换受众，而不是继续加预算。`);
  }
  if (breakevenRoas > 0) {
    advice.push(`按 ${pctValue(v.gross_margin)} 毛利计算，保本 ROAS 约为 ${breakevenRoas.toFixed(2)}；当前 ROAS 约 ${roas.toFixed(2)}。`);
  }

  return {
    ok: true,
    data: {
      headline: {
        label: "单笔获客成本（CPA）",
        value: money(cpa),
        note: `保本 CPA ${money(grossProfitPerOrder)} · ${profitPerOrder >= 0 ? "每单余 " : "每单亏 "}${money(Math.abs(profitPerOrder))}`,
      },
      items: [
        { label: "每单毛利", value: money(grossProfitPerOrder), note: `客单价 × ${pctValue(v.gross_margin)} 毛利率` },
        { label: "单笔订单成本", value: money(cpa), note: `CPC ${money(v.cpc)} ÷ 转化率 ${pctValue(v.cvr)}` },
        { label: "当前每单盈亏", value: money(profitPerOrder), note: profitPerOrder >= 0 ? "广告后有正利润" : "广告后为亏损" },
        { label: "ROAS", value: roas.toFixed(2), note: `保本约 ${breakevenRoas.toFixed(2)}` },
        { label: "可承受 CPC 上限", value: money(allowedCpc), note: `当前 CPC ${money(v.cpc)}` },
        { label: "每单所需点击数", value: clicksPerOrder.toFixed(1), note: "用于估算广告点击量需求" },
        { label: "广告占售价", value: pctValue(adShare), note: "高于 40% 时利润空间很薄" },
      ],
      advice,
    },
  };
}

function calcProfit(body, currency) {
  const picked = pickNumbers(body, [
    ["price", 0.01, 1000000, "售价"],
    ["product_cost", 0, 1000000, "采购成本"],
    ["shipping_cost", 0, 1000000, "物流成本"],
    ["ad_cost", 0, 1000000, "广告成本"],
    ["fee_rate", 0, 50, "平台与收款费率"],
    ["refund_rate", 0, 100, "退款率"],
    ["other_cost", 0, 1000000, "其他成本"],
  ]);
  if (picked.error) return picked;
  const v = picked.values;

  const fee = v.price * (v.fee_rate / 100);
  const refundLoss = v.price * (v.refund_rate / 100);
  const totalCost = v.product_cost + v.shipping_cost + v.ad_cost + fee + refundLoss + v.other_cost;
  const netProfit = v.price - totalCost;
  const netMargin = (netProfit / v.price) * 100;
  const money = (n) => moneyValue(n, currency);

  const advice = [];
  if (netProfit < 0) {
    advice.push(`当前每单亏损 ${money(Math.abs(netProfit))}，不要放量；优先降低广告成本、提高售价，或重新核算物流。`);
  } else if (netMargin < 10) {
    advice.push(`净利率 ${pctValue(netMargin)}，低于 10% 安全线；退款率或运费稍有波动就可能吞掉利润。`);
  } else if (netMargin >= 20) {
    advice.push(`净利率 ${pctValue(netMargin)}，结构健康；可以测试放量，但持续盯住退款率与广告成本。`);
  } else {
    advice.push(`净利率 ${pctValue(netMargin)}，处于合理区间；建议保留 5% 以上的价格缓冲应对汇损与退货。`);
  }
  if (v.refund_rate > 8) {
    advice.push(`退款率 ${pctValue(v.refund_rate)} 偏高，检查产品描述、尺码表与物流时效承诺。`);
  }
  advice.push("把广告成本按「每单」录入，不要用账户总花费除以总订单数，否则会低估旺季获客成本。");

  return {
    ok: true,
    data: {
      headline: {
        label: "单笔净利",
        value: money(netProfit),
        note: `净利率 ${pctValue(netMargin)} · 总成本 ${money(totalCost)}`,
      },
      items: [
        { label: "采购成本", value: money(v.product_cost), note: "含包装与质检" },
        { label: "物流与尾程", value: money(v.shipping_cost), note: "头程 + 尾程 + 仓储" },
        { label: "广告成本", value: money(v.ad_cost), note: "按每单分摊" },
        { label: "平台与收款费", value: money(fee), note: `${pctValue(v.fee_rate)} 费率` },
        { label: "退款损耗", value: money(refundLoss), note: `按售价 × ${pctValue(v.refund_rate)} 估算` },
        { label: "其他成本", value: money(v.other_cost), note: "客服、汇损、耗材等" },
        { label: "总成本", value: money(totalCost), note: "以上各项之和" },
        { label: "净利率", value: pctValue(netMargin), note: "净利 ÷ 售价" },
      ],
      advice,
    },
  };
}

const EU_US_CALENDAR = {
  1: [
    { name: "元旦 New Year's Day", date: "1 月 1 日", prep: "12 月前完成库存与素材", theme: "新年计划、健身、家居整理" },
    { name: "马丁·路德·金纪念日", date: "1 月第三个周一", prep: "提前 4 周备货", theme: "冬季清仓、办公与家居" },
    { name: "冬季清仓季", date: "1 月下旬至 2 月", prep: "1 月初开始排期", theme: "保暖、收纳、室内运动" },
  ],
  2: [
    { name: "情人节 Valentine's Day", date: "2 月 14 日", prep: "提前 6-8 周，1 月上旬入仓", theme: "礼品、情侣、香氛与饰品" },
    { name: "总统日 Presidents' Day", date: "2 月第三个周一", prep: "提前 4 周备货", theme: "家具、家电、床品促销" },
    { name: "春季上新", date: "2 月下旬", prep: "提前 8 周开发与备货", theme: "户外、园艺、春季穿搭" },
  ],
  3: [
    { name: "圣帕特里克节", date: "3 月 17 日", prep: "提前 5 周备货", theme: "绿色主题、派对装饰" },
    { name: "复活节 Easter", date: "3 月底至 4 月初（每年浮动）", prep: "提前 8 周，确认当年日期", theme: "礼品、糖果、亲子与家居" },
    { name: "春季大促", date: "3 月中下旬", prep: "提前 6 周排期", theme: "户外、园艺、春季焕新" },
  ],
  4: [
    { name: "复活节（部分年份）", date: "4 月上旬（每年浮动）", prep: "提前 8 周备货", theme: "礼品、亲子、装饰" },
    { name: "地球日 Earth Day", date: "4 月 22 日", prep: "提前 4 周准备内容", theme: "环保、可持续、户外" },
    { name: "春季户外季", date: "4 月全月", prep: "提前 8-10 周备货", theme: "露营、骑行、园艺" },
  ],
  5: [
    { name: "母亲节 Mother's Day", date: "5 月第二个周日", prep: "提前 8 周，4 月上旬入仓", theme: "珠宝、家居、个护与礼品" },
    { name: "阵亡将士纪念日", date: "5 月最后一个周一", prep: "提前 4-6 周", theme: "户外、烧烤、家居" },
    { name: "毕业季", date: "5-6 月", prep: "提前 8 周备货", theme: "礼品、摄影、纪念品" },
  ],
  6: [
    { name: "父亲节 Father's Day", date: "6 月第三个周日", prep: "提前 8 周备货", theme: "工具、户外、数码与礼品" },
    { name: "暑期开始", date: "6 月下旬", prep: "提前 6 周排期", theme: "旅行、泳装、户外" },
    { name: "年中大促", date: "6 月底至 7 月", prep: "提前 6 周准备", theme: "全品类清仓与组合销售" },
  ],
  7: [
    { name: "美国独立日", date: "7 月 4 日", prep: "提前 6-8 周备货", theme: "派对、国旗、烧烤" },
    { name: "Prime Day", date: "7 月中旬（每年浮动）", prep: "提前 8 周备货与素材", theme: "会员专属折扣、爆款" },
    { name: "夏日户外", date: "7 月全月", prep: "提前 6 周补货", theme: "露营、水上运动、防晒" },
  ],
  8: [
    { name: "返校季 Back to School", date: "8 月中下旬", prep: "提前 8-10 周备货", theme: "文具、宿舍、学生服饰" },
    { name: "劳动节备货", date: "9 月第一个周一（8 月入仓）", prep: "8 月完成入仓", theme: "家具、户外、烧烤" },
    { name: "夏末清仓", date: "8 月下旬", prep: "提前 4 周排期", theme: "泳装、夏季品清仓" },
  ],
  9: [
    { name: "劳动节 Labor Day", date: "9 月第一个周一", prep: "提前 6 周备货", theme: "家居、户外、开学季" },
    { name: "慕尼黑啤酒节", date: "9 月下旬至 10 月初", prep: "提前 6 周备货", theme: "派对、餐具、节庆装饰" },
    { name: "万圣节预热", date: "9 月下旬", prep: "提前 8 周备货", theme: "装饰、服饰、糖果" },
  ],
  10: [
    { name: "万圣节 Halloween", date: "10 月 31 日", prep: "提前 8-10 周，9 月入仓", theme: "服饰、装饰、糖果与派对" },
    { name: "Prime Big Deal Days", date: "10 月（每年浮动）", prep: "提前 6 周准备", theme: "会员促销、爆款折扣" },
    { name: "黑五预热", date: "10 月下旬", prep: "提前 8 周备货", theme: "全品类、礼品清单" },
  ],
  11: [
    { name: "感恩节 Thanksgiving", date: "11 月第四个周四", prep: "提前 8 周备货", theme: "家居、厨房、聚会" },
    { name: "黑色星期五 Black Friday", date: "11 月第四个周五", prep: "提前 8-10 周，10 月入仓", theme: "全品类、年度最大折扣" },
    { name: "网络星期一 Cyber Monday", date: "黑五后的周一", prep: "提前 8 周准备", theme: "数码、礼品、办公" },
  ],
  12: [
    { name: "圣诞节 Christmas", date: "12 月 25 日", prep: "提前 10-12 周，10 月入仓", theme: "礼品、装饰、节日套装" },
    { name: "光明节 Hanukkah", date: "11 月底至 12 月（每年浮动）", prep: "提前 8 周备货", theme: "礼品、家居、节庆用品" },
    { name: "节礼日 Boxing Day", date: "12 月 26 日", prep: "提前 6 周准备", theme: "清仓、礼品、冬季品" },
    { name: "跨年 New Year's Eve", date: "12 月 31 日", prep: "提前 4 周排期", theme: "派对、日历、新年礼品" },
  ],
};

const MONTH_TIPS = {
  1: ["1 月是健身、收纳与办公品类的起量期，适合用小预算测试新素材。"],
  2: ["情人节礼品要突出「送礼场景」，2 月上旬前完成物流时效承诺。"],
  3: ["复活节日期每年浮动，备货前先确认当年日期，避免错过入仓窗口。"],
  4: ["春季户外品类搜索量在 4 月快速上升，提前布局露营与园艺内容。"],
  5: ["母亲节是全年礼品类高峰之一，素材要提前 3-4 周测试。"],
  6: ["毕业季与父亲节相邻，可以用组合礼盒提高客单价。"],
  7: ["Prime Day 期间 CPC 普遍上涨，提前锁定预算并准备非会员日素材。"],
  8: ["返校季订单集中，物流时效比价格更影响评价。"],
  9: ["9 月就要开始准备万圣节与黑五素材，不要等到 10 月。"],
  10: ["万圣节与黑五备货重叠，优先保证黑五核心 SKU 的库存。"],
  11: ["黑五网一是全年广告成本最高的窗口，提前 2 周完成素材与库存检查。"],
  12: ["圣诞节后立即清点库存，1 月前决定清仓或留到下一年度。"],
};

function calcCalendar(body) {
  const month = Math.round(Number(body && body.month));
  if (!Number.isFinite(month) || month < 1 || month > 12) {
    return { error: "invalid_input", message: "请选择 1-12 月之间的有效月份。" };
  }

  const list = EU_US_CALENDAR[month] || [];
  const items = list.map((f) => ({
    label: f.name,
    value: f.date,
    note: `备货：${f.prep}；素材：${f.theme}`,
  }));

  const advice = [
    ...(MONTH_TIPS[month] || []),
    "欧美节日营销至少提前 6-8 周备货；装饰、礼品、节日服饰建议提前 10-12 周。",
    "素材提前 3-4 周测好，节日前 2 周才开始投放通常已经错过低成本流量窗口。",
    "节日结束后立刻清点库存，把剩余库存转入清仓或下一年度备货计划。",
  ];

  return {
    ok: true,
    data: {
      headline: {
        label: `${month} 月重点`,
        value: list.length ? list[0].name : "暂无节点",
        note: list.length ? `共 ${list.length} 个节点 · 最早备货：${list[0].prep}` : "该月份暂无节日数据",
      },
      items,
      advice,
    },
  };
}

const MARKET_NAMES = { US: "美国", EU: "欧洲", UK: "英国" };

function calcAiSourcing(body) {
  const category = pickText(body, "category", "品类方向", 40);
  if (category.error) return category;
  const audience = pickText(body, "audience", "目标人群", 80);
  if (audience.error) return audience;
  const priceBand = pickText(body, "price_band", "目标价格带", 20);
  if (priceBand.error) return priceBand;

  const market = MARKET_NAMES[String((body && body.market) || "US").toUpperCase()] ? String((body && body.market) || "US").toUpperCase() : "US";
  const marketName = MARKET_NAMES[market];

  const items = [
    { label: "步骤 1 · 关键词扩词", value: "30 个需求词", note: "从竞品评论、搜索下拉与 Reddit 帖子里提炼真实搜索词。" },
    { label: "步骤 2 · 需求证据", value: "3 类证据", note: "搜索趋势、竞品评论数量与差评关键词、社媒讨论量。" },
    { label: "步骤 3 · 竞品拆解", value: "5 个对标", note: "记录售价、评分、差评前 3 名与配送时效。" },
    { label: "步骤 4 · 利润试算", value: "目标毛利 35%+", note: "用定价与利润计算器验证成本结构。" },
    { label: "步骤 5 · 风险排查", value: "合规与侵权", note: "检查商标、专利、认证（如 CPSIA/CE）与物流限制。" },
    { label: "步骤 6 · 小单验证", value: "首批 50-100 件", note: "先测素材与转化率，数据达标再补货。" },
  ];

  const prompt = `你是一名跨境电商选品分析师。请围绕以下条件，输出一份可执行的选品报告：
品类：${category.value}
目标人群：${audience.value}
目标市场：${marketName}
目标价格带：${priceBand.value}

请按以下结构输出：
1. 需求词清单：给出 30 个真实搜索词，标注搜索意图（痛点 / 场景 / 礼品）。
2. 需求证据：列出 3 类可验证证据（搜索趋势、竞品评论数量与差评关键词、社媒讨论量）。
3. 竞品拆解：挑 5 个对标产品，列出售价、评分、差评前 3 名与配送时效。
4. 利润试算：按目标价格带估算采购、物流、平台费与广告成本，给出建议毛利率。
5. 风险清单：商标 / 专利 / 认证 / 物流限制，逐条标注风险等级。
6. 验证计划：给出首批订货量、测试预算与 14 天判断标准。

要求：所有结论必须给出依据，不确定的地方明确标注「需人工核实」，不要编造数据。`;

  return {
    ok: true,
    data: {
      headline: {
        label: "选品方向",
        value: category.value,
        note: `${marketName} · ${audience.value} · 价格带 ${priceBand.value}`,
      },
      items,
      advice: [
        "先用 3 天完成扩词与竞品拆解，不要直接下大货。",
        "所有候选品必须过一遍合规与侵权检查：商标、专利、认证与物流限制。",
        "首批 50-100 件小单验证素材与转化率，数据达标再补货。",
      ],
      prompt,
    },
  };
}

function computeTool(slug, body) {
  const currency = currencyOf(body);
  switch (slug) {
    case "pricing":
      return calcPricing(body, currency);
    case "ads":
      return calcAds(body, currency);
    case "profit":
      return calcProfit(body, currency);
    case "calendar":
      return calcCalendar(body);
    case "ai-sourcing":
      return calcAiSourcing(body);
    default:
      return { error: "tool_not_found", message: "工具不存在或尚未发布。" };
  }
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

async function handleApi(request, env, ctx, url) {
  const method = request.method;
  const path = url.pathname;
  const pepper = env.CODE_PEPPER || "";

  // ---------- 公开 ----------
  if (path === "/api/health" && method === "GET") {
    return json({ ok: true, service: "chunge-member-center" });
  }

  // 生产环境必须配置 CODE_PEPPER；缺失时拒绝服务，避免静默退化为弱哈希
  if (!pepper) {
    return fail(500, "missing_config", "服务端尚未完成初始化配置，请联系管理员。");
  }

  if (path === "/api/member/login" && method === "POST") {
    return handleMemberLogin(request, env, ctx);
  }

  if (path === "/api/member/logout" && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const session = await getMemberSession(request, env);
    const revoked = await revokeMemberSession(request, env);
    if (revoked && session.member) {
      audit(ctx, env.DB, { actorType: "member", actorId: session.member.id, action: "member.logout" });
    }
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(MEMBER_COOKIE, "", 0) });
  }

  if (path === "/api/member/session" && method === "GET") {
    const session = await getMemberSession(request, env);
    if (session.state === "anonymous" || session.state === "expired") {
      return fail(401, "not_logged_in", "尚未登录会员中心。");
    }
    if (session.state === "blocked") {
      return fail(403, "member_disabled", MSG.memberDisabled, { "Set-Cookie": sessionCookie(MEMBER_COOKIE, "", 0) });
    }
    return json({ ok: true, member: session.member });
  }

  // ---------- 会员私有业务：社媒内容策划工作台 ----------
  if (path.startsWith("/api/member/social/")) {
    const session = await getMemberSession(request, env);
    if (session.state === "blocked") {
      return fail(403, "member_disabled", MSG.memberDisabled, { "Set-Cookie": sessionCookie(MEMBER_COOKIE, "", 0) });
    }
    if (session.state !== "active") {
      return fail(401, "not_logged_in", "请先输入会员访问码。");
    }
    return handleSocialApi(request, env, ctx, url, session, { json, fail, readJson, originAllowed });
  }

  // ---------- 会员工具：每次计算都重新校验会员与工具状态 ----------
  const toolCalcMatch = path.match(/^\/api\/tools\/([a-z0-9][a-z0-9-]*)\/calc$/);
  if (toolCalcMatch) {
    if (method !== "POST") return fail(405, "method_not_allowed", "不支持该请求方法。");
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");

    const slug = toolCalcMatch[1];
    const toolRow = await env.DB.prepare(
      "SELECT slug, access_level FROM tools WHERE slug = ? AND status = 'published'"
    )
      .bind(slug)
      .first();
    if (!toolRow) return fail(404, "tool_not_found", "工具不存在或尚未发布。");

    if (toolRow.access_level === "member") {
      const session = await getMemberSession(request, env);
      if (session.state === "blocked") {
        return fail(403, "member_disabled", MSG.memberDisabled, { "Set-Cookie": sessionCookie(MEMBER_COOKIE, "", 0) });
      }
      if (session.state !== "active") {
        return fail(401, "not_logged_in", "请先输入会员访问码。");
      }
    }

    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");

    const result = computeTool(slug, body);
    if (result.error) return fail(400, result.error, result.message);

    return json({ ok: true, tool: slug, ...result.data });
  }

  // ---------- 管理员初始化（只在没有管理员时可用） ----------
  if (path === "/api/admin/setup" && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const exists = await env.DB.prepare("SELECT COUNT(*) AS n FROM admins").first();
    if (exists && exists.n > 0) return fail(403, "setup_closed", "管理员已初始化，初始化入口已关闭。");

    const body = await readJson(request);
    const username = String((body && body.username) || "").trim();
    const password = String((body && body.password) || "");
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return fail(400, "invalid_username", "管理员账号需为 3-20 位字母、数字或下划线。");
    if (password.length < 10) return fail(400, "weak_password", "管理员密码至少 10 位。");
    if (env.ADMIN_SETUP_TOKEN && String((body && body.setup_token) || "") !== env.ADMIN_SETUP_TOKEN) {
      return fail(403, "invalid_setup_token", "初始化令牌不正确。");
    }

    const ts = nowIso();
    await env.DB.prepare(
      "INSERT INTO admins (username, password_hash, status, created_at) VALUES (?, ?, 'active', ?)"
    )
      .bind(username, await hashPassword(password), ts)
      .run();
    audit(ctx, env.DB, { actorType: "admin", actorId: null, action: "admin.setup", detail: username });
    return json({ ok: true, username });
  }

  if (path === "/api/admin/login" && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const ip = await ipHash(request, pepper);
    const body = await readJson(request);
    const username = String((body && body.username) || "").trim();
    const password = String((body && body.password) || "");
    const lockKey = `admin:${ip}`;

    if ((await checkLock(env.DB, lockKey)) > 0) {
      return fail(429, "rate_limited", MSG.rateLimited, { "Retry-After": String(Math.ceil((await checkLock(env.DB, lockKey)) / 1000)) });
    }
    if (!username || !password) return fail(400, "missing_credentials", "请输入管理员账号和密码。");

    const row = await env.DB.prepare("SELECT id, username, password_hash, status FROM admins WHERE username = ?")
      .bind(username)
      .first();
    const ok = row && row.status === "active" && (await verifyPassword(password, row.password_hash));
    if (!ok) {
      await recordFailure(env.DB, lockKey);
      return fail(401, "invalid_credentials", "账号或密码不正确。");
    }

    const token = await createAdminSession(env.DB, row.id, request);
    await env.DB.prepare("UPDATE admins SET last_login_at = ? WHERE id = ?").bind(nowIso(), row.id).run();
    await clearFailures(env.DB, [lockKey]);
    audit(ctx, env.DB, { actorType: "admin", actorId: row.id, action: "admin.login", ipHash: ip });
    return json({ ok: true, admin: { username: row.username } }, 200, {
      "Set-Cookie": sessionCookie(ADMIN_COOKIE, token, ADMIN_COOKIE_MAX_AGE),
    });
  }

  if (path === "/api/admin/logout" && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const token = getCookie(request, ADMIN_COOKIE);
    if (token) {
      await env.DB.prepare("UPDATE admin_sessions SET revoked_at = ? WHERE token_hash = ?")
        .bind(nowIso(), await sha256Hex(token))
        .run();
    }
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(ADMIN_COOKIE, "", 0) });
  }

  // ---------- 管理接口（全部需要管理员会话） ----------
  if (path === "/api/admin/me" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    return json({ ok: true, admin: auth.admin });
  }

  // ---------- 异常 AI 预留：查看与确认终止后释放 ----------
  if (path === "/api/admin/social/ai/stale" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const data = await listSuspectedStaleReservations({
      env,
      limit: url.searchParams.get("limit"),
    });
    return json({ ok: true, ...data });
  }

  if (path === "/api/admin/social/ai/release" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const body = await readJson(request);
    const reservationId = Number(body && body.reservation_id);
    if (!Number.isInteger(reservationId) || reservationId <= 0) {
      return fail(400, "invalid_reservation_id", "请提供有效的预留 ID。");
    }
    if (!body || body.confirm_terminated !== true) {
      return fail(400, "confirmation_required", "释放前必须确认原 AI 请求已经终止。");
    }
    const result = await releaseSuspectedStaleReservation({
      env,
      reservationId,
      confirmTerminated: true,
    });
    if (!result.ok) {
      if (result.error === "not_found") return fail(404, "not_found", "预留不存在。");
      if (result.error === "invalid_status") {
        return fail(409, "invalid_status", `当前状态为 ${result.status}，仅疑似失联预留可释放。`);
      }
      return fail(409, result.error || "release_failed", "释放失败，请刷新后重试。");
    }
    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "social.ai.reservation.release",
      detail: `reservation:${reservationId} neurons:${result.released_neurons}`,
      ipHash: await ipHash(request, pepper),
    });
    return json({ ok: true, released_neurons: result.released_neurons });
  }

  if (path === "/api/admin/members" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const data = await listMembers(env, url);
    return json({ ok: true, ...data });
  }

  if (path === "/api/admin/members" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    const name = String((body && body.name) || "").trim();
    if (!name || name.length > 60) return fail(400, "invalid_name", "请填写会员姓名或昵称（60 字以内）。");

    const created = await createMemberWithCode(env.DB, {
      name,
      contact: String((body && body.contact) || "").trim().slice(0, 120),
      wechat_note: String((body && body.wechat_note) || "").trim().slice(0, 120),
      source: String((body && body.source) || "").trim().slice(0, 60),
      notes: String((body && body.notes) || "").trim().slice(0, 500),
    }, pepper);

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "member.create",
      detail: `${created.memberCode} ${name}`,
      ipHash: await ipHash(request, pepper),
    });

    return json({
      ok: true,
      member: {
        id: created.memberId,
        member_code: created.memberCode,
        name,
        status: "active",
        member_type: "lifetime",
      },
      // 明文访问码只在本次响应里出现一次，之后数据库只有哈希
      access_code: created.code,
    });
  }

  const memberActionMatch = path.match(/^\/api\/admin\/members\/(\d+)\/([a-z-]+)$/);
  if (memberActionMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const memberId = parseInt(memberActionMatch[1], 10);
    const action = memberActionMatch[2];
    const ip = await ipHash(request, pepper);

    const member = await env.DB.prepare("SELECT * FROM members WHERE id = ? AND deleted_at IS NULL").bind(memberId).first();
    if (!member) return fail(404, "member_not_found", "会员不存在或已被删除。");

    if (action === "rotate-code") {
      const code = generateCode();
      const ts = nowIso();
      await env.DB.prepare("UPDATE access_codes SET status = 'revoked', revoked_at = ? WHERE member_id = ? AND status = 'active'")
        .bind(ts, memberId)
        .run();
      await env.DB.prepare(
        "INSERT INTO access_codes (member_id, code_hash, code_hint, status, created_at) VALUES (?, ?, ?, 'active', ?)"
      )
        .bind(memberId, await hashCode(code, pepper), codeHint(code), ts)
        .run();
      audit(ctx, env.DB, { actorType: "admin", actorId: auth.admin.id, action: "member.rotate_code", detail: member.member_code, ipHash: ip });
      return json({ ok: true, access_code: code, member_code: member.member_code });
    }

    if (action === "status") {
      const body = await readJson(request);
      const status = String((body && body.status) || "");
      if (!["active", "paused", "disabled"].includes(status)) return fail(400, "invalid_status", "会员状态不合法。");
      const ts = nowIso();
      await env.DB.prepare("UPDATE members SET status = ?, updated_at = ? WHERE id = ?").bind(status, ts, memberId).run();
      if (status !== "active") {
        await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL").bind(ts, memberId).run();
      }
      audit(ctx, env.DB, { actorType: "admin", actorId: auth.admin.id, action: `member.status.${status}`, detail: member.member_code, ipHash: ip });
      return json({ ok: true, status });
    }

    if (action === "revoke-sessions") {
      const ts = nowIso();
      const res = await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL").bind(ts, memberId).run();
      audit(ctx, env.DB, { actorType: "admin", actorId: auth.admin.id, action: "member.revoke_sessions", detail: member.member_code, ipHash: ip });
      return json({ ok: true, revoked: res.meta ? res.meta.changes : 0 });
    }

    return fail(404, "unknown_action", "未知操作。");
  }

  // 会员详情 / 编辑名称（只允许改 name，其余字段一律不接受）
  const memberEditMatch = path.match(/^\/api\/admin\/members\/(\d+)$/);
  if (memberEditMatch && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const memberId = parseInt(memberEditMatch[1], 10);
    const member = await env.DB.prepare(
      "SELECT id, member_code, name, contact, wechat_note, source, notes, status, created_at, last_login_at FROM members WHERE id = ? AND deleted_at IS NULL"
    )
      .bind(memberId)
      .first();
    if (!member) return fail(404, "member_not_found", "会员不存在或已被删除。");
    return json({ ok: true, member });
  }

  if (memberEditMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const memberId = parseInt(memberEditMatch[1], 10);
    const body = (await readJson(request)) || {};
    const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max);
    // 仅允许这五个资料字段；会员编码、访问码、状态、权限等即使传了也不会写入
    const name = String(body.name == null ? "" : body.name).replace(/[\u0000-\u001f<>]/g, "").trim();
    if (!name) return fail(400, "invalid_name", "会员名称不能为空。");
    if (name.length > 60) return fail(400, "invalid_name", "会员名称请控制在 60 字以内。");

    const member = await env.DB.prepare("SELECT * FROM members WHERE id = ? AND deleted_at IS NULL").bind(memberId).first();
    if (!member) return fail(404, "member_not_found", "会员不存在或已被删除。");

    // 未提交的可选字段保留原值，避免编辑其他字段时误清空
    const pick = (key, max) => (Object.prototype.hasOwnProperty.call(body, key) ? clean(body[key], max) : member[key] || "");
    const contact = pick("contact", 120);
    const wechatNote = pick("wechat_note", 120);
    const source = pick("source", 60);
    const notes = pick("notes", 500);

    await env.DB.prepare(
      "UPDATE members SET name = ?, contact = ?, wechat_note = ?, source = ?, notes = ?, updated_at = ? WHERE id = ?"
    )
      .bind(name, contact, wechatNote, source, notes, nowIso(), memberId)
      .run();
    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "member.update",
      detail: `${member.member_code} ${member.name} -> ${name}`,
      ipHash: await ipHash(request, pepper),
    });

    return json({
      ok: true,
      member: { id: memberId, member_code: member.member_code, name, contact, wechat_note: wechatNote, source, notes, status: member.status },
    });
  }

  const memberDeleteMatch = path.match(/^\/api\/admin\/members\/(\d+)$/);
  if (memberDeleteMatch && method === "DELETE") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const memberId = parseInt(memberDeleteMatch[1], 10);
    const member = await env.DB.prepare("SELECT * FROM members WHERE id = ? AND deleted_at IS NULL").bind(memberId).first();
    if (!member) return fail(404, "member_not_found", "会员不存在或已被删除。");
    const ts = nowIso();
    // 释放会员编码：原编号归档到 archived_member_code，member_code 改为唯一墓碑值，
    // 使后续新会员可以复用最小可用 CG 序号，同时不丢失历史编号。
    await env.DB.prepare(
      `UPDATE members
          SET archived_member_code = COALESCE(archived_member_code, member_code),
              member_code = 'DEL-' || member_code || '-' || id,
              deleted_at = ?, status = 'disabled', updated_at = ?
        WHERE id = ?`
    ).bind(ts, ts, memberId).run();
    await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL").bind(ts, memberId).run();
    await env.DB.prepare("UPDATE access_codes SET status = 'revoked', revoked_at = ? WHERE member_id = ? AND status = 'active'").bind(ts, memberId).run();
    audit(ctx, env.DB, { actorType: "admin", actorId: auth.admin.id, action: "member.delete", detail: member.member_code, ipHash: await ipHash(request, pepper) });
    return json({ ok: true, deleted: member.member_code });
  }

  if (path === "/api/admin/members/export" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const status = (url.searchParams.get("status") || "").trim();
    const q = (url.searchParams.get("q") || "").trim();
    const where = ["deleted_at IS NULL"];
    const params = [];
    if (q) {
      where.push(
        `(${containsSql("name")} OR ${containsSql("member_code")} OR ${containsSql("contact")} OR ${containsSql("notes")})`
      );
      params.push(q, q, q, q);
    }
    if (status && ["active", "paused", "disabled"].includes(status)) {
      where.push("status = ?");
      params.push(status);
    }
    const rows = await env.DB
      .prepare(
        `SELECT *, (SELECT MAX(s.last_seen_at) FROM sessions s WHERE s.member_id = members.id) AS last_active_at
           FROM members WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT 5000`
      )
      .bind(...params)
      .all();

    const header = ["会员编号", "会员姓名", "联系方式", "微信备注", "来源", "会员状态", "备注", "添加时间", "最近活跃时间"];
    const statusMap = { active: "正常", paused: "已暂停", disabled: "已停用" };
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [header.map(esc).join(",")];
    for (const r of rows.results || []) {
      lines.push(
        [
          r.member_code, r.name, r.contact, r.wechat_note, r.source,
          statusMap[r.status] || r.status, r.notes, formatBeijing(r.created_at),
          formatBeijing([r.last_login_at || "", r.last_active_at || ""].sort().pop() || ""),
        ].map(esc).join(",")
      );
    }
    const csv = "\uFEFF" + lines.join("\r\n");
    const stamp = new Date().toISOString().slice(0, 10);
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="chunge-members-${stamp}.csv"`,
        "Cache-Control": "no-store",
        ...BASE_HEADERS,
      },
    });
  }

  if (path === "/api/admin/audit" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "50", 10), 1), 200);
    const rows = await env.DB.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?").bind(limit).all();
    return json({ ok: true, items: rows.results || [] });
  }

  /* ---------------- 管理员概览 ---------------- */

  if (path === "/api/admin/overview" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const memberRows = (await env.DB.prepare(
      "SELECT status, COUNT(*) AS n FROM members WHERE deleted_at IS NULL GROUP BY status"
    ).all()).results || [];
    const memberTotal = memberRows.reduce((sum, r) => sum + Number(r.n), 0);
    const memberStats = { active: 0, paused: 0, disabled: 0 };
    for (const r of memberRows) if (r.status in memberStats) memberStats[r.status] = Number(r.n);

    const contentRows = (await env.DB.prepare(
      "SELECT status, COUNT(*) AS n FROM contents WHERE content_scope IN ('free_course','member_course') GROUP BY status"
    ).all()).results || [];
    const contentStats = { draft: 0, published: 0, archived: 0 };
    for (const r of contentRows) if (r.status in contentStats) contentStats[r.status] = Number(r.n);

    // 「可下载资料」只统计真正带附件的已发布资料；纯正文资料单独给出总数
    const resourceCount = (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM resources WHERE status = 'published' AND file_key IS NOT NULL AND file_key <> ''"
    ).first()) || { n: 0 };
    const resourcePublished = (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM resources WHERE status = 'published'"
    ).first()) || { n: 0 };
    const toolCount = (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM tools WHERE status = 'published'"
    ).first()) || { n: 0 };
    const recent = (await env.DB.prepare(
      "SELECT * FROM audit_logs ORDER BY id DESC LIMIT 8"
    ).all()).results || [];

    return json({
      ok: true,
      members: { total: memberTotal, ...memberStats },
      contents: contentStats,
      resources: Number(resourceCount.n || 0),
      resources_published: Number(resourcePublished.n || 0),
      tools: Number(toolCount.n || 0),
      recent,
    });
  }

  /* ---------------- 网站基础设置 ---------------- */

  if (path === "/api/admin/settings" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    return json({ ok: true, item: await loadSite(env), defaults: SITE_DEFAULT });
  }

  if (path === "/api/admin/settings" && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const values = normalizeSiteInput(body);
    if (values.error) return fail(400, values.error, values.message);

    const now = nowIso();
    for (const [key, value] of Object.entries(values)) {
      await env.DB.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
        .bind(key, value, now)
        .run();
    }
    resetSiteCache();
    resetCopyCache();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "settings.update",
      detail: values.brand_name,
    });

    return json({ ok: true, item: values });
  }

  /* ---------------- 页面文案与导航配置 ---------------- */

  if (path === "/api/admin/copy" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    return json({ ok: true, item: await loadCopy(env), defaults: COPY_DEFAULT });
  }

  if (path === "/api/admin/copy" && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return fail(400, "invalid_body", "请求格式不正确。");
    }
    const input = normalizeCopyInput(body);
    if (input.error) return fail(400, input.error, input.message);

    const now = nowIso();
    const statements = [];
    // 空值提交：删除自定义记录，恢复默认；未提交的 key 不受影响
    for (const key of input.remove) {
      statements.push(env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key));
    }
    for (const [key, value] of Object.entries(input.values)) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).bind(key, value, now)
      );
    }
    await applyCopyWrites(env.DB, statements);
    resetCopyCache();

    const updated = Object.keys(input.values).length;
    const restored = input.remove.length;
    if (updated || restored) {
      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "copy.update",
        detail: `保存 ${updated} 项文案配置，恢复 ${restored} 项默认值`,
      });
    }

    return json({ ok: true, item: await loadCopy(env) });
  }

  if (path === "/api/admin/copy/reset" && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const body = await readJson(request);
    if (body !== null && (typeof body !== "object" || Array.isArray(body))) {
      return fail(400, "invalid_body", "请求格式不正确。");
    }

    // 单项恢复默认：只接受 COPY_DEFAULT 中登记的 key
    if (body && body.key !== undefined) {
      const key = body.key;
      if (typeof key !== "string" || !COPY_KEY_SET.has(key)) {
        return fail(400, "unknown_copy_key", "未知的配置项，无法恢复默认。");
      }
      await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
      resetCopyCache();
      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "copy.reset_item",
        detail: `恢复配置项 ${key} 为默认值`,
      });
      return json({ ok: true, item: await loadCopy(env), reset: key });
    }

    const placeholders = COPY_KEYS.map(() => "?").join(",");
    await env.DB.prepare(`DELETE FROM settings WHERE key IN (${placeholders})`)
      .bind(...COPY_KEYS)
      .run();
    resetCopyCache();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "copy.reset",
      detail: "恢复全部文案为默认值",
    });

    return json({ ok: true, item: await loadCopy(env) });
  }

  /* ---------------- 首页成长路线 ---------------- */

  if (path === "/api/admin/roadmap" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    return json({ ok: true, item: await loadRoadmapData(env, request) });
  }

  if (path === "/api/admin/roadmap" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return fail(400, "invalid_body", "请求格式不正确。");
    }
    const input = normalizeRoadmapInput(body);
    if (input.error) return fail(400, input.error, input.message);

    await env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
      .bind("roadmap_json", JSON.stringify({ stages: input.stages }), nowIso())
      .run();

    return json({ ok: true, item: await loadRoadmapData(env, request) });
  }

  /* ---------------- 分类 ---------------- */

  // 三个板块的固定二级分类：slug / 类型 / 排序 / 状态锁定，仅名称允许自定义
  const isFixedResourceLibrarySlug = (slug) => RESOURCE_LIBRARY_CATEGORY_SLUGS.includes(String(slug || ""));
  const isFixedFreeCourseSlug = (slug) => FREE_COURSE_CATEGORY_SLUGS.includes(String(slug || ""));
  const fixedCategoryKind = (slug) => {
    if (isFixedMemberStageSlug(slug)) return "member_stage";
    if (isFixedFreeCourseSlug(slug)) return "free_course";
    if (isFixedResourceLibrarySlug(slug)) return "resource";
    return null;
  };

  if (path === "/api/admin/categories" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const rows = await env.DB.prepare(
      "SELECT id, name, slug, type, description, sort_order, status FROM content_categories ORDER BY type, sort_order, id"
    ).all();
    const items = (rows.results || []).map((row) => {
      const fixedKind = fixedCategoryKind(row.slug);
      return { ...row, fixed: Boolean(fixedKind), fixed_kind: fixedKind };
    });
    return json({ ok: true, items });
  }

  if (path === "/api/admin/categories" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const input = normalizeCategoryInput(body);
    if (input.error) return fail(400, input.error, input.message);

    const exists = await env.DB.prepare("SELECT id FROM content_categories WHERE slug = ?").bind(input.slug).first();
    if (exists) return fail(409, "slug_taken", "该分类标识已被占用。");
    if (isFixedMemberStageSlug(input.slug)) {
      return fail(403, "fixed_member_stage", "该标识属于图文实战课程五阶段固定分类，不能重复创建。");
    }
    if (isFixedResourceLibrarySlug(input.slug)) {
      return fail(403, "fixed_resource_category", "该标识属于运营资料库六个固定分类，不能重复创建。");
    }
    if (isFixedFreeCourseSlug(input.slug)) {
      return fail(403, "fixed_free_course", "该标识属于首页免费课程四个固定分类，不能重复创建。");
    }

    const now = nowIso();
    const result = await env.DB.prepare(
      "INSERT INTO content_categories (name, slug, type, description, sort_order, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(input.name, input.slug, input.type, input.description, input.sortOrder, input.status, now)
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "category.create",
      detail: `${input.slug} ${input.name}`,
    });

    return json({ ok: true, item: { id: Number(result.meta.last_row_id), ...input } });
  }

  const categoryIdMatch = path.match(/^\/api\/admin\/categories\/(\d+)$/);
  if (categoryIdMatch) {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const categoryId = parseInt(categoryIdMatch[1], 10);
    const cat = await env.DB.prepare("SELECT * FROM content_categories WHERE id = ?").bind(categoryId).first();
    if (!cat) return fail(404, "not_found", "分类不存在。");

    if (method === "POST") {
      const fixedKind = fixedCategoryKind(cat.slug);
      // 固定分类只开放名称自定义：标识、类型、排序、状态保持业务固定值
      if (fixedKind) {
        const fixedBody = await readJson(request);
        if (!fixedBody) return fail(400, "invalid_body", "请求格式不正确。");
        const name = String(fixedBody.name || "").trim();
        if (!name || name.length > 60) {
          return fail(400, "invalid_name", "分类名称不能为空且不超过 60 字。");
        }
        await env.DB.prepare("UPDATE content_categories SET name = ? WHERE id = ?").bind(name, categoryId).run();
        // 五阶段名称同时写入成长路线覆盖配置，保证首页/课程中心标题一致
        if (fixedKind === "member_stage") await syncStageNameToRoadmap(env, cat.slug, name);
        audit(ctx, env.DB, {
          actorType: "admin",
          actorId: auth.admin.id,
          action: "category.rename",
          detail: `${cat.slug} 名称改为 ${name}`,
        });
        return json({
          ok: true,
          item: { id: categoryId, slug: cat.slug, type: cat.type, name, sort_order: cat.sort_order, status: cat.status, fixed: true },
        });
      }
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");
      const input = normalizeCategoryInput(body);
      if (input.error) return fail(400, input.error, input.message);

      const slugTaken = await env.DB.prepare("SELECT id FROM content_categories WHERE slug = ? AND id <> ?")
        .bind(input.slug, categoryId)
        .first();
      if (slugTaken) return fail(409, "slug_taken", "该分类标识已被占用。");

      await env.DB.prepare(
        "UPDATE content_categories SET name = ?, slug = ?, type = ?, description = ?, sort_order = ?, status = ? WHERE id = ?"
      )
        .bind(input.name, input.slug, input.type, input.description, input.sortOrder, input.status, categoryId)
        .run();

      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "category.update",
        detail: `${input.slug}`,
      });

      return json({ ok: true, item: { id: categoryId, ...input } });
    }

    if (method === "DELETE") {
      if (isFixedMemberStageSlug(cat.slug)) {
        return fail(403, "fixed_member_stage", "图文实战课程五阶段固定分类不允许删除。");
      }
      if (isFixedResourceLibrarySlug(cat.slug)) {
        return fail(403, "fixed_resource_category", "运营资料库六个固定分类不允许删除。");
      }
      if (isFixedFreeCourseSlug(cat.slug)) {
        return fail(403, "fixed_free_course", "首页免费课程四个固定分类不允许删除。");
      }
      const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM contents WHERE category_id = ?").bind(categoryId).first();
      const count = Number(countRow && countRow.n) || 0;
      if (count > 0) {
        return fail(409, "category_in_use", `仍有 ${count} 篇课程关联该分类，请先迁移后再删除。`, { count });
      }
      // 专题分类等多对多关联：删除分类时一并清理关联记录（文章本体不受影响）
      await env.DB.prepare("DELETE FROM content_category_links WHERE category_id = ?").bind(categoryId).run();
      await env.DB.prepare("DELETE FROM content_categories WHERE id = ?").bind(categoryId).run();
      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "category.delete",
        detail: `${cat.slug}`,
      });
      return json({ ok: true });
    }

    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const categoryMigrateMatch = path.match(/^\/api\/admin\/categories\/(\d+)\/migrate$/);
  if (categoryMigrateMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const categoryId = parseInt(categoryMigrateMatch[1], 10);
    const cat = await env.DB.prepare("SELECT id, slug FROM content_categories WHERE id = ?").bind(categoryId).first();
    if (!cat) return fail(404, "not_found", "分类不存在。");
    if (isFixedMemberStageSlug(cat.slug)) {
      return fail(403, "fixed_member_stage", "图文实战课程五阶段固定分类不允许迁移或删除。");
    }
    if (isFixedResourceLibrarySlug(cat.slug)) {
      return fail(403, "fixed_resource_category", "运营资料库六个固定分类不允许迁移或删除。");
    }
    if (isFixedFreeCourseSlug(cat.slug)) {
      return fail(403, "fixed_free_course", "首页免费课程四个固定分类不允许迁移或删除。");
    }

    const body = await readJson(request);
    const targetId = body && (body.target_category_id === null || body.target_category_id === "" ? null : asInt(body.target_category_id, -1));
    if (targetId !== null && targetId < 1) {
      return fail(400, "invalid_target", "目标分类无效。");
    }
    if (targetId === categoryId) {
      return fail(400, "same_target", "目标分类不能与当前分类相同。");
    }
    if (targetId !== null) {
      const target = await env.DB.prepare("SELECT id FROM content_categories WHERE id = ?").bind(targetId).first();
      if (!target) return fail(404, "target_not_found", "目标分类不存在。");
    }

    await env.DB.prepare("UPDATE contents SET category_id = ?, updated_at = ? WHERE category_id = ?")
      .bind(targetId, nowIso(), categoryId)
      .run();
    await env.DB.prepare("DELETE FROM content_categories WHERE id = ?").bind(categoryId).run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "category.migrate_delete",
      detail: `${cat.slug} -> ${targetId || "未分类"}`,
    });

    return json({ ok: true });
  }

  /* ---------------- 标题 -> 访问路径预览（三个板块共用，不写库） ---------------- */

  if (path === "/api/admin/slug-preview" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const title = (url.searchParams.get("title") || "").trim();
    const scope = (url.searchParams.get("scope") || "").trim();
    const base = titleToSlug(title);
    if (!base) return json({ ok: true, slug: "" });

    const table = scope === "resource" ? "resources" : "contents";
    const slug = await uniqueSlug(env.DB, table, base);
    return json({ ok: true, slug });
  }

  /* ---------------- 首页免费课程（独立板块，与课程管理隔离） ---------------- */

  // 列表：只返回 content_scope='free_course' 的内容
  if (path === "/api/admin/free-courses" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const q = (url.searchParams.get("q") || "").trim();
    const status = (url.searchParams.get("status") || "").trim();
    const categoryId = url.searchParams.get("category_id");
    const where = ["c.content_scope = ?"];
    const params = [FREE_COURSE_SCOPE];
    if (q) {
      where.push(`(${containsSql("c.title")} OR ${containsSql("c.slug")})`);
      params.push(q, q);
    }
    if (["draft", "published", "archived"].includes(status)) {
      where.push("c.status = ?");
      params.push(status);
    } else {
      where.push("c.status != 'deleted'");
    }
    // 按栏目或专题筛选：主分类或多选关联命中都算，支持一稿多栏目
    const cid = categoryId ? parseInt(categoryId, 10) : NaN;
    if (!Number.isNaN(cid) && cid > 0) {
      const cat = await resolveFreeCourseCategory(env, cid);
      // 专题同样可作为筛选条件
      const topic = cat
        ? null
        : await env.DB.prepare(
            "SELECT id FROM content_categories WHERE id = ? AND type = 'topic' AND status = 'active'"
          )
            .bind(cid)
            .first();
      if (cat || topic) {
        where.push(
          "(c.category_id = ? OR EXISTS (SELECT 1 FROM content_category_links l WHERE l.content_id = c.id AND l.category_id = ?))"
        );
        params.push(cid, cid);
      }
    }

    const rows = await env.DB.prepare(
      `SELECT c.id, c.title, c.slug, c.category_id, c.nav_category, c.content_type, c.excerpt,
              c.cover_image, c.access_level, c.content_scope, c.status, c.sort_order, c.lesson_no,
              c.created_at, c.updated_at, c.published_at,
              cat.name AS category_name, cat.sort_order AS category_sort_order,
              (SELECT GROUP_CONCAT(cc.name, ' / ')
                 FROM content_category_links l JOIN content_categories cc ON cc.id = l.category_id
                WHERE l.content_id = c.id) AS link_names
         FROM contents c LEFT JOIN content_categories cat ON cat.id = c.category_id
        WHERE ${where.join(" AND ")}
        ORDER BY COALESCE(cat.sort_order, 99), CASE WHEN c.lesson_no > 0 THEN 0 ELSE 1 END, c.lesson_no,
                 c.sort_order, c.id
        LIMIT 300`
    )
      .bind(...params)
      .all();
    // 首页精选：按配置中的 slug 顺序给出序号（1 起），未入选为 0
    const pickOrder = new Map();
    copyText(await loadCopy(env), "public.home.knowledge.picks")
      .split(/[,，\n]/)
      .map((slug) => slug.trim())
      .filter(Boolean)
      .forEach((slug) => {
        if (!pickOrder.has(slug) && pickOrder.size < HOME_PICKS_LIMIT) pickOrder.set(slug, pickOrder.size + 1);
      });
    const items = (rows.results || []).map((row) => ({
      ...row,
      featured_order: pickOrder.get(row.slug) || 0,
    }));
    return json({ ok: true, scope: FREE_COURSE_SCOPE, items });
  }

  // 新建：板块、权限、内容类型、导航栏目全部由服务端固定
  if (path === "/api/admin/free-courses" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");

    const input = normalizeContentInput({
      ...body,
      access_level: "free",
      nav_category: null,
    });
    if (input.error) return fail(400, input.error, input.message);

    // 分类关联（可多选）：只允许四个固定免费分类与启用中的专题分类
    let linkIds = null;
    if (Array.isArray(body.category_ids)) {
      const links = await resolveFreeCourseLinkIds(env, body.category_ids);
      if (!links.ok) return fail(400, "invalid_category_links", "分类关联中包含无效分类，请重新选择。");
      linkIds = links.ids;
    }

    // 栏目归属来自多选：取第一个固定栏目作为主分类；兼容旧请求直接提交 category_id
    let cat = linkIds ? await resolvePrimaryCategoryFromLinks(env, linkIds) : null;
    if (!cat && input.categoryId !== null) {
      cat = await resolveFreeCourseCategory(env, input.categoryId);
      if (!cat) return fail(400, "invalid_category", "所选课程分类无效，请重新选择。");
    }

    // 访问路径：留空时按标题生成拼音 slug；重名自动追加 -2、-3，不覆盖已有内容
    const finalSlug = await uniqueSlug(env.DB, "contents", input.slug || titleToSlug(input.title));

    const now = nowIso();
    const publishedAt = input.status === "published" ? now : null;
    // 课程序号：从标题前缀自动解析（列表按 lesson_no 升序展示）
    const lessonNo = lessonNoFromTitle(input.title);
    const result = await env.DB.prepare(
      `INSERT INTO contents (title, slug, category_id, content_type, nav_category, content_scope, content_format,
                              excerpt, body, cover_image, access_level, status, sort_order, lesson_no,
                              created_at, updated_at, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'free', ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        input.title,
        finalSlug,
        cat ? cat.id : null,
        input.contentType,
        cat ? cat.navCategory : null,
        FREE_COURSE_SCOPE,
        input.contentFormat,
        input.excerpt,
        input.body,
        input.coverImage || null,
        input.status,
        input.sortOrder,
        lessonNo,
        now,
        now,
        publishedAt
      )
      .run();

    if (linkIds && linkIds.length) {
      await replaceContentCategoryLinks(env.DB, Number(result.meta.last_row_id), linkIds);
    }

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "free_course.create",
      detail: `${finalSlug} ${input.title} [${cat ? cat.slug : "无栏目"}]`,
    });

    return json({
      ok: true,
      item: { id: Number(result.meta.last_row_id), slug: finalSlug, title: input.title, status: input.status },
    });
  }

  // 首页精选：在免费课程列表中勾选维护，顺序即展示顺序，最多 8 篇
  if (path === "/api/admin/free-courses/featured" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body || !Array.isArray(body.slugs)) return fail(400, "invalid_body", "请求格式不正确。");
    if (body.slugs.length > HOME_PICKS_LIMIT) {
      return fail(400, "too_many_picks", `首页精选最多 ${HOME_PICKS_LIMIT} 篇，请先取消部分勾选。`);
    }

    const slugs = [];
    for (const raw of body.slugs) {
      if (typeof raw !== "string") return fail(400, "invalid_slug", "文章标识不正确。");
      const slug = raw.trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(slug)) return fail(400, "invalid_slug", "文章标识不正确。");
      if (!slugs.includes(slug)) slugs.push(slug);
    }

    // 只允许「已发布 + 免费 + 至少一个栏目或专题归属」的文章；栏目与专题同权
    if (slugs.length) {
      const placeholders = slugs.map(() => "?").join(",");
      const found =
        (
          await env.DB.prepare(
            `SELECT c.slug FROM contents c
              WHERE c.slug IN (${placeholders}) AND c.status = 'published'
                AND c.content_scope = ? AND c.access_level = 'free'
                AND (
                  c.nav_category IN ('guide', 'products', 'build', 'marketing')
                  OR EXISTS (
                    SELECT 1 FROM content_category_links l
                      JOIN content_categories cc ON cc.id = l.category_id
                     WHERE l.content_id = c.id AND cc.status = 'active'
                       AND cc.type IN ('course', 'topic')
                  )
                )`
          )
            .bind(...slugs, FREE_COURSE_SCOPE)
            .all()
        ).results || [];
      if (found.length !== slugs.length) {
        return fail(400, "invalid_pick", "所选文章必须是已发布、且至少归属一个栏目或专题的免费文章，请刷新后重试。");
      }
    }

    const key = "public.home.knowledge.picks";
    if (slugs.length) {
      await env.DB.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
        .bind(key, slugs.join(","), nowIso())
        .run();
    } else {
      // 全部取消：删除自定义值，首页回到「各栏目最新 2 篇」兜底
      await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
    }
    resetCopyCache();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "home.featured",
      detail: slugs.length ? `首页精选 ${slugs.length} 篇：${slugs.join(", ")}` : "清空首页精选（回到自动兜底）",
    });

    return json({ ok: true, slugs });
  }

  // ============================================================
  // 春哥的产品研究笔记（会员专享）后台管理 API
  // ============================================================
  // 列表：只返回 content_scope='product_notes' 的内容
  if (path === "/api/admin/product-notes" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const q = (url.searchParams.get("q") || "").trim();
    const status = (url.searchParams.get("status") || "").trim();
    const where = ["c.content_scope = ?"];
    const params = [PRODUCT_NOTES_SCOPE];
    if (q) {
      where.push(`(${containsSql("c.title")} OR ${containsSql("c.slug")})`);
      params.push(q, q);
    }
    if (["draft", "published", "archived"].includes(status)) {
      where.push("c.status = ?");
      params.push(status);
    } else {
      where.push("c.status != 'deleted'");
    }
    const rows = await env.DB.prepare(
      `SELECT c.id, c.title, c.slug, c.category_id, c.nav_category, c.content_type, c.excerpt,
              c.cover_image, c.access_level, c.content_scope, c.status, c.sort_order,
              c.created_at, c.updated_at, c.published_at,
              LENGTH(c.body) AS body_length
         FROM contents c
        WHERE ${where.join(" AND ")}
        ORDER BY COALESCE(c.published_at, c.updated_at) DESC, c.id DESC
        LIMIT 300`
    )
      .bind(...params)
      .all();
    return json({ ok: true, scope: PRODUCT_NOTES_SCOPE, items: rows.results || [] });
  }

  // 新建：scope 与 access_level 由服务端固定
  if (path === "/api/admin/product-notes" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");

    const input = normalizeContentInput({
      ...body,
      access_level: "member",
      nav_category: "member",
    });
    if (input.error) return fail(400, input.error, input.message);

    const finalSlug = await uniqueSlug(env.DB, "contents", input.slug || titleToSlug(input.title));
    const now = nowIso();
    const publishedAt = input.status === "published" ? now : null;
    const navValue = noteNavValue(body.note_market, body.note_category) || "member";
    const finalExcerpt = (input.excerpt || "").trim() ? input.excerpt : excerptFromBody(input.body);
    const result = await env.DB.prepare(
      `INSERT INTO contents (title, slug, category_id, content_type, nav_category, content_scope, content_format,
                              excerpt, body, cover_image, access_level, status, sort_order,
                              created_at, updated_at, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'member', ?, ?, ?, ?, ?)`
    )
      .bind(
        input.title,
        finalSlug,
        input.categoryId,
        input.contentType,
        navValue,
        PRODUCT_NOTES_SCOPE,
        input.contentFormat,
        finalExcerpt,
        input.body,
        input.coverImage || null,
        input.status,
        input.sortOrder,
        now,
        now,
        publishedAt
      )
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "product_notes.create",
      detail: `${finalSlug} ${input.title}`,
    });
    return json({ ok: true, id: Number(result.meta.last_row_id), slug: finalSlug });
  }

  const productNoteMatch = path.match(/^\/api\/admin\/product-notes\/(\d+)$/);
  if (productNoteMatch) {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(productNoteMatch[1], 10);

    if (method === "GET") {
      const row = await env.DB.prepare("SELECT * FROM contents WHERE id = ? AND content_scope = ?")
        .bind(contentId, PRODUCT_NOTES_SCOPE)
        .first();
      if (!row) return fail(404, "not_found", "文章不存在。");
      // 把存储在同字段里的市场/品类标签拆出来，供后台表单回填
      return json({ ok: true, item: { ...row, ...parseNoteNav(row.nav_category) } });
    }

    // 后台保存统一用 POST；同时兼容 PUT
    if (method === "PUT" || method === "POST") {
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");
      const input = normalizeContentInput({ ...body, access_level: "member" });
      if (input.error) return fail(400, input.error, input.message);

      // 只允许同 scope 文章通过本接口读写
      const existing = await env.DB.prepare("SELECT id, slug, published_at FROM contents WHERE id = ? AND content_scope = ?")
        .bind(contentId, PRODUCT_NOTES_SCOPE)
        .first();
      if (!existing) return fail(404, "not_found", "文章不存在。");

      // slug 唯一性（不能与其他文章冲突）
      if (input.slug && input.slug !== existing.slug) {
        const dup = await env.DB.prepare("SELECT id FROM contents WHERE slug = ? AND id <> ?").bind(input.slug, contentId).first();
        if (dup) return fail(409, "slug_taken", "该访问路径（slug）已被占用，请换一个。");
      }
      const finalSlug = input.slug || existing.slug;

      const now = nowIso();
      const publishedAt = input.status === "published"
        ? (existing.published_at || now)
        : null;

      const navValue = noteNavValue(body.note_market, body.note_category) || "member";
      const finalExcerpt = (input.excerpt || "").trim() ? input.excerpt : excerptFromBody(input.body);
      await env.DB.prepare(
        `UPDATE contents SET title = ?, slug = ?, category_id = ?, content_type = ?, content_format = ?,
                              excerpt = ?, body = ?, cover_image = ?, status = ?, sort_order = ?, nav_category = ?,
                              updated_at = ?, published_at = ?
                          WHERE id = ? AND content_scope = ?`
      )
        .bind(
          input.title,
          finalSlug,
          input.categoryId,
          input.contentType,
          input.contentFormat,
          finalExcerpt,
          input.body,
          input.coverImage || null,
          input.status,
          input.sortOrder,
          navValue,
          now,
          publishedAt,
          contentId,
          PRODUCT_NOTES_SCOPE
        )
        .run();

      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "product_notes.update",
        detail: `${finalSlug} ${input.title}`,
      });
      return json({ ok: true, id: contentId, slug: finalSlug });
    }

    if (method === "DELETE") {
      await env.DB.prepare(
        "UPDATE contents SET status = 'deleted', updated_at = ? WHERE id = ? AND content_scope = ?"
      )
        .bind(nowIso(), contentId, PRODUCT_NOTES_SCOPE)
        .run();
      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "product_notes.delete",
        detail: `id=${contentId}`,
      });
      return json({ ok: true });
    }

    return fail(405, "method_not_allowed", "不支持的请求方法。");
  }

  const productNoteStatusMatch = path.match(/^\/api\/admin\/product-notes\/(\d+)\/status$/);
  if (productNoteStatusMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(productNoteStatusMatch[1], 10);
    const body = await readJson(request);
    const status = body && body.status;
    if (!["draft", "published", "archived"].includes(status)) {
      return fail(400, "invalid_status", "内容状态不正确。");
    }
    const row = await env.DB.prepare(
      "SELECT id, title, slug, published_at FROM contents WHERE id = ? AND content_scope = ?"
    )
      .bind(contentId, PRODUCT_NOTES_SCOPE)
      .first();
    if (!row) return fail(404, "not_found", "研究笔记不存在。");

    const now = nowIso();
    const publishedAt = status === "published" ? row.published_at || now : row.published_at || null;
    await env.DB.prepare(
      "UPDATE contents SET status = ?, updated_at = ?, published_at = ? WHERE id = ? AND content_scope = ?"
    )
      .bind(status, now, publishedAt, contentId, PRODUCT_NOTES_SCOPE)
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "product_notes.status",
      detail: `${row.slug} ${status}`,
    });
    return json({ ok: true, item: { id: contentId, status } });
  }

  const freeCourseMatch = path.match(/^\/api\/admin\/free-courses\/(\d+)$/);
  if (freeCourseMatch) {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(freeCourseMatch[1], 10);
    // 板块归属以数据库原记录为准：其他板块内容无法通过本接口读写
    const row = await env.DB.prepare("SELECT * FROM contents WHERE id = ? AND content_scope = ?")
      .bind(contentId, FREE_COURSE_SCOPE)
      .first();
    if (!row) return fail(404, "not_found", "首页免费课程不存在。");

    if (method === "GET") {
      const linkRows =
        (
          await env.DB.prepare(
            "SELECT category_id FROM content_category_links WHERE content_id = ? ORDER BY sort_order, category_id"
          )
            .bind(contentId)
            .all()
        ).results || [];
      return json({
        ok: true,
        item: { ...row, attachment: null, chapters: [], category_ids: linkRows.map((l) => l.category_id) },
      });
    }

    if (method === "POST") {
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");

      // 请求体中的 scope / access_level / nav_category 一律忽略；板块以数据库原记录为准
      const input = normalizeContentInput({
        ...row,
        ...body,
        access_level: "free",
        nav_category: null,
      });
      if (input.error) return fail(400, input.error, input.message);

      // 分类关联（可多选）：未提交时保持原关联不变；提交空数组表示清空
      let linkIds = null;
      if (Array.isArray(body.category_ids)) {
        const links = await resolveFreeCourseLinkIds(env, body.category_ids);
        if (!links.ok) return fail(400, "invalid_category_links", "分类关联中包含无效分类，请重新选择。");
        linkIds = links.ids;
      }

      // 栏目归属来自多选：取第一个固定栏目作为主分类；未提交关联时沿用原主分类
      let cat = null;
      if (linkIds !== null) {
        cat = await resolvePrimaryCategoryFromLinks(env, linkIds);
      } else if (input.categoryId !== null) {
        cat = await resolveFreeCourseCategory(env, input.categoryId);
        if (!cat) return fail(400, "invalid_category", "所选课程分类无效，请重新选择。");
      }

      // 编辑：留空时保留原访问路径，历史课程 URL 不因打开编辑页而变化
      const finalSlug = input.slug || row.slug;
      const slugTaken = await env.DB.prepare("SELECT id FROM contents WHERE slug = ? AND id <> ?")
        .bind(finalSlug, contentId)
        .first();
      if (slugTaken) return fail(409, "slug_taken", "该访问路径（slug）已被占用，请换一个。");

      const now = nowIso();
      const publishedAt = input.status === "published" ? row.published_at || now : row.published_at || null;
      // 课程序号跟随标题前缀：编辑标题后自动重算
      const lessonNo = lessonNoFromTitle(input.title);
      await env.DB.prepare(
        `UPDATE contents SET title = ?, slug = ?, category_id = ?, content_type = ?, nav_category = ?,
                            content_format = ?, excerpt = ?, body = ?, cover_image = ?,
                            access_level = 'free', status = ?, sort_order = ?, lesson_no = ?,
                            updated_at = ?, published_at = ?
          WHERE id = ? AND content_scope = ?`
      )
        .bind(
          input.title,
          finalSlug,
          cat ? cat.id : null,
          input.contentType,
          cat ? cat.navCategory : null,
          input.contentFormat,
          input.excerpt,
          input.body,
          input.coverImage || null,
          input.status,
          input.sortOrder,
          lessonNo,
          now,
          publishedAt,
          contentId,
          FREE_COURSE_SCOPE
        )
        .run();

      if (linkIds !== null) {
        await replaceContentCategoryLinks(env.DB, contentId, linkIds);
      }

      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "free_course.update",
        detail: `${finalSlug} ${input.status} [${cat ? cat.slug : "无栏目"}]`,
      });

      return json({ ok: true, item: { id: contentId, slug: finalSlug, status: input.status } });
    }

    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const freeCourseStatusMatch = path.match(/^\/api\/admin\/free-courses\/(\d+)\/status$/);
  if (freeCourseStatusMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(freeCourseStatusMatch[1], 10);
    const body = await readJson(request);
    const status = body && body.status;
    if (!["draft", "published", "archived"].includes(status)) {
      return fail(400, "invalid_status", "内容状态不正确。");
    }
    const row = await env.DB.prepare(
      "SELECT id, title, slug, published_at FROM contents WHERE id = ? AND content_scope = ?"
    )
      .bind(contentId, FREE_COURSE_SCOPE)
      .first();
    if (!row) return fail(404, "not_found", "首页免费课程不存在。");

    const now = nowIso();
    const publishedAt = status === "published" ? row.published_at || now : row.published_at || null;
    await env.DB.prepare(
      "UPDATE contents SET status = ?, updated_at = ?, published_at = ? WHERE id = ? AND content_scope = ?"
    )
      .bind(status, now, publishedAt, contentId, FREE_COURSE_SCOPE)
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "free_course.status",
      detail: `${row.slug} ${status}`,
    });

    return json({ ok: true, item: { id: contentId, status } });
  }

  const freeCourseDeleteMatch = path.match(/^\/api\/admin\/free-courses\/(\d+)\/delete$/);
  if (freeCourseDeleteMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(freeCourseDeleteMatch[1], 10);
    const row = await env.DB.prepare(
      "SELECT id, title, slug, status FROM contents WHERE id = ? AND content_scope = ?"
    )
      .bind(contentId, FREE_COURSE_SCOPE)
      .first();
    if (!row) return fail(404, "not_found", "首页免费课程不存在。");
    if (row.status === "deleted") return fail(400, "already_deleted", "该内容已被删除。");

    // 与课程管理一致：软删除，保留正文与历史日志，slug 改写释放唯一索引
    const newSlug = `${row.slug}--del-${contentId}`.slice(0, 160);
    await env.DB.prepare(
      "UPDATE contents SET status = 'deleted', slug = ?, updated_at = ? WHERE id = ? AND content_scope = ?"
    )
      .bind(newSlug, nowIso(), contentId, FREE_COURSE_SCOPE)
      .run();
    // 删除后同步解除专题关联，避免专题统计残留
    await env.DB.prepare("DELETE FROM content_category_links WHERE content_id = ?").bind(contentId).run();

    let purge = null;
    const deleteBody = await readJson(request);
    if (deleteBody && deleteBody.purge_files) purge = await purgeContentAttachments(env, contentId);

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "free_course.delete",
      detail: `#${contentId} ${row.slug} ${row.title} 删除成功` + (purge ? ` | 附件清理 ${purge.storageDeleted}/${purge.total}` : ""),
    });

    return json({ ok: true, item: { id: contentId }, purge });
  }

  /* ---------------- 图文实战课程（独立板块，与免费课程/工具指南隔离） ---------------- */

  // 列表：只返回 content_scope='member_course' 的内容
  if (path === "/api/admin/member-courses" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const q = (url.searchParams.get("q") || "").trim();
    const status = (url.searchParams.get("status") || "").trim();
    const stage = (url.searchParams.get("stage") || "").trim();
    const where = ["c.content_scope = ?"];
    const params = [MEMBER_COURSE_SCOPE];
    if (q) {
      where.push(`(${containsSql("c.title")} OR ${containsSql("c.slug")})`);
      params.push(q, q);
    }
    if (["draft", "published", "archived"].includes(status)) {
      where.push("c.status = ?");
      params.push(status);
    } else {
      where.push("c.status != 'deleted'");
    }
    if (stage) {
      const cfg = findMemberStageBySlug(stage);
      if (!cfg) return fail(400, "invalid_stage", "阶段筛选值不正确。");
      where.push("c.category_id = (SELECT id FROM content_categories WHERE slug = ?)");
      params.push(cfg.slug);
    }

    const rows = await env.DB.prepare(
      `SELECT c.id, c.title, c.slug, c.category_id, c.nav_category, c.content_type, c.excerpt,
              c.cover_image, c.access_level, c.content_scope, c.status, c.sort_order,
              c.created_at, c.updated_at, c.published_at,
              cat.name AS category_name, cat.slug AS category_slug
         FROM contents c LEFT JOIN content_categories cat ON cat.id = c.category_id
        WHERE ${where.join(" AND ")}
        ORDER BY COALESCE(cat.sort_order, 99), c.sort_order, c.updated_at DESC, c.id DESC
        LIMIT 300`
    )
      .bind(...params)
      .all();
    const items = (rows.results || []).map((row) => ({
      ...row,
      stage_slug: row.category_slug || null,
      stage_label: row.category_name || memberStageLabelBySlug(row.category_slug),
    }));
    return json({ ok: true, scope: MEMBER_COURSE_SCOPE, items });
  }

  // 新建：板块、权限、导航栏目由服务端固定；阶段必须为五固定分类之一
  if (path === "/api/admin/member-courses" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");

    const input = normalizeContentInput({
      ...body,
      access_level: "member",
      nav_category: "member",
    });
    if (input.error) return fail(400, input.error, input.message);

    const stage = await resolveMemberStageCategory(env, input.categoryId);
    if (!stage) return fail(400, "stage_required", "请选择所属阶段（五选一），阶段不能为空。");

    // 访问路径：留空时按标题生成拼音 slug；重名自动追加 -2、-3，不覆盖已有内容
    const finalSlug = await uniqueSlug(env.DB, "contents", input.slug || titleToSlug(input.title));

    const now = nowIso();
    const publishedAt = input.status === "published" ? now : null;
    const result = await env.DB.prepare(
      `INSERT INTO contents (title, slug, category_id, content_type, nav_category, content_scope, content_format,
                              excerpt, body, cover_image, access_level, status, sort_order,
                              created_at, updated_at, published_at)
       VALUES (?, ?, ?, ?, 'member', ?, ?, ?, ?, ?, 'member', ?, ?, ?, ?, ?)`
    )
      .bind(
        input.title,
        finalSlug,
        stage.id,
        input.contentType,
        MEMBER_COURSE_SCOPE,
        input.contentFormat,
        input.excerpt,
        input.body,
        input.coverImage || null,
        input.status,
        input.sortOrder,
        now,
        now,
        publishedAt
      )
      .run();

    const newId = Number(result.meta.last_row_id);
    if (input.contentType === "chapter" && input.chapters.length > 0) {
      await replaceChapters(env.DB, newId, input.chapters);
    }

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "member_course.create",
      detail: `${finalSlug} ${input.title} [${stage.slug}]`,
    });

    return json({
      ok: true,
      item: { id: newId, slug: finalSlug, title: input.title, status: input.status },
    });
  }

  const memberCourseMatch = path.match(/^\/api\/admin\/member-courses\/(\d+)$/);
  if (memberCourseMatch) {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(memberCourseMatch[1], 10);
    // 板块归属以数据库原记录为准：免费课程/工具指南无法通过本接口读写
    const row = await env.DB.prepare("SELECT * FROM contents WHERE id = ? AND content_scope = ?")
      .bind(contentId, MEMBER_COURSE_SCOPE)
      .first();
    if (!row) return fail(404, "not_found", "图文实战课程不存在。");

    if (method === "GET") {
      const attachments = (await env.DB.prepare(
        "SELECT * FROM content_files WHERE content_id = ? ORDER BY sort_order ASC, id ASC"
      ).bind(contentId).all()).results || [];
      const attachment = attachments[0] || null;
      const chapters =
        row.content_type === "chapter"
          ? (await env.DB.prepare(
              "SELECT id, title, body, sort_order FROM content_chapters WHERE content_id = ? ORDER BY sort_order, id"
            )
              .bind(contentId)
              .all()).results || []
          : [];
      return json({ ok: true, item: { ...row, attachment, attachments, chapters } });
    }

    if (method === "POST") {
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");

      // 请求体中的 scope / access_level / nav_category 一律忽略；板块与权限以服务端固定值为准
      const input = normalizeContentInput({
        ...row,
        ...body,
        access_level: "member",
        nav_category: "member",
      });
      if (input.error) return fail(400, input.error, input.message);

      // 未提交 category_id 时沿用数据库原阶段；提交了则必须是五固定阶段之一
      const stage = await resolveMemberStageCategory(env, input.categoryId);
      if (!stage) return fail(400, "stage_required", "请选择所属阶段（五选一），阶段不能为空。");

      // 编辑：留空时保留原访问路径，历史课程 URL 不因打开编辑页而变化
      const finalSlug = input.slug || row.slug;
      const slugTaken = await env.DB.prepare("SELECT id FROM contents WHERE slug = ? AND id <> ?")
        .bind(finalSlug, contentId)
        .first();
      if (slugTaken) return fail(409, "slug_taken", "该访问路径（slug）已被占用，请换一个。");

      const now = nowIso();
      const publishedAt = input.status === "published" ? row.published_at || now : row.published_at || null;
      await env.DB.prepare(
        `UPDATE contents SET title = ?, slug = ?, category_id = ?, content_type = ?, nav_category = 'member',
                            content_format = ?, excerpt = ?, body = ?, cover_image = ?,
                            access_level = 'member', status = ?, sort_order = ?, updated_at = ?, published_at = ?
          WHERE id = ? AND content_scope = ?`
      )
        .bind(
          input.title,
          finalSlug,
          stage.id,
          input.contentType,
          input.contentFormat,
          input.excerpt,
          input.body,
          input.coverImage || null,
          input.status,
          input.sortOrder,
          now,
          publishedAt,
          contentId,
          MEMBER_COURSE_SCOPE
        )
        .run();

      // 章节：chapter 类型整体替换；切回 article 则清空章节
      await env.DB.prepare("DELETE FROM content_chapters WHERE content_id = ?").bind(contentId).run();
      if (input.contentType === "chapter" && input.chapters.length > 0) {
        await replaceChapters(env.DB, contentId, input.chapters);
      }

      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "member_course.update",
        detail: `${finalSlug} ${input.status} [${stage.slug}]`,
      });

      return json({ ok: true, item: { id: contentId, slug: finalSlug, status: input.status } });
    }

    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const memberCourseStatusMatch = path.match(/^\/api\/admin\/member-courses\/(\d+)\/status$/);
  if (memberCourseStatusMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(memberCourseStatusMatch[1], 10);
    const body = await readJson(request);
    const status = body && body.status;
    if (!["draft", "published", "archived"].includes(status)) {
      return fail(400, "invalid_status", "内容状态不正确。");
    }
    const row = await env.DB.prepare(
      "SELECT id, title, slug, published_at FROM contents WHERE id = ? AND content_scope = ?"
    )
      .bind(contentId, MEMBER_COURSE_SCOPE)
      .first();
    if (!row) return fail(404, "not_found", "图文实战课程不存在。");

    const now = nowIso();
    const publishedAt = status === "published" ? row.published_at || now : row.published_at || null;
    await env.DB.prepare(
      "UPDATE contents SET status = ?, updated_at = ?, published_at = ? WHERE id = ? AND content_scope = ?"
    )
      .bind(status, now, publishedAt, contentId, MEMBER_COURSE_SCOPE)
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "member_course.status",
      detail: `${row.slug} ${status}`,
    });

    return json({ ok: true, item: { id: contentId, status } });
  }

  const memberCourseDeleteMatch = path.match(/^\/api\/admin\/member-courses\/(\d+)\/delete$/);
  if (memberCourseDeleteMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(memberCourseDeleteMatch[1], 10);
    const row = await env.DB.prepare(
      "SELECT id, title, slug, status FROM contents WHERE id = ? AND content_scope = ?"
    )
      .bind(contentId, MEMBER_COURSE_SCOPE)
      .first();
    if (!row) return fail(404, "not_found", "图文实战课程不存在。");
    if (row.status === "deleted") return fail(400, "already_deleted", "该内容已被删除。");

    // 软删除：保留章节、附件记录与历史日志；R2 文件默认保留，可选彻底清理
    const newSlug = `${row.slug}--del-${contentId}`.slice(0, 160);
    await env.DB.prepare(
      "UPDATE contents SET status = 'deleted', slug = ?, updated_at = ? WHERE id = ? AND content_scope = ?"
    )
      .bind(newSlug, nowIso(), contentId, MEMBER_COURSE_SCOPE)
      .run();

    let purge = null;
    const deleteBody = await readJson(request);
    if (deleteBody && deleteBody.purge_files) purge = await purgeContentAttachments(env, contentId);

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "member_course.delete",
      detail: `#${contentId} ${row.slug} ${row.title} 删除成功` + (purge ? ` | 附件清理 ${purge.storageDeleted}/${purge.total}` : ""),
    });

    return json({ ok: true, item: { id: contentId }, purge });
  }

  /* ---------------- 课程内容管理 ---------------- */

  if (path === "/api/admin/contents" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const q = (url.searchParams.get("q") || "").trim();
    const status = (url.searchParams.get("status") || "").trim();
    const where = [];
    const params = [];
    if (q) {
      where.push(`(${containsSql("c.title")} OR ${containsSql("c.slug")})`);
      params.push(q, q);
    }
    if (["draft", "published", "archived"].includes(status)) {
      where.push("c.status = ?");
      params.push(status);
    } else {
      where.push("c.status != 'deleted'");
    }
    const sql = `SELECT c.id, c.title, c.slug, c.category_id, c.nav_category, c.content_type,
                        c.excerpt, c.access_level, c.status, c.sort_order,
                        c.created_at, c.updated_at, c.published_at,
                        cat.name AS category_name, cat.sort_order AS category_sort_order,
                        LENGTH(c.body) AS body_length, cf.file_name AS attachment_name
                   FROM contents c LEFT JOIN content_categories cat ON cat.id = c.category_id
                   LEFT JOIN content_files cf ON cf.content_id = c.id
                   ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                  ORDER BY c.updated_at DESC, c.id DESC LIMIT 300`;
    const rows = await env.DB.prepare(sql).bind(...params).all();
    return json({ ok: true, items: rows.results || [] });
  }

  if (path === "/api/admin/contents" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");

    const input = normalizeContentInput(body);
    if (input.error) return fail(400, input.error, input.message);

    const exists = await env.DB.prepare("SELECT id FROM contents WHERE slug = ?").bind(input.slug).first();
    if (exists) return fail(409, "slug_taken", "该访问路径（slug）已被占用，请换一个。");

    const now = nowIso();
    const publishedAt = input.status === "published" ? now : null;
    const result = await env.DB.prepare(
      `INSERT INTO contents (title, slug, category_id, content_type, nav_category, content_format,
                              excerpt, body, cover_image, access_level, status, sort_order,
                              created_at, updated_at, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        input.title,
        input.slug,
        input.categoryId,
        input.contentType,
        input.navCategory,
        input.contentFormat,
        input.excerpt,
        input.body,
        input.coverImage || null,
        input.accessLevel,
        input.status,
        input.sortOrder,
        now,
        now,
        publishedAt
      )
      .run();

    const newId = Number(result.meta.last_row_id);
    if (input.contentType === "chapter" && input.chapters.length > 0) {
      await replaceChapters(env.DB, newId, input.chapters);
    }

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "content.create",
      detail: `${input.slug} ${input.title}`,
    });

    return json({
      ok: true,
      item: { id: newId, slug: input.slug, title: input.title, status: input.status },
    });
  }

  const contentIdMatch = path.match(/^\/api\/admin\/contents\/(\d+)$/);
  if (contentIdMatch) {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(contentIdMatch[1], 10);
    const row = await env.DB.prepare("SELECT * FROM contents WHERE id = ?").bind(contentId).first();
    if (!row) return fail(404, "not_found", "内容不存在。");

    if (method === "GET") {
      const attachments = (await env.DB.prepare(
        "SELECT * FROM content_files WHERE content_id = ? ORDER BY sort_order ASC, id ASC"
      ).bind(contentId).all()).results || [];
      const attachment = attachments[0] || null;
      const chapters = row.content_type === "chapter"
        ? (await env.DB.prepare("SELECT id, title, body, sort_order FROM content_chapters WHERE content_id = ? ORDER BY sort_order, id").bind(contentId).all()).results || []
        : [];
      return json({ ok: true, item: { ...row, attachment, attachments, chapters } });
    }

    if (method === "POST") {
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");
      const input = normalizeContentInput({ ...row, ...body });
      if (input.error) return fail(400, input.error, input.message);

      const slugTaken = await env.DB.prepare("SELECT id FROM contents WHERE slug = ? AND id <> ?")
        .bind(input.slug, contentId)
        .first();
      if (slugTaken) return fail(409, "slug_taken", "该访问路径（slug）已被占用，请换一个。");

      const now = nowIso();
      const publishedAt =
        input.status === "published" ? row.published_at || now : row.published_at || null;
      await env.DB.prepare(
        `UPDATE contents SET title = ?, slug = ?, category_id = ?, content_type = ?, nav_category = ?,
                            content_format = ?, excerpt = ?, body = ?, cover_image = ?,
                            access_level = ?, status = ?, sort_order = ?, updated_at = ?, published_at = ?
          WHERE id = ?`
      )
        .bind(
          input.title,
          input.slug,
          input.categoryId,
          input.contentType,
          input.navCategory,
          input.contentFormat,
          input.excerpt,
          input.body,
          input.coverImage || null,
          input.accessLevel,
          input.status,
          input.sortOrder,
          now,
          publishedAt,
          contentId
        )
        .run();

      // 章节：chapter 类型整体替换；切回 article 则清空章节
      await env.DB.prepare("DELETE FROM content_chapters WHERE content_id = ?").bind(contentId).run();
      if (input.contentType === "chapter" && input.chapters.length > 0) {
        await replaceChapters(env.DB, contentId, input.chapters);
      }

      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "content.update",
        detail: `${input.slug} ${input.status}`,
      });

      return json({ ok: true, item: { id: contentId, slug: input.slug, status: input.status } });
    }

    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const contentStatusMatch = path.match(/^\/api\/admin\/contents\/(\d+)\/status$/);
  if (contentStatusMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(contentStatusMatch[1], 10);
    const body = await readJson(request);
    const status = body && body.status;
    if (!["draft", "published", "archived"].includes(status)) {
      return fail(400, "invalid_status", "内容状态不正确。");
    }
    const row = await env.DB.prepare("SELECT id, title, slug, published_at FROM contents WHERE id = ?")
      .bind(contentId)
      .first();
    if (!row) return fail(404, "not_found", "内容不存在。");

    const now = nowIso();
    const publishedAt = status === "published" ? row.published_at || now : row.published_at || null;
    await env.DB.prepare("UPDATE contents SET status = ?, updated_at = ?, published_at = ? WHERE id = ?")
      .bind(status, now, publishedAt, contentId)
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "content.status",
      detail: `${row.slug} ${status}`,
    });

    return json({ ok: true, item: { id: contentId, status } });
  }

  const contentDeleteMatch = path.match(/^\/api\/admin\/contents\/(\d+)\/delete$/);
  if (contentDeleteMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const contentId = parseInt(contentDeleteMatch[1], 10);
    const row = await env.DB.prepare("SELECT id, title, slug, status FROM contents WHERE id = ?")
      .bind(contentId)
      .first();
    if (!row) return fail(404, "not_found", "内容不存在。");
    if (row.status === "deleted") return fail(400, "already_deleted", "该内容已被删除。");

    // 软删除：保留正文、附件记录与历史日志；slug 改写释放唯一索引占用，R2 文件保留不清理
    const newSlug = `${row.slug}--del-${contentId}`.slice(0, 160);
    await env.DB.prepare("UPDATE contents SET status = 'deleted', slug = ?, updated_at = ? WHERE id = ?")
      .bind(newSlug, nowIso(), contentId)
      .run();

    // 可选：同时彻底删除附件（DB 记录 + R2 对象），用于清理无效资料
    let purge = null;
    const deleteBody = await readJson(request);
    if (deleteBody && deleteBody.purge_files) purge = await purgeContentAttachments(env, contentId);

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "content.delete",
      detail: `#${contentId} ${row.slug} ${row.title} 删除成功` + (purge ? ` | 附件清理 ${purge.storageDeleted}/${purge.total}` : ""),
    });

    return json({ ok: true, item: { id: contentId }, purge });
  }

  /* ---------------- 课程附件（R2 私有存储，多附件） ---------------- */

  // 允许的附件格式白名单（服务端强校验）
  const ALLOWED_ATTACHMENT_EXTS = new Set([
    "pdf", "xls", "xlsx", "doc", "docx", "ppt", "pptx", "csv", "zip",
  ]);

  const contentAttachmentUploadMatch = path.match(/^\/api\/admin\/contents\/(\d+)\/attachment$/);
  if (contentAttachmentUploadMatch && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    if (!env.R2) {
      return fail(503, "r2_not_configured", "尚未配置 R2 私有存储，请先按部署说明绑定存储桶。");
    }

    const contentId = parseInt(contentAttachmentUploadMatch[1], 10);
    const row = await env.DB.prepare("SELECT id, slug, title FROM contents WHERE id = ?").bind(contentId).first();
    if (!row) return fail(404, "not_found", "课程不存在。");

    const contentType = request.headers.get("Content-Type") || "";
    if (!contentType.includes("multipart/form-data")) {
      return fail(400, "invalid_body", "请使用文件上传表单提交。");
    }

    let form;
    try {
      form = await request.formData();
    } catch {
      return fail(400, "invalid_body", "上传数据解析失败，请重试。");
    }

    const file = form.get("file");
    if (!file || typeof file === "string" || !file.size) {
      return fail(400, "missing_file", "请选择要上传的附件。");
    }
    if (file.size > 200 * 1024 * 1024) {
      return fail(413, "file_too_large", "单个附件不能超过 200 MB。");
    }

    const originalName = String(file.name || "file");
    const safeName = originalName
      .replace(/[^\w.\- \u4e00-\u9fa5]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(-90) || "file";
    const rawExt = safeName.includes(".") ? safeName.split(".").pop().toLowerCase() : "";
    const ext = /^[a-z0-9]{1,12}$/.test(rawExt) ? rawExt : "bin";

    // 服务端格式白名单校验
    if (!ALLOWED_ATTACHMENT_EXTS.has(ext)) {
      return fail(400, "invalid_type", `不支持的附件格式 .${ext}。允许：PDF / Word / Excel / PPT / CSV / ZIP。`);
    }

    // 同名附件数量（用于防覆盖）
    const sameNameCountRow = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM content_files WHERE content_id = ? AND file_name = ?"
    ).bind(contentId, safeName).first();
    const sameNameCount = sameNameCountRow ? sameNameCountRow.n : 0;
    const displayName = sameNameCount > 0
      ? safeName.replace(/(\.[^.]+)$/, ` (${sameNameCount + 1})$1`)
      : safeName;

    const fileKey = `courses/${contentId}/${Date.now().toString(36)}-${randomHex(4)}.${ext}`;
    await env.R2.put(fileKey, file.stream(), {
      httpMetadata: { contentType: file.type || "application/octet-stream" },
    });

    const now = nowIso();
    const newRow = await env.DB.prepare(
      `INSERT INTO content_files (content_id, file_key, file_name, file_type, file_size, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM content_files WHERE content_id = ?), ?, ?)
       RETURNING id, file_key, file_name, file_type, file_size, sort_order`
    )
      .bind(contentId, fileKey, displayName, ext, file.size, contentId, now, now)
      .first();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "content.attachment",
      detail: `${row.slug} ${fileKey}`,
    });

    return json({ ok: true, item: newRow });
  }

  // 按 fileId 删除单条附件（多附件时代替旧的"删所有"）
  const contentAttachmentDeleteMatch = path.match(/^\/api\/admin\/contents\/(\d+)\/attachments\/(\d+)\/delete$/);
  if (contentAttachmentDeleteMatch && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const contentId = parseInt(contentAttachmentDeleteMatch[1], 10);
    const fileId = parseInt(contentAttachmentDeleteMatch[2], 10);
    const file = await env.DB.prepare("SELECT id, file_key FROM content_files WHERE id = ? AND content_id = ?")
      .bind(fileId, contentId)
      .first();
    if (!file) return fail(404, "not_found", "附件不存在或不属于该课程。");

    await env.DB.prepare("DELETE FROM content_files WHERE id = ?").bind(fileId).run();
    let storageDeleted = false;
    if (env.R2) {
      try {
        await env.R2.delete(file.file_key);
        storageDeleted = true;
      } catch {
        storageDeleted = false;
      }
    }

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "content.attachment.remove",
      detail: `${contentId}#${fileId}`,
    });
    return json({ ok: true, storageDeleted });
  }

  // 兼容旧单附件删除接口：清理该课程所有附件（保留给已迁移旧版调用方；也可给"一键清光"使用）
  const contentAttachmentRemoveMatch = path.match(/^\/api\/admin\/contents\/(\d+)\/attachment\/remove$/);
  if (contentAttachmentRemoveMatch && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const contentId = parseInt(contentAttachmentRemoveMatch[1], 10);
    const files = await env.DB.prepare("SELECT id, file_key FROM content_files WHERE content_id = ?")
      .bind(contentId)
      .all();
    if (!files.results.length) return fail(404, "not_found", "该课程没有附件。");

    let storageDeleted = 0;
    let storageFailed = 0;
    for (const f of files.results) {
      await env.DB.prepare("DELETE FROM content_files WHERE id = ?").bind(f.id).run();
      if (env.R2) {
        try {
          await env.R2.delete(f.file_key);
          storageDeleted += 1;
        } catch {
          storageFailed += 1;
        }
      }
    }
    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "content.attachment.remove",
      detail: `${contentId} (all, ${files.results.length})`,
    });
    return json({ ok: true, storageDeleted, storageFailed });
  }

  /* ---------------- 课程正文配图上传（公开图片） ---------------- */

  // 富文本编辑器基础设施：历史 Markdown 正文转 HTML（前端编辑历史内容时调用）
  if (path === "/api/admin/utils/md2html" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const md = String(body.markdown || "");
    if (md.length > 200000) return fail(413, "body_too_large", "正文内容过大，请分段提交。");
    const { html, toc } = renderMarkdown(md);
    return json({ ok: true, html, toc });
  }

  if (path === "/api/admin/uploads/image" && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    if (!env.R2) {
      return fail(503, "r2_not_configured", "尚未配置 R2 私有存储，请先按部署说明绑定存储桶。");
    }

    const contentType = request.headers.get("Content-Type") || "";
    if (!contentType.includes("multipart/form-data")) {
      return fail(400, "invalid_body", "请使用文件上传表单提交。");
    }

    let form;
    try {
      form = await request.formData();
    } catch {
      return fail(400, "invalid_body", "上传数据解析失败，请重试。");
    }

    const file = form.get("file");
    if (!file || typeof file === "string" || !file.size) {
      return fail(400, "missing_file", "请选择要上传的图片。");
    }
    if (file.size > 5 * 1024 * 1024) {
      return fail(413, "file_too_large", "图片不能超过 5 MB。");
    }

    const imageTypes = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "image/gif": "gif",
    };
    const ext = imageTypes[file.type];
    if (!ext) {
      return fail(400, "invalid_type", "只支持 JPG、PNG、WebP、GIF 图片。");
    }

    const name = `${Date.now().toString(36)}-${randomHex(6)}.${ext}`;
    const key = `media/${name}`;
    await env.R2.put(key, file.stream(), {
      httpMetadata: {
        contentType: file.type,
        cacheControl: "public, max-age=31536000, immutable",
      },
    });

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "content.image",
      detail: key,
    });

    mediaListCache = null;
    return json({ ok: true, url: `/media/${name}` });
  }

  // 图库：列出 R2 中已上传的正文图片（按上传时间倒序，供编辑器直接复用）
  if (path === "/api/admin/uploads/images" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    if (!env.R2) return json({ ok: true, items: [], total: 0, nextOffset: null });

    const q = new URL(request.url).searchParams;
    const offset = Math.max(0, parseInt(q.get("offset") || "0", 10) || 0);
    const limit = Math.min(60, Math.max(1, parseInt(q.get("limit") || "24", 10) || 24));

    const objects = await listMediaObjects(env);
    const total = objects.length;
    const end = Math.max(0, total - offset);
    const start = Math.max(0, end - limit);
    const items = objects
      .slice(start, end)
      .reverse()
      .map((object) => {
        const name = object.key.slice("media/".length);
        const stamp = parseInt(name.split("-")[0], 36);
        return {
          key: object.key,
          url: `/media/${name}`,
          size: object.size || 0,
          uploadedAt: Number.isFinite(stamp) ? stamp : null,
        };
      });

    return json({
      ok: true,
      total,
      nextOffset: start > 0 ? offset + items.length : null,
      items,
    });
  }

  // 图库删除：先做引用检查，正文仍在使用则拒绝，避免破图
  if (path === "/api/admin/uploads/images/delete" && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    if (!env.R2) return fail(503, "r2_not_configured", "尚未配置 R2 私有存储，请先按部署说明绑定存储桶。");

    const body = await readJson(request);
    const key = String((body && body.key) || "").trim();
    if (!/^media\/[A-Za-z0-9._-]+$/.test(key)) {
      return fail(400, "invalid_key", "图片路径不正确。");
    }

    const references = await findMediaReferences(env, key);
    if (references.length) {
      return json(
        {
          ok: false,
          error: "in_use",
          message: "该图片仍被正文或封面使用，已阻止删除。",
          references,
        },
        409
      );
    }

    const exists = await env.R2.head(key).catch(() => null);
    if (!exists) return fail(404, "not_found", "图片已不存在。");

    await env.R2.delete(key);
    mediaListCache = null;

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "content.image.remove",
      detail: key,
    });

    return json({ ok: true });
  }

  /* ---------------- 工具管理 ---------------- */

  if (path === "/api/admin/tools" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const rows = await env.DB.prepare("SELECT * FROM tools WHERE status != 'deleted' ORDER BY sort_order, id").all();
    return json({ ok: true, items: rows.results || [] });
  }

  if (path === "/api/admin/tools" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const input = normalizeToolInput(body);
    if (input.error) return fail(400, input.error, input.message);

    const now = nowIso();
    try {
      const result = await env.DB.prepare(
        `INSERT INTO tools (name, slug, intro, usage_text, entry_url, access_level, status, sort_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(input.name, input.slug, input.intro, input.usageText, input.entryUrl, input.accessLevel, input.status, input.sortOrder, now)
        .run();
      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "tool.create",
        detail: input.slug,
      });
      return json({ ok: true, id: result.meta.last_row_id });
    } catch (err) {
      if (String(err && err.message).includes("UNIQUE")) {
        return fail(409, "slug_conflict", "工具标识已存在，请换一个。");
      }
      throw err;
    }
  }

  const toolIdMatch = path.match(/^\/api\/admin\/tools\/(\d+)$/);
  if (toolIdMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const toolId = parseInt(toolIdMatch[1], 10);
    const row = await env.DB.prepare("SELECT id, slug FROM tools WHERE id = ?").bind(toolId).first();
    if (!row) return fail(404, "not_found", "工具不存在。");

    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const input = normalizeToolInput(body);
    if (input.error) return fail(400, input.error, input.message);

    try {
      await env.DB.prepare(
        `UPDATE tools SET name = ?, slug = ?, intro = ?, usage_text = ?, entry_url = ?,
                          access_level = ?, status = ?, sort_order = ?, updated_at = ?
          WHERE id = ?`
      )
        .bind(
          input.name,
          input.slug,
          input.intro,
          input.usageText,
          input.entryUrl,
          input.accessLevel,
          input.status,
          input.sortOrder,
          nowIso(),
          toolId
        )
        .run();
    } catch (err) {
      if (String(err && err.message).includes("UNIQUE")) {
        return fail(409, "slug_conflict", "工具标识已存在，请换一个。");
      }
      throw err;
    }

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "tool.update",
      detail: input.slug,
    });
    return json({ ok: true, item: { id: toolId, slug: input.slug } });
  }

  const toolStatusMatch = path.match(/^\/api\/admin\/tools\/(\d+)\/status$/);
  if (toolStatusMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const toolId = parseInt(toolStatusMatch[1], 10);
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const status = body.status;
    if (!["draft", "published", "archived"].includes(status)) {
      return fail(400, "invalid_status", "工具状态不正确。");
    }

    const result = await env.DB.prepare("UPDATE tools SET status = ?, updated_at = ? WHERE id = ?")
      .bind(status, nowIso(), toolId)
      .run();
    if (!result.meta.changes) return fail(404, "not_found", "工具不存在。");

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "tool.status",
      detail: `${toolId} ${status}`,
    });
    return json({ ok: true, item: { id: toolId, status } });
  }

  const toolDeleteMatch = path.match(/^\/api\/admin\/tools\/(\d+)\/delete$/);
  if (toolDeleteMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const toolId = parseInt(toolDeleteMatch[1], 10);
    const row = await env.DB.prepare("SELECT id, name, slug, status FROM tools WHERE id = ?")
      .bind(toolId)
      .first();
    if (!row) return fail(404, "not_found", "工具不存在。");
    if (row.status === "deleted") return fail(400, "already_deleted", "该工具已被删除。");

    // 软删除：slug 改写释放唯一索引占用，历史记录保留
    const newSlug = `${row.slug}--del-${toolId}`.slice(0, 160);
    await env.DB.prepare("UPDATE tools SET status = 'deleted', slug = ?, updated_at = ? WHERE id = ?")
      .bind(newSlug, nowIso(), toolId)
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "tool.delete",
      detail: `#${toolId} ${row.slug} ${row.name} 删除成功`,
    });
    return json({ ok: true, item: { id: toolId } });
  }

  /* ---------------- 运营资料库 ---------------- */

  if (path === "/api/admin/resources" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const q = (url.searchParams.get("q") || "").trim();
    const status = (url.searchParams.get("status") || "").trim();
    const category = (url.searchParams.get("category") || "").trim();
    const type = (url.searchParams.get("type") || "").trim();
    const where = ["r.status != 'deleted'"];
    const params = [];
    if (q) {
      where.push(containsSql("r.title"));
      params.push(q);
    }
    if (["draft", "published", "archived"].includes(status)) {
      where.push("r.status = ?");
      params.push(status);
    }
    if (category) {
      const cfg = findResourceLibraryCategoryBySlug(category);
      if (!cfg) return fail(400, "invalid_category", "分类筛选值不正确。");
      where.push("r.category_id = (SELECT id FROM content_categories WHERE slug = ?)");
      params.push(cfg.slug);
    }
    if (type) {
      if (!RESOURCE_TYPE_VALUES.includes(type)) return fail(400, "invalid_type", "内容筛选值不正确。");
      where.push(type === RESOURCE_TYPE_FILE ? "r.file_key IS NOT NULL" : "r.file_key IS NULL");
    }

    const rows = await env.DB.prepare(
      `SELECT r.*, c.name AS category_name, c.slug AS category_slug
         FROM resources r LEFT JOIN content_categories c ON c.id = r.category_id
        WHERE ${where.join(" AND ")}
        ORDER BY COALESCE(c.sort_order, 99), r.sort_order, r.updated_at DESC, r.id DESC LIMIT 300`
    )
      .bind(...params)
      .all();
    const items = (rows.results || []).map((row) => ({
      ...row,
      category_label: row.category_name || resourceLibraryLabelBySlug(row.category_slug) || "未分类",
      type_label: row.file_key ? "包含文件资料" : "仅正文",
    }));
    return json({ ok: true, items, categories: await loadResourceLibraryCategories(env) });
  }

  if (path === "/api/admin/resources" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    const input = normalizeResourceInput(body);
    if (input.error) return fail(400, input.error, input.message);

    const category = await resolveResourceLibraryCategory(env, input.categoryId);
    if (!category) return fail(400, "invalid_category", "所属分类必须是运营资料库六个固定分类之一。");

    if (input.slug) {
      const exists = await env.DB.prepare("SELECT id FROM resources WHERE slug = ?").bind(input.slug).first();
      if (exists) return fail(409, "slug_taken", "该 URL Slug 已被占用，请换一个。");
    }

    // 留空时按标题生成拼音 slug；重名自动追加 -2、-3，不覆盖已有资料
    const autoBase = input.slug ? "" : titleToSlug(input.title);
    const finalSlug = autoBase ? await uniqueSlug(env.DB, "resources", autoBase) : input.slug;

    const now = nowIso();
    const result = await env.DB.prepare(
      `INSERT INTO resources (title, slug, description, excerpt, body, resource_type, cover_image, tags,
                              file_key, file_name, file_type, file_size, category_id,
                              access_level, status, version, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'member', ?, ?, ?, ?, ?)`
    )
      .bind(
        input.title,
        finalSlug,
        input.description,
        input.excerpt,
        input.bodyText,
        input.resourceType,
        input.coverImage,
        input.tags,
        input.fileKey,
        input.fileName,
        input.fileType,
        input.fileSize,
        category.id,
        input.status,
        input.version,
        input.sortOrder,
        now,
        now
      )
      .run();

    const newId = Number(result.meta.last_row_id);
    // 标题无法生成拼音 slug 时，退回按 id 生成稳定的访问标识
    let savedSlug = finalSlug;
    if (!savedSlug) {
      savedSlug = `resource-${newId}`;
      await env.DB.prepare("UPDATE resources SET slug = ? WHERE id = ?").bind(savedSlug, newId).run();
    }

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "resource.create",
      detail: `${savedSlug} ${input.title} [${category.slug}/${input.resourceType}]`,
    });

    return json({ ok: true, item: { id: newId, slug: savedSlug, title: input.title, status: input.status } });
  }

  const resourceIdMatch = path.match(/^\/api\/admin\/resources\/(\d+)$/);
  if (resourceIdMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const resourceId = parseInt(resourceIdMatch[1], 10);
    const row = await env.DB.prepare("SELECT * FROM resources WHERE id = ?").bind(resourceId).first();
    if (!row || row.status === "deleted") return fail(404, "not_found", "资料不存在。");

    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");
    // 未提交字段保留原值；正文、摘要等允许主动清空，分类、类型与 slug 空值仍保留原值
    const merged = { ...row };
    const preserveWhenEmpty = new Set(["category_id", "resource_type", "slug"]);
    for (const key of Object.keys(body)) {
      if (body[key] !== null && (body[key] !== "" || !preserveWhenEmpty.has(key))) merged[key] = body[key];
    }
    const input = normalizeResourceInput(merged);
    if (input.error) return fail(400, input.error, input.message);

    const category = await resolveResourceLibraryCategory(env, input.categoryId);
    if (!category) return fail(400, "invalid_category", "所属分类必须是运营资料库六个固定分类之一。");

    const finalSlug = input.slug || row.slug || `resource-${resourceId}`;
    if (finalSlug !== row.slug) {
      const exists = await env.DB.prepare("SELECT id FROM resources WHERE slug = ? AND id != ?")
        .bind(finalSlug, resourceId)
        .first();
      if (exists) return fail(409, "slug_taken", "该 URL Slug 已被占用，请换一个。");
    }

    await env.DB.prepare(
      `UPDATE resources SET title = ?, slug = ?, description = ?, excerpt = ?, body = ?, resource_type = ?,
                            cover_image = ?, tags = ?, file_key = ?, file_name = ?, file_type = ?, file_size = ?,
                            category_id = ?, access_level = 'member', status = ?, version = ?, sort_order = ?, updated_at = ?
        WHERE id = ?`
    )
      .bind(
        input.title,
        finalSlug,
        input.description,
        input.excerpt,
        input.bodyText,
        input.resourceType,
        input.coverImage,
        input.tags,
        input.fileKey,
        input.fileName,
        input.fileType,
        input.fileSize,
        category.id,
        input.status,
        input.version,
        input.sortOrder,
        nowIso(),
        resourceId
      )
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "resource.update",
      detail: `${finalSlug} ${input.status} [${category.slug}/${input.resourceType}]`,
    });

    return json({ ok: true, item: { id: resourceId, slug: finalSlug, status: input.status } });
  }

  const resourceStatusMatch = path.match(/^\/api\/admin\/resources\/(\d+)\/status$/);
  if (resourceStatusMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const resourceId = parseInt(resourceStatusMatch[1], 10);
    const body = await readJson(request);
    const status = body && body.status;
    if (!["draft", "published", "archived"].includes(status)) {
      return fail(400, "invalid_status", "资料状态不正确。");
    }
    const row = await env.DB.prepare("SELECT id, status, body, file_key FROM resources WHERE id = ?").bind(resourceId).first();
    if (!row || row.status === "deleted") return fail(404, "not_found", "资料不存在。");
    if (status === "published" && !row.file_key && !hasResourceBody(row.body)) {
      return fail(400, "content_required", "发布前请填写正文或上传附件，至少保留一项。");
    }

    await env.DB.prepare("UPDATE resources SET status = ?, updated_at = ? WHERE id = ?")
      .bind(status, nowIso(), resourceId)
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "resource.status",
      detail: `${resourceId} ${status}`,
    });

    return json({ ok: true, item: { id: resourceId, status } });
  }

  const resourceDeleteMatch = path.match(/^\/api\/admin\/resources\/(\d+)\/delete$/);
  if (resourceDeleteMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const resourceId = parseInt(resourceDeleteMatch[1], 10);
    const row = await env.DB.prepare("SELECT id, title, file_key, status FROM resources WHERE id = ?")
      .bind(resourceId)
      .first();
    if (!row) return fail(404, "not_found", "资料不存在。");
    if (row.status === "deleted") return fail(400, "already_deleted", "该资料已被删除。");

    // 软删除：保留数据库记录与 R2 文件（避免误删共用文件），下载记录与审计日志不受影响
    await env.DB.prepare("UPDATE resources SET status = 'deleted', updated_at = ? WHERE id = ?")
      .bind(nowIso(), resourceId)
      .run();

    // 可选：同时彻底删除附件（DB 记录 + R2 对象），用于清理无效资料
    let purge = null;
    const deleteBody = await readJson(request);
    if (deleteBody && deleteBody.purge_files) {
      const files = await env.DB.prepare("SELECT id, file_key FROM resource_files WHERE resource_id = ?")
        .bind(resourceId)
        .all();
      let storageDeleted = 0;
      let storageFailed = 0;
      for (const f of files.results) {
        if (env.R2) {
          try {
            await env.R2.delete(f.file_key);
            storageDeleted += 1;
          } catch {
            storageFailed += 1;
            continue; // 存储删除失败则保留记录，便于后续重试
          }
        }
        await env.DB.prepare("DELETE FROM resource_files WHERE id = ?").bind(f.id).run();
      }
      if (!storageFailed) {
        await env.DB.prepare(
          "UPDATE resources SET file_key = NULL, file_name = NULL, file_type = NULL, file_size = NULL WHERE id = ?"
        ).bind(resourceId).run();
      }
      purge = { total: files.results.length, storageDeleted, storageFailed };
    }

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "resource.delete",
      detail: `#${resourceId} ${row.title} ${row.file_key || ""} 删除成功` + (purge ? ` | 附件清理 ${purge.storageDeleted}/${purge.total}` : ""),
    });

    return json({ ok: true, item: { id: resourceId }, purge });
  }

  // ---------- 上传运营资料库附件到 R2 私有存储（多附件，文件资料 / 图文教程均可） ----------
  const resourceFileUploadMatch = path.match(/^\/api\/admin\/resources\/(\d+)\/file$/);
  if (resourceFileUploadMatch && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    if (!env.R2) {
      return fail(503, "r2_not_configured", "尚未配置 R2 私有存储，请先按部署说明绑定存储桶。");
    }

    const resourceId = parseInt(resourceFileUploadMatch[1], 10);
    const row = await env.DB.prepare("SELECT id, title, status FROM resources WHERE id = ?").bind(resourceId).first();
    if (!row || row.status === "deleted") return fail(404, "not_found", "资料不存在。");

    const contentType = request.headers.get("Content-Type") || "";
    if (!contentType.includes("multipart/form-data")) {
      return fail(400, "invalid_body", "请使用文件上传表单提交。");
    }

    let form;
    try {
      form = await request.formData();
    } catch {
      return fail(400, "invalid_body", "上传数据解析失败，请重试。");
    }

    const file = form.get("file");
    if (!file || typeof file === "string" || !file.size) {
      return fail(400, "missing_file", "请选择要上传的文件。");
    }
    if (file.size > 200 * 1024 * 1024) {
      return fail(413, "file_too_large", "单个文件不能超过 200 MB。");
    }

    const originalName = String(file.name || "file");
    const safeName = originalName
      .replace(/[^\w.\- \u4e00-\u9fa5]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(-90) || "file";
    const rawExt = safeName.includes(".") ? safeName.split(".").pop().toLowerCase() : "";
    const ext = /^[a-z0-9]{1,12}$/.test(rawExt) ? rawExt : "bin";
    if (!ALLOWED_ATTACHMENT_EXTS.has(ext)) {
      return fail(400, "invalid_type", `不支持的文件格式 .${ext}。允许：PDF / Word / Excel / PPT / CSV / ZIP。`);
    }
    const fileKey = `resources/${resourceId}/${Date.now().toString(36)}-${randomHex(4)}.${ext}`;

    await env.R2.put(fileKey, file.stream(), {
      httpMetadata: { contentType: file.type || "application/octet-stream" },
    });

    // 插入 resource_files（多附件）
    const now = nowIso();
    const newRow = await env.DB.prepare(
      `INSERT INTO resource_files (resource_id, file_key, file_name, file_type, file_size, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM resource_files WHERE resource_id = ?), ?, ?)
       RETURNING id, file_key, file_name, file_type, file_size, sort_order`
    ).bind(resourceId, fileKey, safeName, ext, file.size, resourceId, now, now).first();

    // 兼容：首附件同步写入 resources.file_key/file_name 等（下载路由默认取首附件）
    const existingPrimary = await env.DB.prepare("SELECT file_key FROM resources WHERE id = ?").bind(resourceId).first();
    if (!existingPrimary || !existingPrimary.file_key) {
      await env.DB.prepare(
        "UPDATE resources SET file_key = ?, file_name = ?, file_type = ?, file_size = ?, updated_at = ? WHERE id = ?"
      ).bind(fileKey, safeName, ext, file.size, now, resourceId).run();
    }

    audit(ctx, env.DB, {
      actorType: "admin", actorId: auth.admin.id, action: "resource.upload",
      detail: `${resourceId} ${fileKey}`,
    });

    return json({ ok: true, item: newRow });
  }

  // 运营资料主附件移除：解除引用并彻底删除 R2 文件
  const resourceAttachmentClearMatch = path.match(/^\/api\/admin\/resources\/(\d+)\/attachment\/clear$/);
  if (resourceAttachmentClearMatch && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const resourceId = parseInt(resourceAttachmentClearMatch[1], 10);
    const row = await env.DB.prepare("SELECT id, status, body, file_key FROM resources WHERE id = ?")
      .bind(resourceId)
      .first();
    if (!row) return fail(404, "not_found", "资料不存在。");

    // 已发布且无正文时不允许清空唯一附件，避免变成空壳已发布资料
    if (row.status === "published" && !String(row.body || "").trim()) {
      return fail(400, "empty_published", "该资料已发布且没有正文，移除附件后将无可用内容。请先补充正文或改为草稿。");
    }

    if (row.file_key) {
      // 同一文件若仍被附件记录引用，则不物理删除，避免其他记录失效
      const reused = await env.DB.prepare("SELECT COUNT(*) AS n FROM resource_files WHERE file_key = ?")
        .bind(row.file_key)
        .first();
      if (reused && Number(reused.n) > 0) {
        return fail(409, "in_use", "该文件仍被其他附件记录引用，无法彻底删除。");
      }
      if (env.R2) {
        try {
          await env.R2.delete(row.file_key);
        } catch {
          return fail(500, "storage_failed", "存储文件删除失败，请稍后重试。");
        }
      }
    }

    await env.DB.prepare(
      "UPDATE resources SET file_key = NULL, file_name = NULL, file_type = NULL, file_size = NULL, updated_at = ? WHERE id = ?"
    ).bind(nowIso(), resourceId).run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "resource.attachment.clear",
      detail: `#${resourceId} ${row.file_key || ""}`,
    });

    return json({ ok: true, storageDeleted: true });
  }

  // 运营资料库单附件删除
  const resourceFileDeleteMatch = path.match(/^\/api\/admin\/resources\/(\d+)\/files\/(\d+)\/delete$/);
  if (resourceFileDeleteMatch && method === "POST") {
    if (!originAllowed(request)) return fail(403, "forbidden_origin", "请求来源不被允许。");
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const resourceId = parseInt(resourceFileDeleteMatch[1], 10);
    const fileId = parseInt(resourceFileDeleteMatch[2], 10);
    const f = await env.DB.prepare("SELECT id, file_key FROM resource_files WHERE id = ? AND resource_id = ?")
      .bind(fileId, resourceId).first();
    if (!f) return fail(404, "not_found", "附件不存在或不属于该资料。");

    // 确认资料存在
    const row = await env.DB.prepare("SELECT id, file_key FROM resources WHERE id = ?").bind(resourceId).first();
    if (!row) return fail(404, "not_found", "资料不存在。");

    await env.DB.prepare("DELETE FROM resource_files WHERE id = ?").bind(fileId).run();
    let storageDeleted = false;
    if (env.R2) {
      try {
        await env.R2.delete(f.file_key);
        storageDeleted = true;
      } catch {
        storageDeleted = false;
      }
    }

    // 如果删除的是 resources.file_key 指向的那个附件，把 resources.file_key 指向 resource_files 的下一个，或清空
    if (row.file_key === f.file_key) {
      const next = await env.DB.prepare(
        "SELECT file_key, file_name, file_type, file_size FROM resource_files WHERE resource_id = ? ORDER BY sort_order, id LIMIT 1"
      ).bind(resourceId).first();
      if (next) {
        await env.DB.prepare(
          "UPDATE resources SET file_key = ?, file_name = ?, file_type = ?, file_size = ?, updated_at = ? WHERE id = ?"
        ).bind(next.file_key, next.file_name, next.file_type, next.file_size, nowIso(), resourceId).run();
      } else {
        await env.DB.prepare(
          "UPDATE resources SET file_key = NULL, file_name = NULL, file_type = NULL, file_size = NULL, updated_at = ? WHERE id = ?"
        ).bind(nowIso(), resourceId).run();
      }
    }

    audit(ctx, env.DB, {
      actorType: "admin", actorId: auth.admin.id, action: "resource.attachment.remove",
      detail: `${resourceId}#${fileId}`,
    });
    return json({ ok: true, storageDeleted });
  }

  /* ---------------- 案例管理 ---------------- */

  if (path === "/api/admin/cases" && method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;

    const q = (url.searchParams.get("q") || "").trim();
    const status = (url.searchParams.get("status") || "").trim();
    const where = [];
    const params = [];
    if (q) {
      where.push(`(${containsSql("title")} OR ${containsSql("slug")})`);
      params.push(q, q);
    }
    if (["draft", "published", "archived"].includes(status)) {
      where.push("status = ?");
      params.push(status);
    } else {
      where.push("status != 'deleted'");
    }
    const rows = await env.DB.prepare(
      `SELECT id, title, slug, cover_image, summary, category, external_link, status,
              sort_order, show_on_home, created_at, updated_at, published_at
         FROM cases ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY sort_order ASC, updated_at DESC, id DESC LIMIT 300`
    )
      .bind(...params)
      .all();
    return json({ ok: true, items: rows.results || [] });
  }

  if (path === "/api/admin/cases" && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const body = await readJson(request);
    if (!body) return fail(400, "invalid_body", "请求格式不正确。");

    const input = normalizeCaseInput(body);
    if (input.error) return fail(400, input.error, input.message);

    const exists = await env.DB.prepare("SELECT id FROM cases WHERE slug = ?").bind(input.slug).first();
    if (exists) return fail(409, "slug_taken", "该访问路径（slug）已被占用，请换一个。");

    const now = nowIso();
    const publishedAt = input.status === "published" ? input.publishedAt || now : input.publishedAt || null;
    const result = await env.DB.prepare(
      `INSERT INTO cases (title, slug, cover_image, summary, student_background, project_direction, main_features,
                          body, content_format, category, external_link, status,
                          sort_order, show_on_home, created_at, updated_at, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        input.title, input.slug, input.coverImage, input.summary,
        input.studentBackground, input.projectDirection, input.mainFeatures,
        input.body, input.contentFormat, input.category,
        input.externalLink, input.status, input.sortOrder, input.showOnHome, now, now, publishedAt
      )
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "case.create",
      detail: `${input.slug} ${input.title}`,
    });

    return json({ ok: true, item: { id: Number(result.meta.last_row_id), slug: input.slug, status: input.status } });
  }

  const caseIdMatch = path.match(/^\/api\/admin\/cases\/(\d+)$/);
  if (caseIdMatch) {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const caseId = parseInt(caseIdMatch[1], 10);
    const row = await env.DB.prepare("SELECT * FROM cases WHERE id = ?").bind(caseId).first();
    if (!row) return fail(404, "not_found", "案例不存在。");

    if (method === "GET") {
      return json({ ok: true, item: row });
    }

    if (method === "POST") {
      const body = await readJson(request);
      if (!body) return fail(400, "invalid_body", "请求格式不正确。");
      const input = normalizeCaseInput({ ...row, ...body });
      if (input.error) return fail(400, input.error, input.message);

      const slugTaken = await env.DB.prepare("SELECT id FROM cases WHERE slug = ? AND id <> ?")
        .bind(input.slug, caseId)
        .first();
      if (slugTaken) return fail(409, "slug_taken", "该访问路径（slug）已被占用，请换一个。");

      const now = nowIso();
      const publishedAt =
        input.status === "published" ? input.publishedAt || row.published_at || now : input.publishedAt || null;
      await env.DB.prepare(
        `UPDATE cases SET title = ?, slug = ?, cover_image = ?, summary = ?,
                          student_background = ?, project_direction = ?, main_features = ?,
                          body = ?, content_format = ?, category = ?,
                          external_link = ?, status = ?, sort_order = ?, show_on_home = ?,
                          updated_at = ?, published_at = ?
          WHERE id = ?`
      )
        .bind(
          input.title, input.slug, input.coverImage, input.summary,
          input.studentBackground, input.projectDirection, input.mainFeatures,
          input.body, input.contentFormat, input.category,
          input.externalLink, input.status, input.sortOrder, input.showOnHome, now, publishedAt, caseId
        )
        .run();

      audit(ctx, env.DB, {
        actorType: "admin",
        actorId: auth.admin.id,
        action: "case.update",
        detail: `${input.slug} ${input.status}`,
      });

      return json({ ok: true, item: { id: caseId, slug: input.slug, status: input.status } });
    }

    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const caseStatusMatch = path.match(/^\/api\/admin\/cases\/(\d+)\/status$/);
  if (caseStatusMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const caseId = parseInt(caseStatusMatch[1], 10);
    const body = await readJson(request);
    const status = body && body.status;
    if (!["draft", "published", "archived"].includes(status)) {
      return fail(400, "invalid_status", "案例状态不正确。");
    }
    const row = await env.DB.prepare("SELECT id, title, slug, published_at FROM cases WHERE id = ?")
      .bind(caseId)
      .first();
    if (!row) return fail(404, "not_found", "案例不存在。");

    const now = nowIso();
    const publishedAt = status === "published" ? row.published_at || now : row.published_at || null;
    await env.DB.prepare("UPDATE cases SET status = ?, updated_at = ?, published_at = ? WHERE id = ?")
      .bind(status, now, publishedAt, caseId)
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "case.status",
      detail: `${row.slug} ${status}`,
    });

    return json({ ok: true, item: { id: caseId, status } });
  }

  const caseDeleteMatch = path.match(/^\/api\/admin\/cases\/(\d+)\/delete$/);
  if (caseDeleteMatch && method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth.error) return auth.error;
    const caseId = parseInt(caseDeleteMatch[1], 10);
    const row = await env.DB.prepare("SELECT id, title, slug, status FROM cases WHERE id = ?")
      .bind(caseId)
      .first();
    if (!row) return fail(404, "not_found", "案例不存在。");
    if (row.status === "deleted") return fail(400, "already_deleted", "该案例已被删除。");

    // 软删除：slug 改写释放唯一索引占用，记录与审计日志保留
    const newSlug = `${row.slug}--del-${caseId}`.slice(0, 160);
    await env.DB.prepare("UPDATE cases SET status = 'deleted', slug = ?, updated_at = ? WHERE id = ?")
      .bind(newSlug, nowIso(), caseId)
      .run();

    audit(ctx, env.DB, {
      actorType: "admin",
      actorId: auth.admin.id,
      action: "case.delete",
      detail: `#${caseId} ${row.slug} ${row.title} 删除成功`,
    });

    return json({ ok: true, item: { id: caseId } });
  }

  /* ---------------- 公开案例（首页学员案例板块） ---------------- */

  if (path === "/api/public/cases" && method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT title, slug, cover_image, summary, student_background, project_direction, main_features, category
         FROM cases
        WHERE status = 'published' AND show_on_home = 1
        ORDER BY sort_order ASC, COALESCE(published_at, created_at) DESC, id DESC
        LIMIT 6`
    ).all();
    return json({ ok: true, items: rows.results || [] });
  }

  /* ---------------- 公开文案配置（仅 public.*，不含会员/后台） ---------------- */

  if (path === "/api/public/copy" && method === "GET") {
    const copy = await loadCopy(env);
    return json({ ok: true, item: publicCopy(copy) });
  }

  return fail(404, "not_found", "接口不存在。");
}

/* ------------------------------------------------------------------ */
/* 公开图片：课程正文配图（付费资料仍走会员下载，不放这里）             */
/* ------------------------------------------------------------------ */

const MEDIA_MIME = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

async function handleMedia(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const match = url.pathname.match(/^\/media\/([a-z0-9-]+)\.(jpg|jpeg|png|webp|gif)$/);
  if (!match) return new Response("Not Found", { status: 404 });

  // 先查静态目录 public/media/ 下的文件（本地打包的静态图）。
  // 注意：Pages 对不存在的路径会回退到 index.html 并返回 200，
  // 所以不能只看 assetResp.ok，必须确认返回的确实是图片。
  const assetResp = await env.ASSETS.fetch(request).catch(() => null);
  if (assetResp && assetResp.ok) {
    const assetType = assetResp.headers.get("Content-Type") || "";
    if (assetType.toLowerCase().startsWith("image/")) return assetResp;
  }

  // 再查 R2 上传的媒体文件
  if (!env.R2) return new Response("Not Found", { status: 404, headers: BASE_HEADERS });
  const obj = await env.R2.get(`media/${match[1]}.${match[2]}`);
  if (!obj) return new Response("Not Found", { status: 404, headers: BASE_HEADERS });

  const storedType = (obj.httpMetadata && obj.httpMetadata.contentType) || "";
  const contentType = storedType.toLowerCase().startsWith("image/")
    ? storedType
    : MEDIA_MIME[match[2]] || "application/octet-stream";

  return new Response(request.method === "HEAD" ? null : obj.body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(obj.size ?? ""),
      "Cache-Control": "public, max-age=31536000, immutable",
      ...BASE_HEADERS,
    },
  });
}

/* ------------------------------------------------------------------ */
/* 课程附件下载：仅会员课程可下载，且必须先校验会员会话                */
/* ------------------------------------------------------------------ */

async function handleContentAttachment(request, env, ctx, slug, fileId = null) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: BASE_HEADERS });
  }

  const course = await env.DB.prepare(
    "SELECT id, title, slug, access_level FROM contents WHERE slug = ? AND status = 'published'"
  )
    .bind(slug)
    .first();
  // 与会员课程展示统一口径：免费、测试、草稿、归档课程均不提供附件下载
  if (!course || !isMemberCourse(course)) {
    return statePage({
      title: "附件不存在",
      heading: "课程不存在或尚未发布",
      message: "该课程可能已下架，请返回课程列表查看最新内容。",
      actionHref: "/member/app/courses/",
      actionText: "返回课程列表",
      status: 404,
    });
  }

  let session = { state: "anonymous" };
  if (course.access_level === "member") {
    session = await getMemberSession(request, env);
    if (session.state === "blocked") {
      return statePage({
        title: "会员权限不可用",
        heading: "当前会员权限暂不可用",
        message: "会员状态异常，请联系管理员核对后再试。",
        memberCode: session.member ? session.member.member_code : "",
        actionHref: "/member/",
        actionText: "返回访问码登录",
        status: 403,
      });
    }
    if (session.state !== "active") {
      const next = encodeURIComponent(`/member/app/courses/${slug}`);
      return Response.redirect(`${new URL(request.url).origin}/member/?next=${next}`, 302);
    }
  }

  let file;
  if (fileId) {
    file = await env.DB.prepare("SELECT * FROM content_files WHERE id = ? AND content_id = ?")
      .bind(parseInt(fileId, 10), course.id).first();
  } else {
    file = await env.DB.prepare("SELECT * FROM content_files WHERE content_id = ? ORDER BY sort_order, id LIMIT 1")
      .bind(course.id).first();
  }
  if (!file || !env.R2) {
    return statePage({
      title: "附件尚未上传",
      heading: "该课程暂无可下载附件",
      message: "管理员上传附件后会出现在课程页面，请稍后再试。",
      actionHref: `/member/app/courses/${slug}`,
      actionText: "返回课程正文",
      status: 404,
    });
  }

  const object = await env.R2.get(file.file_key);
  if (!object) {
    return statePage({
      title: "附件暂不可用",
      heading: "附件文件不存在",
      message: "文件可能正在更新版本，请稍后再试或联系管理员。",
      actionHref: `/member/app/courses/${slug}`,
      actionText: "返回课程正文",
      status: 404,
    });
  }

  if (session.member) {
    audit(ctx, env.DB, {
      actorType: "member",
      actorId: session.member.id,
      action: "content.attachment",
      detail: `${course.id} ${course.title}`,
    });
  }

  const asciiName = String(file.file_name || "attachment").replace(/[^\x20-\x7e]/g, "_");
  return new Response(request.method === "HEAD" ? null : object.body, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(
        file.file_name || "attachment"
      )}`,
      "Cache-Control": "private, no-store",
      ...BASE_HEADERS,
    },
  });
}

function requestUrl(request) {
  const url = new URL(request.url);
  return url.origin;
}

/* ------------------------------------------------------------------ */
/* 会员工具页：先服务端校验，再返回静态工具页                          */
/* ------------------------------------------------------------------ */

function toolNotFound() {
  return statePage({
    title: "工具不存在",
    heading: "工具不存在或尚未发布",
    message: "该工具可能已下架，请返回工具库查看最新入口。",
    actionHref: "/member/app/tools/",
    actionText: "返回工具库",
    status: 404,
  });
}

async function handleToolPage(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail(405, "method_not_allowed", "不支持该请求方法。");
  }

  const match = url.pathname.match(/^\/tools\/([a-z0-9][a-z0-9-]*)(\/index\.html)?\/?$/);
  if (!match) return toolNotFound();
  const slug = match[1];
  if (!url.pathname.endsWith("/") && !match[2]) {
    return Response.redirect(`${url.origin}/tools/${slug}/`, 308);
  }

  const toolRow = await env.DB.prepare(
    "SELECT slug, name, access_level FROM tools WHERE slug = ? AND status = 'published'"
  )
    .bind(slug)
    .first();
  if (!toolRow) return toolNotFound();

  if (toolRow.access_level === "member") {
    const session = await getMemberSession(request, env);
    if (session.state === "blocked") {
      return statePage({
        title: "会员权限不可用",
        heading: "当前会员权限暂不可用",
        message: "会员状态异常，请联系管理员核对后再试。",
        memberCode: session.member ? session.member.member_code : "",
        actionHref: "/member/",
        actionText: "返回访问码登录",
        status: 403,
      });
    }
    if (session.state !== "active") {
      const next = encodeURIComponent(`/tools/${slug}/`);
      return Response.redirect(`${url.origin}/member/?next=${next}`, 302);
    }
  }

  if (!env.ASSETS) return new Response("Not Found", { status: 404 });

  const assetUrl = new URL(request.url);
  assetUrl.pathname = `/tools/${slug}/index.html`;
  const assetResponse = await env.ASSETS.fetch(
    new Request(assetUrl.toString(), { method: request.method, headers: request.headers })
  );
  if (assetResponse.status === 404) return toolNotFound();

  const headers = new Headers(assetResponse.headers);
  headers.set("Cache-Control", "private, no-store");
  for (const [k, v] of Object.entries(BASE_HEADERS)) headers.set(k, v);
  return new Response(assetResponse.body, { status: 200, headers });
}

/* ------------------------------------------------------------------ */
/* 第三阶段：公开页面统一渲染（页头页脚唯一来源 publicShell）            */
/* ------------------------------------------------------------------ */

const PUBLIC_HTML_HEADERS = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS };

/** 通过 ASSETS 绑定读取静态文件文本（模板片段 / 配置 / 静态文章源文件） */
async function fetchAssetText(env, request, pathname) {
  if (!env.ASSETS) return null;
  const assetUrl = new URL(request.url);
  assetUrl.pathname = pathname;
  assetUrl.search = "";
  const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: "GET", headers: request.headers }));
  if (!res.ok) return null;
  return await res.text();
}

function extractMainHtml(html) {
  const m = String(html || "").match(/<main[^>]*>([\s\S]*?)<\/main>/i);
  return m ? m[1] : null;
}

function extractArticleMeta(html) {
  const t = String(html || "").match(/<title>([^<]*)<\/title>/i);
  const d = String(html || "").match(/<meta\s+name="description"\s+content="([^"]*)"/i);
  return {
    title: t ? t[1].replace(/[｜|]\s*独立站春哥\s*$/, "").trim() : "知识文章",
    description: d ? d[1] : "独立站春哥实战知识文章。",
  };
}

/** 文案取值：loadCopy 已合并默认值，这里统一去空格并做类型兜底 */
function copyText(copy, key) {
  return copy && typeof copy[key] === "string" ? copy[key].trim() : "";
}

/** 多行文案转义后保留换行 */
function copyMultiline(value) {
  return escapeHtml(String(value == null ? "" : value)).replace(/\r\n|\r|\n/g, "<br>");
}

/**
 * 首页 · 关于春哥：原有 intro / coaching / note 三段正式内容始终独立渲染，
 * 行业经历 / 专业领域 / 目前服务 三个内容区在有值时追加展示，互不挤占。
 */
function renderHomeAbout(copy) {
  const note = copyText(copy, "public.home.about.note");
  const intro = copyText(copy, "public.home.about.intro");
  const coaching = copyText(copy, "public.home.about.coaching");
  const areas = [
    { title: copyText(copy, "public.home.about.exp.title"), text: copyText(copy, "public.home.about.exp.text") },
    { title: copyText(copy, "public.home.about.field.title"), text: copyText(copy, "public.home.about.field.text") },
    { title: copyText(copy, "public.home.about.service.title"), text: copyText(copy, "public.home.about.service.text") },
  ].filter((area) => area.text);

  const story = [
    intro ? `<p class="about-intro">${copyMultiline(intro)}</p>` : "",
    coaching ? `<p class="about-secondary">${copyMultiline(coaching)}</p>` : "",
  ]
    .filter(Boolean)
    .join("");
  const storyHtml = story ? `<div class="about-story">${story}</div>` : "";
  const noteHtml = note ? `<aside class="about-note-card"><p>${copyMultiline(note)}</p></aside>` : "";
  const areasHtml = areas.length
    ? `<div class="about-areas reveal">${areas
        .map(
          (area) =>
            `<div class="about-area">${area.title ? `<h3>${escapeHtml(area.title)}</h3>` : ""}<p>${copyMultiline(
              area.text
            )}</p></div>`
        )
        .join("")}</div>`
    : "";

  if (!storyHtml && !noteHtml && !areasHtml) return "";
  const layout =
    storyHtml || noteHtml
      ? `<div class="about-layout${storyHtml && noteHtml ? " with-note" : ""} reveal">${storyHtml}${noteHtml}</div>`
      : "";
  return layout + areasHtml;
}

/** 首页 · 成长路线顶部会员权益说明（独立配置，留空不输出） */
function renderRoadmapMemberNote(copy) {
  const note = copyText(copy, "public.home.roadmap.member_note");
  if (!note) return "";
  return `<p class="roadmap-member-note reveal">${copyMultiline(note)}</p>`;
}

/** 首页 · 带教五步流程：按 1-5 收集非空步骤，全部为空不输出 */
function renderCoachingSteps(copy) {
  const steps = [];
  for (let i = 1; i <= 5; i++) {
    const title = copyText(copy, `public.home.coaching.step${i}.title`);
    const description = copyText(copy, `public.home.coaching.step${i}.description`);
    if (!title && !description) continue;
    steps.push({ no: String(i).padStart(2, "0"), title, description });
  }
  if (!steps.length) return "";
  const head = copyText(copy, "public.home.coaching.steps.title");
  return `<div class="coach-steps reveal">
      ${head ? `<h3 class="coach-subhead">${escapeHtml(head)}</h3>` : ""}
      <ol class="coach-step-list">${steps
        .map(
          (step) => `<li class="coach-step">
          <span class="coach-step-no">${step.no}</span>
          ${step.title ? `<b>${escapeHtml(step.title)}</b>` : ""}
          ${step.description ? `<span class="coach-step-desc">${copyMultiline(step.description)}</span>` : ""}
        </li>`
        )
        .join("")}</ol>
    </div>`;
}

/** 首页 · 带教服务边界说明：多行按行拆分，留空不输出 */
function renderCoachingBoundary(copy) {
  const text = copyText(copy, "public.home.coaching.boundary.text");
  if (!text) return "";
  const head = copyText(copy, "public.home.coaching.boundary.title");
  const items = text
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
  const content =
    items.length > 1
      ? `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`
      : `<p>${copyMultiline(items[0] || text)}</p>`;
  return `<div class="coach-boundary reveal">${head ? `<h3 class="coach-subhead">${escapeHtml(head)}</h3>` : ""}${content}</div>`;
}

/** 首页 · 常见问题：支持 1-10 组，问题留空则跳过；全部为空时整段不输出 */
function renderHomeFaqSection(copy) {
  const items = [];
  for (let i = 1; i <= 10; i++) {
    const question = copyText(copy, `public.home.faq.q${i}`);
    if (!question) continue;
    items.push({ question, answer: copyText(copy, `public.home.faq.a${i}`) });
  }
  if (!items.length) return "";
  const title = copyText(copy, "public.home.faq.title");
  const description = copyText(copy, "public.home.faq.description");
  return `<section class="home-section" id="faq">
  <div class="container">
    <div class="section-head reveal">
      <span class="section-kicker">FAQ</span>
      ${title ? `<h2 class="section-title">${escapeHtml(title)}</h2>` : ""}
      ${description ? `<p class="section-desc">${escapeHtml(description)}</p>` : ""}
    </div>
    <div class="faq-list reveal">${items
      .map(
        (item) =>
          `<details><summary>${escapeHtml(item.question)}</summary>${
            item.answer ? `<p>${copyMultiline(item.answer)}</p>` : ""
          }</details>`
      )
      .join("")}</div>
  </div>
</section>`;
}

/** 四个免费知识栏目（顺序与首页栏目卡一致，栏目名称取配置） */
const HOME_KNOWLEDGE_COLUMNS = [
  { key: "guide", titleKey: "public.home.knowledge.guide.title", fallback: "独立站入门" },
  { key: "products", titleKey: "public.home.knowledge.products.title", fallback: "选品知识库" },
  { key: "build", titleKey: "public.home.knowledge.build.title", fallback: "建站教程" },
  { key: "marketing", titleKey: "public.home.knowledge.marketing.title", fallback: "营销知识" },
];

/** 首页 · 精选文章卡片（栏目名同样来自配置，不写死） */
function renderKnowledgePicks(rows, copy) {
  if (!rows.length) return "";
  const title = copyText(copy, "public.home.knowledge.picks.title");
  const columnLabel = (key) => {
    const column = HOME_KNOWLEDGE_COLUMNS.find((item) => item.key === key);
    if (!column) return "";
    return copyText(copy, column.titleKey) || column.fallback;
  };
  return `<div class="latest-block knowledge-picks reveal">
      ${title ? `<div class="latest-head"><h3>${escapeHtml(title)}</h3></div>` : ""}
      <div class="pick-grid">${rows
        .map(
          (row) => `<a class="pick-card" href="/library/${escapeHtml(row.slug)}/">
        ${row.nav_category ? `<span class="pick-tag">${escapeHtml(columnLabel(row.nav_category))}</span>` : ""}
        <b>${escapeHtml(row.title)}</b>
        ${row.excerpt ? `<span class="pick-desc">${escapeHtml(row.excerpt)}</span>` : ""}
        <span class="pick-meta">更新 ${formatDate(row.updated_at)}</span>
      </a>`
        )
        .join("")}</div>
    </div>`;
}

/**
 * 首页精选文章的取数逻辑：
 * 优先按 public.home.knowledge.picks 中配置的 slug 顺序取；
 * 未配置或全部失配时，回退为四个栏目各取最新 2 篇，不足部分用最新归属文章补足。
 */
async function loadHomeKnowledgePicks(env, copy) {
  let rows = [];
  try {
    rows =
      (
        await env.DB.prepare(
          `SELECT c.title, c.slug, c.excerpt, c.nav_category, c.updated_at FROM contents c
            WHERE c.status = 'published' AND c.content_scope = '${FREE_COURSE_SCOPE}' AND c.access_level = 'free'
              AND (
                c.nav_category IN ('guide', 'products', 'build', 'marketing')
                OR EXISTS (
                  SELECT 1 FROM content_category_links l
                    JOIN content_categories cc ON cc.id = l.category_id
                   WHERE l.content_id = c.id AND cc.status = 'active'
                     AND cc.type IN ('course', 'topic')
                )
              )
            ORDER BY c.updated_at DESC, c.id DESC LIMIT 100`
        ).all()
      ).results || [];
  } catch {
    return [];
  }
  if (!rows.length) return [];
  const wanted = copyText(copy, "public.home.knowledge.picks")
    .split(/[,，\n]/)
    .map((slug) => slug.trim())
    .filter(Boolean);
  const picked = [];
  if (wanted.length) {
    for (const slug of wanted) {
      const hit = rows.find((row) => row.slug === slug);
      if (hit && !picked.includes(hit)) picked.push(hit);
    }
  }
  if (picked.length) return picked.slice(0, HOME_PICKS_LIMIT);
  const fallback = [];
  for (const column of HOME_KNOWLEDGE_COLUMNS) {
    fallback.push(...rows.filter((row) => row.nav_category === column.key).slice(0, 2));
  }
  // 仅专题文章没有 nav_category，用最新归属文章补足剩余名额
  for (const row of rows) {
    if (fallback.length >= HOME_PICKS_LIMIT) break;
    if (!fallback.includes(row)) fallback.push(row);
  }
  return fallback.slice(0, HOME_PICKS_LIMIT);
}

/** 首页 · 微信二维码：只有配置了真实图片地址才渲染，否则整块不输出 */
function renderWechatQr(copy) {
  const src = safeHref(copyText(copy, "public.home.wechat.qr"));
  if (!src) return "";
  // 图片加载失败时由 site.js 隐藏整个二维码位，不出现破图
  return `<div class="wechat-qr-slot" data-wechat-qr><img src="${escapeHtml(src)}" alt="春哥微信二维码" loading="lazy" decoding="async"><span>微信扫码添加</span></div>`;
}

/** 首页 · 首屏服务对象说明：可选配置，留空不占位 */
function renderHeroAudience(copy) {
  const text = copyText(copy, "public.home.hero.audience");
  if (!text) return "";
  return `<p class="hero-audience">${copyMultiline(text)}</p>`;
}

/** 渲染独立站成长路线：阶段与内部学习内容全部来自配置，数量不写死 */
function renderRoadmapStages(data) {
  const esc = (v) => escapeHtml(v == null ? "" : v);
  const stages = (data && Array.isArray(data.stages) ? data.stages : [])
    .filter((s) => s && s.visible !== false && typeof s.name === "string" && s.name.trim())
    .slice()
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  if (!stages.length) {
    return `<div class="home-empty reveal"><h3>成长路线整理中</h3><p>内容正在准备，可以先看看<a href="/courses/">免费课程</a>。</p></div>`;
  }
  const items = stages
    .map((stage, index) => {
      const topics = (Array.isArray(stage.topics) ? stage.topics : [])
        .filter((t) => t && t.visible !== false && typeof t.name === "string" && t.name.trim())
        .slice()
        .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      const topicsHtml = topics.length
        ? `<ul class="roadmap-topics">${topics
            .map(
              (t) =>
                `<li class="roadmap-topic"><b>${esc(t.name)}</b>${t.description ? `<span>${esc(t.description)}</span>` : ""}</li>`
            )
            .join("")}</ul>`
        : "";
      // 可选内容链接：站内路径或 https 地址，未配置或非法时不渲染
      const linkHref = stage.link ? safeHref(stage.link) : "";
      const linkHtml = linkHref
        ? `<a class="roadmap-link" href="${esc(linkHref)}">${esc(stage.link_label || "查看相关内容")} →</a>`
        : "";
      return `<li class="roadmap-stage reveal">
        <details class="roadmap-fold">
          <summary class="roadmap-stage-summary">
            <span class="roadmap-num">${String(index + 1).padStart(2, "0")}</span>
            <div class="roadmap-stage-title">
              <h3>${esc(stage.name)}</h3>
              ${stage.summary ? `<p>${esc(stage.summary)}</p>` : ""}
            </div>
            <span class="roadmap-toggle" aria-hidden="true">
              <span class="roadmap-toggle-open">展开详情</span>
              <span class="roadmap-toggle-close">收起详情</span>
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>
            </span>
          </summary>
          <div class="roadmap-stage-body">
            ${topicsHtml}
            ${linkHtml ? `<div class="roadmap-stage-foot">${linkHtml}</div>` : ""}
          </div>
        </details>
      </li>`;
    })
    .join("");
  return `<ol class="roadmap">${items}</ol>`;
}

function renderHomeCourses(rows) {
  if (!rows.length) {
    return `<div class="home-empty"><h3>免费课程整理中</h3><p>新的免费课程正在准备，可以先了解<a href="/#roadmap">独立站成长路线</a>。</p></div>`;
  }
  return `<div class="course-mini-grid">${rows
    .map(
      (r) => `<a class="course-mini" href="/library/${escapeHtml(r.slug)}/">
        ${r.cover_image ? `<span class="course-mini-cover"><img src="${escapeHtml(r.cover_image)}" alt="" loading="lazy"></span>` : ""}
        <span class="course-mini-body">
          <b>${escapeHtml(r.title)}</b>
          ${visibleExcerpt(r.title, r.excerpt) ? `<span class="course-mini-excerpt">${escapeHtml(visibleExcerpt(r.title, r.excerpt))}</span>` : ""}
          <span class="course-mini-meta">更新 ${formatDate(r.updated_at)}</span>
        </span>
      </a>`
    )
    .join("")}</div>`;
}

/** 工具适用场景：按工具 slug 读取可选配置，留空则该行不展示 */
const HOME_TOOL_SCENE_KEYS = {
  pricing: "public.home.tools.scene.pricing",
  profit: "public.home.tools.scene.profit",
  ads: "public.home.tools.scene.ads",
  calendar: "public.home.tools.scene.calendar",
  "ai-sourcing": "public.home.tools.scene.ai-sourcing",
};

function renderHomeTools(rows, copy) {
  if (!rows.length) {
    return `<div class="home-empty"><h3>工具正在整理中</h3><p>实操工具会陆续上线。</p></div>`;
  }
  return `<div class="tool-grid">${rows
    .map((t) => {
      const free = t.access_level === "free";
      const sceneKey = HOME_TOOL_SCENE_KEYS[String(t.slug || "")];
      const scene = sceneKey ? copyText(copy, sceneKey) : "";
      return `<a class="tool-card" href="/member/">
        <span class="tool-badge ${free ? "free" : "vip"}">${free ? "免费可用" : "VIP 会员"}</span>
        <b>${escapeHtml(t.name)}</b>
        ${t.intro ? `<span class="tool-meta"><span class="tool-meta-label">用途</span><span class="tool-meta-text">${escapeHtml(t.intro)}</span></span>` : ""}
        ${scene ? `<span class="tool-meta"><span class="tool-meta-label">适用场景</span><span class="tool-meta-text">${escapeHtml(scene)}</span></span>` : ""}
      </a>`;
    })
    .join("")}</div>`;
}

/** 首页：服务端渲染（统一外壳 + 动态板块），动态数据在服务端一次取齐 */
async function handleHome(request, env) {
  const [partial, roadmapData, copy] = await Promise.all([
    fetchAssetText(env, request, "/partials/home.html"),
    loadRoadmapData(env, request),
    loadCopy(env),
  ]);
  if (!partial) {
    return new Response("页面不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", ...BASE_HEADERS } });
  }
  const [courses, tools, picks] = await Promise.all([
    env.DB.prepare(
      `SELECT title, slug, cover_image, excerpt, updated_at FROM contents
        WHERE status = 'published' AND content_scope = '${FREE_COURSE_SCOPE}' AND access_level = 'free'
        ORDER BY updated_at DESC, id DESC LIMIT 6`
    ).all(),
    env.DB.prepare(
      `SELECT name, slug, intro, entry_url, access_level FROM tools
        WHERE status = 'published' ORDER BY sort_order ASC, id ASC LIMIT 12`
    ).all(),
    loadHomeKnowledgePicks(env, copy),
  ]);
  // 用函数式替换，避免文案里的 $& / $1 被当成替换模式
  const blocks = [
    ["<!--HOME_HERO_AUDIENCE-->", renderHeroAudience(copy)],
    ["<!--HOME_ABOUT_BODY-->", renderHomeAbout(copy)],
    ["<!--HOME_ROADMAP_MEMBER_NOTE-->", renderRoadmapMemberNote(copy)],
    ["<!--HOME_ROADMAP-->", renderRoadmapStages(roadmapData)],
    ["<!--HOME_COACH_STEPS-->", renderCoachingSteps(copy)],
    ["<!--HOME_COACH_BOUNDARY-->", renderCoachingBoundary(copy)],
    ["<!--HOME_KNOWLEDGE_PICKS-->", renderKnowledgePicks(picks, copy)],
    ["<!--HOME_COURSES-->", renderHomeCourses(courses.results || [])],
    ["<!--HOME_TOOLS-->", renderHomeTools(tools.results || [], copy)],
    ["<!--HOME_FAQ_SECTION-->", renderHomeFaqSection(copy)],
    ["<!--HOME_WECHAT_QR-->", renderWechatQr(copy)],
  ];
  let body = partial;
  for (const [marker, html] of blocks) body = body.replace(marker, () => html);
  return new Response(
    publicShell({
      title: "独立站与一对一带教",
      description:
        "春哥独立站：免费课程、实操工具与一对一带教，覆盖选品验证、独立站搭建、社媒获客、广告投放、SEO 与订单转化全流程。",
      path: "/",
      body,
      bare: true,
    }),
    { headers: PUBLIC_HTML_HEADERS }
  );
}

/** 关于春哥 / 一对一带教：静态片段 + 公共外壳 */
async function renderPartialPage(request, env, { asset, title, description }) {
  const partial = await fetchAssetText(env, request, asset);
  if (!partial) {
    return new Response("页面不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", ...BASE_HEADERS } });
  }
  return new Response(publicShell({ title, description, path: requestPath(request), body: partial }), { headers: PUBLIC_HTML_HEADERS });
}

/** 独立站 0-1 实战规划独立页：复用首页 #roadmap 板块的同一渲染函数 */
async function renderRoadmapPage(request, env) {
  const [partial, roadmapData, copy] = await Promise.all([
    fetchAssetText(env, request, "/partials/roadmap.html"),
    loadRoadmapData(env, request),
    loadCopy(env),
  ]);
  if (!partial) {
    return new Response("页面不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", ...BASE_HEADERS } });
  }
  let body = partial;
  body = body.replace("<!--ROADMAP_MEMBER_NOTE-->", () => renderRoadmapMemberNote(copy));
  body = body.replace("<!--ROADMAP_STAGES-->", () => renderRoadmapStages(roadmapData));
  return new Response(
    publicShell({
      title: "独立站 0-1 实战规划",
      description: "独立站 0-1 实战规划：从产品选择、独立站搭建、流量获取到订单转化的五阶段完整业务路线。",
      path: requestPath(request),
      body,
    }),
    { headers: PUBLIC_HTML_HEADERS }
  );
}

// 春哥的产品研究笔记 · 公开介绍页（仅返回公开字段，绝不返回会员正文）
async function renderProductResearchPage(request, env) {
  const partial = await fetchAssetText(env, request, "/partials/product-research.html");
  if (!partial) {
    return new Response("页面不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", ...BASE_HEADERS } });
  }

  // 只读取公开字段：title, excerpt, cover_image, published_at
  const rows = (
    await env.DB.prepare(
      `SELECT c.title, c.slug, c.excerpt, c.cover_image, c.published_at, c.nav_category
         FROM contents c
        WHERE c.content_scope = ? AND c.status = 'published' AND c.access_level = 'member'
        ORDER BY COALESCE(c.published_at, c.updated_at) DESC, c.id DESC
        LIMIT 12`
    )
      .bind(PRODUCT_NOTES_SCOPE)
      .all()
  ).results || [];

  // 一次性读取自定义文案，避免在 map 循环里多次 await
  const copy = await loadCopy(env);
  const lockedLabel =
    copy["public.product_research.notes.card.locked_label"] ||
    COPY_DEFAULT["public.product_research.notes.card.locked_label"];
  const readCta =
    copy["public.product_research.notes.card.read_cta"] ||
    COPY_DEFAULT["public.product_research.notes.card.read_cta"];

  const lockIcon = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="10" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg>`;

  // 首屏图片：只使用后台「产品研究介绍页 · 首屏图片地址」配置，不再自动借用文章封面
  const heroImage = (copy["public.product_research.hero_image"] || "").trim();
  const heroMediaHtml = heroImage
    ? `<div class="pr-hero-media reveal"><img src="${escapeHtml(heroImage)}" alt="春哥的产品研究笔记" loading="lazy"></div>`
    : "";

  const cardsHtml = rows.length
    ? `<div class="pr-notes-grid">${rows
        .map((row) => {
          const date = shortDate(row.published_at || "");
          const readHref = `/member/?next=${encodeURIComponent(`/member/app/product-research/${row.slug}/`)}`;
          const cover = row.cover_image
            ? `<div class="pr-notes-cover"><img src="${escapeHtml(row.cover_image)}" alt="${escapeHtml(row.title)}" loading="lazy"></div>`
            : `<div class="pr-notes-cover pr-notes-cover-empty">${lockIcon}</div>`;
          const nav = parseNoteNav(row.nav_category);
          const chips = [nav.market, nav.category]
            .filter(Boolean)
            .map((t) => `<span class="pr-note-chip">${escapeHtml(t)}</span>`)
            .join("");
          return `<article class="pr-notes-card">
    ${cover}
    <div class="pr-notes-body">
      <div class="pr-notes-meta-row">${chips}<span class="pr-notes-meta">${date}</span></div>
      <h3>${escapeHtml(row.title)}</h3>
      <p>${escapeHtml(row.excerpt || "")}</p>
      <div class="pr-notes-foot">
        <span class="pr-notes-lock">${lockIcon}<span>${escapeHtml(lockedLabel)}</span></span>
        <a class="pr-notes-read" href="${readHref}">${escapeHtml(readCta)} →</a>
      </div>
    </div>
  </article>`;
        })
        .join("")}</div>`
    : `<div class="pr-notes-empty">春哥正在准备第一期研究笔记，发布后会第一时间出现在这里。</div>`;

  let body = partial
    .replace("<!--PR_HERO_MEDIA-->", () => heroMediaHtml)
    .replace("<!--PR_NOTES_LIST-->", () => cardsHtml);
  return new Response(
    publicShell({
      title: "春哥的产品研究笔记",
      description: "春哥独立站会员专享：春哥持续研究自己感兴趣、曾经考虑经营的海外产品方向，从市场需求、竞品分析到产品筛选与商业可行性判断，把研究成果分享给会员。",
      path: requestPath(request),
      body,
    }),
    { headers: PUBLIC_HTML_HEADERS }
  );
}

/** 静态知识文章：正文仍维护在原静态文件，页头页脚统一由 publicShell 渲染 */
async function renderArticlePage(request, env, pathname) {
  const html = await fetchAssetText(env, request, pathname);
  const main = html && extractMainHtml(html);
  if (!main) {
    return new Response("页面不存在", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", ...BASE_HEADERS } });
  }
  const meta = extractArticleMeta(html);
  return new Response(publicShell({ title: meta.title, description: meta.description, path: pathname, body: main, bare: true }), {
    headers: PUBLIC_HTML_HEADERS,
  });
}

// 静态知识文章路由清单：四篇旧静态文章已于阶段二收尾清理删除，
// 当前无需要统一套公共外壳的静态文章；机制保留，后续新增静态文章时在此登记。
const STATIC_ARTICLE_PATHS = new Set([]);

/* ------------------------------------------------------------------ */
/** 产品研究笔记的市场/品类标签：复用 nav_category 存储，格式 "市场|品类"（零 schema 变更） */
function noteNavValue(market, category) {
  const clean = (v) =>
    String(v || "")
      .replace(/[|\r\n]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 20);
  const m = clean(market);
  const c = clean(category);
  return m || c ? `${m}|${c}` : "";
}

/** 解析产品研究笔记标签；历史数据 nav_category='member' 视为无标签 */
function parseNoteNav(value) {
  const raw = String(value || "");
  if (!raw || raw === "member") return { market: "", category: "" };
  const parts = raw.split("|");
  return { market: (parts[0] || "").trim(), category: (parts[1] || "").trim() };
}

/* 入口                                                                */
/* ------------------------------------------------------------------ */

async function handleRequest(request, env, ctx, url) {
    try {
      if (url.pathname.startsWith("/api/")) {
        return await handleApi(request, env, ctx, url);
      }

      // 统一补斜杠
      if (url.pathname === "/member" || url.pathname === "/admin") {
        return Response.redirect(url.origin + url.pathname + "/", 308);
      }

      // 公开免费课程列表（后台新建并发布的免费课程会出现在这里）
      if (url.pathname === "/courses" || url.pathname === "/courses/") {
        return await handlePublicCourseList(request, env);
      }
      if (url.pathname === "/library" || url.pathname === "/library/") {
        return await handlePublicCourseList(request, env);
      }

      // 免费课程专题列表页（专题与文章为多对多关联，文章详情仍走 /library/<slug>/）
      if (url.pathname === "/topics" || url.pathname === "/topics/") {
        return Response.redirect(`${url.origin}/courses/`, 302);
      }
      if (url.pathname.startsWith("/topics/")) {
        return await handlePublicTopicDetail(request, env, url);
      }

      // 公开栏目页：按导航分类动态读取免费公开课程（保留原 URL，固定卡片改为动态列表）
      if (url.pathname === "/guide" || url.pathname === "/guide/") {
        return await handleNavSection(request, env, "guide");
      }
      if (url.pathname === "/products" || url.pathname === "/products/") {
        return await handleNavSection(request, env, "products");
      }
      if (url.pathname === "/build" || url.pathname === "/build/" || url.pathname === "/tutorials" || url.pathname === "/tutorials/") {
        return await handleNavSection(request, env, "build");
      }
      if (url.pathname === "/marketing" || url.pathname === "/marketing/") {
        return await handleNavSection(request, env, "marketing");
      }

      // 第三阶段：首页服务端渲染（统一页头页脚 + 动态板块）
      if (url.pathname === "/") {
        return await handleHome(request, env);
      }
      if (url.pathname === "/index.html") {
        return Response.redirect(url.origin + "/", 301);
      }
      // 关于春哥 / 一对一实战带教
      if (url.pathname === "/about" || url.pathname === "/about/") {
        return await renderPartialPage(request, env, {
          asset: "/partials/about.html",
          title: "关于春哥",
          description: "关于春哥：专注独立站（DTC 出海）实战，提供免费课程、实操工具与一对一实战带教。",
        });
      }
      if (url.pathname === "/coaching" || url.pathname === "/coaching/") {
        return await renderPartialPage(request, env, {
          asset: "/partials/coaching.html",
          title: "一对一实战带教",
          description: "一对一实战带教：结合你的产品、项目基础和进度，把独立站从 0 到 1 真正做出来。",
        });
      }
      // 独立站 0-1 实战规划（原首页 #roadmap 板块独立成页）
      if (url.pathname === "/roadmap" || url.pathname === "/roadmap/") {
        return await renderRoadmapPage(request, env);
      }
      // 春哥的产品研究笔记（公开介绍页，仅展示公开字段）
      if (url.pathname === "/product-research" || url.pathname === "/product-research/") {
        return await renderProductResearchPage(request, env);
      }
      // 静态知识文章统一套公共外壳（正文仍维护在各自静态文件）
      if (STATIC_ARTICLE_PATHS.has(url.pathname)) {
        return await renderArticlePage(request, env, url.pathname);
      }

      // 兼容 /courses/<slug>/ 写法，统一跳到公开详情页
      const courseAlias = url.pathname.match(/^\/courses\/([a-z0-9][a-z0-9-]*)\/?$/);
      if (courseAlias) {
        return Response.redirect(`${url.origin}/library/${courseAlias[1]}/`, 302);
      }

      // 公开免费内容（仅 access_level = free 且已发布的内容）
      if (url.pathname.startsWith("/library/")) {
        return await handlePublicLibrary(request, env, ctx, url);
      }

      // 公开学员案例：列表与详情都只读取已发布案例（与首页板块同一套数据）
      if (url.pathname === "/cases" || url.pathname === "/cases/") {
        return await handlePublicCaseList(request, env);
      }
      if (url.pathname.startsWith("/cases/")) {
        return await handlePublicCaseDetail(request, env, url);
      }

      // 会员工具页：服务端校验会员身份与工具发布状态后再返回页面
      if (url.pathname === "/tools" || url.pathname.startsWith("/tools/")) {
        return await handleToolPage(request, env, url);
      }

      // 课程正文配图（公开静态图片，与付费资料分开）
      if (url.pathname.startsWith("/media/")) {
        return await handleMedia(request, env, url);
      }

      // 会员专属区域：服务端先校验会话与会员状态，再渲染内容
      if (url.pathname === "/member/app") {
        return Response.redirect(url.origin + "/member/app/", 308);
      }

      // 社媒工作台：补齐末尾斜杠
      if (
        url.pathname === "/member/app/social" ||
        url.pathname === "/member/app/social/brands" ||
        url.pathname === "/member/app/social/schedule" ||
        url.pathname === "/member/app/social/cases"
      ) {
        return Response.redirect(url.origin + url.pathname + "/", 308);
      }

      // 废弃路径：旧产品管理、AI 选题、平台文案、趋势情报入口 → 重定向到工作台首页
      if (
        url.pathname === "/member/app/social/products" ||
        url.pathname === "/member/app/social/products/" ||
        url.pathname === "/member/app/social/topics" ||
        url.pathname === "/member/app/social/topics/" ||
        url.pathname === "/member/app/social/posts" ||
        url.pathname === "/member/app/social/posts/" ||
        url.pathname === "/member/app/social/trends" ||
        url.pathname === "/member/app/social/trends/"
      ) {
        return Response.redirect(url.origin + "/member/app/social/", 308);
      }

      if (url.pathname.startsWith("/member/app/")) {
        const session = await getMemberSession(request, env);
        if (session.state === "blocked") {
          return statePage({
            title: "会员权限不可用",
            heading: "当前会员权限暂不可用",
            message: "会员状态异常，请联系管理员核对后再试。",
            memberCode: session.member ? session.member.member_code : "",
            actionHref: "/member/",
            actionText: "返回访问码登录",
            status: 403,
          });
        }
        if (session.state !== "active") {
          const next = encodeURIComponent(url.pathname + url.search);
          return Response.redirect(`${url.origin}/member/?next=${next}`, 302);
        }
        return await handleMemberApp(request, env, ctx, url, session);
      }

      // 管理员后台：独立鉴权，普通会员无法进入
      if (url.pathname.startsWith("/admin/")) {
        const admin = await getAdminSession(request, env);
        if (!admin) {
          if (url.pathname === "/admin/") {
            const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM admins").first();
            const needsSetup = !(count && Number(count.n) > 0);
            return new Response(adminAuthPage({ needsSetup }), {
              headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...BASE_HEADERS },
            });
          }
          return Response.redirect(url.origin + "/admin/", 302);
        }
        return await handleAdminPage(request, env, url, admin);
      }

      // 课程附件：仅会员课程可下载，多附件支持
      const courseAttachmentFileMatch = url.pathname.match(/^\/courses\/([a-z0-9][a-z0-9-]*)\/attachments\/(\d+)\/?$/);
      if (courseAttachmentFileMatch) {
        return await handleContentAttachment(request, env, ctx, courseAttachmentFileMatch[1], courseAttachmentFileMatch[2]);
      }
      const attachmentMatch = url.pathname.match(/^\/courses\/([a-z0-9][a-z0-9-]*)\/attachment\/?$/);
      if (attachmentMatch) {
        return await handleContentAttachment(request, env, ctx, attachmentMatch[1]);
      }

      // 服务端模块与内部配置不对外提供静态访问
      if (url.pathname.startsWith("/_server/") || url.pathname.startsWith("/_config/")) {
        return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", ...BASE_HEADERS } });
      }

      if (!env.ASSETS) return new Response("Not Found", { status: 404 });
      const res = await env.ASSETS.fetch(request);
      return withBaseHeaders(res);
    } catch (err) {
      console.error("worker_error", err && err.stack ? err.stack : String(err));
      if (url.pathname.startsWith("/api/")) {
        return fail(500, "server_error", MSG.serverError);
      }
      return new Response("服务暂时不可用，请稍后重试。", {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=utf-8", ...BASE_HEADERS },
      });
    }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const response = await handleRequest(request, env, ctx, url);
    try {
      return await applySiteSettings(response, request, env);
    } catch {
      return response;
    }
  },
};

// 供自动化测试直接验证两级动态结构的渲染逻辑（不影响运行时行为）
export { renderRoadmapStages };
