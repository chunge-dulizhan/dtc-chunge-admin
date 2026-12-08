/* 社媒工作台 · 平台文案管理（第二阶段） */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var STATUS = { draft: "草稿", review: "待发布", published: "已发布", archived: "已归档", scheduled: "已排期" };
  var CONTENT_TYPES = { post: "图文帖", reel: "Reels", story: "Stories", video: "长视频", carousel: "轮播" };

  var listEl = document.getElementById("s-post-list");
  var emptyEl = document.getElementById("s-post-empty");
  var pagerEl = document.getElementById("s-post-pager");
  var countEl = document.getElementById("s-post-count");
  var searchEl = document.getElementById("s-post-search");
  var platformEl = document.getElementById("s-post-platform");
  var statusEl = document.getElementById("s-post-status");
  var productFilterEl = document.getElementById("s-post-product");
  var topicFilterEl = document.getElementById("s-post-topic");
  var dialog = document.getElementById("s-post-dialog");
  var form = document.getElementById("s-post-form");
  if (!listEl || !form || !dialog) return;

  var titleEl = document.getElementById("s-post-dialog-title");
  var saveBtn = form.querySelector("[data-save]");
  var deleteBtn = form.querySelector("[data-delete]");
  var topicSelect = document.getElementById("s-post-topic-select");
  var productSelect = document.getElementById("s-post-product-select");
  var promptEl = document.getElementById("s-post-prompt");
  var aiResultEl = document.getElementById("s-post-ai-result");
  var charEl = document.getElementById("s-post-char");
  var buildBtn = document.getElementById("s-post-build-prompt");
  var copyBtn = document.getElementById("s-post-copy-prompt");
  var applyBtn = document.getElementById("s-post-apply");
  var toneEl = document.getElementById("s-post-tone");
  var trendRefsEl = document.getElementById("s-post-trend-refs");
  var toImageEl = document.getElementById("s-post-to-image");
  var toVideoEl = document.getElementById("s-post-to-video");

  var state = { q: "", platform: "", status: "", productId: "", topicId: "", page: 1, pageSize: 12, total: 0, editingId: null };

  function platformLabel(p) {
    return p === "instagram" ? "Instagram" : p === "facebook" ? "Facebook" : p === "tiktok" ? "TikTok" : p;
  }

  function setOptions(select, items, placeholder) {
    if (!select) return;
    var current = select.value;
    select.innerHTML =
      '<option value="">' + C.esc(placeholder) + "</option>" +
      items.map(function (i) {
        return '<option value="' + C.esc(i.value) + '">' + C.esc(i.label) + "</option>";
      }).join("");
    select.value = current;
  }

  function loadLookups() {
    return Promise.all([
      C.api("/products?page_size=50"),
      C.api("/topics?page_size=50"),
    ]).then(function (res) {
      var products = (res[0].items || []).map(function (p) {
        return { value: String(p.id), label: p.title };
      });
      var topics = (res[1].items || []).map(function (t) {
        return { value: String(t.id), label: t.title };
      });
      setOptions(productFilterEl, products, "全部产品");
      setOptions(topicFilterEl, topics, "全部选题");
      setOptions(productSelect, products, "不关联产品");
      setOptions(topicSelect, topics, "不关联选题");
    });
  }

  function render(items) {
    if (!items.length) {
      listEl.innerHTML = "";
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    listEl.innerHTML = items.map(function (p) {
      var excerpt = String(p.caption || "").replace(/\s+/g, " ").slice(0, 100);
      var tags = String(p.hashtags || "").split(/[,，\s]+/).filter(Boolean).slice(0, 3);
      return (
        '<button class="s-card s-post-card" type="button" data-id="' + p.id + '">' +
        '<div class="s-card-top"><h3>' + C.esc(p.title) + "</h3>" +
        '<span class="s-chip ' + C.platformClass(p.platform) + '">' + C.esc(platformLabel(p.platform)) + "</span></div>" +
        "<p>" + (excerpt ? C.esc(excerpt) + (excerpt.length >= 100 ? "…" : "") : "暂无正文，点击编辑") + "</p>" +
        (tags.length ? '<div class="s-kw">' + tags.map(function (t) { return "<span>" + C.esc(t) + "</span>"; }).join("") + "</div>" : "") +
        '<div class="s-card-foot"><span class="s-badge is-' + C.esc(p.status) + '">' + C.esc(STATUS[p.status] || p.status) + "</span>" +
        "<span>" + C.esc(p.topic_title || "未关联选题") + " · " + C.fmtDate(p.updated_at) + "</span></div>" +
        "</button>"
      );
    }).join("");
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
    if (state.platform) params.push("platform=" + encodeURIComponent(state.platform));
    if (state.status) params.push("status=" + encodeURIComponent(state.status));
    if (state.productId) params.push("product_id=" + encodeURIComponent(state.productId));
    if (state.topicId) params.push("topic_id=" + encodeURIComponent(state.topicId));
    listEl.innerHTML = '<div class="s-skeleton">加载中…</div>';
    emptyEl.hidden = true;
    return C.api("/posts?" + params.join("&"))
      .then(function (data) {
        state.total = data.total;
        if (countEl) countEl.textContent = "共 " + data.total + " 条文案";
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

  function updateChar() {
    if (!charEl) return;
    var n = String(form.elements.caption.value || "").length;
    charEl.textContent = n + " 字";
  }

  function renderTopicTrendRefs(refs) {
    if (!trendRefsEl) return;
    if (!refs || !refs.length) {
      trendRefsEl.hidden = true;
      trendRefsEl.innerHTML = "";
      return;
    }
    trendRefsEl.hidden = false;
    trendRefsEl.innerHTML =
      "<b>选题趋势参考</b>" +
      '<div class="s-trend-ref-box-list">' +
      refs
        .slice(0, 8)
        .map(function (ref) {
          var label = ref.scope_label || (ref.source_scope === "shared" ? "共享案例" : ref.source_scope === "mine" ? "我的案例" : "品牌趋势");
          return (
            '<a class="s-chip s-trend-ref-chip" href="' + C.esc(ref.source_url || "#") + '" target="_blank" rel="noopener noreferrer">' +
            "<b>" + C.esc(label) + "</b> " + C.esc(ref.title || "参考趋势") +
            "</a>"
          );
        })
        .join("") +
      "</div>" +
      '<p class="s-hint">生成文案提示词时会自动带入这些趋势参考，仅借鉴主题与表达方向，不得照搬原文。</p>';
  }

  function loadTopicTrendRefs(topicId) {
    if (!topicId) {
      renderTopicTrendRefs([]);
      return;
    }
    C.api("/topics/" + topicId)
      .then(function (data) {
        renderTopicTrendRefs((data.item && data.item.trend_refs) || []);
      })
      .catch(function () {
        renderTopicTrendRefs([]);
      });
  }

  function fillForm(p) {
    form.reset();
    C.setAlert(form, "");
    form.elements.platform.value = p ? p.platform : "instagram";
    form.elements.content_type.value = p ? p.content_type : "post";
    form.elements.content_category.value = p ? p.content_category || "" : "";
    form.elements.content_format.value = p ? p.content_format || "" : "";
    form.elements.topic_id.value = p && p.topic_id ? String(p.topic_id) : "";
    form.elements.product_id.value = p && p.product_id ? String(p.product_id) : "";
    form.elements.status.value = p ? p.status : "draft";
    form.elements.title.value = p ? p.title || "" : "";
    form.elements.caption.value = p ? p.caption || "" : "";
    form.elements.hashtags.value = p ? p.hashtags || "" : "";
    form.elements.cta.value = p ? p.cta || "" : "";
    form.elements.media_brief.value = p ? p.media_brief || "" : "";
    promptEl.value = p ? p.prompt_text || "" : "";
    aiResultEl.value = p ? p.ai_result || "" : "";
    renderTopicTrendRefs([]);
    copyBtn.disabled = !promptEl.value;
    updateChar();
  }

  function setEditing(id) {
    state.editingId = id;
    var editing = !!id;
    form.elements.platform.disabled = editing;
    deleteBtn.hidden = !editing;
    [toImageEl, toVideoEl].forEach(function (el) {
      if (el) el.hidden = !editing;
    });
    saveBtn.textContent = editing ? "保存修改" : "保存文案";
    titleEl.textContent = editing ? "编辑平台文案" : "新建平台文案";
  }

  function openNew() {
    fillForm(null);
    setEditing(null);
    C.openDialog(dialog);
    setTimeout(function () {
      form.elements.title.focus();
    }, 30);
  }

  function openEdit(id) {
    C.api("/posts/" + id)
      .then(function (data) {
        fillForm(data.item);
        setEditing(id);
        loadTopicTrendRefs(data.item.topic_id);
        C.openDialog(dialog);
      })
      .catch(function (err) {
        C.toast(err.message || "加载文案失败", true);
      });
  }

  function collect() {
    return {
      platform: form.elements.platform.value,
      content_type: form.elements.content_type.value,
      content_category: form.elements.content_category.value,
      content_format: form.elements.content_format.value,
      topic_id: form.elements.topic_id.value || "",
      product_id: form.elements.product_id.value || "",
      status: form.elements.status.value,
      title: C.formValue(form, "title"),
      caption: form.elements.caption.value,
      hashtags: C.formValue(form, "hashtags"),
      cta: C.formValue(form, "cta"),
      media_brief: C.formValue(form, "media_brief"),
      prompt_text: promptEl.value,
      ai_result: aiResultEl.value,
    };
  }

  function saveDraftIfNeeded() {
    if (state.editingId) return Promise.resolve(state.editingId);
    var payload = collect();
    if (!payload.title) payload.title = String(payload.caption || "").replace(/\s+/g, " ").slice(0, 60) || "未命名文案";
    return C.api("/posts", { method: "POST", body: payload }).then(function (data) {
      setEditing(data.item.id);
      form.elements.platform.disabled = true;
      form.elements.title.value = data.item.title;
      return data.item.id;
    });
  }

  if (searchEl) searchEl.addEventListener("input", C.debounce(function () {
    state.q = searchEl.value.trim(); state.page = 1; load();
  }, 280));
  if (platformEl) platformEl.addEventListener("change", function () { state.platform = platformEl.value; state.page = 1; load(); });
  if (statusEl) statusEl.addEventListener("change", function () { state.status = statusEl.value; state.page = 1; load(); });
  if (productFilterEl) productFilterEl.addEventListener("change", function () { state.productId = productFilterEl.value; state.page = 1; load(); });
  if (topicFilterEl) topicFilterEl.addEventListener("change", function () { state.topicId = topicFilterEl.value; state.page = 1; load(); });
  if (topicSelect) topicSelect.addEventListener("change", function () { loadTopicTrendRefs(topicSelect.value); });

  listEl.addEventListener("click", function (e) {
    var card = e.target.closest("[data-id]");
    if (card) openEdit(card.getAttribute("data-id"));
  });
  pagerEl.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-page]");
    if (!btn || btn.disabled) return;
    var page = parseInt(btn.getAttribute("data-page"), 10);
    if (page >= 1) { state.page = page; load(); }
  });
  document.querySelectorAll("#s-post-add, [data-post-add]").forEach(function (btn) {
    btn.addEventListener("click", openNew);
  });
  form.querySelectorAll("[data-close]").forEach(function (btn) {
    btn.addEventListener("click", function () { C.closeDialog(dialog); });
  });
  form.elements.caption.addEventListener("input", updateChar);

  if (buildBtn) buildBtn.addEventListener("click", function () {
    C.setAlert(form, "");
    if (!form.elements.platform.value) {
      C.setAlert(form, "请选择平台。");
      return;
    }
    buildBtn.disabled = true;
    var original = buildBtn.textContent;
    buildBtn.textContent = "生成中…";
    saveDraftIfNeeded()
      .then(function (id) {
        return C.api("/posts/" + id + "/prompt", { method: "POST", body: { tone: toneEl ? toneEl.value : "" } });
      })
      .then(function (data) {
        promptEl.value = data.prompt || "";
        copyBtn.disabled = !promptEl.value;
        C.toast("文案提示词已生成");
      })
      .catch(function (err) {
        C.setAlert(form, err.message || "生成失败，请稍后重试。");
      })
      .then(function () {
        buildBtn.disabled = false;
        buildBtn.textContent = original;
      });
  });

  function openBrief(kind) {
    if (!window.SocialBrief) {
      C.toast("资料整理模块未加载，请刷新页面", true);
      return;
    }
    if (!state.editingId) return;
    window.SocialBrief.open({
      kind: kind,
      postId: state.editingId,
      productId: form.elements.product_id.value,
      topicId: form.elements.topic_id.value,
      platform: form.elements.platform.value,
    });
  }

  if (toImageEl) toImageEl.addEventListener("click", function () { openBrief("image"); });
  if (toVideoEl) toVideoEl.addEventListener("click", function () { openBrief("video"); });

  if (copyBtn) copyBtn.addEventListener("click", function () {
    var text = promptEl.value.trim();
    if (!text) return C.toast("请先生成提示词", true);
    C.copyText(text).then(function () {
      copyBtn.textContent = "已复制";
      setTimeout(function () { copyBtn.textContent = "复制提示词"; }, 1600);
    }, function () {
      promptEl.focus(); promptEl.select();
      C.toast("浏览器未允许自动复制，请手动复制", true);
    });
  });

  if (applyBtn) applyBtn.addEventListener("click", function () {
    var result = aiResultEl.value.trim();
    if (!result) return C.toast("请先粘贴 AI 返回的文案", true);
    if (!state.editingId) {
      saveDraftIfNeeded().then(function () { applyBtn.click(); }).catch(function (err) { C.toast(err.message, true); });
      return;
    }
    function doApply(force) {
      return C.api("/posts/" + state.editingId + "/apply-result", {
        method: "POST",
        body: { ai_result: result, force: force },
      });
    }
    doApply(false).then(function (data) {
      form.elements.caption.value = data.caption;
      updateChar();
      C.toast("AI 结果已填入正文");
    }).catch(function (err) {
      if (err.status === 409 && err.code === "confirm_required") {
        if (!window.confirm("当前正文已有内容，确定用 AI 结果覆盖吗？覆盖后原正文将丢失。")) return;
        doApply(true).then(function (data) {
          form.elements.caption.value = data.caption;
          updateChar();
          C.toast("正文已覆盖");
        }).catch(function (e2) { C.toast(e2.message || "填入失败", true); });
      } else {
        C.toast(err.message || "填入失败", true);
      }
    });
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    C.setAlert(form, "");
    var payload = collect();
    saveBtn.disabled = true;
    var original = saveBtn.textContent;
    saveBtn.textContent = "保存中…";
    var req = state.editingId
      ? C.api("/posts/" + state.editingId, { method: "PATCH", body: payload })
      : C.api("/posts", { method: "POST", body: payload });
    req.then(function () {
      C.closeDialog(dialog);
      C.toast(state.editingId ? "文案已更新" : "文案已创建");
      return load();
    }).catch(function (err) {
      C.setAlert(form, err.message || "保存失败，请稍后重试。");
    }).then(function () {
      saveBtn.disabled = false;
      saveBtn.textContent = original;
    });
  });

  if (deleteBtn) deleteBtn.addEventListener("click", function () {
    if (!state.editingId) return;
    if (!window.confirm("确定删除这条平台文案吗？删除后可以重新生成，但原内容不可恢复。")) return;
    C.api("/posts/" + state.editingId, { method: "DELETE" }).then(function () {
      C.closeDialog(dialog);
      C.toast("文案已删除");
      state.page = 1;
      return load();
    }).catch(function (err) { C.toast(err.message || "删除失败", true); });
  });

  var params = new URLSearchParams(location.search);
  if (params.get("topic_id")) state.topicId = params.get("topic_id");
  if (params.get("product_id")) state.productId = params.get("product_id");
  if (params.get("platform")) state.platform = params.get("platform");
  if (params.get("status")) state.status = params.get("status");

  Promise.all([loadLookups(), load()]).then(function () {
    if (topicFilterEl && state.topicId) topicFilterEl.value = state.topicId;
    if (productFilterEl && state.productId) productFilterEl.value = state.productId;
    if (platformEl && state.platform) platformEl.value = state.platform;
    if (statusEl && state.status) statusEl.value = state.status;
    var openId = params.get("open");
    if (params.get("new") === "1") openNew();
    else if (openId && /^\d+$/.test(openId)) openEdit(openId);
    if (params.get("new") || openId) {
      params.delete("new"); params.delete("open");
      var qs = params.toString();
      history.replaceState(null, "", location.pathname + (qs ? "?" + qs : ""));
    }
  });
})();
