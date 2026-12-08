/* 社媒工作台 · AI 选题规划 */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var boardEl = document.getElementById("s-topic-board");
  var emptyEl = document.getElementById("s-topic-empty");
  var pagerEl = document.getElementById("s-topic-pager");
  var countEl = document.getElementById("s-topic-count");
  var searchEl = document.getElementById("s-topic-search");
  var statusEl = document.getElementById("s-topic-status");
  var productFilterEl = document.getElementById("s-topic-product");
  var platformFilterEl = document.getElementById("s-topic-platform");
  var dialog = document.getElementById("s-topic-dialog");
  var form = document.getElementById("s-topic-form");
  var dialogTitle = document.getElementById("s-topic-dialog-title");
  var deleteBtn = form ? form.querySelector("[data-delete]") : null;
  var saveBtn = form ? form.querySelector("[data-save]") : null;
  var promptEl = document.getElementById("s-topic-prompt");
  var buildBtn = document.getElementById("s-topic-build-prompt");
  var copyBtn = document.getElementById("s-topic-copy-prompt");
  var productSelect = document.getElementById("s-topic-product-select");
  var genDialog = document.getElementById("s-topic-generate-dialog");
  var genForm = document.getElementById("s-topic-generate-form");
  var genTitle = document.getElementById("s-topic-generate-title");
  var genPlatforms = document.getElementById("s-topic-generate-platforms");
  var genRefresh = document.getElementById("s-topic-generate-refresh");
  var toImageEl = document.getElementById("s-topic-to-image");
  var toVideoEl = document.getElementById("s-topic-to-video");
  var trendRefsBox = document.getElementById("s-topic-trend-refs");
  var pickTrendsBtn = document.getElementById("s-topic-pick-trends");
  var trendDialog = document.getElementById("s-topic-trend-dialog");
  var trendListEl = document.getElementById("s-topic-trend-list");
  var trendCountEl = document.getElementById("s-topic-trend-count");
  var trendSelectedEl = document.getElementById("s-topic-trend-selected");
  var trendQEl = document.getElementById("s-topic-trend-q");
  var trendTabsEl = document.getElementById("s-topic-trend-tabs");
  var trendConfirmBtn = document.getElementById("s-topic-trend-confirm");
  var aiGenBtn = document.getElementById("s-topic-ai-generate");
  var aiDeepEl = document.getElementById("s-topic-ai-deep");
  var aiStatusEl = document.getElementById("s-topic-ai-status");
  if (!boardEl || !form || !dialog) return;

  var STATUS = {
    planned: "待处理",
    in_progress: "进行中",
    used: "已使用",
    archived: "已归档",
  };
  var CONTENT_TYPES = {
    post: "图文帖",
    reel: "Reels",
    story: "Stories",
    video: "长视频",
    carousel: "轮播",
  };
  var GOALS = {
    awareness: "提升曝光",
    engagement: "提升互动",
    conversion: "促进转化",
    trust: "建立信任",
    education: "产品教育",
  };
  var DEFAULT_COLUMNS = ["planned", "in_progress", "used"];

  var state = {
    q: "",
    status: "",
    productId: "",
    platform: "",
    page: 1,
    pageSize: 50,
    total: 0,
    editingId: null,
    products: [],
    brands: [],
    trendRefs: [],
    pickerTab: "brand",
    pickerItems: [],
    pickerSelected: {},
    pendingRefs: null,
  };

  function setOptions(select, items, placeholder) {
    var current = select.value;
    select.innerHTML =
      '<option value="">' + C.esc(placeholder) + "</option>" +
      items
        .map(function (item) {
          return '<option value="' + C.esc(item.value) + '">' + C.esc(item.label) + "</option>";
        })
        .join("");
    select.value = current;
  }

  function loadProducts() {
    return Promise.all([
      C.api("/products?page_size=50"),
      C.api("/brands?page_size=50"),
    ]).then(function (res) {
      state.products = res[0].items || [];
      state.brands = res[1].items || [];
      var items = state.products.map(function (p) {
        return { value: String(p.id), label: p.title };
      });
      if (productFilterEl) setOptions(productFilterEl, items, "全部产品");
      if (productSelect) setOptions(productSelect, items, "不指定产品（通用选题）");
    });
  }

  function selectedBrandId() {
    var productId = productSelect ? String(productSelect.value || "") : "";
    if (productId) {
      var product = state.products.filter(function (p) { return String(p.id) === productId; })[0];
      if (product && product.brand_id) return String(product.brand_id);
    }
    return state.brands.length ? String(state.brands[0].id) : "";
  }

  var SCOPE_LABELS = { brand: "品牌趋势", mine: "我的案例", shared: "共享案例" };
  var PLATFORM_LABELS = {
    instagram: "Instagram",
    facebook: "Facebook",
    tiktok: "TikTok",
    youtube: "YouTube",
    pinterest: "Pinterest",
    x: "X / Twitter",
    other: "其他",
  };

  function normalizeRef(ref) {
    return {
      scope: ref.scope || ref.source_scope || "brand",
      id: Number(ref.id != null ? ref.id : ref.trend_id),
      title: ref.title || "参考趋势",
      platform: ref.platform || "",
      source_url: ref.source_url || "",
    };
  }

  function refKey(ref) {
    return ref.scope + ":" + ref.id;
  }

  function renderTrendRefs() {
    if (!trendRefsBox) return;
    if (!state.trendRefs.length) {
      trendRefsBox.innerHTML = '<span class="s-hint">尚未选择趋势参考</span>';
      return;
    }
    trendRefsBox.innerHTML = state.trendRefs
      .map(function (ref) {
        return (
          '<span class="s-chip s-trend-ref-chip">' +
          '<b>' + C.esc(SCOPE_LABELS[ref.scope] || ref.scope) + "</b> " +
          C.esc(ref.title) +
          ' <button type="button" data-remove-ref="' + C.esc(refKey(ref)) + '" aria-label="移除">×</button>' +
          "</span>"
        );
      })
      .join("");
  }

  function hydrateRefs(refs) {
    if (!refs.length) return Promise.resolve();
    var brandId = selectedBrandId();
    var requests = [
      C.api("/trends/mine?page_size=50").catch(function () { return { items: [] }; }),
      C.api("/trends/shared?page_size=50").catch(function () { return { items: [] }; }),
    ];
    if (brandId) {
      requests.push(C.api("/trends?brand_id=" + encodeURIComponent(brandId) + "&page_size=50").catch(function () { return { items: [] }; }));
    }
    return Promise.all(requests).then(function (results) {
      var map = {};
      (results[0].items || []).forEach(function (item) { map["mine:" + item.id] = item; });
      (results[1].items || []).forEach(function (item) { map["shared:" + item.id] = item; });
      (results[2] ? results[2].items || [] : []).forEach(function (item) { map["brand:" + item.id] = item; });
      state.trendRefs = state.trendRefs.map(function (ref) {
        var found = map[refKey(ref)];
        if (!found) return ref;
        return normalizeRef({
          scope: ref.scope,
          id: ref.id,
          title: found.title || ref.title,
          platform: found.platform,
          source_url: found.source_url,
        });
      });
      renderTrendRefs();
    });
  }

  function loadPicker() {
    if (!trendListEl) return;
    var brandId = selectedBrandId();
    var q = trendQEl ? trendQEl.value.trim() : "";
    var base = state.pickerTab === "brand"
      ? "/trends?" + (brandId ? "brand_id=" + encodeURIComponent(brandId) + "&" : "") + "page_size=50"
      : state.pickerTab === "mine"
        ? "/trends/mine?page_size=50"
        : "/trends/shared?page_size=50";
    if (q) base += "&q=" + encodeURIComponent(q);
    trendListEl.innerHTML = '<div class="s-skeleton">加载中…</div>';
    C.api(base)
      .then(function (data) {
        state.pickerItems = (data.items || []).map(function (item) {
          return normalizeRef({
            scope: state.pickerTab,
            id: item.id,
            title: item.title || item.source_url,
            platform: item.platform,
            source_url: item.source_url,
          });
        });
        renderPicker();
      })
      .catch(function (err) {
        trendListEl.innerHTML = '<p class="s-hint">' + C.esc(err.message || "读取失败") + "</p>";
      });
  }

  function renderPicker() {
    if (!trendListEl) return;
    if (!state.pickerItems.length) {
      trendListEl.innerHTML = '<div class="s-empty"><b>暂无可选趋势</b><p>当前分类下没有可用的趋势或案例。</p></div>';
    } else {
      trendListEl.innerHTML = state.pickerItems
        .map(function (item) {
          var key = refKey(item);
          var checked = state.pickerSelected[key] ? " checked" : "";
          return (
            '<label class="s-trend-pick">' +
            '<input type="checkbox" data-pick-key="' + C.esc(key) + '"' + checked + ">" +
            '<span class="s-trend-pick-main"><b>' + C.esc(item.title) + "</b>" +
            '<small>' + C.esc(PLATFORM_LABELS[item.platform] || item.platform || "其他") +
            " · " + C.esc(SCOPE_LABELS[item.scope] || item.scope) + "</small></span>" +
            "</label>"
          );
        })
        .join("");
    }
    if (trendCountEl) trendCountEl.textContent = "共 " + state.pickerItems.length + " 条";
    updatePickerCount();
  }

  function updatePickerCount() {
    var count = Object.keys(state.pickerSelected).length;
    if (trendSelectedEl) trendSelectedEl.textContent = "已选 " + count + " / 8 条";
  }

  function openTrendPicker() {
    if (!trendDialog) return;
    state.pickerSelected = {};
    state.trendRefs.forEach(function (ref) {
      state.pickerSelected[refKey(ref)] = ref;
    });
    if (trendTabsEl) {
      trendTabsEl.querySelectorAll("[data-ttab]").forEach(function (btn) {
        btn.classList.toggle("is-active", btn.getAttribute("data-ttab") === state.pickerTab);
      });
    }
    if (trendQEl) trendQEl.value = "";
    C.openDialog(trendDialog);
    loadPicker();
  }

  function confirmPicker() {
    state.trendRefs = Object.keys(state.pickerSelected).map(function (key) {
      return state.pickerSelected[key];
    });
    renderTrendRefs();
    if (trendDialog) C.closeDialog(trendDialog);
  }

  function topicCard(t) {
    var platforms = (t.platforms || [])
      .map(function (p) {
        return '<span class="s-chip ' + C.platformClass(p) + '">' + C.esc(C.platformLabel(p)) + "</span>";
      })
      .join("");
    var meta = platforms;
    if (t.content_type) meta += '<span class="s-chip">' + C.esc(CONTENT_TYPES[t.content_type] || t.content_type) + "</span>";
    if (t.goal) meta += '<span class="s-chip">' + C.esc(GOALS[t.goal] || t.goal) + "</span>";
    if (t.product_title) meta += '<span class="s-chip">' + C.esc(t.product_title) + "</span>";
    var directionFull = String(t.direction || t.ai_result || "").replace(/\s+/g, " ").slice(0, 90);
    var showDirection = directionFull && !String(t.direction || t.ai_result || "").startsWith(t.title);
    var refs = t.trend_refs || [];
    var refsHtml = refs.length
      ? '<div class="s-topic-refs">趋势参考：' +
        refs
          .slice(0, 3)
          .map(function (ref) {
            return '<a href="' + C.esc(ref.source_url || "#") + '" target="_blank" rel="noopener noreferrer">' +
              C.esc(ref.title || "参考趋势") + "</a>";
          })
          .join("、") +
        (refs.length > 3 ? " 等 " + refs.length + " 条" : "") +
        "</div>"
      : "";
    var statusOptions = Object.keys(STATUS)
      .map(function (key) {
        return '<option value="' + key + '"' + (t.status === key ? " selected" : "") + ">" + STATUS[key] + "</option>";
      })
      .join("");
    return (
      '<article class="s-topic" data-id="' + t.id + '" tabindex="0">' +
      "<h4>" + C.esc(t.title) + "</h4>" +
      (showDirection ? "<p>" + C.esc(directionFull) + "</p>" : "") +
      '<div class="s-topic-meta">' + meta + "</div>" +
      refsHtml +
      '<div class="s-topic-actions"><button class="btn btn-ghost btn-sm" type="button" data-generate="' + t.id + '">生成平台文案</button></div>' +
      '<div class="s-topic-foot">' +
      '<select data-status="' + t.id + '" aria-label="修改选题状态">' + statusOptions + "</select>" +
      '<span class="s-topic-date">' + C.fmtDate(t.updated_at) + "</span>" +
      "</div></article>"
    );
  }

  function render(items) {
    if (!items.length) {
      boardEl.innerHTML = "";
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    var columns = state.status ? [state.status] : DEFAULT_COLUMNS;
    boardEl.setAttribute("data-cols", String(columns.length));
    boardEl.innerHTML = columns
      .map(function (key) {
        var list = items.filter(function (t) {
          return t.status === key;
        });
        return (
          '<section class="s-col">' +
          '<div class="s-col-head"><b>' + STATUS[key] + "</b><span>" + list.length + "</span></div>" +
          (list.length ? list.map(topicCard).join("") : '<div class="s-col-empty">暂无选题</div>') +
          "</section>"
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
    pagerEl.innerHTML =
      '<button type="button" data-page="' + (state.page - 1) + '"' + (state.page <= 1 ? " disabled" : "") + ">上一页</button>" +
      '<button type="button" disabled>第 ' + state.page + " / " + totalPages + " 页</button>" +
      '<button type="button" data-page="' + (state.page + 1) + '"' + (state.page >= totalPages ? " disabled" : "") + ">下一页</button>";
  }

  function load() {
    var params = ["page=" + state.page, "page_size=" + state.pageSize];
    if (state.q) params.push("q=" + encodeURIComponent(state.q));
    if (state.status) params.push("status=" + encodeURIComponent(state.status));
    if (state.productId) params.push("product_id=" + encodeURIComponent(state.productId));
    if (state.platform) params.push("platform=" + encodeURIComponent(state.platform));
    boardEl.innerHTML = '<div class="s-skeleton">加载中…</div>';
    emptyEl.hidden = true;
    return C.api("/topics?" + params.join("&"))
      .then(function (data) {
        state.total = data.total;
        if (countEl) countEl.textContent = "共 " + data.total + " 个选题";
        if (data.page > 1 && !(data.items || []).length) {
          state.page = 1;
          return load();
        }
        render(data.items || []);
        renderPager();
      })
      .catch(function (err) {
        boardEl.innerHTML = "";
        emptyEl.hidden = false;
        C.toast(err.message || "加载失败", true);
      });
  }

  function fillForm(t) {
    form.reset();
    C.setAlert(form, "");
    form.elements.product_id.value = t && t.product_id ? String(t.product_id) : "";
    form.elements.direction.value = t ? t.direction || "" : "";
    form.elements.title.value = t ? t.title || "" : "";
    form.elements.content_type.value = t ? t.content_type || "post" : "post";
    form.elements.content_category.value = t ? t.content_category || "" : "";
    form.elements.content_format.value = t ? t.content_format || "" : "";
    form.elements.goal.value = t ? t.goal || "" : "";
    form.elements.audience.value = t ? t.audience || "" : "";
    form.elements.status.value = t ? t.status || "planned" : "planned";
    C.setPlatforms(form, t ? t.platforms || [] : []);
    promptEl.value = t ? t.prompt_text || "" : "";
    form.elements.ai_result.value = t ? t.ai_result || "" : "";
    state.trendRefs = t && t.trend_refs ? t.trend_refs.map(normalizeRef) : [];
    renderTrendRefs();
    copyBtn.disabled = !promptEl.value;
  }

  function openNew() {
    state.editingId = null;
    fillForm(null);
    if (state.pendingRefs) {
      state.trendRefs = state.pendingRefs.map(normalizeRef);
      state.pendingRefs = null;
      renderTrendRefs();
      hydrateRefs(state.trendRefs);
    }
    dialogTitle.textContent = "新建选题";
    deleteBtn.hidden = true;
    [toImageEl, toVideoEl].forEach(function (el) {
      if (el) el.hidden = true;
    });
    saveBtn.textContent = "保存选题";
    C.openDialog(dialog);
  }

  function openEdit(id) {
    C.api("/topics/" + id)
      .then(function (data) {
        state.editingId = id;
        fillForm(data.item);
        dialogTitle.textContent = "编辑选题";
        deleteBtn.hidden = false;
        [toImageEl, toVideoEl].forEach(function (el) {
          if (el) el.hidden = false;
        });
        saveBtn.textContent = "保存修改";
        C.openDialog(dialog);
      })
      .catch(function (err) {
        C.toast(err.message || "加载选题失败", true);
      });
  }

  function collect() {
    return {
      product_id: form.elements.product_id.value || "",
      direction: C.formValue(form, "direction"),
      title: C.formValue(form, "title"),
      platforms: C.readPlatforms(form),
      content_type: form.elements.content_type.value,
      content_category: form.elements.content_category.value,
      content_format: form.elements.content_format.value,
      goal: form.elements.goal.value,
      audience: C.formValue(form, "audience"),
      status: form.elements.status.value,
      prompt_text: promptEl.value,
      ai_result: form.elements.ai_result.value,
      brand_id: selectedBrandId(),
      trend_links: state.trendRefs.map(function (ref) {
        return { scope: ref.scope, id: ref.id };
      }),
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
  if (statusEl) {
    statusEl.addEventListener("change", function () {
      state.status = statusEl.value;
      state.page = 1;
      load();
    });
  }
  if (productFilterEl) {
    productFilterEl.addEventListener("change", function () {
      state.productId = productFilterEl.value;
      state.page = 1;
      load();
    });
  }
  if (platformFilterEl) {
    platformFilterEl.addEventListener("change", function () {
      state.platform = platformFilterEl.value;
      state.page = 1;
      load();
    });
  }

  boardEl.addEventListener("click", function (event) {
    var gen = event.target.closest("[data-generate]");
    if (gen) {
      event.stopPropagation();
      openGenerate(gen.getAttribute("data-generate"));
      return;
    }
    var select = event.target.closest("[data-status]");
    if (select) {
      event.stopPropagation();
      return;
    }
    var card = event.target.closest("[data-id]");
    if (card) openEdit(card.getAttribute("data-id"));
  });
  boardEl.addEventListener("keydown", function (event) {
    if (event.key !== "Enter") return;
    var card = event.target.closest("[data-id]");
    if (card) openEdit(card.getAttribute("data-id"));
  });
  boardEl.addEventListener("change", function (event) {
    var select = event.target.closest("[data-status]");
    if (!select) return;
    var id = select.getAttribute("data-status");
    var status = select.value;
    C.api("/topics/" + id + "/status", { method: "POST", body: { status: status } })
      .then(function () {
        C.toast("状态已更新为「" + STATUS[status] + "」");
        return load();
      })
      .catch(function (err) {
        C.toast(err.message || "状态更新失败", true);
        load();
      });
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

  document.querySelectorAll("#s-topic-add, [data-topic-add]").forEach(function (btn) {
    btn.addEventListener("click", openNew);
  });

  if (pickTrendsBtn) pickTrendsBtn.addEventListener("click", openTrendPicker);
  if (trendRefsBox) {
    trendRefsBox.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-remove-ref]");
      if (!btn) return;
      var key = btn.getAttribute("data-remove-ref");
      state.trendRefs = state.trendRefs.filter(function (ref) { return refKey(ref) !== key; });
      renderTrendRefs();
    });
  }
  if (trendTabsEl) {
    trendTabsEl.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-ttab]");
      if (!btn) return;
      state.pickerTab = btn.getAttribute("data-ttab");
      trendTabsEl.querySelectorAll("[data-ttab]").forEach(function (tab) {
        tab.classList.toggle("is-active", tab === btn);
      });
      loadPicker();
    });
  }
  if (trendQEl) {
    trendQEl.addEventListener("input", C.debounce(function () { loadPicker(); }, 300));
  }
  if (trendListEl) {
    trendListEl.addEventListener("change", function (event) {
      var input = event.target.closest("[data-pick-key]");
      if (!input) return;
      var key = input.getAttribute("data-pick-key");
      if (input.checked) {
        if (!state.pickerSelected[key] && Object.keys(state.pickerSelected).length >= 8) {
          input.checked = false;
          C.toast("最多选择 8 条趋势参考", true);
          return;
        }
        var item = state.pickerItems.filter(function (entry) { return refKey(entry) === key; })[0];
        if (item) state.pickerSelected[key] = item;
      } else {
        delete state.pickerSelected[key];
      }
      updatePickerCount();
    });
  }
  if (trendConfirmBtn) trendConfirmBtn.addEventListener("click", confirmPicker);
  if (trendDialog) {
    trendDialog.querySelectorAll("[data-close]").forEach(function (btn) {
      btn.addEventListener("click", function () { C.closeDialog(trendDialog); });
    });
  }

  if (aiGenBtn) {
    aiGenBtn.addEventListener("click", function () {
      C.setAlert(form, "");
      if (aiStatusEl) aiStatusEl.textContent = "";
      var payload = collect();
      if (!payload.direction) {
        C.setAlert(form, "请先填写选题方向。");
        form.elements.direction.focus();
        return;
      }
      if (!payload.platforms.length) {
        C.setAlert(form, "请至少选择一个目标平台。");
        return;
      }
      aiGenBtn.disabled = true;
      var original = aiGenBtn.textContent;
      aiGenBtn.textContent = "生成中…";
      if (aiStatusEl) aiStatusEl.textContent = "正在调用 Workers AI，请稍候…";
      C.api("/topics/ai/generate", {
        method: "POST",
        body: {
          brand_id: payload.brand_id,
          product_id: payload.product_id,
          direction: payload.direction,
          platforms: payload.platforms,
          audience: payload.audience,
          goal: payload.goal,
          content_type: payload.content_type,
          content_category: payload.content_category,
          content_format: payload.content_format,
          items: payload.trend_links,
          mode: aiDeepEl && aiDeepEl.checked ? "deep" : "standard",
        },
      })
        .then(function (data) {
          C.closeDialog(dialog);
          C.toast("已生成并保存 " + ((data.items || []).length) + " 条选题");
          return load();
        })
        .catch(function (err) {
          var message = err.message || "生成失败，请稍后重试。";
          if (aiStatusEl) aiStatusEl.textContent = message;
          C.setAlert(form, message);
        })
        .then(function () {
          aiGenBtn.disabled = false;
          aiGenBtn.textContent = original;
        });
    });
  }

  form.querySelectorAll("[data-close]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      C.closeDialog(dialog);
    });
  });

  if (buildBtn) {
    buildBtn.addEventListener("click", function () {
      C.setAlert(form, "");
      var payload = collect();
      if (!payload.direction) {
        C.setAlert(form, "请先填写选题方向。");
        form.elements.direction.focus();
        return;
      }
      if (!payload.platforms.length) {
        C.setAlert(form, "请至少选择一个目标平台。");
        return;
      }
      buildBtn.disabled = true;
      var original = buildBtn.textContent;
      buildBtn.textContent = "生成中…";
      C.api("/topics/prompt", { method: "POST", body: payload })
        .then(function (data) {
          promptEl.value = data.prompt || "";
          copyBtn.disabled = !promptEl.value;
          C.toast("提示词已生成，可复制到 ChatGPT 使用");
        })
        .catch(function (err) {
          C.setAlert(form, err.message || "生成失败，请稍后重试。");
        })
        .then(function () {
          buildBtn.disabled = false;
          buildBtn.textContent = original;
        });
    });
  }

  function openBrief(kind) {
    if (!window.SocialBrief) {
      C.toast("资料整理模块未加载，请刷新页面", true);
      return;
    }
    if (!state.editingId) return;
    var platforms = C.readPlatforms(form);
    window.SocialBrief.open({
      kind: kind,
      productId: form.elements.product_id.value,
      topicId: state.editingId,
      platform: platforms[0] || "",
    });
  }

  if (toImageEl) toImageEl.addEventListener("click", function () { openBrief("image"); });
  if (toVideoEl) toVideoEl.addEventListener("click", function () { openBrief("video"); });

  if (copyBtn) {
    copyBtn.addEventListener("click", function () {
      var text = promptEl.value.trim();
      if (!text) {
        C.toast("请先生成提示词", true);
        return;
      }
      C.copyText(text).then(
        function () {
          copyBtn.textContent = "已复制";
          setTimeout(function () {
            copyBtn.textContent = "复制提示词";
          }, 1800);
        },
        function () {
          promptEl.focus();
          promptEl.select();
          C.toast("浏览器未允许自动复制，请手动复制选中的文本", true);
        }
      );
    });
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    C.setAlert(form, "");
    var payload = collect();
    if (!payload.direction) {
      C.setAlert(form, "请填写选题方向。");
      form.elements.direction.focus();
      return;
    }
    if (!payload.platforms.length) {
      C.setAlert(form, "请至少选择一个目标平台。");
      return;
    }
    saveBtn.disabled = true;
    var original = saveBtn.textContent;
    saveBtn.textContent = "保存中…";
    var req = state.editingId
      ? C.api("/topics/" + state.editingId, { method: "PATCH", body: payload })
      : C.api("/topics", { method: "POST", body: payload });
    req
      .then(function () {
        C.closeDialog(dialog);
        C.toast(state.editingId ? "选题已更新" : "选题已保存");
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
      if (!window.confirm("确定删除这个选题吗？删除后不可恢复。")) return;
      deleteBtn.disabled = true;
      C.api("/topics/" + state.editingId, { method: "DELETE" })
        .then(function () {
          C.closeDialog(dialog);
          C.toast("选题已删除");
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

  function openGenerate(id) {
    var labels = { instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok" };
    C.api("/topics/" + id)
      .then(function (data) {
        var t = data.item;
        genDialog.dataset.topicId = String(t.id);
        genTitle.textContent = t.title;
        var chosen = {};
        (t.platforms || []).forEach(function (p) { chosen[p] = true; });
        genPlatforms.innerHTML = ["instagram", "facebook", "tiktok"].map(function (p) {
          return '<label class="s-check"><input type="checkbox" name="gen_platform" value="' + p + '"' +
            (chosen[p] ? " checked" : "") + "><span>" + labels[p] + "</span></label>";
        }).join("");
        if (genRefresh) genRefresh.checked = false;
        C.openDialog(genDialog);
      })
      .catch(function (err) { C.toast(err.message || "读取选题失败", true); });
  }

  if (genForm) {
    genForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var topicId = genDialog.dataset.topicId;
      if (!topicId) return;
      var platforms = [];
      genForm.querySelectorAll('input[name="gen_platform"]:checked').forEach(function (el) {
        platforms.push(el.value);
      });
      if (!platforms.length) return C.toast("请至少选择一个平台", true);
      var submitBtn = genForm.querySelector('[type="submit"]');
      submitBtn.disabled = true;
      var original = submitBtn.textContent;
      submitBtn.textContent = "生成中…";
      C.api("/topics/" + topicId + "/generate-posts", {
        method: "POST",
        body: { platforms: platforms, refresh_drafts: !!(genRefresh && genRefresh.checked) },
      })
        .then(function (data) {
          C.closeDialog(genDialog);
          var msg = "已生成 " + data.created.length + " 条";
          if (data.filled && data.filled.length) msg += "，补齐空正文 " + data.filled.length + " 条";
          if (data.refreshed && data.refreshed.length) msg += "，重生成草稿 " + data.refreshed.length + " 条";
          msg += "，跳过 " + data.skipped.length + " 条";
          C.toast(msg);
          setTimeout(function () {
            location.href = "/member/app/social/posts/?topic_id=" + encodeURIComponent(topicId);
          }, 700);
        })
        .catch(function (err) {
          C.toast(err.message || "生成失败", true);
        })
        .then(function () {
          submitBtn.disabled = false;
          submitBtn.textContent = original;
        });
    });
    genForm.querySelectorAll("[data-close]").forEach(function (btn) {
      btn.addEventListener("click", function () { C.closeDialog(genDialog); });
    });
  }

  var params = new URLSearchParams(location.search);
  if (params.get("status") && STATUS[params.get("status")]) {
    state.status = params.get("status");
    if (statusEl) statusEl.value = state.status;
  }
  if (params.get("product_id")) {
    state.productId = params.get("product_id");
  }
  var refsParam = params.get("refs");
  if (refsParam) {
    state.pendingRefs = refsParam
      .split(",")
      .map(function (pair) {
        var parts = String(pair).split(":");
        return { scope: parts[0], id: Number(parts[1]) };
      })
      .filter(function (ref) {
        return ref.scope && ref.id;
      });
  }

  Promise.all([loadProducts(), load()]).then(function () {
    if (params.get("product_id") && productFilterEl) {
      productFilterEl.value = state.productId;
    }
    var opened = false;
    if (params.get("new") === "1") {
      openNew();
      opened = true;
    }
    var openId = params.get("open");
    if (openId && /^\d+$/.test(openId)) {
      openEdit(openId);
      opened = true;
    }
    if (opened) {
      params.delete("new");
      params.delete("open");
      params.delete("refs");
      var qs = params.toString();
      history.replaceState(null, "", location.pathname + (qs ? "?" + qs : ""));
    }
  });
})();
