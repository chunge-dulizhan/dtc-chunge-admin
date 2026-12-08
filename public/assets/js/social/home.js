/* 社媒工作台 · 首页 */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  function fillStats(stats) {
    Object.keys(stats).forEach(function (key) {
      var el = document.querySelector('[data-stat="' + key + '"]');
      if (el) el.textContent = String(stats[key]);
    });
  }

  function renderRecentProducts(items) {
    var box = document.getElementById("s-recent-products");
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="s-skeleton">还没有产品资料，先添加一个产品。</div>';
      return;
    }
    box.innerHTML = items
      .map(function (p) {
        return (
          '<a class="s-mini" href="/member/app/social/products/?open=' + p.id + '">' +
          "<b>" + C.esc(p.title) + "</b>" +
          "<span>" + C.esc(p.category || "未分类") + " · " + C.fmtDate(p.updated_at) + "</span>" +
          "</a>"
        );
      })
      .join("");
  }

  function renderRecentTopics(items) {
    var box = document.getElementById("s-recent-topics");
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="s-skeleton">还没有选题，先规划一个方向。</div>';
      return;
    }
    var statusText = { planned: "待处理", in_progress: "进行中", used: "已使用", archived: "已归档" };
    box.innerHTML = items
      .map(function (t) {
        return (
          '<a class="s-mini" href="/member/app/social/topics/?open=' + t.id + '">' +
          "<b>" + C.esc(t.title) + "</b>" +
          "<span>" + C.esc(statusText[t.status] || t.status) + " · " + C.fmtDate(t.updated_at) + "</span>" +
          "</a>"
        );
      })
      .join("");
  }

  function renderRecentPosts(items) {
    var box = document.getElementById("s-recent-posts");
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="s-skeleton">还没有平台文案，先从选题生成或手动新建。</div>';
      return;
    }
    var statusText = { draft: "草稿", review: "待发布", published: "已发布", archived: "已归档", scheduled: "已排期" };
    box.innerHTML = items
      .map(function (p) {
        return (
          '<a class="s-mini" href="/member/app/social/posts/?open=' + p.id + '">' +
          "<b>" + C.esc(p.title) + "</b>" +
          "<span>" + C.esc(C.platformLabel(p.platform)) + " · " + C.esc(statusText[p.status] || p.status) + "</span>" +
          "</a>"
        );
      })
      .join("");
  }

  C.api("/summary")
    .then(function (data) {
      fillStats(data.stats || {});
      renderRecentProducts(data.recent_products || []);
      renderRecentTopics(data.recent_topics || []);
      renderRecentPosts(data.recent_posts || []);
    })
    .catch(function (err) {
      C.toast(err.message || "加载失败", true);
    });
})();
