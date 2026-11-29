/**
 * 会员中心交互（仅界面行为，权限全部由 Worker 服务端判断）
 * - 移动端展开/收起导航
 * - 退出登录（调用服务端接口并清除会话）
 * - 复制带教微信
 * - 会话有效性轮询：每 10 秒向服务端校验，检测到被其他设备踢下线时自动跳登录页
 */
(function () {
  var burger = document.getElementById("m-burger");
  var overlay = document.getElementById("m-overlay");

  function closeNav() {
    document.body.classList.remove("m-nav-open");
    if (burger) burger.setAttribute("aria-expanded", "false");
  }

  if (burger) {
    burger.addEventListener("click", function () {
      var open = document.body.classList.toggle("m-nav-open");
      burger.setAttribute("aria-expanded", open ? "true" : "false");
    });
  }

  if (overlay) overlay.addEventListener("click", closeNav);

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") closeNav();
  });

  document.querySelectorAll(".m-nav a").forEach(function (link) {
    link.addEventListener("click", closeNav);
  });

  document.querySelectorAll("[data-logout]").forEach(function (button) {
    button.addEventListener("click", function () {
      button.disabled = true;
      fetch("/api/member/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" }
      })
        .catch(function () {
          /* 即使网络异常，也回到登录页，由服务端再次判定会话 */
        })
        .then(function () {
          location.href = "/member/";
        });
    });
  });

  // 只绑定显式复制按钮（data-copy-text），避免把导航文案配置键 data-copy 当成复制对象。
  document.querySelectorAll("[data-copy-text]").forEach(function (button) {
    button.addEventListener("click", function () {
      var text = button.getAttribute("data-copy-text") || "";
      var done = function () {
        var old = button.textContent;
        button.textContent = "已复制";
        setTimeout(function () {
          button.textContent = old;
        }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, done);
      } else {
        var input = document.createElement("input");
        input.value = text;
        document.body.appendChild(input);
        input.select();
        try {
          document.execCommand("copy");
        } catch (err) {
          /* 忽略复制失败 */
        }
        document.body.removeChild(input);
        done();
      }
    });
  });

  // 文章目录高亮当前阅读位置
  var tocLinks = Array.prototype.slice.call(document.querySelectorAll(".m-toc a[href^='#']"));
  if (tocLinks.length && "IntersectionObserver" in window) {
    var map = {};
    tocLinks.forEach(function (link) {
      var id = link.getAttribute("href").slice(1);
      var target = document.getElementById(id);
      if (target) map[id] = link;
    });
    var observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          tocLinks.forEach(function (link) {
            link.classList.remove("is-active");
          });
          var active = map[entry.target.id];
          if (active) active.classList.add("is-active");
        });
      },
      { rootMargin: "-88px 0px -66% 0px", threshold: 0 }
    );
    Object.keys(map).forEach(function (id) {
      observer.observe(document.getElementById(id));
    });
  }

  /* ------------------------------------------------------------------ */
  /* 会话有效性轮询：10 秒一次，检测被踢下线后自动跳登录页                 */
  /* ------------------------------------------------------------------ */

  var POLL_INTERVAL_MS = 10 * 1000;
  var pollTimer = null;
  var pollInFlight = false;
  var kicked = false;

  function clearMemberCookie() {
    // HttpOnly Cookie 无法被前端直接删除，但加一个过期 Set-Cookie（SameSite/Lax 与服务端一致）
    // 可以覆盖浏览器里的值，让同路径后续请求不带原 token
    document.cookie = "chunge_member=; Path=/; Max-Age=0; SameSite=Lax";
  }

  function handleSessionGone(reason) {
    if (kicked) return; // 防止重复触发
    kicked = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    clearMemberCookie();
    // 跳登录页并附带原因，member-login.js 负责显示提示
    var sep = location.pathname.indexOf("?") >= 0 ? "&" : "?";
    location.replace("/member/" + sep + "reason=" + encodeURIComponent(reason || "kicked"));
  }

  function pollSession() {
    if (pollInFlight || kicked) return;
    pollInFlight = true;
    fetch("/api/member/session", {
      credentials: "same-origin",
      headers: { Accept: "application/json", "Cache-Control": "no-cache" }
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) {
          handleSessionGone(res.status === 403 ? "blocked" : "kicked");
        }
        // 2xx / 5xx 网络错误 / CORS 异常都不处理，等下一次轮询
      })
      .catch(function () {
        /* 网络/跨域/服务端错误：静默忽略，下一个周期继续 */
      })
      .then(function () {
        pollInFlight = false;
      });
  }

  function startPolling() {
    if (pollTimer || kicked) return;
    // 页面加载后立即检查一次（冷启动时也能快速发现已失效的 session）
    pollSession();
    pollTimer = setInterval(pollSession, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // 只在会员已登录的页面启动（worker SSR 时会话无效会直接渲染登录页，不会加载 member.js）
  // Tab 不可见时暂停轮询，可见时恢复（节省请求）
  if (typeof document !== "undefined" && typeof window !== "undefined") {
    document.addEventListener("visibilitychange", function () {
      if (kicked) return;
      if (document.hidden) {
        stopPolling();
      } else {
        startPolling();
      }
    });
    // 离开会员区域时停止
    window.addEventListener("pagehide", stopPolling, { once: true });
    startPolling();
    // 给 .prose 里的表格做后处理：给 colgroup 的 col 加显式 width 属性（按列数均分百分比），
    // 让 table-layout: fixed 下列宽真正生效；同时给 td/th 加 word-break 防长内容撑破。
    postProcessTables();
  }
})();

/**
 * 富文本表格后处理：保证 table-layout: fixed 下每列宽度有明确来源。
 *
 * 为什么不靠 CSS 自动均分？
 *   全局 table 规则带 min-width: 520px，手机上表格会被撑到 520px；
 *   已由 CSS 的 .prose table { min-width: 0 } 覆盖。
 *   但列宽仍需显式 colgroup 百分比，否则 fixed 模式下浏览器按"第一行内容"分配，
 *   单元格里的大图会把图片列撑得很宽、文字列压到一个字。
 *
 * 处理逻辑：
 *   1) 统计所有行里最多的单元格数 maxCells（用户可能新插入一行两列，colgroup 还是旧的）；
 *   2) colgroup 缺失或列数不符 → 重建为按列数均分（50/50、33/33/34）；
 *   3) 列数一致 → 只给完全没有 width 信息的 col 补均分，保留已有的百分比。
 */
function postProcessTables() {
  if (typeof document === "undefined") return;
  document.querySelectorAll(".prose table").forEach(function (tbl) {
    // 1) 统计最多单元格数（排除嵌套表格里的行）
    var maxCells = 0;
    var rows = tbl.querySelectorAll("tr");
    for (var r = 0; r < rows.length; r++) {
      var tr = rows[r];
      if (tr.closest("table") !== tbl) continue;
      var count = 0;
      for (var k = 0; k < tr.children.length; k++) {
        var tag = tr.children[k].tagName;
        if (tag === "TD" || tag === "TH") count++;
      }
      if (count > maxCells) maxCells = count;
    }
    if (maxCells === 0) return;

    function equalWidth(i) {
      var each = Math.round(100 / maxCells);
      return ((i === maxCells - 1) ? (100 - each * (maxCells - 1)) : each) + "%";
    }

    var colgroup = tbl.querySelector("colgroup");
    var cols = colgroup ? colgroup.querySelectorAll("col") : [];

    // 2) colgroup 缺失或列数不符 → 重建为均分
    if (cols.length !== maxCells) {
      if (colgroup) colgroup.parentNode.removeChild(colgroup);
      colgroup = document.createElement("colgroup");
      for (var i = 0; i < maxCells; i++) {
        var col = document.createElement("col");
        col.setAttribute("width", equalWidth(i));
        colgroup.appendChild(col);
      }
      tbl.insertBefore(colgroup, tbl.firstChild);
      return;
    }

    // 3) 列数一致 → 只补缺失的 width
    for (var j = 0; j < cols.length; j++) {
      var c = cols[j];
      var styleAttr = c.getAttribute("style") || "";
      var hasStyleWidth = /(^|;|\s)width\s*:/.test(styleAttr);
      var widthAttr = c.getAttribute("width") || "";
      var hasHtmlWidth = /\d/.test(widthAttr);
      if (!hasStyleWidth && !hasHtmlWidth) {
        c.setAttribute("width", equalWidth(j));
      }
    }
  });
}
