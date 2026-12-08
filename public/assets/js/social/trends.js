/* 社媒工作台 · 市场趋势情报 */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var PLATFORM_LABELS = {
    instagram: "Instagram",
    facebook: "Facebook",
    tiktok: "TikTok",
    youtube: "YouTube",
    pinterest: "Pinterest",
    x: "X / Twitter",
    other: "其他",
  };
  var FORMAT_LABELS = {
    single_image: "单张图片",
    carousel: "多图轮播",
    reels: "Reels 短视频",
    koc_video: "真人 KOC 视频",
    ai_video: "AI 视频",
    product_video: "产品展示视频",
    talking_video: "口播视频",
    other: "其他",
  };
  var FRESHNESS_LABELS = { recent: "近期趋势", watch: "持续观察", history: "历史参考" };

  var state = {
    tab: "brand",
    brandId: "",
    brands: [],
    conditions: null,
    sources: [],
    lastRun: null,
    pages: { brand: 1, shared: 1, mine: 1 },
    totals: { brand: 0, shared: 0, mine: 0 },
    loaded: {},
    items: { brand: [], shared: [], mine: [] },
    editing: null,
    loading: false,
    selected: new Set(),
    lastAnalysis: null,
    lastRefs: [],
    aiBusy: false,
  };

  var el = {};

  function $(id) { return document.getElementById(id); }

  function badgePlatform(platform) {
    return '<span class="s-chip ' + C.platformClass(platform) + '">' + C.esc(PLATFORM_LABELS[platform] || platform) + "</span>";
  }

  function badgeFreshness(key) {
    return '<span class="s-badge is-' + C.esc(key) + '">' + C.esc(FRESHNESS_LABELS[key] || key) + "</span>";
  }

  function badgeVisibility(visibility) {
    return visibility === "shared"
      ? '<span class="s-badge is-published">已共享</span>'
      : '<span class="s-badge is-draft">私有</span>';
  }

  function sourceStatusLabel(status) {
    if (status === "available") return "可用";
    if (status === "not_configured") return "待配置 / 授权";
    if (status === "unavailable") return "不可用";
    if (status === "success") return "成功";
    if (status === "error") return "失败";
    if (status === "skipped") return "已跳过";
    return status || "未知";
  }

  function statusBadge(status) {
    var cls = status === "success" || status === "available" ? "is-published"
      : status === "error" || status === "failed" ? "is-archived"
        : "is-review";
    return '<span class="s-badge ' + cls + '">' + C.esc(sourceStatusLabel(status)) + "</span>";
  }

  function summaryText(item) {
    return item.summary ? C.esc(item.summary) : "";
  }

  function metricText(item) {
    var bits = [];
    if (item.views != null) bits.push("浏览 " + item.views);
    if (item.likes != null) bits.push("点赞 " + item.likes);
    if (item.comments != null) bits.push("评论 " + item.comments);
    return bits.join(" · ");
  }

  function trendCard(item, owner, scope) {
    var actions = [
      '<button class="btn btn-ghost btn-sm" type="button" data-ai-analyze="' + item.id + '" data-scope="' + C.esc(scope || "brand") + '">AI 分析</button>',
      '<a class="btn btn-ghost btn-sm" href="' + C.esc(item.source_url) + '" target="_blank" rel="noopener noreferrer">查看原文</a>',
    ];
    if (owner) {
      actions.push('<button class="btn btn-ghost btn-sm" type="button" data-edit="' + item.id + '">编辑</button>');
      actions.push(
        '<button class="btn btn-ghost btn-sm" type="button" data-visibility="' + item.id + '" data-next="' +
          (item.visibility === "shared" ? "private" : "shared") + '">' +
          (item.visibility === "shared" ? "撤销共享" : "设为共享") +
          "</button>"
      );
      actions.push('<button class="btn btn-ghost btn-sm s-danger" type="button" data-delete="' + item.id + '">删除</button>');
    }
    var tags = (item.hashtags || []).map(function (tag) {
      return '<span class="s-trend-tag">' + C.esc(tag) + "</span>";
    }).join("");
    var metrics = metricText(item);
    return '<article class="s-card s-trend-card">' +
      '<div class="s-trend-card-top">' +
      '<label class="s-trend-select" title="选择用于 AI 分析"><input type="checkbox" data-trend-select data-scope="' +
      C.esc(scope || "brand") + '" data-id="' + item.id + '"></label>' +
      badgePlatform(item.platform) + badgeFreshness(item.freshness_status) +
      (owner ? badgeVisibility(item.visibility) : "") +
      (item.source_type === "automatic" ? '<span class="s-badge is-scheduled">自动采集</span>' : "") +
      "</div>" +
      '<h3><a href="' + C.esc(item.source_url) + '" target="_blank" rel="noopener noreferrer">' +
      C.esc(item.title || item.source_url) + "</a></h3>" +
      (item.summary ? '<p class="s-trend-summary">' + summaryText(item) + "</p>" : "") +
      (tags ? '<div class="s-trend-tags">' + tags + "</div>" : "") +
      '<div class="s-trend-meta">' +
      (owner && item.brand_name ? "<span>品牌：" + C.esc(item.brand_name) + "</span>" : "") +
      (!owner && item.submitted_by_label ? "<span>提交：" + C.esc(item.submitted_by_label) + "</span>" : "") +
      (item.source_name ? "<span>来源：" + C.esc(item.source_name) + "</span>" : "") +
      (item.source_type === "automatic" && item.match_terms && item.match_terms.length
        ? "<span>匹配：" + C.esc(item.match_terms.slice(0, 6).join("、")) + "</span>"
        : "") +
      (item.collected_at ? "<span>采集：" + C.fmtDate(item.collected_at) + "</span>" : "") +
      (item.published_at ? "<span>发布：" + C.fmtDate(item.published_at) + "</span>" : "") +
      (metrics ? "<span>" + metrics + "</span>" : "") +
      "</div>" +
      (item.collection_status && item.collection_status !== "success"
        ? '<p class="s-trend-warn">采集状态：' + C.esc(item.collection_status) + (item.error_message ? " · " + C.esc(item.error_message) : "") + "</p>"
        : "") +
      '<div class="s-trend-card-actions">' + actions.join("") + "</div>" +
      "</article>";
  }

  function emptyToggle(listEl, emptyEl, count) {
    if (!listEl || !emptyEl) return;
    var empty = count === 0;
    emptyEl.hidden = !empty;
    listEl.hidden = empty;
  }

  function renderPager(target, total, page, pageSize, onPage) {
    if (!target) return;
    var pages = Math.max(1, Math.ceil(total / pageSize));
    if (pages <= 1) {
      target.innerHTML = "";
      return;
    }
    target.innerHTML =
      '<button class="btn btn-ghost btn-sm" type="button" data-page="' + (page - 1) + '"' + (page <= 1 ? " disabled" : "") + ">上一页</button>" +
      "<span>第 " + page + " / " + pages + " 页</span>" +
      '<button class="btn btn-ghost btn-sm" type="button" data-page="' + (page + 1) + '"' + (page >= pages ? " disabled" : "") + ">下一页</button>";
    target.querySelectorAll("[data-page]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var next = Number(btn.getAttribute("data-page"));
        if (next >= 1 && next <= pages) onPage(next);
      });
    });
  }

  function paramsFor(prefix, page) {
    var params = new URLSearchParams();
    var map = {
      q: "q",
      platform: "platform",
      country: "country",
      industry: "industry",
      format: "content_format",
      freshness: "freshness",
      from: "date_from",
      to: "date_to",
      visibility: "visibility",
    };
    Object.keys(map).forEach(function (key) {
      var node = $(prefix + "-" + key);
      if (node && node.value) params.set(map[key], node.value);
    });
    params.set("page", String(page || 1));
    params.set("page_size", "12");
    return params;
  }

  function renderSources() {
    var box = $("s-trend-sources");
    if (!box) return;
    box.innerHTML = (state.sources || []).map(function (source) {
      return '<div class="s-trend-source">' +
        '<div class="s-trend-source-head"><b>' + C.esc(source.name) + "</b>" + statusBadge(source.status) + "</div>" +
        "<p>" + C.esc(source.message || "") + "</p>" +
        (source.limits && source.limits.length
          ? "<ul>" + source.limits.map(function (item) { return "<li>" + C.esc(item) + "</li>"; }).join("") + "</ul>"
          : "") +
        (source.fields && source.fields.length
          ? '<p class="s-hint">可获取字段：' + C.esc(source.fields.join("、")) + "</p>"
          : "") +
        (source.official_url
          ? '<a class="s-link" href="' + C.esc(source.official_url) + '" target="_blank" rel="noopener noreferrer">打开官方入口</a>'
          : "") +
        "</div>";
    }).join("");
  }

  function renderConditions() {
    var box = $("s-trend-conditions");
    if (!box) return;
    if (!state.conditions) {
      box.innerHTML = '<div class="s-empty"><b>还没有采集条件</b><p>先选择品牌，再按品牌档案生成采集条件。</p></div>';
      return;
    }
    var c = state.conditions;
    var chips = [];
    if (c.industry) chips.push("行业：" + c.industry);
    if (c.niche) chips.push("细分：" + c.niche);
    (c.countries || []).forEach(function (item) { chips.push("地区：" + item); });
    (c.platforms || []).forEach(function (item) { chips.push("平台：" + (PLATFORM_LABELS[item] || item)); });
    (c.product_types || []).forEach(function (item) { chips.push("产品：" + item); });
    var lines = [];
    if ((c.keywords || []).length) lines.push("关键词：" + c.keywords.join("、"));
    if ((c.topics || []).length) lines.push("话题：" + c.topics.join("、"));
    if ((c.customer_segments || []).length) lines.push("客户：" + c.customer_segments.join("、"));
    box.innerHTML =
      '<div class="s-trend-condition-head"><b>当前品牌采集条件</b>' +
      '<span class="s-hint">' + (c.generated_at ? "生成于 " + C.fmtDate(c.generated_at) : "尚未保存") + "</span></div>" +
      (chips.length ? '<div class="s-trend-chip-row">' + chips.map(function (text) { return '<span class="s-chip">' + C.esc(text) + "</span>"; }).join("") + "</div>" : "") +
      (lines.length ? '<div class="s-trend-condition-lines">' + lines.map(function (text) { return "<p>" + C.esc(text) + "</p>"; }).join("") + "</div>" : '<p class="s-hint">关键词与话题为空，可手动调整。</p>') +
      (state.lastRun
        ? '<div class="s-trend-last-run">最近采集：' + statusBadge(state.lastRun.status) + " " +
          C.esc(state.lastRun.message || "") + " " + C.fmtDate(state.lastRun.finished_at || state.lastRun.started_at) + "</div>"
        : "");
  }

  function loadSources() {
    C.api("/trends/sources").then(function (data) {
      state.sources = data.sources || [];
      renderSources();
    }).catch(function (err) {
      var box = $("s-trend-sources");
      if (box) box.innerHTML = '<p class="s-hint">' + C.esc(err.message || "数据源状态读取失败") + "</p>";
    });
  }

  function loadConditions() {
    if (!state.brandId) {
      state.conditions = null;
      renderConditions();
      return Promise.resolve();
    }
    return C.api("/trends/conditions?brand_id=" + encodeURIComponent(state.brandId)).then(function (data) {
      state.conditions = data.conditions;
      state.lastRun = data.last_run;
      state.sources = data.sources || state.sources;
      renderConditions();
      renderSources();
    }).catch(function (err) {
      C.setAlert(el.alert, err.message || "采集条件读取失败");
      state.conditions = null;
      renderConditions();
    });
  }

  function loadBrand(page) {
    clearSelection();
    if (!state.brandId) {
      state.loaded.brand = true;
      state.totals.brand = 0;
      $("s-trend-list").innerHTML = "";
      emptyToggle($("s-trend-list"), $("s-trend-empty"), 0);
      $("s-trend-empty").querySelector("b").textContent = "请先创建品牌档案";
      $("s-trend-empty").querySelector("p").textContent = "市场趋势按品牌隔离，创建品牌后才能生成采集条件。";
      return;
    }
    $("s-trend-empty").querySelector("b").textContent = "还没有品牌趋势数据";
    $("s-trend-empty").querySelector("p").textContent = "自动采集数据源需要授权或配置。你可以先运行采集查看数据源状态，或通过“添加案例”沉淀优秀案例。";
    var params = paramsFor("s-trend", page);
    params.set("brand_id", state.brandId);
    C.api("/trends?" + params.toString()).then(function (data) {
      state.loaded.brand = true;
      state.pages.brand = data.page;
      state.totals.brand = data.total;
      state.items.brand = data.items || [];
      $("s-trend-count").textContent = data.total + " 条";
      $("s-trend-list").innerHTML = state.items.brand.map(function (item) { return trendCard(item, false, "brand"); }).join("");
      emptyToggle($("s-trend-list"), $("s-trend-empty"), data.total);
      renderPager($("s-trend-pager"), data.total, data.page, data.page_size, function (next) { loadBrand(next); });
    }).catch(function (err) {
      C.setAlert(el.alert, err.message || "品牌趋势读取失败");
    });
  }

  function loadShared(page) {
    clearSelection();
    var params = paramsFor("s-shared", page);
    C.api("/trends/shared?" + params.toString()).then(function (data) {
      state.loaded.shared = true;
      state.pages.shared = data.page;
      state.totals.shared = data.total;
      state.items.shared = data.items || [];
      $("s-shared-count").textContent = data.total + " 条";
      $("s-shared-list").innerHTML = state.items.shared.map(function (item) { return trendCard(item, false, "shared"); }).join("");
      emptyToggle($("s-shared-list"), $("s-shared-empty"), data.total);
      renderPager($("s-shared-pager"), data.total, data.page, data.page_size, function (next) { loadShared(next); });
    }).catch(function (err) {
      C.setAlert(el.alert, err.message || "共享案例读取失败");
    });
  }

  function loadMine(page) {
    clearSelection();
    var params = paramsFor("s-mine", page);
    C.api("/trends/mine?" + params.toString()).then(function (data) {
      state.loaded.mine = true;
      state.pages.mine = data.page;
      state.totals.mine = data.total;
      state.items.mine = data.items || [];
      $("s-mine-count").textContent = data.total + " 条";
      $("s-mine-list").innerHTML = state.items.mine.map(function (item) { return trendCard(item, true, "mine"); }).join("");
      emptyToggle($("s-mine-list"), $("s-mine-empty"), data.total);
      renderPager($("s-mine-pager"), data.total, data.page, data.page_size, function (next) { loadMine(next); });
    }).catch(function (err) {
      C.setAlert(el.alert, err.message || "我的案例读取失败");
    });
  }

  function selectedItems() {
    var out = [];
    state.selected.forEach(function (key) {
      var parts = String(key).split(":");
      if (parts[0] && parts[1]) out.push({ scope: parts[0], id: Number(parts[1]) });
    });
    return out;
  }

  function updateAiBar() {
    var countEl = $("s-trend-ai-count");
    if (countEl) countEl.textContent = "已选 " + state.selected.size + " 条";
    var btn = $("s-trend-ai-run");
    if (btn) btn.disabled = state.aiBusy || state.selected.size === 0;
  }

  function syncSelectionFromDom(listId) {
    var list = $(listId);
    if (!list) return;
    list.querySelectorAll("[data-trend-select]").forEach(function (input) {
      var key = input.getAttribute("data-scope") + ":" + input.getAttribute("data-id");
      if (input.checked) state.selected.add(key);
      else state.selected.delete(key);
    });
    updateAiBar();
  }

  function clearSelection() {
    state.selected.clear();
    document.querySelectorAll("[data-trend-select]").forEach(function (input) {
      input.checked = false;
    });
    updateAiBar();
  }

  function loadAiStatus() {
    C.api("/ai/status")
      .then(function (data) {
        var quota = data.quota || {};
        var node = $("s-trend-ai-quota");
        if (!node) return;
        if (!data.available) {
          node.textContent = "AI 未配置";
          return;
        }
        var text = "今日用量 " + (quota.member_used || 0) + " / " + (quota.member_limit || 0) + " Neurons";
        if (Number(quota.member_estimated_neurons) > 0) {
          text += "（含估算 " + quota.member_estimated_neurons + "）";
        }
        node.textContent = text;
      })
      .catch(function () {
        /* 状态读取失败不阻断页面 */
      });
  }

  function renderAiResult(analysis, cached) {
    var box = $("s-trend-ai-result");
    if (!box) return;
    if (!analysis) {
      box.innerHTML = '<div class="s-empty"><b>暂无分析结果</b><p>请选择趋势后点击「AI 分析」。</p></div>';
      return;
    }
    var result = analysis.result || {};
    var items = result.items || [];
    var html =
      '<div class="s-ai-meta">' +
      '<span class="s-chip">模型：' + C.esc(analysis.model_label || analysis.model) + "</span>" +
      '<span class="s-chip">分析时间：' + C.fmtDate(analysis.created_at) + "</span>" +
      '<span class="s-chip">' + (cached ? "复用已有结果" : "本次新调用") + "</span>" +
      '<span class="s-badge is-review">AI 判断</span>' +
      "</div>";
    html +=
      '<section class="s-ai-section"><h3>整体结论</h3><p>' + C.esc(result.overall_summary || "待补充") + "</p>" +
      '<p class="s-hint">品牌匹配：' + C.esc(result.brand_match_label || "未知") +
      (result.brand_match_reason ? " · " + C.esc(result.brand_match_reason) : "") +
      "</p></section>";
    html +=
      '<div class="s-ai-grid">' +
      items
        .map(function (item) {
          var platforms = (item.recommended_platforms || [])
            .map(function (p) { return C.platformLabel(p); })
            .join("、") || "待补充";
          var formats = (item.recommended_formats || [])
            .map(function (f) { return FORMAT_LABELS[f] || f; })
            .join("、") || "待补充";
          return (
            '<article class="s-ai-item">' +
            '<div class="s-trend-card-top">' +
            '<span class="s-badge is-published">' + C.esc((item.brand_relevance && item.brand_relevance.label) || "未知") + "</span>" +
            '<span class="s-chip">' + C.esc(PLATFORM_LABELS[item.platform] || item.platform) + "</span>" +
            '<span class="s-badge is-draft">AI 判断</span>' +
            "</div>" +
            "<h4>" + C.esc(item.theme || "待补充") + "</h4>" +
            "<p>" + C.esc(item.summary || "待补充") + "</p>" +
            (item.brand_relevance && item.brand_relevance.reason
              ? '<p class="s-hint">品牌相关性：' + C.esc(item.brand_relevance.reason) + "</p>"
              : "") +
            "<p><b>内容机会：</b>" + C.esc(item.content_opportunity || "待补充") + "</p>" +
            '<p class="s-hint">推荐平台：' + C.esc(platforms) + " · 推荐形式：" + C.esc(formats) + "</p>" +
            (item.related_products && item.related_products.length
              ? '<p class="s-hint">可关联产品：' + C.esc(item.related_products.join("、")) + "</p>"
              : "") +
            "<p><b>执行建议：</b>" + C.esc(item.recommendation || "待补充") + "</p>" +
            '<p class="s-hint">互动数据：暂无数据（不虚构浏览量、点赞量、评论量）</p>' +
            '<a class="s-link" href="' + C.esc(item.source_url) + '" target="_blank" rel="noopener noreferrer">查看原始来源</a>' +
            "</article>"
          );
        })
        .join("") +
      "</div>";
    var caveats = result.caveats || [];
    html +=
      '<section class="s-ai-section s-ai-caveats"><h3>数据说明</h3><ul>' +
      caveats.map(function (item) { return "<li>" + C.esc(item) + "</li>"; }).join("") +
      "<li>已有数据来自实际采集或学员提交；规则匹配仅表示关键词命中；AI 判断不是已验证的市场事实。</li></ul></section>";
    box.innerHTML = html;
    state.lastRefs = (analysis.sources || []).map(function (source) {
      return { scope: source.scope, id: source.trend_id };
    });
  }

  function runAiAnalyze(items, options) {
    options = options || {};
    if (state.aiBusy) return;
    if (!items.length) {
      C.toast("请先勾选趋势或案例", true);
      return;
    }
    state.aiBusy = true;
    updateAiBar();
    var dialog = $("s-trend-ai-dialog");
    $("s-trend-ai-result").innerHTML = '<div class="s-skeleton">AI 分析中，请稍候…</div>';
    C.openDialog(dialog);
    var mode = options.mode || ($("s-trend-ai-mode") ? $("s-trend-ai-mode").value : "standard");
    C.api("/trends/ai/analyze", {
      method: "POST",
      body: { brand_id: state.brandId, items: items, mode: mode, refresh: !!options.refresh },
    })
      .then(function (data) {
        state.lastAnalysis = data.analysis;
        renderAiResult(data.analysis, data.cached);
        if (data.usage) {
          var source = data.usage.neuron_source;
          var sourceLabel =
            source === "estimated" ? "（估算）" : source === "none" ? "（未返回用量）" : "（接口返回）";
          C.toast("AI 分析完成 · 消耗 " + (data.usage.neurons || 0) + " Neurons" + sourceLabel);
        }
        else C.toast(data.cached ? "已复用相同数据的分析结果" : "AI 分析完成");
        loadAiStatus();
      })
      .catch(function (err) {
        $("s-trend-ai-result").innerHTML =
          '<div class="s-empty"><b>AI 分析失败</b><p>' + C.esc(err.message || "请稍后重试") + "</p></div>";
        loadAiStatus();
      })
      .then(function () {
        state.aiBusy = false;
        updateAiBar();
      });
  }

  function openSingleAnalysis(scope, id) {
    C.api(
      "/trends/ai/analysis?brand_id=" + encodeURIComponent(state.brandId) +
        "&scope=" + encodeURIComponent(scope) +
        "&trend_id=" + encodeURIComponent(id)
    )
      .then(function (data) {
        if (data.analysis) {
          state.lastAnalysis = data.analysis;
          renderAiResult(data.analysis, true);
          C.openDialog($("s-trend-ai-dialog"));
        } else {
          runAiAnalyze([{ scope: scope, id: Number(id) }]);
        }
      })
      .catch(function () {
        runAiAnalyze([{ scope: scope, id: Number(id) }]);
      });
  }

  function toTopicFromAnalysis() {
    var refs = state.lastRefs || [];
    if (!refs.length) {
      C.toast("没有可转化的趋势来源", true);
      return;
    }
    var value = refs.map(function (ref) { return ref.scope + ":" + ref.id; }).join(",");
    location.href = "/member/app/social/topics/?new=1&refs=" + encodeURIComponent(value);
  }

  function switchTab(tab) {
    state.tab = tab;
    el.tabs.querySelectorAll("[data-tab]").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-tab") === tab);
    });
    document.querySelectorAll(".s-trend-panel").forEach(function (panel) {
      panel.hidden = panel.getAttribute("data-panel") !== tab;
    });
    if (tab === "shared" && !state.loaded.shared) loadShared(1);
    if (tab === "mine" && !state.loaded.mine) loadMine(1);
  }

  function fillBrandSelects() {
    var options = state.brands.map(function (brand) {
      return '<option value="' + brand.id + '">' + C.esc(brand.name) + "</option>";
    }).join("");
    $("s-trend-brand").innerHTML = options || '<option value="">暂无品牌</option>';
    $("s-trend-form-brand").innerHTML = options || '<option value="">暂无品牌</option>';
    if (state.brandId) $("s-trend-brand").value = state.brandId;
    if (state.brandId) $("s-trend-form-brand").value = state.brandId;
  }

  function loadBrands() {
    return C.api("/brands?page_size=50").then(function (data) {
      state.brands = data.items || [];
      var query = new URLSearchParams(location.search).get("brand_id");
      if (query && state.brands.some(function (b) { return String(b.id) === String(query); })) {
        state.brandId = String(query);
      }
      if (!state.brandId && state.brands.length) state.brandId = String(state.brands[0].id);
      fillBrandSelects();
    });
  }

  function openAdd() {
    state.editing = null;
    var form = $("s-trend-form");
    form.reset();
    form.elements.source_url.readOnly = false;
    $("s-trend-dialog-title").textContent = "添加案例";
    $("s-trend-form").querySelector("[data-delete]").hidden = true;
    form.querySelector("[data-save]").textContent = "保存案例";
    $("s-trend-form-hint").textContent = "保存时会尝试读取公开页面标题和摘要；读取失败不影响保存，可手动补充。";
    if (state.brandId) form.elements.brand_id.value = state.brandId;
    C.setAlert(form, "");
    C.openDialog($("s-trend-dialog"));
  }

  function openEdit(item) {
    state.editing = item;
    var form = $("s-trend-form");
    form.reset();
    form.elements.source_url.value = item.source_url;
    form.elements.source_url.readOnly = true;
    form.elements.brand_id.value = item.brand_id;
    form.elements.platform.value = item.platform || "";
    form.elements.content_format.value = item.content_format || "";
    form.elements.published_at.value = item.published_at ? String(item.published_at).slice(0, 10) : "";
    form.elements.title.value = item.title || "";
    form.elements.summary.value = item.summary || "";
    form.elements.industry.value = item.industry || "";
    form.elements.visibility.value = item.visibility || "private";
    form.elements.note.value = item.note || "";
    $("s-trend-dialog-title").textContent = "编辑案例";
    form.querySelector("[data-delete]").hidden = false;
    form.querySelector("[data-save]").textContent = "保存修改";
    $("s-trend-form-hint").textContent = "仅提交者本人可以修改或删除该案例。";
    C.setAlert(form, "");
    C.openDialog($("s-trend-dialog"));
  }

  function submitCase(event) {
    event.preventDefault();
    var form = $("s-trend-form");
    var body = {
      source_url: form.elements.source_url.value.trim(),
      brand_id: form.elements.brand_id.value,
      platform: form.elements.platform.value,
      title: form.elements.title.value.trim(),
      summary: form.elements.summary.value.trim(),
      industry: form.elements.industry.value.trim(),
      content_format: form.elements.content_format.value,
      published_at: form.elements.published_at.value,
      note: form.elements.note.value.trim(),
      visibility: form.elements.visibility.value,
    };
    if (!body.source_url) {
      C.setAlert(form, "请填写内容链接。");
      return;
    }
    if (!body.brand_id) {
      C.setAlert(form, "请选择所属品牌。");
      return;
    }
    var save = form.querySelector("[data-save]");
    save.disabled = true;
    C.setAlert(form, "");
    var request = state.editing
      ? C.api("/trends/cases/" + state.editing.id, { method: "PATCH", body: body })
      : C.api("/trends/cases", { method: "POST", body: body });
    request.then(function (data) {
      C.closeDialog($("s-trend-dialog"));
      C.toast(state.editing ? "案例已更新" : "案例已保存");
      if (data.metadata_status && data.metadata_status !== "ok" && data.metadata_status !== "not_requested") {
        C.toast("未能自动读取页面信息，可编辑补充标题和摘要", true);
      }
      state.loaded.shared = false;
      state.loaded.mine = false;
      if (state.tab === "mine") loadMine(1);
      if (state.tab === "shared") loadShared(1);
      if (state.tab === "brand") loadBrand(1);
    }).catch(function (err) {
      C.setAlert(form, err.message || "保存失败，请稍后重试。");
    }).then(function () {
      save.disabled = false;
    });
  }

  function deleteCase(id) {
    if (!window.confirm("确定删除这条案例？删除后无法恢复。")) return;
    C.api("/trends/cases/" + id, { method: "DELETE" }).then(function () {
      C.closeDialog($("s-trend-dialog"));
      C.toast("案例已删除");
      loadMine(state.pages.mine);
      state.loaded.shared = false;
    }).catch(function (err) {
      C.toast(err.message || "删除失败", true);
    });
  }

  function toggleVisibility(id, next) {
    C.api("/trends/cases/" + id, { method: "PATCH", body: { visibility: next } }).then(function () {
      C.toast(next === "shared" ? "已设为共享" : "已撤销共享");
      loadMine(state.pages.mine);
      state.loaded.shared = false;
      if (state.tab === "shared") loadShared(1);
    }).catch(function (err) {
      C.toast(err.message || "操作失败", true);
    });
  }

  function openConditions() {
    if (!state.conditions) {
      C.toast("请先选择品牌并生成采集条件", true);
      return;
    }
    var form = $("s-trend-conditions-form");
    var c = state.conditions;
    form.elements.industry.value = c.industry || "";
    form.elements.niche.value = c.niche || "";
    form.elements.keywords.value = (c.keywords || []).join("\n");
    form.elements.countries.value = (c.countries || []).join("\n");
    form.elements.topics.value = (c.topics || []).join("\n");
    form.elements.product_types.value = (c.product_types || []).join("\n");
    form.elements.product_keywords.value = (c.product_keywords || []).join("\n");
    form.querySelectorAll('input[name="platforms"]').forEach(function (input) {
      input.checked = (c.platforms || []).indexOf(input.value) >= 0;
    });
    C.setAlert(form, "");
    C.openDialog($("s-trend-conditions-dialog"));
  }

  function splitLines(value) {
    return String(value || "").split(/[\n,，、]/).map(function (item) { return item.trim(); }).filter(Boolean);
  }

  function submitConditions(event) {
    event.preventDefault();
    var form = $("s-trend-conditions-form");
    var platforms = [];
    form.querySelectorAll('input[name="platforms"]:checked').forEach(function (input) { platforms.push(input.value); });
    var body = {
      brand_id: state.brandId,
      industry: form.elements.industry.value.trim(),
      niche: form.elements.niche.value.trim(),
      keywords: splitLines(form.elements.keywords.value),
      countries: splitLines(form.elements.countries.value),
      topics: splitLines(form.elements.topics.value),
      product_types: splitLines(form.elements.product_types.value),
      product_keywords: splitLines(form.elements.product_keywords.value),
      platforms: platforms,
    };
    C.api("/trends/conditions", { method: "PUT", body: body }).then(function (data) {
      state.conditions = data.conditions;
      renderConditions();
      C.closeDialog($("s-trend-conditions-dialog"));
      C.toast("采集条件已保存");
      loadBrand(1);
    }).catch(function (err) {
      C.setAlert(form, err.message || "保存失败");
    });
  }

  function regenerateConditions(fromDialog) {
    C.api("/trends/conditions/regenerate", { method: "POST", body: { brand_id: state.brandId } }).then(function (data) {
      state.conditions = data.conditions;
      renderConditions();
      if (fromDialog) openConditions();
      C.toast("已按品牌档案重新生成采集条件");
      loadBrand(1);
    }).catch(function (err) {
      C.toast(err.message || "生成失败", true);
    });
  }

  function collectNow() {
    if (!state.brandId) {
      C.toast("请先选择品牌", true);
      return;
    }
    var btn = $("s-trend-collect");
    btn.disabled = true;
    btn.textContent = "采集中…";
    C.setAlert(el.alert, "");
    C.api("/trends/collect", { method: "POST", body: { brand_id: state.brandId } }).then(function (data) {
      state.lastRun = data.run;
      renderConditions();
      var runBox = $("s-trend-run");
      runBox.hidden = false;
      runBox.innerHTML = '<b>' + C.esc(data.run.message) + "</b>" +
        '<div class="s-trend-run-sources">' + (data.run.sources || []).map(function (source) {
          return '<span class="s-trend-run-source">' + C.esc(source.name) + " " + statusBadge(source.status) +
            (source.message ? " · " + C.esc(source.message) : "") + "</span>";
        }).join("") + "</div>";
      C.toast(data.run.message);
      loadBrand(1);
    }).catch(function (err) {
      C.setAlert(el.alert, err.message || "采集失败");
    }).then(function () {
      btn.disabled = false;
      btn.textContent = "运行采集";
    });
  }

  function bindFilters(prefix, loader) {
    ["q", "country", "industry", "from", "to"].forEach(function (key) {
      var node = $(prefix + "-" + key);
      if (node) node.addEventListener("input", C.debounce(function () { loader(1); }, 320));
    });
    ["platform", "format", "freshness", "visibility"].forEach(function (key) {
      var node = $(prefix + "-" + key);
      if (node) node.addEventListener("change", function () { loader(1); });
    });
  }

  function init() {
    el.alert = $("s-trend-alert");
    el.tabs = $("s-trend-tabs");
    loadSources();
    loadAiStatus();
    loadBrands().then(function () {
      loadConditions();
      loadBrand(1);
    }).catch(function (err) {
      C.setAlert(el.alert, err.message || "品牌读取失败");
    });

    $("s-trend-brand").addEventListener("change", function (event) {
      state.brandId = event.target.value;
      state.loaded.brand = false;
      loadConditions();
      loadBrand(1);
    });
    el.tabs.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-tab]");
      if (btn) switchTab(btn.getAttribute("data-tab"));
    });
    bindFilters("s-trend", function (page) { loadBrand(page); });
    bindFilters("s-shared", function (page) { loadShared(page); });
    bindFilters("s-mine", function (page) { loadMine(page); });

    $("s-trend-add").addEventListener("click", openAdd);
    document.querySelectorAll("[data-trend-add]").forEach(function (btn) {
      btn.addEventListener("click", openAdd);
    });
    $("s-trend-conditions-edit").addEventListener("click", openConditions);
    $("s-trend-regenerate").addEventListener("click", function () { regenerateConditions(false); });
    $("s-trend-collect").addEventListener("click", collectNow);
    $("s-trend-form").addEventListener("submit", submitCase);
    $("s-trend-conditions-form").addEventListener("submit", submitConditions);
    $("s-trend-conditions-regenerate").addEventListener("click", function () { regenerateConditions(true); });

    $("s-trend-dialog").querySelector("[data-delete]").addEventListener("click", function () {
      if (state.editing) deleteCase(state.editing.id);
    });

    ["s-trend-list", "s-shared-list", "s-mine-list"].forEach(function (id) {
      $(id).addEventListener("click", function (event) {
        var aiBtn = event.target.closest("[data-ai-analyze]");
        if (aiBtn) {
          openSingleAnalysis(aiBtn.getAttribute("data-scope"), Number(aiBtn.getAttribute("data-ai-analyze")));
          return;
        }
        var edit = event.target.closest("[data-edit]");
        if (edit) {
          var id = Number(edit.getAttribute("data-edit"));
          var item = state.items.mine.filter(function (x) { return x.id === id; })[0];
          if (item) openEdit(item);
          return;
        }
        var del = event.target.closest("[data-delete]");
        if (del) {
          deleteCase(Number(del.getAttribute("data-delete")));
          return;
        }
        var vis = event.target.closest("[data-visibility]");
        if (vis) {
          toggleVisibility(Number(vis.getAttribute("data-visibility")), vis.getAttribute("data-next"));
        }
      });
      $(id).addEventListener("change", function (event) {
        if (event.target.closest("[data-trend-select]")) syncSelectionFromDom(id);
      });
    });

    var aiRunBtn = $("s-trend-ai-run");
    if (aiRunBtn) {
      aiRunBtn.addEventListener("click", function () {
        runAiAnalyze(selectedItems());
      });
    }
    var aiDialog = $("s-trend-ai-dialog");
    if (aiDialog) {
      aiDialog.querySelectorAll("[data-close]").forEach(function (btn) {
        btn.addEventListener("click", function () { C.closeDialog(aiDialog); });
      });
      $("s-trend-ai-refresh").addEventListener("click", function () {
        var refs = state.lastRefs || [];
        if (!refs.length) {
          C.toast("没有可重新分析的趋势", true);
          return;
        }
        runAiAnalyze(refs.map(function (ref) { return { scope: ref.scope, id: ref.id }; }), { refresh: true });
      });
      $("s-trend-ai-to-topic").addEventListener("click", toTopicFromAnalysis);
    }

    ["s-trend-dialog", "s-trend-conditions-dialog"].forEach(function (id) {
      var dialog = $(id);
      if (!dialog) return;
      dialog.querySelectorAll("[data-close]").forEach(function (btn) {
        btn.addEventListener("click", function () { C.closeDialog(dialog); });
      });
      dialog.addEventListener("click", function (event) {
        if (event.target === dialog) C.closeDialog(dialog);
      });
    });
    updateAiBar();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
