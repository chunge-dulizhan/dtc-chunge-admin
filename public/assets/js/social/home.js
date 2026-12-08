/* 社媒工作台 · 社媒运营总览 */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var PLATFORM_LABEL = {
    instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok",
    youtube: "YouTube", x: "X", pinterest: "Pinterest", other: "其他",
  };
  var WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

  function $(id) { return document.getElementById(id); }
  function esc(v) { return C.esc(v); }

  function platformClass(p) {
    return p === "instagram" ? "is-ig" : p === "facebook" ? "is-fb" : p === "tiktok" ? "is-tt" : "";
  }

  function fillKpis(stats, week) {
    ["week_planned", "planned", "published", "cases"].forEach(function (key) {
      var node = document.querySelector('[data-kpi="' + key + '"]');
      if (node) node.textContent = String(stats[key] || 0);
    });
    var range = $("s-kpi-week-range");
    if (range && week && week.from && week.to) {
      range.textContent = week.from.slice(5).replace("-", ".") + " - " + week.to.slice(5).replace("-", ".");
    }
  }

  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function toDateStr(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function parseDate(s) { var p = String(s || "").split("-"); return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])); }
  function addDays(s, n) { var d = parseDate(s); d.setDate(d.getDate() + n); return toDateStr(d); }

  // 本周发布日程：周一到周日，每天一行，展示当天要发布/已发布的内容
  function renderWeekAgenda(items) {
    var box = $("s-upcoming");
    if (!box) return;
    var today = toDateStr(new Date());
    var monday = today;
    var w = (parseDate(today).getDay() + 6) % 7;
    monday = addDays(today, -w);
    var byDate = {};
    items.forEach(function (item) {
      var key = item.scheduled_date || "";
      (byDate[key] = byDate[key] || []).push(item);
    });
    var rows = "";
    for (var i = 0; i < 7; i++) {
      var date = addDays(monday, i);
      var list = byDate[date] || [];
      var weekday = WEEKDAY[parseDate(date).getDay()] || "";
      var itemsHtml = list.length
        ? list.map(function (item) {
            // 北京时间为大时间，后附目标市场当地时间小字（跨日带当地日期）
            var localText = "";
            if (item.market_city_label && item.local_time) {
              var cityShort = item.market_city_label.split(" · ").pop();
              var datePrefix = item.local_date && item.local_date !== item.scheduled_date
                ? item.local_date.slice(5).replace("-", "/") + " "
                : "";
              localText = '<span class="s-agenda-local">' + esc(cityShort + " " + datePrefix + item.local_time) + "</span>";
            }
            return '<a class="s-agenda-item" href="/member/app/social/schedule/?schedule=' + item.id +
              "&date=" + encodeURIComponent(date) + '">' +
              '<span class="s-agenda-platform">' + C.platformIcon(item.platform) + "</span>" +
              "<b>" + esc(item.post_title) + "</b>" +
              (item.scheduled_time ? '<span class="s-agenda-time">' + esc(item.scheduled_time.slice(0, 5)) + "</span>" : "") +
              localText +
              (item.status === "published" ? '<span class="s-agenda-status is-published">已发布</span>' : "") +
              "</a>";
          }).join("")
        : '<span class="s-agenda-empty">未安排</span>';
      rows += '<div class="s-agenda-row' + (date === today ? " is-today" : "") + '">' +
        '<span class="s-agenda-day"><b>' + esc(weekday) + "</b><i>" + esc(date.slice(5).replace("-", "/")) + "</i></span>" +
        '<div class="s-agenda-items">' + itemsHtml + "</div>" +
        "</div>";
    }
    if (!items.length) {
      rows += '<div class="s-agenda-foot"><span>本周还没有安排发布，先排一条内容吧。</span>' +
        '<a class="btn btn-ghost btn-sm" href="/member/app/social/schedule/?new=1">新建发布计划</a></div>';
    }
    box.innerHTML = rows;
  }

  function renderRecentCases(items) {
    var box = $("s-recent-cases");
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="s-empty s-empty-inline">' +
        "<b>还没有收藏内容</b>" +
        "<p>看到好的帖子或视频，粘贴链接就能收藏成灵感案例。</p>" +
        '<a class="btn btn-primary btn-sm" href="/member/app/social/cases/?new=1">收藏第一个内容</a>' +
        "</div>";
      return;
    }
    box.innerHTML = items.map(function (item) {
      var cover = item.cover_image
        ? '<img src="' + esc(item.cover_image) + '" alt="" loading="lazy" onerror="this.parentNode.classList.add(\'is-fallback\');this.remove()">'
        : "";
      return '<a class="s-mini-case ' + platformClass(item.platform) + '" href="/member/app/social/cases/?case=' + item.id + '">' +
        '<span class="s-mini-case-cover' + (item.cover_image ? "" : " is-fallback") + '">' + cover +
          "<i>" + C.platformIcon(item.platform) + esc(PLATFORM_LABEL[item.platform] || "其他") + "</i>" +
        "</span>" +
        '<span class="s-mini-case-body">' +
          '<span class="s-case-platform s-mini-case-platform ' + platformClass(item.platform) + '">' + C.platformIcon(item.platform) + esc(PLATFORM_LABEL[item.platform] || "其他") + "</span>" +
          '<b>' + esc(item.title || "未命名内容") + "</b>" +
          '<span>' + esc(item.industry || item.hook || "") +
            (item.collected_at ? (item.industry || item.hook ? " · " : "") + C.fmtDate(item.collected_at) : "") +
          "</span>" +
        "</span></a>";
    }).join("");
  }

  function load() {
    C.api("/summary").then(function (data) {
      fillKpis(data.stats || {}, data.week);
      renderWeekAgenda(data.upcoming || []);
      renderRecentCases(data.recent_cases || []);
    }).catch(function (err) {
      C.toast(err.message || "总览加载失败", true);
      ["s-upcoming", "s-recent-cases"].forEach(function (id) {
        var node = $(id);
        if (node) node.innerHTML = '<div class="s-skeleton">加载失败，请刷新重试</div>';
      });
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load);
  else load();
})();
