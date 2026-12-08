/* 社媒工作台 · 品牌资料（简化版：名称 / Logo / 行业 / 官网 / 社媒主页） */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var state = { items: [], editing: null, detail: null };

  function $(id) { return document.getElementById(id); }

  function esc(v) { return C.esc(v); }

  var SOCIAL_PLATFORMS = ["instagram", "facebook", "tiktok", "youtube", "pinterest", "x", "threads", "reddit"];
  var SOCIAL_LABELS = {
    instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", youtube: "YouTube",
    pinterest: "Pinterest", x: "X / Twitter", threads: "Threads", reddit: "Reddit",
  };

  function hostLabel(url) {
    var key = detectKey(url);
    if (key) return SOCIAL_LABELS[key];
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch (_) {
      return "";
    }
  }

  function detectKey(url) {
    var host = "";
    try { host = new URL(url).hostname.replace(/^www\./, "").toLowerCase(); } catch (_) { return ""; }
    if (host.indexOf("instagram") >= 0) return "instagram";
    if (host.indexOf("facebook") >= 0 || host.indexOf("fb.") === 0) return "facebook";
    if (host.indexOf("tiktok") >= 0) return "tiktok";
    if (host.indexOf("youtube") >= 0 || host.indexOf("youtu.be") >= 0) return "youtube";
    if (host.indexOf("pinterest") >= 0) return "pinterest";
    if (host === "x.com" || host.indexOf("twitter") >= 0) return "x";
    if (host.indexOf("threads") >= 0) return "threads";
    if (host.indexOf("reddit") >= 0) return "reddit";
    return "";
  }

  function socialLinks(text) {
    return String(text || "")
      .split(/\n+/)
      .map(function (line) { return line.trim(); })
      .filter(Boolean)
      .map(function (line) {
        var url = (line.match(/https?:\/\/\S+/) || [""])[0];
        if (!url) return '<span class="s-brand-link">' + esc(line) + "</span>";
        var key = detectKey(url);
        var label = hostLabel(url) || line.replace(url, "").trim() || "主页";
        return '<a class="s-brand-link" href="' + esc(url) + '" target="_blank" rel="noopener">' +
          (key ? C.platformIcon(key) : "") + esc(label) + "</a>";
      })
      .join("");
  }

  function readSocialFields(form) {
    var lines = [];
    SOCIAL_PLATFORMS.forEach(function (key) {
      var input = form.elements["social_" + key];
      var url = input ? String(input.value || "").trim() : "";
      if (url) lines.push(SOCIAL_LABELS[key] + " " + url);
    });
    return lines.join("\n");
  }

  function fillSocialFields(form, text) {
    SOCIAL_PLATFORMS.forEach(function (key) {
      var input = form.elements["social_" + key];
      if (input) input.value = "";
    });
    String(text || "").split(/\n+/).forEach(function (line) {
      var url = (line.match(/https?:\/\/\S+/) || [""])[0];
      if (!url) return;
      var key = detectKey(url);
      var input = key ? form.elements["social_" + key] : null;
      if (input && !input.value) input.value = url;
    });
  }

  function logoMarkup(item, size) {
    if (item.logo_url) {
      return '<img src="' + esc(item.logo_url) + '" alt="' + esc(item.name) + ' Logo" ' +
        'onerror="this.style.display=\'none\';this.parentNode.classList.add(\'is-fallback\')">';
    }
    return esc(String(item.name || "B").trim().slice(0, 1).toUpperCase());
  }

  function render() {
    var list = $("s-brand-list");
    if (!list) return;
    var keyword = ($("s-brand-search") ? $("s-brand-search").value : "").trim().toLowerCase();
    var items = state.items.filter(function (item) {
      if (!keyword) return true;
      return (item.name || "").toLowerCase().indexOf(keyword) >= 0 ||
        (item.industry || "").toLowerCase().indexOf(keyword) >= 0;
    });
    if ($("s-brand-count")) $("s-brand-count").textContent = "共 " + items.length + " 个品牌";
    var empty = $("s-brand-empty");
    if (empty) empty.hidden = items.length > 0;
    if (!items.length) { list.innerHTML = ""; return; }
    list.innerHTML = items.map(function (item) {
      var links = socialLinks(item.social_accounts);
      return '<article class="s-brand-card" data-id="' + item.id + '">' +
        '<div class="s-brand-logo' + (item.logo_url ? "" : " is-fallback") + '">' + logoMarkup(item) + "</div>" +
        '<div class="s-brand-card-body">' +
          "<h3>" + esc(item.name || "未命名品牌") + "</h3>" +
          '<p class="s-brand-card-meta">' +
            (item.industry ? "<span>" + esc(item.industry) + "</span>" : "<span>未填写行业</span>") +
            (item.official_url ? ' · <a href="' + esc(item.official_url) + '" target="_blank" rel="noopener">官网</a>' : "") +
          "</p>" +
          (links ? '<div class="s-brand-links">' + links + "</div>" : '<p class="s-hint">还没有社媒主页</p>') +
        "</div>" +
        '<div class="s-brand-card-actions">' +
          '<button class="btn btn-ghost btn-sm" type="button" data-edit="' + item.id + '">编辑</button>' +
        "</div>" +
        "</article>";
    }).join("");
  }

  function load() {
    return C.api("/brands?page_size=50").then(function (data) {
      state.items = data.items || [];
      render();
    }).catch(function (err) {
      C.toast(err.message || "品牌加载失败", true);
    });
  }

  function resetForm() {
    var form = $("s-brand-form");
    form.reset();
    $("s-brand-dialog-title").textContent = state.editing ? "编辑品牌" : "添加品牌";
    form.querySelector("[data-delete]").hidden = !state.editing;
    updatePreview("");
    C.setAlert(form, "");
  }

  function updatePreview(url) {
    var box = $("s-brand-logo-preview");
    if (!box) return;
    if (url) {
      box.innerHTML = '<img src="' + esc(url) + '" alt="Logo 预览" onerror="this.parentNode.textContent=\'LOGO\'">';
      box.classList.remove("is-empty");
    } else {
      box.textContent = "LOGO";
      box.classList.add("is-empty");
    }
  }

  function openAdd() {
    state.editing = null;
    state.detail = null;
    resetForm();
    var form = $("s-brand-form");
    fillSocialFields(form, "");
    C.openDialog($("s-brand-dialog"));
  }

  function openEdit(id) {
    C.api("/brands/" + id).then(function (data) {
      var item = data.item || {};
      state.editing = item;
      state.detail = data.dna || null;
      resetForm();
      var form = $("s-brand-form");
      form.elements.name.value = item.name || "";
      form.elements.industry.value = item.industry || "";
      form.elements.official_url.value = item.official_url || "";
      fillSocialFields(form, item.social_accounts || "");
      var logo = "";
      if (state.detail && state.detail.fields && state.detail.fields["basic.logo_url"]) {
        var f = state.detail.fields["basic.logo_url"];
        logo = typeof f.value === "string" ? f.value : "";
      }
      form.elements.logo_url.value = logo;
      updatePreview(logo);
      C.openDialog($("s-brand-dialog"));
    }).catch(function (err) {
      C.toast(err.message || "品牌读取失败", true);
    });
  }

  function submit(event) {
    event.preventDefault();
    var form = $("s-brand-form");
    var name = String(form.elements.name.value || "").trim();
    if (!name) { C.setAlert(form, "请填写品牌名称。"); return; }
    var logo = String(form.elements.logo_url.value || "").trim();
    var body = {
      name: name,
      industry: String(form.elements.industry.value || "").trim(),
      official_url: String(form.elements.official_url.value || "").trim(),
      social_accounts: readSocialFields(form),
    };
    var oldLogo = "";
    if (state.detail && state.detail.fields && state.detail.fields["basic.logo_url"]) {
      var f = state.detail.fields["basic.logo_url"];
      oldLogo = typeof f.value === "string" ? f.value : "";
    }
    if (logo !== oldLogo) {
      var field = { value: logo, status: "pending", source_ids: [], notes: "" };
      if (state.detail && state.detail.fields && state.detail.fields["basic.logo_url"]) {
        var prev = state.detail.fields["basic.logo_url"];
        field.source_ids = Array.isArray(prev.source_ids) ? prev.source_ids : [];
        field.notes = prev.notes || "";
      }
      body.dna = { fields: { "basic.logo_url": field } };
    }
    var save = form.querySelector("[data-save]");
    save.disabled = true;
    var req = state.editing
      ? C.api("/brands/" + state.editing.id, { method: "PATCH", body: body })
      : C.api("/brands", { method: "POST", body: body });
    req.then(function () {
      C.closeDialog($("s-brand-dialog"));
      C.toast(state.editing ? "品牌已更新" : "品牌已添加");
      load();
    }).catch(function (err) {
      C.setAlert(form, err.message || "保存失败");
    }).then(function () { save.disabled = false; });
  }

  function removeBrand() {
    if (!state.editing) return;
    if (!window.confirm("确定删除品牌「" + (state.editing.name || "") + "」吗？")) return;
    C.api("/brands/" + state.editing.id, { method: "DELETE" }).then(function () {
      C.closeDialog($("s-brand-dialog"));
      C.toast("品牌已删除");
      load();
    }).catch(function (err) {
      C.toast(err.message || "删除失败", true);
    });
  }

  function bind() {
    load();
    $("s-brand-search").addEventListener("input", C.debounce(render, 200));
    document.addEventListener("click", function (event) {
      var addBtn = event.target.closest("#s-brand-add, [data-brand-add]");
      if (addBtn) { event.preventDefault(); openAdd(); return; }
      var editBtn = event.target.closest("[data-edit]");
      if (editBtn) { event.preventDefault(); openEdit(Number(editBtn.getAttribute("data-edit"))); return; }
      if (event.target.closest("#s-brand-form [data-delete]")) { removeBrand(); return; }
      if (event.target.closest("#s-brand-form [data-close]")) C.closeDialog($("s-brand-dialog"));
    });
    $("s-brand-form").addEventListener("submit", submit);
    $("s-brand-form").elements.logo_url.addEventListener("input", function () {
      updatePreview(String(this.value || "").trim());
    });
    if (new URLSearchParams(location.search).get("new") === "1") openAdd();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind);
  else bind();
})();
