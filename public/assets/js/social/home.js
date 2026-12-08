/* 社媒工作台 · 首页 + 热门收藏页 */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var PLATFORM_LABEL = {
    instagram: "Instagram",
    facebook: "Facebook",
    tiktok: "TikTok",
    youtube: "YouTube",
    x: "X / Twitter",
    pinterest: "Pinterest",
    twitter: "X / Twitter",
    other: "其他",
  };

  function fillStats(stats) {
    Object.keys(stats).forEach(function (key) {
      var el = document.querySelector('[data-stat="' + key + '"]');
      if (el) el.textContent = String(stats[key]);
    });
  }

  function fmtLink(url) {
    if (!url) return "";
    try {
      var u = new URL(url);
      var host = u.hostname.replace(/^www\./, "");
      return host + u.pathname.slice(0, 40);
    } catch (_) {
      return String(url).slice(0, 60);
    }
  }

  function renderRecentCases(items) {
    var box = document.getElementById("s-recent-cases");
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="s-skeleton">还没有收藏案例，在社媒上看到好帖子/视频时粘贴链接进来。</div>';
      return;
    }
    box.innerHTML = items
      .map(function (it) {
        return (
          '<a class="s-mini" href="' + C.esc(it.source_url || "#") + '" target="_blank" rel="noopener">' +
          "<b>" + C.esc(it.title || "未命名案例") + "</b>" +
          "<span>" + C.esc(PLATFORM_LABEL[it.platform] || it.platform || "其他") +
          (it.collected_at ? " · " + C.fmtDate(it.collected_at) : "") +
          "</span>" +
          "</a>"
        );
      })
      .join("");
  }

  function renderRecentSchedules(items) {
    var box = document.getElementById("s-recent-schedules");
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="s-skeleton">还没有排期，先新建一条发布计划。</div>';
      return;
    }
    var statusText = { planned: "待发布", published: "已发布", draft: "草稿" };
    box.innerHTML = items
      .map(function (s) {
        var dateStr = s.published_at ? C.fmtDate(s.published_at) : (s.scheduled_date || "");
        return (
          '<div class="s-mini">' +
          "<b>" + C.esc(PLATFORM_LABEL[s.platform] || s.platform || "—") + "</b>" +
          "<span>" + C.esc(statusText[s.status] || s.status) + (dateStr ? " · " + C.esc(dateStr) : "") +
          (s.brand_name ? " · " + C.esc(s.brand_name) : "") + "</span>" +
          "</div>"
        );
      })
      .join("");
  }

  /* 工作台首页：加载 summary */
  C.api("/summary")
    .then(function (data) {
      fillStats(data.stats || {});
      renderRecentCases(data.recent_cases || []);
      renderRecentSchedules(data.recent_schedules || []);
    })
    .catch(function (err) {
      C.toast(err.message || "加载失败", true);
    });

  /* 热门收藏页：加载完整案例列表 + 筛选 */
  var isCases = /\/social\/cases\/?$/.test(window.location.pathname);
  if (isCases) {
    loadCaseList();
    bindCaseFilters();
  }

  function loadCaseList() {
    var box = document.getElementById("s-case-list");
    if (!box) return;
    box.innerHTML = '<div class="s-skeleton">加载中…</div>';
    var qs = new URLSearchParams({ source_type: "manual", status: "active", visibility: "private" });
    var q = document.getElementById("s-case-search");
    var plat = document.getElementById("s-case-platform");
    var cat = document.getElementById("s-case-category");
    if (q && q.value) qs.set("q", q.value);
    if (plat && plat.value) qs.set("platform", plat.value);
    // category 暂未在 API 上单独支持（hashtag 里匹配），用 q 兜底
    var href = "/trends?" + qs.toString();
    C.api(href)
      .then(function (data) {
        var items = data.items || [];
        var empty = document.getElementById("s-case-empty");
        var countEl = document.getElementById("s-case-count");
        if (countEl) countEl.textContent = items.length + " 个";
        if (!items.length) {
          box.innerHTML = "";
          if (empty) empty.hidden = false;
          return;
        }
        if (empty) empty.hidden = true;
        var filtered = items;
        if (plat && plat.value) filtered = filtered.filter(function (it) { return it.platform === plat.value; });
        if (q && q.value) {
          var needle = q.value.toLowerCase();
          filtered = filtered.filter(function (it) {
            return (it.title || "").toLowerCase().indexOf(needle) >= 0 ||
                   (it.source_url || "").toLowerCase().indexOf(needle) >= 0 ||
                   (it.hashtags || "").toLowerCase().indexOf(needle) >= 0;
          });
        }
        box.innerHTML = filtered.map(caseCard).join("");
      })
      .catch(function (err) {
        box.innerHTML = '<div class="s-skeleton s-skeleton-err">' + C.esc(err.message || "加载失败") + "</div>";
      });
  }

  function caseCard(it) {
    var platformCls = it.platform && PLATFORM_LABEL[it.platform] ? it.platform : "other";
    var statsParts = [];
    if (it.views) statsParts.push('<b>' + C.esc(it.views) + '</b> 观看');
    if (it.likes) statsParts.push('<b>' + C.esc(it.likes) + '</b> 赞');
    if (it.comments) statsParts.push('<b>' + C.esc(it.comments) + '</b> 评');
    if (it.shares) statsParts.push('<b>' + C.esc(it.shares) + '</b> 分享');
    var hashtags = (it.hashtags || "").split(/[ ,，#]+/).filter(Boolean).slice(0, 5);
    return (
      '<div class="s-case-card">' +
      '<div class="s-case-meta">' +
      '<span class="s-case-platform ' + platformCls + '">' + C.esc(PLATFORM_LABEL[it.platform] || it.platform || "其他") + '</span>' +
      '<span>' + C.fmtDate(it.published_at || it.collected_at || "") + '</span>' +
      '</div>' +
      '<div class="s-case-title">' +
      (it.source_url ? '<a href="' + C.esc(it.source_url) + '" target="_blank" rel="noopener">' : '') +
      C.esc(it.title || it.summary || fmtLink(it.source_url) || "未命名案例") +
      (it.source_url ? '</a>' : '') +
      '</div>' +
      (it.summary ? '<div class="s-case-summary">' + C.esc(it.summary) + '</div>' : '') +
      (hashtags.length ? '<div class="s-case-hashtags">' + hashtags.map(function (h) { return "<span>#" + C.esc(h) + "</span>"; }).join("") + '</div>' : '') +
      (statsParts.length ? '<div class="s-case-stats">' + statsParts.join(" · ") + '</div>' : '') +
      (it.source_url ? '<div class="s-case-actions"><a href="' + C.esc(it.source_url) + '" target="_blank" rel="noopener">打开原链接</a></div>' : '') +
      '</div>'
    );
  }

  function bindCaseFilters() {
    var q = document.getElementById("s-case-search");
    var plat = document.getElementById("s-case-platform");
    var cat = document.getElementById("s-case-category");
    [q, plat, cat].forEach(function (el) {
      if (!el) return;
      var deb = null;
      el.addEventListener("input", function () {
        clearTimeout(deb);
        deb = setTimeout(loadCaseList, 300);
      });
      el.addEventListener("change", loadCaseList);
    });
    document.addEventListener("click", function (e) {
      if (e.target && e.target.matches("[data-case-add]")) {
        e.preventDefault();
        location.href = "/member/app/social/trends/cases/?new=1";
      }
    });
  }
})();
