/* 社媒工作台 · 产品资料管理 */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var listEl = document.getElementById("s-product-list");
  var emptyEl = document.getElementById("s-product-empty");
  var pagerEl = document.getElementById("s-product-pager");
  var countEl = document.getElementById("s-product-count");
  var searchEl = document.getElementById("s-product-search");
  var categoryEl = document.getElementById("s-product-category");
  var dialog = document.getElementById("s-product-dialog");
  var form = document.getElementById("s-product-form");
  var dialogTitle = document.getElementById("s-product-dialog-title");
  var dialogDesc = document.getElementById("s-product-dialog-desc");
  var deleteBtn = form ? form.querySelector("[data-delete]") : null;
  var saveBtn = form ? form.querySelector("[data-save]") : null;
  var datalistEl = document.getElementById("s-category-options");
  var brandSelect = document.getElementById("s-product-brand");
  var toImageEl = document.getElementById("s-product-to-image");
  var toVideoEl = document.getElementById("s-product-to-video");
  var docxInput = document.getElementById("s-product-docx");
  var docxStatusEl = document.getElementById("s-product-docx-status");
  var jsonInput = document.getElementById("s-product-json");
  var DOCX_HINT = "支持 .docx，自动识别「产品名称：」等字段，文件仅在浏览器本地解析。";
  if (!listEl || !form || !dialog) return;

  var state = { q: "", category: "", page: 1, pageSize: 12, total: 0, editingId: null };

  function currencyText(p) {
    if (p.price == null) return "未填写价格";
    return (p.currency || "USD") + " " + Number(p.price).toFixed(2);
  }

  function render(items) {
    if (!items.length) {
      listEl.innerHTML = "";
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    listEl.innerHTML = items
      .map(function (p) {
        var kw = String(p.keywords || "")
          .split(/[,，]/)
          .map(function (s) {
            return s.trim();
          })
          .filter(Boolean)
          .slice(0, 4);
        var summary = String(p.description || p.selling_points || "").slice(0, 90);
        var chips = p.brand_title ? ["品牌：" + p.brand_title] : [];
        kw.forEach(function (k) { chips.push(k); });
        return (
          '<button class="s-card" type="button" data-id="' + p.id + '">' +
          '<div class="s-card-top"><h3>' + C.esc(p.title) + "</h3>" +
          '<span class="s-tag">' + C.esc(p.category || "未分类") + "</span></div>" +
          (summary ? "<p>" + C.esc(summary) + (summary.length >= 90 ? "…" : "") + "</p>" : '<p class="s-muted">暂无产品描述</p>') +
          (chips.length ? '<div class="s-kw">' + chips.map(function (k) { return "<span>" + C.esc(k) + "</span>"; }).join("") + "</div>" : "") +
          '<div class="s-card-foot"><span class="s-price">' + C.esc(currencyText(p)) + "</span>" +
          "<span>更新 " + C.fmtDate(p.updated_at) + "</span></div>" +
          "</button>"
        );
      })
      .join("");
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

  function syncCategories(categories) {
    var current = categoryEl.value;
    categoryEl.innerHTML = '<option value="">全部分类</option>' + categories
      .map(function (c) {
        return '<option value="' + C.esc(c) + '">' + C.esc(c) + "</option>";
      })
      .join("");
    categoryEl.value = categories.indexOf(current) >= 0 ? current : "";
    if (datalistEl) {
      datalistEl.innerHTML = categories
        .map(function (c) {
          return '<option value="' + C.esc(c) + '"></option>';
        })
        .join("");
    }
  }

  function loadBrands() {
    if (!brandSelect) return Promise.resolve();
    return C.api("/brands?page_size=50&status=active")
      .then(function (data) {
        var current = brandSelect.value;
        brandSelect.innerHTML =
          '<option value="">不关联品牌</option>' +
          (data.items || [])
            .map(function (b) {
              return '<option value="' + b.id + '">' + C.esc(b.name) + "</option>";
            })
            .join("");
        brandSelect.value = current;
      })
      .catch(function () {
        /* 品牌加载失败不影响产品编辑 */
      });
  }

  function load() {
    var params = ["page=" + state.page, "page_size=" + state.pageSize];
    if (state.q) params.push("q=" + encodeURIComponent(state.q));
    if (state.category) params.push("category=" + encodeURIComponent(state.category));
    listEl.innerHTML = '<div class="s-skeleton">加载中…</div>';
    emptyEl.hidden = true;
    return C.api("/products?" + params.join("&"))
      .then(function (data) {
        state.total = data.total;
        if (countEl) countEl.textContent = "共 " + data.total + " 个产品";
        if (data.page > 1 && !(data.items || []).length) {
          state.page = 1;
          return load();
        }
        render(data.items || []);
        renderPager();
        syncCategories(data.categories || []);
      })
      .catch(function (err) {
        listEl.innerHTML = "";
        emptyEl.hidden = false;
        C.toast(err.message || "加载失败", true);
      });
  }

  function fillForm(p) {
    form.reset();
    C.setAlert(form, "");
    var fields = ["title", "category", "series", "materials", "crafts", "dimensions", "weight", "price", "currency", "product_url", "target_market", "target_customer", "target_audience", "keywords", "selling_points", "description", "notes"];
    fields.forEach(function (name) {
      var el = form.elements[name];
      if (!el) return;
      var value = p && p[name] != null ? p[name] : name === "currency" ? "USD" : "";
      el.value = value;
    });
    if (brandSelect) brandSelect.value = p && p.brand_id ? String(p.brand_id) : "";
    setDocxStatus("");
  }

  // ---- Word(.docx) 导入：浏览器本地解析，不上传服务器 ----
  function setDocxStatus(message, isError) {
    if (!docxStatusEl) return;
    docxStatusEl.textContent = message || DOCX_HINT;
    docxStatusEl.style.color = isError ? "#a3281f" : "";
  }

  var DOCX_LABELS = {
    "产品名称": "title", "产品名": "title", "品名": "title", "名称": "title",
    title: "title", productname: "title", name: "title",
    "产品分类": "category", "分类": "category", category: "category",
    "产品描述": "description", "产品介绍": "description", "描述": "description", "简介": "description",
    description: "description", productdescription: "description",
    "核心卖点": "selling_points", "产品卖点": "selling_points", "卖点": "selling_points",
    sellingpoints: "selling_points", sellingpoint: "selling_points",
    "目标客户": "target_customer", "目标顾客": "target_customer", targetcustomer: "target_customer",
    "目标受众": "target_audience", "受众": "target_audience", targetaudience: "target_audience",
    "目标市场": "target_market", "市场": "target_market", targetmarket: "target_market",
    "关键词": "keywords", "关键字": "keywords", "产品关键词": "keywords", keywords: "keywords", keyword: "keywords",
    "产品价格": "price", "价格": "price", price: "price",
    "币种": "currency", "货币": "currency", currency: "currency",
    "产品链接": "product_url", "链接": "product_url", "官网": "product_url",
    producturl: "product_url", url: "product_url", link: "product_url",
    "补充备注": "notes", "备注": "notes", notes: "notes", remark: "notes",
  };

  function docxField(label) {
    var key = String(label || "").replace(/[：:]\s*$/, "").replace(/\s+/g, "").toLowerCase();
    return DOCX_LABELS[key] || "";
  }

  function docxCurrency(value) {
    var t = String(value || "").toUpperCase();
    if (/USD|美元|\$/.test(t)) return "USD";
    if (/CNY|RMB|人民币|￥|¥/.test(t)) return "CNY";
    if (/EUR|欧元|€/.test(t)) return "EUR";
    if (/GBP|英镑|£/.test(t)) return "GBP";
    return "";
  }

  function parseDocxHtml(html) {
    var doc = new DOMParser().parseFromString(html || "", "text/html");
    var fields = {};
    var warnings = [];
    var tables = doc.querySelectorAll("table");
    var handled = false;

    for (var ti = 0; ti < tables.length && !handled; ti++) {
      var rows = [];
      var trs = tables[ti].querySelectorAll("tr");
      for (var ri = 0; ri < trs.length; ri++) {
        var cells = [];
        var tds = trs[ri].querySelectorAll("th,td");
        for (var ci = 0; ci < tds.length; ci++) cells.push(tds[ci].textContent.replace(/\s+/g, " ").trim());
        if (cells.join("")) rows.push(cells);
      }
      if (!rows.length) continue;

      // 键值表：每行两列，左列是字段名
      var kvRows = rows.filter(function (r) { return r.length >= 2 && docxField(r[0]); });
      if (kvRows.length >= 2) {
        kvRows.forEach(function (r) {
          var f = docxField(r[0]);
          if (f && r[1]) fields[f] = r.slice(1).join(" ").trim();
        });
        handled = Object.keys(fields).length > 0;
        continue;
      }

      // 表头 + 数据行：一行一个商品，首版只取第一行
      var header = rows[0].map(docxField);
      if (header.filter(Boolean).length >= 2) {
        var dataRows = rows.slice(1).filter(function (r) { return r.join(""); });
        if (dataRows.length) {
          header.forEach(function (f, i) {
            if (f && dataRows[0][i]) fields[f] = dataRows[0][i];
          });
          if (dataRows.length > 1) warnings.push("检测到 " + dataRows.length + " 行商品，当前仅导入第一行。");
          handled = true;
        }
      }
    }

    // 段落形式：产品名称：xxx
    if (!handled) {
      var blocks = doc.querySelectorAll("h1,h2,h3,p,li");
      for (var bi = 0; bi < blocks.length; bi++) {
        var text = blocks[bi].textContent.replace(/\s+/g, " ").trim();
        var m = text.match(/^([^：:]{1,20})[：:]\s*(.+)$/);
        if (!m) continue;
        var f = docxField(m[1]);
        if (f && !fields[f]) fields[f] = m[2].trim();
      }
      handled = Object.keys(fields).length > 0;
    }

    // 兜底：完全没识别到字段时，整篇放进描述
    var bodyText = doc.body ? doc.body.textContent.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim() : "";
    if (!handled && bodyText) {
      var lines = bodyText.split(/\n/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (lines[0] && lines[0].length <= 120 && !docxField(lines[0].split(/[：:]/)[0])) fields.title = lines[0];
      fields.description = bodyText.slice(0, 5000);
      warnings.push("未识别到字段标签，已将全文放入产品描述。");
    }

    return { fields: fields, warnings: warnings };
  }

  function applyDocxFields(raw) {
    var values = {};
    Object.keys(raw).forEach(function (k) { values[k] = raw[k]; });
    if (values.price) {
      var cur = docxCurrency(values.price);
      var num = String(values.price).replace(/[^0-9.]/g, "");
      if (/^\d+(\.\d+)?$/.test(num)) values.price = num;
      else delete values.price;
      if (cur && !values.currency) values.currency = cur;
    }
    if (values.currency) {
      var mapped = docxCurrency(values.currency);
      if (mapped) values.currency = mapped;
    }
    var names = ["title", "category", "series", "materials", "crafts", "dimensions", "weight", "price", "currency", "product_url", "target_market", "target_customer", "target_audience", "keywords", "selling_points", "description", "notes"];
    var count = 0;
    names.forEach(function (name) {
      var el = form.elements[name];
      var value = values[name];
      if (!el || value == null || !String(value).trim()) return;
      el.value = String(value).trim();
      count++;
    });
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
          var parsed = parseDocxHtml(result.value || "");
          var count = applyDocxFields(parsed.fields);
          if (!count) {
            setDocxStatus("未识别到可用内容，请检查文档格式或手动填写", true);
            C.toast("未识别到可用内容，请检查文档格式或手动填写", true);
            return;
          }
          var msg = "已填入 " + count + " 个字段，请核对后保存";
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

  if (docxInput) {
    docxInput.addEventListener("change", function () {
      var file = docxInput.files && docxInput.files[0];
      docxInput.value = "";
      if (file) importDocx(file);
    });
  }

  // ---- JSON 导入：解析产品对象并填入表单，不上传服务器 ----
  var JSON_FIELDS = ["title", "category", "series", "materials", "crafts", "dimensions", "weight", "price", "currency", "product_url", "target_market", "target_customer", "target_audience", "keywords", "selling_points", "description", "notes"];
  var JSON_MAX_BYTES = 512 * 1024;

  function jsonValueText(value) {
    if (value == null) return "";
    if (Array.isArray(value)) {
      return value.map(function (v) { return String(v).trim(); }).filter(Boolean).join(", ");
    }
    if (typeof value === "object") return "";
    return String(value).trim();
  }

  function importJson(file) {
    if (!/\.json$/i.test(file.name)) {
      setDocxStatus("请选择 .json 文件", true);
      C.toast("请选择 .json 文件", true);
      return;
    }
    if (file.size > JSON_MAX_BYTES) {
      setDocxStatus("JSON 文件超过 512KB，请精简后再导入", true);
      C.toast("JSON 文件超过 512KB，请精简后再导入", true);
      return;
    }
    setDocxStatus("正在解析 JSON 文件…");
    var reader = new FileReader();
    reader.onload = function () {
      var data;
      try {
        data = JSON.parse(String(reader.result || ""));
      } catch (err) {
        setDocxStatus("JSON 格式不正确，请检查文件内容", true);
        C.toast("JSON 格式不正确，请检查文件内容", true);
        return;
      }
      var item = data && typeof data === "object" && !Array.isArray(data) && data.item && typeof data.item === "object" ? data.item : data;
      if (Array.isArray(item)) item = item[0];
      if (!item || typeof item !== "object") {
        setDocxStatus("JSON 中未找到产品对象，请检查文件结构", true);
        C.toast("JSON 中未找到产品对象，请检查文件结构", true);
        return;
      }
      var count = 0;
      JSON_FIELDS.forEach(function (name) {
        var el = form.elements[name];
        var value = jsonValueText(item[name]);
        if (!el || !value) return;
        el.value = value;
        count++;
      });
      if (brandSelect && item.brand_id != null) {
        var wanted = String(item.brand_id);
        var exists = Array.prototype.some.call(brandSelect.options, function (opt) { return opt.value === wanted; });
        if (exists) brandSelect.value = wanted;
      }
      if (!count) {
        setDocxStatus("JSON 中没有可识别的产品字段，请检查字段名", true);
        C.toast("JSON 中没有可识别的产品字段，请检查字段名", true);
        return;
      }
      var msg = "已填入 " + count + " 个字段，请核对后保存";
      setDocxStatus(msg);
      C.toast(msg);
    };
    reader.onerror = function () {
      setDocxStatus("读取文件失败，请重试", true);
      C.toast("读取文件失败，请重试", true);
    };
    reader.readAsText(file, "utf-8");
  }

  if (jsonInput) {
    jsonInput.addEventListener("change", function () {
      var file = jsonInput.files && jsonInput.files[0];
      jsonInput.value = "";
      if (file) importJson(file);
    });
  }

  function openNew() {
    state.editingId = null;
    fillForm(null);
    dialogTitle.textContent = "添加产品";
    dialogDesc.textContent = "带 * 的字段为必填。填写越完整，AI 选题越准确。";
    deleteBtn.hidden = true;
    [toImageEl, toVideoEl].forEach(function (el) {
      if (el) el.hidden = true;
    });
    saveBtn.textContent = "保存";
    C.openDialog(dialog);
    setTimeout(function () {
      var t = form.elements.title;
      if (t) t.focus();
    }, 30);
  }

  function openEdit(id) {
    C.api("/products/" + id)
      .then(function (data) {
        state.editingId = id;
        fillForm(data.item);
        dialogTitle.textContent = "编辑产品";
        dialogDesc.textContent = "修改后会同步影响后续生成的选题提示词。";
        deleteBtn.hidden = false;
        [toImageEl, toVideoEl].forEach(function (el) {
          if (el) el.hidden = false;
        });
        saveBtn.textContent = "保存修改";
        C.openDialog(dialog);
      })
      .catch(function (err) {
        C.toast(err.message || "加载产品失败", true);
      });
  }

  function openBrief(kind) {
    if (!window.SocialBrief) {
      C.toast("资料整理模块未加载，请刷新页面", true);
      return;
    }
    if (!state.editingId) return;
    window.SocialBrief.open({
      kind: kind,
      productId: state.editingId,
      brandId: brandSelect ? brandSelect.value : "",
    });
  }

  if (toImageEl) toImageEl.addEventListener("click", function () { openBrief("image"); });
  if (toVideoEl) toVideoEl.addEventListener("click", function () { openBrief("video"); });

  function collect() {
    return {
      title: C.formValue(form, "title"),
      category: C.formValue(form, "category"),
      series: C.formValue(form, "series"),
      materials: C.formValue(form, "materials"),
      crafts: C.formValue(form, "crafts"),
      dimensions: C.formValue(form, "dimensions"),
      weight: C.formValue(form, "weight"),
      brand_id: brandSelect ? brandSelect.value : "",
      price: C.formValue(form, "price"),
      currency: C.formValue(form, "currency") || "USD",
      product_url: C.formValue(form, "product_url"),
      target_market: C.formValue(form, "target_market"),
      target_customer: C.formValue(form, "target_customer"),
      target_audience: C.formValue(form, "target_audience"),
      keywords: C.formValue(form, "keywords"),
      selling_points: C.formValue(form, "selling_points"),
      description: C.formValue(form, "description"),
      notes: C.formValue(form, "notes"),
    };
  }

  if (searchEl) {
    searchEl.addEventListener(
      "input",
      C.debounce(function () {
        state.q = searchEl.value.trim();
        state.page = 1;
        load();
      }, 280)
    );
  }
  if (categoryEl) {
    categoryEl.addEventListener("change", function () {
      state.category = categoryEl.value;
      state.page = 1;
      load();
    });
  }

  listEl.addEventListener("click", function (event) {
    var card = event.target.closest("[data-id]");
    if (card) openEdit(card.getAttribute("data-id"));
  });

  pagerEl.addEventListener("click", function (event) {
    var btn = event.target.closest("[data-page]");
    if (!btn || btn.disabled) return;
    var page = parseInt(btn.getAttribute("data-page"), 10);
    if (page >= 1) {
      state.page = page;
      load();
    }
  });

  document.querySelectorAll("#s-product-add, [data-product-add]").forEach(function (btn) {
    btn.addEventListener("click", openNew);
  });

  form.querySelectorAll("[data-close]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      C.closeDialog(dialog);
    });
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    C.setAlert(form, "");
    var payload = collect();
    if (!payload.title) {
      C.setAlert(form, "请填写产品名称。");
      form.elements.title.focus();
      return;
    }
    if (payload.product_url && !/^https?:\/\//i.test(payload.product_url)) {
      C.setAlert(form, "产品链接需以 http:// 或 https:// 开头。");
      form.elements.product_url.focus();
      return;
    }
    saveBtn.disabled = true;
    var original = saveBtn.textContent;
    saveBtn.textContent = "保存中…";
    var req = state.editingId
      ? C.api("/products/" + state.editingId, { method: "PATCH", body: payload })
      : C.api("/products", { method: "POST", body: payload });
    req
      .then(function () {
        C.closeDialog(dialog);
        C.toast(state.editingId ? "产品已更新" : "产品已创建");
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
      if (!window.confirm("确定删除这个产品吗？删除后不可恢复。")) return;
      deleteBtn.disabled = true;
      C.api("/products/" + state.editingId, { method: "DELETE" })
        .then(function () {
          C.closeDialog(dialog);
          C.toast("产品已删除");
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

  Promise.all([loadBrands(), load()]).then(function () {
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
