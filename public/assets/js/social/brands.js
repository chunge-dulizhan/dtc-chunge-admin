(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var listEl = document.getElementById("s-brand-list");
  var emptyEl = document.getElementById("s-brand-empty");
  var pagerEl = document.getElementById("s-brand-pager");
  var countEl = document.getElementById("s-brand-count");
  var searchEl = document.getElementById("s-brand-search");
  var statusEl = document.getElementById("s-brand-status");
  var dialog = document.getElementById("s-brand-dialog");
  var form = document.getElementById("s-brand-form");
  var dialogTitle = document.getElementById("s-brand-dialog-title");
  var dialogDesc = document.getElementById("s-brand-dialog-desc");
  var deleteBtn = form ? form.querySelector("[data-delete]") : null;
  var saveBtn = form ? form.querySelector("[data-save]") : null;
  var extractUrlEl = document.getElementById("s-brand-extract-url");
  var extractBtn = document.getElementById("s-brand-extract-btn");
  var extractStatusEl = document.getElementById("s-brand-extract-status");
  var docxInput = document.getElementById("s-brand-docx");
  var docxStatusEl = document.getElementById("s-brand-docx-status");
  var statsEl = document.getElementById("s-brand-dna-stats");
  var tabsEl = document.getElementById("s-brand-dna-tabs");
  var panelsEl = document.getElementById("s-brand-dna-panels");
  var importBtn = document.getElementById("s-brand-import");
  var importFile = document.getElementById("s-brand-import-file");
  var exportAllBtn = document.getElementById("s-brand-export-all");
  var exportCurrentBtn = document.getElementById("s-brand-export-current");
  var importDialog = document.getElementById("s-brand-import-dialog");
  var importPreviewEl = document.getElementById("s-brand-import-preview");
  var importTargetEl = document.getElementById("s-brand-import-target");
  var importModeEl = document.getElementById("s-brand-import-mode");
  var importStatusEl = document.getElementById("s-brand-import-status");
  if (!listEl || !form || !dialog) return;

  var SCHEMA = window.BRAND_DNA_SCHEMA || { modules: [], statuses: [], status_labels: {}, source_types: [], source_labels: {} };
  var MODULES = SCHEMA.modules || [];
  var TABS = MODULES.concat([{ key: "provenance", label: "来源管理", desc: "统一维护品牌资料来源；字段可关联多个来源，删除前会检查引用。", fields: [] }]);
  var STATUSES = SCHEMA.statuses || [];
  var STATUS_LABELS = SCHEMA.status_labels || {};
  var SOURCE_TYPES = SCHEMA.source_types || [];
  var SOURCE_LABELS = SCHEMA.source_labels || {};
  var DNA_MAP = {};
  MODULES.forEach(function (m) {
    (m.fields || []).forEach(function (f) {
      DNA_MAP[m.key + "." + f.key] = {
        module: m.key,
        moduleLabel: m.label,
        key: f.key,
        label: f.label,
        type: f.type,
        weight: f.weight,
        max: f.max,
        required: f.required,
        placeholder: f.placeholder,
        item_fields: f.item_fields,
        item_label: f.item_label,
        max_items: f.max_items,
      };
    });
  });

  var FIELDS = [
    "name", "official_url", "industry", "positioning", "brand_story", "target_audience",
    "tone", "keywords", "banned_words", "brand_colors", "social_accounts", "notes", "status",
    "source_url", "source_status", "source_fetched_at", "source_snapshot", "source_error",
  ];
  var LEGACY_TO_DNA = {
    name: "basic.name_cn",
    official_url: "basic.official_url",
    industry: "basic.industry",
    positioning: "positioning.positioning",
    brand_story: "basic.intro",
    target_audience: "audience.summary",
    tone: "voice.tone",
    keywords: "voice.keywords",
    banned_words: "voice.banned",
    brand_colors: "visual.primary_colors",
    social_accounts: "basic.social_accounts",
    notes: "basic.notes",
  };
  var EXTRACT_HINT = "仅读取官网首页与 About 页面，不抓取商品页，也不会自动保存。";
  var DOCX_HINT = "支持 .docx，自动识别「品牌名称：」「品牌故事」等字段，文件仅在浏览器本地解析。";

  var state = {
    q: "",
    status: "",
    page: 1,
    pageSize: 12,
    total: 0,
    editingId: null,
    dnaFields: {},
    sources: [],
    products: [],
    dnaStats: null,
    activeTab: "basic",
    items: [],
    importData: null,
    importPreview: null,
    importIndex: 0,
  };

  function defaultField() {
    return { value: "", status: "pending", source_ids: [], notes: "", verified_by: "", verified_at: "", updated_at: "" };
  }

  function getField(key) {
    if (!state.dnaFields[key]) state.dnaFields[key] = defaultField();
    return state.dnaFields[key];
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    return "src-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function splitArray(value) {
    if (Array.isArray(value)) return value;
    return String(value == null ? "" : value)
      .split(/[\n,，;；]+/)
      .map(function (v) { return v.trim(); })
      .filter(Boolean);
  }

  function displayValue(def, field) {
    var v = field ? field.value : "";
    if (def.type === "array") return (Array.isArray(v) ? v : splitArray(v)).join("\n");
    if (def.type === "object" || def.type === "repeatable" || def.type === "platform") {
      if (v && typeof v === "object") return JSON.stringify(v, null, 2);
      return v == null ? "" : String(v);
    }
    return v == null ? "" : String(v);
  }

  function normalizeValue(def, value) {
    if (def.type === "array") return splitArray(value);
    if (def.type === "repeatable") {
      if (Array.isArray(value)) return value;
      return [];
    }
    if (def.type === "platform") {
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    }
    if (def.type === "object") {
      if (value && typeof value === "object") return value;
      var s = String(value == null ? "" : value).trim();
      if (!s) return {};
      try {
        var parsed = JSON.parse(s);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : s;
      } catch (err) {
        return s;
      }
    }
    return String(value == null ? "" : value).trim();
  }

  function valueText(def, field) {
    if (!field) return "";
    if (def.type === "array") return (Array.isArray(field.value) ? field.value : splitArray(field.value)).join(", ");
    if (def.type === "repeatable") {
      if (!Array.isArray(field.value)) return "";
      return field.value.map(function (item) {
        return (def.item_fields || []).map(function (f) {
          var v = item[f.key];
          return v ? f.label + "：" + (Array.isArray(v) ? v.join("、") : v) : "";
        }).filter(Boolean).join("；");
      }).filter(Boolean).join(" | ");
    }
    if (def.type === "platform") {
      if (!field.value || typeof field.value !== "object") return "";
      return (def.item_fields || []).map(function (f) {
        var v = field.value[f.key];
        return v ? f.label + "：" + (Array.isArray(v) ? v.join("、") : v) : "";
      }).filter(Boolean).join("；");
    }
    if (def.type === "object") return field.value && typeof field.value === "object" ? JSON.stringify(field.value) : String(field.value || "");
    return String(field.value == null ? "" : field.value);
  }

  function toLocalInput(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 16);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }

  function formatDate(iso) {
    if (!iso) return "未更新";
    try {
      return C.fmtDate ? C.fmtDate(iso) : String(iso).slice(0, 10);
    } catch (err) {
      return String(iso).slice(0, 10);
    }
  }

  function sourceLabel(source) {
    var label = SOURCE_LABELS[source.source_type] || source.source_type || "其他";
    return (source.source_name || "未命名来源") + "（" + label + "）";
  }

  // ---------------- 卡片与列表 ----------------

  function brandCard(b) {
    var summary = String(b.positioning || b.brand_story || "").replace(/\s+/g, " ").slice(0, 90);
    var chips = [];
    if (b.tone) chips.push(b.tone);
    if (b.product_count) chips.push("关联产品 " + b.product_count);
    var st = b.dna_stats || {};
    var pct = b.completeness == null ? 0 : Number(b.completeness);
    var level = b.dna_level || st.level || 1;
    var statsLine = st.confirmed != null
      ? '<div class="s-dna-card-stats">' +
        '<span class="s-dna-level">L' + level + "</span>" +
        '<span>已确认 ' + st.confirmed + "</span>" +
        '<span>AI 建议 ' + (st.ai_suggested || 0) + "</span>" +
        '<span>待确认 ' + (st.pending || 0) + "</span>" +
        '<span>不适用 ' + (st.not_applicable || 0) + "</span>" +
        '<span class="s-dna-pct">已确认完成度 ' + pct + "%</span>" +
        "</div>"
      : "";
    return (
      '<button class="s-card" type="button" data-id="' + b.id + '">' +
      '<div class="s-card-top"><h3>' + C.esc(b.name) + "</h3>" +
      '<span class="s-tag">' + C.esc(b.industry || "未分类") + "</span></div>" +
      (summary ? "<p>" + C.esc(summary) + (summary.length >= 90 ? "…" : "") + "</p>" : '<p class="s-muted">暂无品牌定位</p>') +
      (chips.length
        ? '<div class="s-kw">' + chips.map(function (t) { return "<span>" + C.esc(t) + "</span>"; }).join("") + "</div>"
        : "") +
      statsLine +
      '<div class="s-card-foot"><span class="s-price">' + C.esc(b.status === "archived" ? "已归档" : "启用中") + "</span>" +
      "<span>更新 " + C.fmtDate(b.updated_at) + "</span></div>" +
      "</button>"
    );
  }

  function render(items) {
    if (!items.length) {
      listEl.innerHTML = "";
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    listEl.innerHTML = items.map(brandCard).join("");
  }

  function renderPager() {
    var totalPages = Math.max(1, Math.ceil(state.total / state.pageSize));
    if (state.total <= state.pageSize) {
      pagerEl.innerHTML = "";
      return;
    }
    var buttons = [];
    buttons.push('<button type="button" data-page="' + (state.page - 1) + '"' + (state.page <= 1 ? " disabled" : "") + ">上一页</button>");
    for (var i = 1; i <= totalPages; i++) {
      if (i === 1 || i === totalPages || Math.abs(i - state.page) <= 1) {
        buttons.push('<button type="button" data-page="' + i + '" class="' + (i === state.page ? "is-active" : "") + '">' + i + "</button>");
      } else if (Math.abs(i - state.page) === 2) {
        buttons.push("<button type=\"button\" disabled>…</button>");
      }
    }
    buttons.push('<button type="button" data-page="' + (state.page + 1) + '"' + (state.page >= totalPages ? " disabled" : "") + ">下一页</button>");
    pagerEl.innerHTML = buttons.join("");
  }

  function load() {
    var params = ["page=" + state.page, "page_size=" + state.pageSize];
    if (state.q) params.push("q=" + encodeURIComponent(state.q));
    if (state.status) params.push("status=" + encodeURIComponent(state.status));
    listEl.innerHTML = '<div class="s-skeleton">加载中…</div>';
    emptyEl.hidden = true;
    return C.api("/brands?" + params.join("&"))
      .then(function (data) {
        state.total = data.total;
        state.items = data.items || [];
        if (countEl) countEl.textContent = "共 " + data.total + " 个品牌";
        if (data.page > 1 && !(data.items || []).length) {
          state.page = 1;
          return load();
        }
        render(data.items || []);
        renderPager();
      })
      .catch(function (err) {
        listEl.innerHTML = "";
        emptyEl.hidden = false;
        C.toast(err.message || "加载失败", true);
      });
  }

  // ---------------- DNA 渲染 ----------------

  function renderStats(stats) {
    if (!statsEl) return;
    var s = stats || {};
    statsEl.innerHTML =
      '<div class="s-dna-level-badge"><b>L' + (s.level || 1) + "</b><span>" + C.esc(s.level_label || "L1 基础档案") + "</span></div>" +
      '<div class="s-dna-stat"><b>' + (s.confirmed || 0) + "</b><span>已确认</span></div>" +
      '<div class="s-dna-stat"><b>' + (s.ai_suggested || 0) + "</b><span>AI 建议</span></div>" +
      '<div class="s-dna-stat"><b>' + (s.pending || 0) + "</b><span>待确认</span></div>" +
      '<div class="s-dna-stat"><b>' + (s.not_applicable || 0) + "</b><span>不适用</span></div>" +
      '<div class="s-dna-completeness"><span>已确认完成度</span><b>' + (s.confirmed_completeness || 0) + "%</b>" +
      '<small>有效覆盖 ' + (s.effective_coverage || 0) + "%（AI 建议不计入）· 核心确认 " + (s.core_confirmed_score || 0) + "%</small></div>";
  }

  function renderTabs() {
    if (!tabsEl) return;
    tabsEl.innerHTML = TABS.map(function (m) {
      return '<button type="button" role="tab" data-tab="' + m.key + '" class="' + (state.activeTab === m.key ? "is-active" : "") + '">' + C.esc(m.label) + "</button>";
    }).join("");
  }

  function subFieldInput(def, sub, value, attr) {
    var v = Array.isArray(value) ? value.join("\n") : value == null ? "" : String(value);
    var attrs = ' ' + attr + '="' + C.esc(sub.key) + '" maxlength="' + (sub.max || 2000) + '"';
    if (sub.type === "text" || sub.type === "array") {
      return '<label class="s-dna-subfield"><span>' + C.esc(sub.label) + "</span><textarea rows=\"" + (sub.type === "array" ? 2 : 2) + "\"" + attrs + ' placeholder="' + C.esc(sub.type === "array" ? "每行一个" : "") + '">' + C.esc(v) + "</textarea></label>";
    }
    return '<label class="s-dna-subfield"><span>' + C.esc(sub.label) + "</span><input" + attrs + ' value="' + C.esc(v) + '"></label>';
  }

  function repeatableHtml(def, field) {
    var items = Array.isArray(field.value) ? field.value : [];
    var label = def.item_label || def.label;
    var body = items.map(function (item, index) {
      var subs = (def.item_fields || []).map(function (sub) {
        return subFieldInput(def, sub, item && item[sub.key], "data-item-part");
      }).join("");
      return '<div class="s-dna-repeat-item" data-repeat-item>' +
        '<div class="s-dna-repeat-head"><b>' + C.esc(label) + " " + (index + 1) + "</b>" +
        '<button class="btn btn-ghost btn-sm s-danger" type="button" data-remove-repeat="' + C.esc(def.key) + '" data-repeat-index="' + index + '">删除</button></div>' +
        '<div class="s-dna-subgrid">' + subs + "</div></div>";
    }).join("");
    return '<div class="s-dna-repeatable" data-repeatable="' + C.esc(def.key) + '">' +
      (body || '<p class="s-hint">暂无' + C.esc(label) + "，点击下方按钮添加。</p>") +
      '<button class="btn btn-ghost btn-sm" type="button" data-add-repeat="' + C.esc(def.key) + '">+ 添加' + C.esc(label) + "</button></div>";
  }

  function platformHtml(def, field) {
    var value = field.value && typeof field.value === "object" ? field.value : {};
    var subs = (def.item_fields || []).map(function (sub) {
      return subFieldInput(def, sub, value[sub.key], "data-platform-part");
    }).join("");
    return '<div class="s-dna-platform" data-platform="' + C.esc(def.key) + '"><div class="s-dna-subgrid">' + subs + "</div></div>";
  }

  function fieldHtml(key, def, field) {
    var input = "";
    if (def.type === "repeatable") {
      input = repeatableHtml(def, field);
    } else if (def.type === "platform") {
      input = platformHtml(def, field);
    } else {
      var value = displayValue(def, field);
      if (def.type === "text" || def.type === "object") {
        input = '<textarea rows="' + (def.type === "object" ? 5 : 3) + '" maxlength="' + (def.max || 4000) + '" data-dna-part="value" placeholder="' + C.esc(def.placeholder || "") + '">' + C.esc(value) + "</textarea>";
      } else if (def.type === "array") {
        input = '<textarea rows="3" maxlength="' + (def.max || 3000) + '" data-dna-part="value" placeholder="' + C.esc(def.placeholder || "每行一个") + '">' + C.esc(value) + "</textarea>";
      } else {
        input = '<input maxlength="' + (def.max || 500) + '" data-dna-part="value" value="' + C.esc(value) + '" placeholder="' + C.esc(def.placeholder || "") + '">';
      }
    }
    var sourceChecks = state.sources.length
      ? state.sources.map(function (s) {
          return '<label class="s-dna-source-check"><input type="checkbox" data-dna-part="source" value="' + C.esc(s.id) + '"' +
            ((field.source_ids || []).indexOf(s.id) >= 0 ? " checked" : "") + "> " + C.esc(sourceLabel(s)) + "</label>";
        }).join("")
      : '<span class="s-hint">暂无来源，请先在「来源管理」中添加。</span>';
    return (
      '<div class="s-dna-field" data-key="' + C.esc(key) + '">' +
      '<div class="s-dna-field-head"><h4>' + C.esc(def.label) + (def.weight >= 3 ? ' <em class="s-dna-core">核心</em>' : "") + "</h4>" +
      '<span class="s-hint">' + C.esc(def.type) + " · 权重 " + def.weight + "</span></div>" +
      input +
      '<div class="s-dna-meta">' +
      '<label>可信度<select data-dna-part="status">' +
      STATUSES.map(function (st) {
        return '<option value="' + st + '"' + (field.status === st ? " selected" : "") + ">" + C.esc(STATUS_LABELS[st] || st) + "</option>";
      }).join("") +
      "</select></label>" +
      '<label>确认人 / 记录<input data-dna-part="verified_by" maxlength="200" value="' + C.esc(field.verified_by || "") + '" placeholder="例如：品牌方邮件 / 张三"></label>' +
      '<label>确认时间<input type="datetime-local" data-dna-part="verified_at" value="' + C.esc(toLocalInput(field.verified_at)) + '"></label>' +
      '<label class="s-span-2">备注<input data-dna-part="notes" maxlength="2000" value="' + C.esc(field.notes || "") + '" placeholder="补充说明、待核实原因"></label>' +
      '<details class="s-dna-sources"><summary>关联来源（' + (field.source_ids || []).length + "）</summary>" + sourceChecks + "</details>" +
      '<span class="s-dna-updated">更新 ' + C.esc(formatDate(field.updated_at)) + "</span>" +
      "</div></div>"
    );
  }

  function sourceCard(source) {
    var typeOptions = SOURCE_TYPES.map(function (t) {
      return '<option value="' + t + '"' + (source.source_type === t ? " selected" : "") + ">" + C.esc(SOURCE_LABELS[t] || t) + "</option>";
    }).join("");
    return (
      '<div class="s-source-card" data-source-id="' + C.esc(source.id) + '">' +
      '<div class="s-source-row">' +
      "<label>来源类型<select data-source-part=\"source_type\">" + typeOptions + "</select></label>" +
      '<label>来源名称<input data-source-part="source_name" maxlength="200" value="' + C.esc(source.source_name || "") + '" placeholder="例如：品牌官网"></label>' +
      '<label class="s-span-2">来源链接<input data-source-part="source_url" maxlength="500" value="' + C.esc(source.source_url || "") + '" placeholder="https://"></label>' +
      '<label class="s-span-2">来源说明<input data-source-part="source_description" maxlength="1000" value="' + C.esc(source.source_description || "") + '"></label>' +
      '<label>采集时间<input type="date" data-source-part="collected_at" value="' + C.esc(String(source.collected_at || "").slice(0, 10)) + '"></label>' +
      '<label>核实时间<input type="date" data-source-part="verified_at" value="' + C.esc(String(source.verified_at || "").slice(0, 10)) + '"></label>' +
      '<label>核实人<input data-source-part="verified_by" maxlength="200" value="' + C.esc(source.verified_by || "") + '"></label>' +
      '<button class="btn btn-ghost btn-sm s-danger" type="button" data-remove-source="' + C.esc(source.id) + '">删除来源</button>' +
      "</div></div>"
    );
  }

  function productsHtml() {
    if (!state.products.length) {
      return '<div class="s-dna-products"><h4>关联产品</h4><p class="s-hint">暂无关联产品。保存品牌后，可在「产品资料」中把产品关联到本品牌。</p></div>';
    }
    return '<div class="s-dna-products"><h4>关联产品（Product Library）</h4>' +
      '<p class="s-hint">价格、材料、尺寸以产品资料为准，品牌全案不重复维护。</p><ul>' +
      state.products.map(function (p) {
        var price = p.price == null ? "价格待补充" : (p.currency || "USD") + " " + p.price;
        var facts = [p.series, p.materials, p.crafts].filter(Boolean).join(" · ");
        return '<li><a href="/member/app/social/products/?id=' + encodeURIComponent(p.id) + '">' + C.esc(p.title) + "</a><span>" + C.esc(price) + (facts ? " · " + C.esc(facts) : "") + "</span></li>";
      }).join("") +
      "</ul></div>";
  }

  function panelHtml(module) {
    var fields = (module.fields || []).map(function (f) {
      return fieldHtml(module.key + "." + f.key, f, getField(module.key + "." + f.key));
    }).join("");
    var extra = "";
    if (module.key === "product_system") extra += productsHtml();
    if (module.key === "provenance") {
      extra +=
        '<div class="s-dna-sources-manager"><div class="s-dna-sources-head"><h4>来源管理</h4>' +
        '<button class="btn btn-ghost btn-sm" type="button" data-add-source>添加来源</button></div>' +
        '<p class="s-hint">同一字段可关联多个来源；删除来源前会检查引用，仍有字段引用时会阻止删除。</p>' +
        (state.sources.length ? state.sources.map(sourceCard).join("") : '<p class="s-hint">暂无来源。</p>') +
        "</div>";
    }
    return '<section class="s-dna-panel" data-panel="' + module.key + '"' + (state.activeTab === module.key ? "" : " hidden") + ">" +
      '<p class="s-dna-module-desc">' + C.esc(module.desc || "") + "</p>" + fields + extra + "</section>";
  }

  function renderPanels() {
    if (!panelsEl) return;
    panelsEl.innerHTML = TABS.map(panelHtml).join("");
  }

  function renderDna() {
    renderStats(state.dnaStats);
    renderTabs();
    renderPanels();
  }

  function syncDnaFromDom() {
    if (!panelsEl) return;
    var fields = panelsEl.querySelectorAll(".s-dna-field[data-key]");
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      var key = el.getAttribute("data-key");
      var def = DNA_MAP[key];
      if (!def) continue;
      var field = getField(key);
      if (def.type === "repeatable") {
        var items = [];
        var itemEls = el.querySelectorAll("[data-repeat-item]");
        for (var r = 0; r < itemEls.length; r++) {
          var item = {};
          var parts = itemEls[r].querySelectorAll("[data-item-part]");
          for (var p = 0; p < parts.length; p++) {
            var subKey = parts[p].getAttribute("data-item-part");
            var subDef = (def.item_fields || []).filter(function (f) { return f.key === subKey; })[0];
            item[subKey] = subDef && subDef.type === "array" ? splitArray(parts[p].value) : parts[p].value.trim();
          }
          items.push(item);
        }
        field.value = items;
      } else if (def.type === "platform") {
        var obj = {};
        var pParts = el.querySelectorAll("[data-platform-part]");
        for (var q = 0; q < pParts.length; q++) {
          var pKey = pParts[q].getAttribute("data-platform-part");
          var pDef = (def.item_fields || []).filter(function (f) { return f.key === pKey; })[0];
          obj[pKey] = pDef && pDef.type === "array" ? splitArray(pParts[q].value) : pParts[q].value.trim();
        }
        field.value = obj;
      } else {
        var valueEl = el.querySelector('[data-dna-part="value"]');
        if (valueEl) field.value = normalizeValue(def, valueEl.value);
      }
      var statusEl2 = el.querySelector('[data-dna-part="status"]');
      if (statusEl2) field.status = statusEl2.value;
      var byEl = el.querySelector('[data-dna-part="verified_by"]');
      if (byEl) field.verified_by = byEl.value.trim();
      var atEl = el.querySelector('[data-dna-part="verified_at"]');
      if (atEl) field.verified_at = atEl.value ? new Date(atEl.value).toISOString() : "";
      var notesEl = el.querySelector('[data-dna-part="notes"]');
      if (notesEl) field.notes = notesEl.value.trim();
      var checks = el.querySelectorAll('[data-dna-part="source"]');
      var ids = [];
      for (var c = 0; c < checks.length; c++) {
        if (checks[c].checked) ids.push(checks[c].value);
      }
      field.source_ids = ids;
    }
    var cards = panelsEl.querySelectorAll(".s-source-card[data-source-id]");
    for (var j = 0; j < cards.length; j++) {
      var card = cards[j];
      var sid = card.getAttribute("data-source-id");
      var source = null;
      for (var k = 0; k < state.sources.length; k++) {
        if (state.sources[k].id === sid) { source = state.sources[k]; break; }
      }
      if (!source) continue;
      var parts = card.querySelectorAll("[data-source-part]");
      for (var p = 0; p < parts.length; p++) {
        var part = parts[p].getAttribute("data-source-part");
        source[part] = parts[p].value;
      }
    }
  }

  // ---------------- 表单填充与保存 ----------------

  function fillLegacy(item) {
    FIELDS.forEach(function (name) {
      var el = form.elements[name];
      if (!el) return;
      var value = item && item[name] != null ? item[name] : "";
      if (name === "status") value = value || "active";
      el.value = value;
    });
  }

  function fillDnaFromLegacy(item) {
    var fields = {};
    Object.keys(DNA_MAP).forEach(function (key) {
      fields[key] = defaultField();
    });
    Object.keys(LEGACY_TO_DNA).forEach(function (legacy) {
      var key = LEGACY_TO_DNA[legacy];
      if (!DNA_MAP[key] || !item || item[legacy] == null) return;
      var def = DNA_MAP[key];
      fields[key].value = normalizeValue(def, item[legacy]);
      fields[key].status = valueText(def, fields[key]) ? "pending" : "pending";
      fields[key].updated_at = item.updated_at || "";
    });
    return fields;
  }

  function fillForm(item, dna, sources, products) {
    form.reset();
    C.setAlert(form, "");
    fillLegacy(item);
    state.dnaFields = dna && dna.fields ? dna.fields : fillDnaFromLegacy(item);
    state.sources = sources || [];
    state.products = products || [];
    state.dnaStats = (dna && dna.stats) || (item && item.dna_stats) || null;
    state.activeTab = "basic";
    if (extractUrlEl) extractUrlEl.value = (item && item.official_url) || "";
    setExtractHint("");
    setDocxStatus("");
    updateSourcePreview();
    renderDna();
  }

  function openNew() {
    state.editingId = null;
    fillForm(null, null, [], []);
    dialogTitle.textContent = "添加品牌";
    dialogDesc.textContent = "按模块填品牌资料；每个字段可单独标记可信度、确认记录和来源。";
    deleteBtn.hidden = true;
    saveBtn.textContent = "保存";
    if (exportCurrentBtn) exportCurrentBtn.hidden = true;
    C.openDialog(dialog);
    setTimeout(function () {
      if (extractUrlEl) extractUrlEl.focus();
    }, 30);
  }

  function openEdit(id) {
    C.api("/brands/" + id)
      .then(function (data) {
        state.editingId = id;
        fillForm(data.item, data.dna, data.sources || [], data.products || []);
        dialogTitle.textContent = "编辑品牌";
        dialogDesc.textContent = "修改后会同步影响后续生成的选题、文案与画面提示词。";
        deleteBtn.hidden = false;
        saveBtn.textContent = "保存修改";
        if (exportCurrentBtn) exportCurrentBtn.hidden = false;
        C.openDialog(dialog);
      })
      .catch(function (err) {
        C.toast(err.message || "加载品牌失败", true);
      });
  }

  function collect() {
    syncDnaFromDom();
    var v = function (key) {
      var def = DNA_MAP[key];
      return def ? valueText(def, getField(key)).trim() : "";
    };
    var name = v("basic.name_cn");
    if (!name) {
      C.setAlert(form, "请填写品牌中文名称。");
      var nameInput = panelsEl ? panelsEl.querySelector('[data-key="basic.name_cn"] [data-dna-part="value"]') : null;
      if (nameInput) nameInput.focus();
      return null;
    }
    for (var i = 0; i < state.sources.length; i++) {
      var s = state.sources[i];
      if (!String(s.source_name || "").trim()) {
        C.setAlert(form, "请填写来源名称，或删除空白来源。");
        return null;
      }
      if (s.source_url && !/^https?:\/\//i.test(s.source_url)) {
        C.setAlert(form, "来源链接需以 http:// 或 https:// 开头。");
        return null;
      }
    }
    var confirmedMissing = [];
    Object.keys(state.dnaFields).forEach(function (key) {
      var def = DNA_MAP[key];
      var field = state.dnaFields[key];
      if (!def || !field || field.status !== "confirmed") return;
      if (!valueText(def, field).trim() || !field.verified_by || !field.verified_at || !(field.source_ids || []).length) {
        confirmedMissing.push(def.label);
      }
    });
    if (confirmedMissing.length) {
      C.setAlert(form, "以下字段标记为已确认，但缺少内容、确认记录、确认时间或来源：" + confirmedMissing.slice(0, 5).join("、"));
      return null;
    }
    var arrayText = function (key, sep) {
      var field = getField(key);
      return Array.isArray(field.value) ? field.value.join(sep) : String(field.value || "");
    };
    var payload = {
      name: name,
      official_url: v("basic.official_url"),
      industry: v("basic.industry"),
      positioning: v("positioning.positioning"),
      brand_story: v("basic.intro"),
      target_audience: v("audience.summary"),
      tone: v("voice.tone"),
      keywords: arrayText("voice.keywords", ", "),
      banned_words: v("voice.banned"),
      brand_colors: arrayText("visual.primary_colors", ", "),
      social_accounts: arrayText("basic.social_accounts", "\n"),
      notes: v("basic.notes"),
      status: C.formValue(form, "status") || "active",
      source_url: C.formValue(form, "source_url"),
      source_status: C.formValue(form, "source_status"),
      source_fetched_at: C.formValue(form, "source_fetched_at"),
      source_snapshot: C.formValue(form, "source_snapshot"),
      source_error: C.formValue(form, "source_error"),
      dna: { fields: state.dnaFields },
      sources: state.sources,
    };
    return payload;
  }

  // ---------------- 官网提取与 Word 导入 ----------------

  function setExtractHint(message, isError) {
    if (!extractStatusEl) return;
    extractStatusEl.textContent = message || EXTRACT_HINT;
    extractStatusEl.style.color = isError ? "#a3281f" : "";
  }

  function setDocxStatus(message, isError) {
    if (!docxStatusEl) return;
    docxStatusEl.textContent = message || DOCX_HINT;
    docxStatusEl.style.color = isError ? "#a3281f" : "";
  }

  function updateSourcePreview() {
    var box = document.getElementById("s-brand-source");
    var textEl = document.getElementById("s-brand-source-text");
    if (!box || !textEl) return;
    var snapshot = form.elements.source_snapshot ? form.elements.source_snapshot.value : "";
    textEl.textContent = snapshot || "";
    box.hidden = !snapshot;
    box.open = false;
  }

  function findOrCreateWebsiteSource(url) {
    if (!url) return "";
    for (var i = 0; i < state.sources.length; i++) {
      if (state.sources[i].source_type === "official_website" && state.sources[i].source_url === url) return state.sources[i].id;
    }
    var id = uuid();
    state.sources.push({
      id: id,
      source_type: "official_website",
      source_name: "品牌官网",
      source_url: url,
      source_description: "官网自动提取",
      collected_at: new Date().toISOString().slice(0, 10),
      verified_at: "",
      verified_by: "",
    });
    return id;
  }

  function setDnaValue(key, value, options) {
    var def = DNA_MAP[key];
    if (!def) return false;
    var field = getField(key);
    field.value = normalizeValue(def, value);
    field.status = (options && options.status) || (valueText(def, field) ? "pending" : "pending");
    field.notes = (options && options.notes) || field.notes || "";
    if (options && options.sourceId) {
      field.source_ids = (field.source_ids || []).concat([options.sourceId]).filter(function (v, i, arr) { return arr.indexOf(v) === i; });
    }
    field.updated_at = new Date().toISOString();
    return true;
  }

  function applyCandidates(candidates, warnings) {
    syncDnaFromDom();
    var url = extractUrlEl ? String(extractUrlEl.value || "").trim() : "";
    var sourceId = findOrCreateWebsiteSource(url);
    var filled = 0;
    Object.keys(candidates || {}).forEach(function (legacyKey) {
      var dnaKey = LEGACY_TO_DNA[legacyKey];
      if (!dnaKey) return;
      var value = candidates[legacyKey];
      if (value == null || !String(value).trim()) return;
      var def = DNA_MAP[dnaKey];
      var field = getField(dnaKey);
      field.value = normalizeValue(def, value);
      field.status = "pending";
      field.notes = "官网提取，待核实";
      if (sourceId) {
        field.source_ids = (field.source_ids || []).concat([sourceId]).filter(function (v, i, arr) { return arr.indexOf(v) === i; });
      }
      field.updated_at = new Date().toISOString();
      filled++;
    });
    if (extractUrlEl && candidates.official_url) extractUrlEl.value = candidates.official_url;
    fillLegacy({
      name: candidates.name,
      official_url: candidates.official_url || url,
      industry: candidates.industry,
      positioning: candidates.positioning,
      brand_story: candidates.brand_story,
      target_audience: candidates.target_audience,
      tone: candidates.tone,
      keywords: candidates.keywords,
      banned_words: candidates.banned_words,
      brand_colors: candidates.brand_colors,
      social_accounts: candidates.social_accounts,
      notes: candidates.notes,
    });
    renderDna();
    var hint = filled ? "已填入 " + filled + " 个字段（待核实），请核对后保存。" : "未提取到可用字段，请手动填写。";
    if (warnings && warnings.length) hint += " " + warnings[0] + (warnings.length > 1 ? "（另有 " + (warnings.length - 1) + " 条提示）" : "");
    setExtractHint(hint, !filled);
    updateSourcePreview();
    C.toast(filled ? "已填入 " + filled + " 个字段" : "未提取到可用字段", !filled);
  }

  function extract() {
    var url = extractUrlEl ? String(extractUrlEl.value || "").trim() : "";
    if (!url) {
      C.toast("请先填写品牌官网链接", true);
      if (extractUrlEl) extractUrlEl.focus();
      return;
    }
    extractBtn.disabled = true;
    var original = extractBtn.textContent;
    extractBtn.textContent = "提取中…";
    setExtractHint("正在读取官网首页与 About 页面…");
    C.api("/brands/extract", { method: "POST", body: { url: url } })
      .then(function (data) {
        applyCandidates(data.candidates || {}, data.warnings || []);
        if (data.blocked) {
          setExtractHint((data.warnings && data.warnings[0]) || "目标网站限制了自动访问，请手动填写。", true);
        }
      })
      .catch(function (err) {
        setExtractHint(err.message || "提取失败，请手动填写。", true);
        C.toast(err.message || "提取失败", true);
      })
      .then(function () {
        extractBtn.disabled = false;
        extractBtn.textContent = original;
      });
  }

  var DOCX_LABELS = {
    "品牌名称": "name", "品牌名": "name", "名称": "name", name: "name", brandname: "name",
    "所属行业": "industry", "行业": "industry", "分类": "industry", industry: "industry",
    "品牌定位": "positioning", "定位": "positioning", positioning: "positioning",
    "品牌故事": "brand_story", "品牌介绍": "brand_story", "品牌简介": "brand_story", "故事": "brand_story",
    brandstory: "brand_story", story: "brand_story",
    "目标受众": "target_audience", "受众": "target_audience", targetaudience: "target_audience",
    "品牌语气": "tone", "语气": "tone", "调性": "tone", tone: "tone",
    "品牌关键词": "keywords", "关键词": "keywords", "关键字": "keywords", keywords: "keywords",
    "禁用词": "banned_words", "违禁词": "banned_words", "品牌禁用词": "banned_words", bannedwords: "banned_words",
    "品牌色": "brand_colors", "品牌颜色": "brand_colors", "颜色": "brand_colors",
    brandcolors: "brand_colors", colors: "brand_colors",
    "社媒账号": "social_accounts", "社交媒体": "social_accounts", "社交账号": "social_accounts",
    socialaccounts: "social_accounts",
    "官网": "official_url", "官网链接": "official_url", "品牌官网": "official_url",
    officialurl: "official_url", website: "official_url", url: "official_url",
    "补充备注": "notes", "备注": "notes", notes: "notes",
  };
  var DOCX_SECTIONS = {
    "品牌故事": "brand_story", "品牌介绍": "brand_story", "品牌简介": "brand_story",
    "品牌定位": "positioning", "目标受众": "target_audience", "品牌语气": "tone",
    "品牌关键词": "keywords", "禁用词": "banned_words", "社媒账号": "social_accounts",
    "补充备注": "notes", "备注": "notes",
  };

  function docxKey(label) {
    return String(label || "").replace(/[：:]\s*$/, "").replace(/\s+/g, "").toLowerCase();
  }

  function docxField(label) {
    return DOCX_LABELS[docxKey(label)] || "";
  }

  function parseBrandDocxHtml(html) {
    var doc = new DOMParser().parseFromString(html || "", "text/html");
    var fields = {};
    var warnings = [];
    var tables = doc.querySelectorAll("table");

    for (var ti = 0; ti < tables.length; ti++) {
      var rows = [];
      var trs = tables[ti].querySelectorAll("tr");
      for (var ri = 0; ri < trs.length; ri++) {
        var cells = [];
        var tds = trs[ri].querySelectorAll("th,td");
        for (var ci = 0; ci < tds.length; ci++) cells.push(tds[ci].textContent.replace(/\s+/g, " ").trim());
        if (cells.join("")) rows.push(cells);
      }
      if (!rows.length) continue;

      var kvRows = rows.filter(function (r) { return r.length >= 2 && docxField(r[0]); });
      if (kvRows.length) {
        kvRows.forEach(function (r) {
          var f = docxField(r[0]);
          if (f && r[1] && !fields[f]) fields[f] = r.slice(1).join(" ").trim();
        });
        continue;
      }

      var header = rows[0].map(docxField);
      if (header.filter(Boolean).length >= 2) {
        var dataRows = rows.slice(1).filter(function (r) { return r.join(""); });
        if (dataRows.length) {
          header.forEach(function (f, i) {
            if (f && dataRows[0][i] && !fields[f]) fields[f] = dataRows[0][i];
          });
        }
      }
    }

    var blocks = doc.querySelectorAll("h1,h2,h3,h4,p,li");
    var section = "";
    var buffer = [];
    function flush() {
      if (section && buffer.length && !fields[section]) {
        fields[section] = buffer.join("\n").trim();
      }
      buffer = [];
    }
    for (var bi = 0; bi < blocks.length; bi++) {
      var text = blocks[bi].textContent.replace(/\s+/g, " ").trim();
      if (!text) continue;
      var kv = text.match(/^([^：:]{1,20})[：:]\s*([\s\S]+)$/);
      if (kv) {
        var f = docxField(kv[1]);
        if (f) {
          flush();
          section = "";
          if (!fields[f]) fields[f] = kv[2].trim();
          continue;
        }
      }
      var secField = DOCX_SECTIONS[docxKey(text)] || "";
      if (secField) {
        flush();
        section = secField;
        continue;
      }
      if (section) buffer.push(text);
    }
    flush();

    var handled = Object.keys(fields).length > 0;
    var bodyText = doc.body ? doc.body.textContent.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim() : "";
    if (!handled && bodyText) {
      var lines = bodyText.split(/\n/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (lines[0] && lines[0].length <= 60 && !docxField(lines[0].split(/[：:]/)[0])) fields.name = lines[0];
      fields.brand_story = bodyText.slice(0, 20000);
      warnings.push("未识别到字段标签，已将全文放入品牌故事。");
    }

    return { fields: fields, warnings: warnings };
  }

  function applyDocxFields(raw) {
    syncDnaFromDom();
    var count = 0;
    Object.keys(raw || {}).forEach(function (legacyKey) {
      var dnaKey = LEGACY_TO_DNA[legacyKey];
      if (!dnaKey) return;
      var value = raw[legacyKey];
      if (value == null || !String(value).trim()) return;
      var def = DNA_MAP[dnaKey];
      var field = getField(dnaKey);
      field.value = normalizeValue(def, value);
      field.status = "pending";
      field.notes = "Word 导入，待核实";
      field.updated_at = new Date().toISOString();
      count++;
    });
    if (extractUrlEl && raw.official_url) extractUrlEl.value = String(raw.official_url).trim();
    renderDna();
    return count;
  }

  function importDocx(file) {
    if (!/\.docx$/i.test(file.name)) {
      setDocxStatus("请选择 .docx 文件（.doc 请先另存为 .docx）", true);
      C.toast("请选择 .docx 文件（.doc 请先另存为 .docx）", true);
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      setDocxStatus("文件超过 8MB，请精简后再导入", true);
      C.toast("文件超过 8MB，请精简后再导入", true);
      return;
    }
    if (!window.mammoth || typeof window.mammoth.convertToHtml !== "function") {
      setDocxStatus("Word 解析组件加载失败，请刷新页面重试", true);
      C.toast("Word 解析组件加载失败，请刷新页面重试", true);
      return;
    }
    setDocxStatus("正在解析 Word 文件…");
    var reader = new FileReader();
    reader.onload = function () {
      window.mammoth
        .convertToHtml({ arrayBuffer: reader.result })
        .then(function (result) {
          var parsed = parseBrandDocxHtml(result.value || "");
          var count = applyDocxFields(parsed.fields);
          if (!count) {
            setDocxStatus("未识别到可用内容，请检查文档格式或手动填写", true);
            C.toast("未识别到可用内容，请检查文档格式或手动填写", true);
            return;
          }
          var msg = "已填入 " + count + " 个字段（待核实），请核对后保存";
          if (parsed.warnings.length) msg += "；" + parsed.warnings[0];
          setDocxStatus(msg);
          C.toast(msg);
        })
        .catch(function () {
          setDocxStatus("Word 解析失败，请确认文件未损坏", true);
          C.toast("Word 解析失败，请确认文件未损坏", true);
        });
    };
    reader.onerror = function () {
      setDocxStatus("读取文件失败，请重试", true);
      C.toast("读取文件失败，请重试", true);
    };
    reader.readAsArrayBuffer(file);
  }

  // ---------------- JSON 导入 / 导出 ----------------

  function downloadJson(filename, data) {
    var blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function exportBrands(ids) {
    var path = "/brands/export" + (ids ? "?ids=" + encodeURIComponent(ids) : "");
    C.api(path)
      .then(function (data) {
        if (!data || !data.brands || !data.brands.length) {
          C.toast("没有可导出的品牌", true);
          return;
        }
        var stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
        downloadJson("brand-dna-" + stamp + ".json", data);
        C.toast("已导出 " + data.brands.length + " 个品牌");
      })
      .catch(function (err) {
        C.toast(err.message || "导出失败", true);
      });
  }

  function fillImportTargets(brand) {
    if (!importTargetEl) return;
    var options = ['<option value="new">新建品牌</option>'];
    state.items.forEach(function (item) {
      options.push('<option value="' + C.esc(item.id) + '">' + C.esc(item.name) + "</option>");
    });
    importTargetEl.innerHTML = options.join("");
    if (brand && brand.matched_brand_id) importTargetEl.value = String(brand.matched_brand_id);
  }

  function renderImportPreview() {
    if (!importPreviewEl || !state.importPreview) return;
    var brands = state.importPreview.brands || [];
    if (!brands.length) {
      importPreviewEl.innerHTML = '<div class="s-form-alert">未识别到可导入的品牌数据。</div>';
      return;
    }
    if (state.importIndex >= brands.length) state.importIndex = 0;
    var brand = brands[state.importIndex];
    var indexOptions = brands.map(function (b, i) {
      return '<option value="' + i + '"' + (i === state.importIndex ? " selected" : "") + ">" + C.esc(b.name || "品牌 " + (i + 1)) + "</option>";
    }).join("");
    var statuses = brand.status_counts || {};
    var modules = (brand.modules_recognized || []).join("、") || "无";
    var warnings = (brand.warnings || []).concat(state.importPreview.errors || []);
    var errors = brand.errors || [];
    importPreviewEl.innerHTML =
      '<div class="s-import-preview">' +
      '<div class="s-import-preview-head">' +
      '<label class="s-field"><span>选择要导入的品牌</span><select id="s-brand-import-index">' + indexOptions + "</select></label>" +
      '<span class="s-import-level">' + C.esc(brand.level_label || "") + "</span></div>" +
      '<div class="s-import-grid">' +
      '<div><b>' + (brand.field_count || 0) + "</b><span>识别字段</span></div>" +
      '<div><b>' + (statuses.confirmed || 0) + "</b><span>已确认</span></div>" +
      '<div><b>' + (statuses.ai_suggested || 0) + "</b><span>AI 建议</span></div>" +
      '<div><b>' + (statuses.pending || 0) + "</b><span>待确认</span></div>" +
      '<div><b>' + (brand.sources_count || 0) + "</b><span>来源</span></div>" +
      "</div>" +
      '<p class="s-hint">识别模块：' + C.esc(modules) + "</p>" +
      (brand.missing_core && brand.missing_core.length ? '<p class="s-hint">核心待补充：' + C.esc(brand.missing_core.slice(0, 8).join("、")) + "</p>" : "") +
      (brand.unmapped && brand.unmapped.length ? '<p class="s-hint">未识别字段：' + C.esc(brand.unmapped.slice(0, 8).join("、")) + "</p>" : "") +
      (warnings.length ? '<details class="s-import-notes" open><summary>提示（' + warnings.length + "）</summary><ul>" + warnings.map(function (w) { return "<li>" + C.esc(w) + "</li>"; }).join("") + "</ul></details>" : "") +
      (errors.length ? '<div class="s-form-alert">' + errors.map(C.esc).join("<br>") + "</div>" : "") +
      "</div>";
    fillImportTargets(brand);
  }

  function openImportPreview(data) {
    C.api("/brands/import/preview", {
      method: "POST",
      body: { data: data, default_status: importStatusEl ? importStatusEl.value : "ai_suggested" },
    })
      .then(function (preview) {
        state.importData = data;
        state.importPreview = preview;
        state.importIndex = 0;
        renderImportPreview();
        C.openDialog(importDialog);
      })
      .catch(function (err) {
        C.toast(err.message || "导入预览失败", true);
      });
  }

  function commitImport() {
    if (!state.importData || !state.importPreview) return;
    var btn = document.getElementById("s-brand-import-commit");
    if (btn) btn.disabled = true;
    C.api("/brands/import", {
      method: "POST",
      body: {
        data: state.importData,
        target: importTargetEl ? importTargetEl.value : "new",
        mode: importModeEl ? importModeEl.value : "merge",
        default_status: importStatusEl ? importStatusEl.value : "ai_suggested",
        brand_index: state.importIndex,
      },
    })
      .then(function (data) {
        C.closeDialog(importDialog);
        C.toast("导入完成：更新 " + (data.updated || 0) + " 个字段，跳过 " + (data.skipped || 0) + " 个已有字段");
        state.page = 1;
        return load();
      })
      .catch(function (err) {
        C.toast(err.message || "导入失败", true);
      })
      .then(function () {
        if (btn) btn.disabled = false;
      });
  }

  // ---------------- 事件绑定 ----------------

  if (tabsEl) {
    tabsEl.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-tab]");
      if (!btn) return;
      syncDnaFromDom();
      state.activeTab = btn.getAttribute("data-tab");
      renderTabs();
      renderPanels();
    });
  }

  if (panelsEl) {
    panelsEl.addEventListener("click", function (e) {
      var addRepeat = e.target.closest("[data-add-repeat]");
      if (addRepeat) {
        syncDnaFromDom();
        var repeatKey = addRepeat.getAttribute("data-add-repeat");
        var repeatDef = DNA_MAP[repeatKey];
        var repeatField = getField(repeatKey);
        var current = Array.isArray(repeatField.value) ? repeatField.value : [];
        if (repeatDef && current.length < (repeatDef.max_items || 20)) {
          current.push({});
          repeatField.value = current;
        }
        renderPanels();
        return;
      }
      var removeRepeat = e.target.closest("[data-remove-repeat]");
      if (removeRepeat) {
        syncDnaFromDom();
        var removeKey = removeRepeat.getAttribute("data-remove-repeat");
        var removeIndex = parseInt(removeRepeat.getAttribute("data-repeat-index"), 10);
        var removeField = getField(removeKey);
        if (Array.isArray(removeField.value)) removeField.value.splice(removeIndex, 1);
        renderPanels();
        return;
      }
      var add = e.target.closest("[data-add-source]");
      if (add) {
        syncDnaFromDom();
        state.sources.push({
          id: uuid(),
          source_type: "brand_input",
          source_name: "",
          source_url: "",
          source_description: "",
          collected_at: new Date().toISOString().slice(0, 10),
          verified_at: "",
          verified_by: "",
        });
        renderPanels();
        var inputs = panelsEl.querySelectorAll('[data-source-part="source_name"]');
        if (inputs.length) inputs[inputs.length - 1].focus();
        return;
      }
      var remove = e.target.closest("[data-remove-source]");
      if (remove) {
        var sid = remove.getAttribute("data-remove-source");
        syncDnaFromDom();
        var refs = [];
        Object.keys(state.dnaFields).forEach(function (key) {
          var field = state.dnaFields[key];
          if (field && (field.source_ids || []).indexOf(sid) >= 0) refs.push((DNA_MAP[key] && DNA_MAP[key].label) || key);
        });
        if (refs.length) {
          window.alert("该来源仍被以下字段引用，请先解除关联后再删除：\n" + refs.join("、"));
          return;
        }
        state.sources = state.sources.filter(function (s) { return s.id !== sid; });
        renderPanels();
      }
    });
  }

  if (searchEl) {
    searchEl.addEventListener("input", C.debounce(function () {
      state.q = searchEl.value.trim();
      state.page = 1;
      load();
    }, 280));
  }
  if (statusEl) {
    statusEl.addEventListener("change", function () {
      state.status = statusEl.value;
      state.page = 1;
      load();
    });
  }
  if (listEl) {
    listEl.addEventListener("click", function (e) {
      var card = e.target.closest("[data-id]");
      if (card) openEdit(card.getAttribute("data-id"));
    });
  }
  if (pagerEl) {
    pagerEl.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-page]");
      if (!btn || btn.disabled) return;
      var page = parseInt(btn.getAttribute("data-page"), 10);
      if (!page || page === state.page) return;
      state.page = page;
      load();
    });
  }
  if (extractBtn) extractBtn.addEventListener("click", extract);
  if (docxInput) {
    docxInput.addEventListener("change", function () {
      var file = docxInput.files && docxInput.files[0];
      docxInput.value = "";
      if (file) importDocx(file);
    });
  }

  if (importBtn && importFile) {
    importBtn.addEventListener("click", function () {
      importFile.click();
    });
    importFile.addEventListener("change", function () {
      var file = importFile.files && importFile.files[0];
      importFile.value = "";
      if (!file) return;
      if (file.size > 512 * 1024) {
        C.toast("JSON 文件超过 512KB，请精简后再导入", true);
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        var data = null;
        try {
          data = JSON.parse(String(reader.result || ""));
        } catch (err) {
          C.toast("JSON 格式不正确，请检查文件内容", true);
          return;
        }
        openImportPreview(data);
      };
      reader.onerror = function () {
        C.toast("读取文件失败，请重试", true);
      };
      reader.readAsText(file);
    });
  }

  if (exportAllBtn) exportAllBtn.addEventListener("click", function () { exportBrands(""); });
  if (exportCurrentBtn) {
    exportCurrentBtn.addEventListener("click", function () {
      if (state.editingId) exportBrands(String(state.editingId));
    });
  }

  if (importPreviewEl) {
    importPreviewEl.addEventListener("change", function (e) {
      if (e.target && e.target.id === "s-brand-import-index") {
        state.importIndex = parseInt(e.target.value, 10) || 0;
        renderImportPreview();
      }
    });
  }

  ["s-brand-import-close", "s-brand-import-cancel"].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.addEventListener("click", function () { C.closeDialog(importDialog); });
  });
  var importCommitBtn = document.getElementById("s-brand-import-commit");
  if (importCommitBtn) importCommitBtn.addEventListener("click", commitImport);

  var addBrandBtn = document.getElementById("s-brand-add");
  if (addBrandBtn) addBrandBtn.addEventListener("click", openNew);
  document.querySelectorAll("[data-brand-add]").forEach(function (btn) {
    btn.addEventListener("click", openNew);
  });
  if (dialog) {
    dialog.querySelectorAll("[data-close]").forEach(function (btn) {
      btn.addEventListener("click", function () { C.closeDialog(dialog); });
    });
    dialog.addEventListener("click", function (event) {
      if (event.target === dialog) C.closeDialog(dialog);
    });
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    C.setAlert(form, "");
    var payload = collect();
    if (!payload) return;
    saveBtn.disabled = true;
    var original = saveBtn.textContent;
    saveBtn.textContent = "保存中…";
    var req = state.editingId
      ? C.api("/brands/" + state.editingId, { method: "PATCH", body: payload })
      : C.api("/brands", { method: "POST", body: payload });
    req
      .then(function () {
        C.closeDialog(dialog);
        C.toast(state.editingId ? "品牌已更新" : "品牌已创建");
        return load();
      })
      .catch(function (err) {
        C.setAlert(form, err.message || "保存失败，请稍后重试。");
      })
      .then(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = original;
      });
  });

  if (deleteBtn) {
    deleteBtn.addEventListener("click", function () {
      if (!state.editingId) return;
      if (!window.confirm("确定删除这个品牌吗？删除后不可恢复。")) return;
      deleteBtn.disabled = true;
      C.api("/brands/" + state.editingId, { method: "DELETE" })
        .then(function () {
          C.closeDialog(dialog);
          C.toast("品牌已删除");
          state.page = 1;
          return load();
        })
        .catch(function (err) {
          C.toast(err.message || "删除失败", true);
        })
        .then(function () {
          deleteBtn.disabled = false;
        });
    });
  }

  load().then(function () {
    var params = new URLSearchParams(location.search);
    var opened = false;
    if (params.get("new") === "1") {
      openNew();
      opened = true;
    }
    var openId = params.get("open") || params.get("id");
    if (openId && /^\d+$/.test(openId)) {
      openEdit(openId);
      opened = true;
    }
    if (opened) {
      params.delete("new");
      params.delete("open");
      params.delete("id");
      var qs = params.toString();
      history.replaceState(null, "", location.pathname + (qs ? "?" + qs : ""));
    }
  });
})();
