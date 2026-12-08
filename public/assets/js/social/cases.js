/* 社媒工作台 · 热门内容收藏 */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var PLATFORM_LABEL = {
    instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", youtube: "YouTube",
    pinterest: "Pinterest", x: "X / Twitter", threads: "Threads", reddit: "Reddit", other: "其他",
  };
  var FORMAT_LABEL = {
    single_image: "单张图片", carousel: "多图轮播", reels: "Reels 短视频", koc_video: "真人 KOC 视频",
    ai_video: "AI 视频", product_video: "产品展示视频", talking_video: "口播视频", other: "其他",
  };

  var state = { items: [], total: 0, page: 1, pageSize: 24, brands: [], editing: null, filtersLoaded: false, scope: "mine" };

  function $(id) { return document.getElementById(id); }
  function esc(v) { return C.esc(v); }
  function val(id) { var node = $(id); return node ? String(node.value || "").trim() : ""; }

  function platformClass(p) {
    return p === "instagram" ? "is-ig" : p === "facebook" ? "is-fb" : p === "tiktok" ? "is-tt" : "";
  }

  function loadBrands() {
    return C.api("/brands?page_size=50").then(function (data) {
      state.brands = data.items || [];
      var select = $("s-case-form") ? $("s-case-form").elements.brand_id : null;
      if (select) {
        select.innerHTML = state.brands.length
          ? state.brands.map(function (b) {
              return '<option value="' + b.id + '">' + esc(b.name) + "</option>";
            }).join("")
          : '<option value="">请先添加品牌</option>';
      }
    }).catch(function () {});
  }

  function query() {
    var parts = ["page=" + state.page, "page_size=" + state.pageSize];
    var q = val("s-case-search");
    var platform = val("s-case-platform");
    var industry = val("s-case-industry");
    var format = val("s-case-format");
    if (q) parts.push("q=" + encodeURIComponent(q));
    if (platform) parts.push("platform=" + encodeURIComponent(platform));
    if (industry) parts.push("industry=" + encodeURIComponent(industry));
    if (format) parts.push("content_format=" + encodeURIComponent(format));
    var path = state.scope === "shared" ? "/trends/shared?" : "/trends/mine?";
    return path + parts.join("&");
  }

  function fillFilters(filters) {
    var box = $("s-case-industry");
    if (!box || !filters) return;
    // 行业选项已预置，这里只补充数据里出现但预置列表没有的旧值
    var existing = {};
    Array.prototype.forEach.call(box.options, function (o) { existing[o.value] = true; });
    (filters.industries || []).forEach(function (name) {
      if (name && !existing[name]) {
        box.add(new Option(name, name));
        existing[name] = true;
      }
    });
  }

  function load(page) {
    state.page = page || 1;
    var list = $("s-case-list");
    if (list && !state.items.length) list.innerHTML = '<div class="s-skeleton">加载中…</div>';
    return C.api(query()).then(function (data) {
      if (!state.filtersLoaded) {
        fillFilters(data.filters);
        state.filtersLoaded = true;
      }
      state.items = data.items || [];
      state.total = data.total || 0;
      render();
    }).catch(function (err) {
      if (list) list.innerHTML = '<div class="s-skeleton">' + esc(err.message || "加载失败") + "</div>";
    });
  }

  function currentHook() { return val("s-case-hook"); }

  function filteredItems() {
    var hook = currentHook();
    if (!hook) return state.items;
    return state.items.filter(function (item) { return item.hook === hook; });
  }

  function cardHtml(item) {
    var platform = PLATFORM_LABEL[item.platform] || item.platform || "其他";
    var cover = item.cover_image
      ? '<img src="' + esc(item.cover_image) + '" alt="" loading="lazy" onerror="this.parentNode.classList.add(\'is-fallback\');this.remove()">'
      : "";
    var tags = [];
    if (item.industry) tags.push('<span class="s-tag">' + esc(item.industry) + "</span>");
    if (item.hook) tags.push('<span class="s-tag">' + esc(item.hook) + "</span>");
    if (item.content_format && FORMAT_LABEL[item.content_format]) {
      tags.push('<span class="s-tag">' + esc(FORMAT_LABEL[item.content_format]) + "</span>");
    }
    (item.hashtags || []).slice(0, 3).forEach(function (h) {
      tags.push('<span class="s-tag">#' + esc(h) + "</span>");
    });
    return '<article class="s-case-card" data-case-id="' + item.id + '">' +
      '<div class="s-case-cover ' + platformClass(item.platform) + (item.cover_image ? "" : " is-fallback") + '">' +
        cover + '<span class="s-case-cover-label">' + C.platformIcon(item.platform) + esc(platform) + "</span>" +
      "</div>" +
      '<div class="s-case-body">' +
        '<div class="s-case-top">' +
          '<span class="s-case-platform ' + platformClass(item.platform) + '">' + C.platformIcon(item.platform) + esc(platform) + "</span>" +
          '<span class="s-case-date">' + C.fmtDate(item.published_at || item.collected_at || "") + "</span>" +
        "</div>" +
        "<h3>" + esc(item.title || "未命名内容") + "</h3>" +
        (item.summary || item.note
          ? '<p class="s-case-summary">' + esc(item.summary || item.note) + "</p>"
          : "") +
        (tags.length ? '<div class="s-case-tags">' + tags.join("") + "</div>" : "") +
      "</div></article>";
  }

  function render() {
    var list = $("s-case-list");
    if (!list) return;
    var items = filteredItems();
    var shared = state.scope === "shared";
    if ($("s-case-count")) {
      $("s-case-count").textContent = "共 " + (currentHook() ? items.length : state.total) +
        (shared ? " 条共享案例" : " 条收藏");
    }
    var empty = $("s-case-empty");
    if (empty) empty.hidden = items.length > 0;
    var emptyTitle = $("s-case-empty-title");
    var emptyText = $("s-case-empty-text");
    if (emptyTitle) emptyTitle.textContent = shared ? "案例库还没有共享内容" : "还没有收藏内容";
    if (emptyText) {
      emptyText.textContent = shared
        ? "你把收藏设为默认共享后，就会出现在这里，也会看到其他学员分享的案例。"
        : "在 Instagram、TikTok 或 Facebook 看到好的帖子或视频，复制链接收藏到这里。";
    }
    list.innerHTML = items.map(cardHtml).join("");
    renderPager();
  }

  function renderPager() {
    var box = $("s-case-pager");
    if (!box) return;
    var pages = Math.max(1, Math.ceil(state.total / state.pageSize));
    if (pages <= 1) { box.innerHTML = ""; return; }
    box.innerHTML =
      '<button class="btn btn-ghost btn-sm" type="button" data-page-prev ' + (state.page <= 1 ? "disabled" : "") + ">上一页</button>" +
      '<span class="s-pager-info">' + state.page + " / " + pages + "</span>" +
      '<button class="btn btn-ghost btn-sm" type="button" data-page-next ' + (state.page >= pages ? "disabled" : "") + ">下一页</button>";
  }

  /* ---------- 收藏 / 编辑 ---------- */
  function openCollect(item) {
    var form = $("s-case-form");
    form.reset();
    state.editing = item || null;
    $("s-case-dialog-title").textContent = item ? "编辑收藏" : "收藏内容";
    form.querySelector("[data-delete]").hidden = !item;
    form.querySelector("[data-save]").textContent = item ? "保存修改" : "保存";
    if (item) {
      form.elements.source_url.value = item.source_url || "";
      form.elements.source_url.readOnly = true;
      if (form.elements.brand_id && item.brand_id) form.elements.brand_id.value = String(item.brand_id);
      form.elements.platform.value = item.platform || "";
      form.elements.title.value = item.title || "";
      form.elements.summary.value = item.summary || "";
      var industrySelect = form.elements.industry;
      var industry = item.industry || "";
      if (industry && !Array.prototype.some.call(industrySelect.options, function (o) { return o.value === industry; })) {
        industrySelect.add(new Option(industry, industry));
      }
      industrySelect.value = industry;
      form.elements.content_format.value = item.content_format || "";
      form.elements.hook.value = item.hook || form.elements.hook.options[0].value;
      form.elements.hashtags.value = (item.hashtags || []).join(", ");
      form.elements.cover_image.value = item.cover_image || "";
      form.elements.note.value = item.note || "";
    } else {
      form.elements.source_url.readOnly = false;
      form.elements.hook.value = form.elements.hook.options[0].value;
    }
    C.setAlert(form, "");
    C.openDialog($("s-case-dialog"));
  }

  function submit(event) {
    event.preventDefault();
    var form = $("s-case-form");
    var body = {
      source_url: String(form.elements.source_url.value || "").trim(),
      platform: form.elements.platform.value,
      title: String(form.elements.title.value || "").trim(),
      summary: String(form.elements.summary.value || "").trim(),
      industry: String(form.elements.industry.value || "").trim(),
      content_format: form.elements.content_format.value,
      hook: form.elements.hook.value,
      cover_image: String(form.elements.cover_image.value || "").trim(),
      note: String(form.elements.note.value || "").trim(),
      visibility: "shared",
      hashtags: String(form.elements.hashtags.value || "")
        .split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean),
    };
    if (!state.editing) {
      body.brand_id = form.elements.brand_id ? form.elements.brand_id.value : "";
      if (!body.source_url) { C.setAlert(form, "请粘贴内容链接。"); return; }
      if (!body.brand_id) { C.setAlert(form, "请先在品牌信息里添加一个品牌，再收藏内容。"); return; }
    }
    var save = form.querySelector("[data-save]");
    save.disabled = true;
    var req = state.editing
      ? C.api("/trends/cases/" + state.editing.id, { method: "PATCH", body: body })
      : C.api("/trends/cases", { method: "POST", body: body });
    req.then(function (data) {
      C.closeDialog($("s-case-dialog"));
      C.toast(state.editing ? "收藏已更新" : "已收藏");
      if (data && data.metadata_status && data.metadata_status !== "ok" && data.metadata_status !== "not_requested") {
        C.toast("未能自动读取页面信息，可编辑补充标题和封面", true);
      }
      load(state.page);
    }).catch(function (err) {
      C.setAlert(form, err.message || "保存失败，请稍后重试。");
    }).then(function () { save.disabled = false; });
  }

  function removeCase() {
    if (!state.editing) return;
    if (!window.confirm("确定删除这条收藏吗？")) return;
    C.api("/trends/cases/" + state.editing.id, { method: "DELETE" }).then(function () {
      C.closeDialog($("s-case-dialog"));
      C.toast("已删除");
      load(state.page);
    }).catch(function (err) { C.toast(err.message || "删除失败", true); });
  }

  /* ---------- 详情 ---------- */
  function openCaseById(id) {
    C.api("/trends/mine?page=1&page_size=100").then(function (data) {
      var items = data.items || [];
      var item = items.filter(function (x) { return x.id === id; })[0];
      if (!item) { C.toast("该收藏已不存在或已删除", true); return; }
      state.items = items;
      state.total = data.total || items.length;
      render();
      openDetail(id);
    }).catch(function (err) { C.toast(err.message || "收藏加载失败", true); });
  }

  function openDetail(id) {
    var item = state.items.filter(function (x) { return x.id === id; })[0];
    if (!item) return;
    state.detail = item;
    var platform = PLATFORM_LABEL[item.platform] || item.platform || "其他";
    $("s-case-detail-title").textContent = item.title || "未命名内容";
    $("s-case-detail-sub").textContent = platform +
      (item.industry ? " · " + item.industry : "") +
      (item.hook ? " · " + item.hook : "") +
      (item.submitted_by_label ? " · " + item.submitted_by_label : "");
    var editBtn = document.querySelector("#s-case-detail-dialog [data-detail-edit]");
    if (editBtn) editBtn.hidden = state.scope === "shared" || !item.member_id;
    var tags = [];
    if (item.content_format && FORMAT_LABEL[item.content_format]) tags.push(FORMAT_LABEL[item.content_format]);
    (item.hashtags || []).forEach(function (h) { tags.push("#" + h); });
    $("s-case-detail-body").innerHTML =
      (item.cover_image
        ? '<div class="s-case-detail-cover"><img src="' + esc(item.cover_image) + '" alt="" onerror="this.parentNode.remove()"></div>'
        : "") +
      '<div class="s-case-detail-meta">' +
        '<span class="s-badge">' + esc(platform) + "</span>" +
        (item.content_format && FORMAT_LABEL[item.content_format] ? '<span class="s-badge">' + esc(FORMAT_LABEL[item.content_format]) + "</span>" : "") +
        (item.visibility === "shared" ? '<span class="s-badge is-published">共享</span>' : '<span class="s-badge">仅自己可见</span>') +
        (item.collected_at ? '<span class="s-hint">收藏于 ' + C.fmtDate(item.collected_at) + "</span>" : "") +
      "</div>" +
      (item.summary ? '<section class="s-form-section"><h3>摘要</h3><p class="s-case-detail-text">' + esc(item.summary) + "</p></section>" : "") +
      (item.note ? '<section class="s-form-section"><h3>个人备注</h3><p class="s-case-detail-text">' + esc(item.note) + "</p></section>" : "") +
      (tags.length ? '<div class="s-case-tags">' + tags.map(function (t) { return '<span class="s-tag">' + esc(t) + "</span>"; }).join("") + "</div>" : "") +
      '<p class="s-hint s-case-detail-url">' + esc(item.source_url || "") + "</p>";
    var link = $("s-case-detail-link");
    if (link) {
      if (item.source_url) { link.href = item.source_url; link.hidden = false; }
      else link.hidden = true;
    }
    C.openDialog($("s-case-detail-dialog"));
  }

  function bind() {
    loadBrands();
    load(1);

    var scopeBox = $("s-case-scope");
    if (scopeBox) {
      scopeBox.addEventListener("click", function (event) {
        var btn = event.target.closest("[data-scope]");
        if (!btn) return;
        var scope = btn.getAttribute("data-scope");
        if (scope === state.scope) return;
        state.scope = scope;
        Array.prototype.forEach.call(scopeBox.querySelectorAll("[data-scope]"), function (b) {
          b.classList.toggle("is-active", b === btn);
        });
        state.items = [];
        state.total = 0;
        state.page = 1;
        state.filtersLoaded = false;
        if ($("s-case-hook")) $("s-case-hook").value = "";
        $("s-case-list").innerHTML = '<div class="s-skeleton">加载中…</div>';
        load(1);
      });
    }

    var debounced = C.debounce(function () { load(1); }, 300);
    $("s-case-search").addEventListener("input", debounced);
    ["s-case-platform", "s-case-industry", "s-case-format"].forEach(function (id) {
      var node = $(id);
      if (node) node.addEventListener("change", function () { load(1); });
    });
    var hook = $("s-case-hook");
    if (hook) hook.addEventListener("change", render);

    document.addEventListener("click", function (event) {
      var addBtn = event.target.closest("#s-case-add, [data-case-add]");
      if (addBtn) { event.preventDefault(); openCollect(null); return; }
      var card = event.target.closest("[data-case-id]");
      if (card) { openDetail(Number(card.getAttribute("data-case-id"))); return; }
      if (event.target.closest("#s-case-form [data-delete]")) { removeCase(); return; }
      if (event.target.closest("#s-case-form [data-close]")) C.closeDialog($("s-case-dialog"));
      if (event.target.closest("#s-case-detail-dialog [data-detail-edit]")) {
        C.closeDialog($("s-case-detail-dialog"));
        openCollect(state.detail);
      }
      if (event.target.closest("#s-case-detail-dialog [data-close]")) {
        C.closeDialog($("s-case-detail-dialog"));
      }
    });
    $("s-case-form").addEventListener("submit", submit);
    $("s-case-pager").addEventListener("click", function (event) {
      if (event.target.closest("[data-page-prev]")) load(Math.max(1, state.page - 1));
      if (event.target.closest("[data-page-next]")) load(state.page + 1);
    });
    if (new URLSearchParams(location.search).get("new") === "1") openCollect(null);
    var deepCase = Number(new URLSearchParams(location.search).get("case") || 0);
    if (deepCase) openCaseById(deepCase);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind);
  else bind();
})();
