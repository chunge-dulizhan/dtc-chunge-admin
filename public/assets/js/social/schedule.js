/* 社媒工作台 · 内容排期（第三阶段） */
(function () {
  "use strict";

  var C = window.SocialCore;
  var PLATFORM_LABELS = { instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok" };
  var CATEGORY_LABELS = {
    education: "教育科普", brand_story: "品牌故事", product_intro: "产品介绍", promotion: "促销活动",
    case_study: "用户案例", testimonial: "用户评价", engagement: "互动话题", trend: "行业趋势", other: "其他",
  };
  var FORMAT_LABELS = {
    single_image: "单张图片", carousel: "多图轮播", reels: "Reels 短视频", koc_video: "真人 KOC 视频",
    ai_video: "AI 视频", product_video: "产品展示视频", talking_video: "口播视频", other: "其他",
  };
  var STATUS_LABELS = { planned: "计划发布", published: "已发布", canceled: "已取消" };

  var state = {
    view: "stash",
    anchor: todayStr(),
    stashPage: 1,
    stashTotal: 0,
    stash: [],
    calendar: [],
    pending: null,
    detailId: 0,
    dragType: "",
  };

  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function todayStr() { return dateStr(new Date()); }
  function dateStr(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function parseDate(s) { var p = String(s || "").split("-"); return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])); }
  function addDays(s, n) { var d = parseDate(s); d.setDate(d.getDate() + n); return dateStr(d); }
  function startOfWeek(s) { var d = parseDate(s); var w = (d.getDay() + 6) % 7; d.setDate(d.getDate() - w); return dateStr(d); }
  function startOfMonth(s) { var d = parseDate(s); d.setDate(1); return dateStr(d); }
  function addMonths(s, n) { var d = parseDate(s); d.setDate(1); d.setMonth(d.getMonth() + n); return dateStr(d); }
  function fmtMonthDay(s) { var d = parseDate(s); return (d.getMonth() + 1) + "月" + d.getDate() + "日"; }
  function weekdayName(s) { return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][parseDate(s).getDay()]; }

  function el(id) { return document.getElementById(id); }
  function val(id) { var node = el(id); return node ? String(node.value || "").trim() : ""; }

  function platformTag(p) {
    return '<span class="s-badge ' + C.platformClass(p) + '">' + C.esc(PLATFORM_LABELS[p] || p) + "</span>";
  }
  function statusTag(s) {
    return '<span class="s-badge ' + C.esc(s) + '">' + C.esc(STATUS_LABELS[s] || s) + "</span>";
  }
  function categoryTag(c) {
    if (!c) return "";
    return '<span class="s-badge">' + C.esc(CATEGORY_LABELS[c] || c) + "</span>";
  }
  function formatTag(f) {
    if (!f) return "";
    return '<span class="s-badge">' + C.esc(FORMAT_LABELS[f] || f) + "</span>";
  }

  /* ---------------- 选项与筛选 ---------------- */
  function fillSelect(node, items, placeholder) {
    if (!node) return;
    var html = '<option value="">' + C.esc(placeholder) + "</option>";
    items.forEach(function (item) {
      html += '<option value="' + C.esc(item.id) + '">' + C.esc(item.title || item.name || "") + "</option>";
    });
    node.innerHTML = html;
  }

  function loadOptions() {
    return Promise.all([
      C.api("/products?page_size=50").then(function (data) { fillSelect(el("s-schedule-product"), data.items || [], "全部产品"); }).catch(function () {}),
      C.api("/topics?page_size=50").then(function (data) { fillSelect(el("s-schedule-topic"), data.items || [], "全部选题"); }).catch(function () {}),
    ]);
  }

  /* ---------------- 暂存区 ---------------- */
  function stashQuery(page) {
    var parts = [];
    var q = val("s-schedule-search");
    if (q) parts.push("q=" + encodeURIComponent(q));
    var fieldMap = {
      platform: "s-schedule-platform",
      product_id: "s-schedule-product",
      topic_id: "s-schedule-topic",
      content_category: "s-schedule-category",
      content_format: "s-schedule-format",
    };
    Object.keys(fieldMap).forEach(function (key) {
      var v = val(fieldMap[key]);
      if (v) parts.push(key + "=" + encodeURIComponent(v));
    });
    parts.push("page=" + (page || 1));
    parts.push("page_size=30");
    return "/schedules/stash?" + parts.join("&");
  }

  function loadStash() {
    return C.api(stashQuery(state.stashPage)).then(function (data) {
      state.stash = data.items || [];
      state.stashTotal = data.total || 0;
      renderStash();
    }).catch(function (err) {
      C.toast(err.message || "暂存区加载失败", true);
    });
  }

  function renderStash() {
    var list = el("s-stash-list");
    if (!list) return;
    el("s-schedule-stash-count").textContent = "共 " + state.stashTotal + " 条待排期";
    el("s-stash-empty").hidden = state.stash.length > 0;
    list.innerHTML = state.stash.map(function (post) {
      var tags = platformTag(post.platform) + categoryTag(post.content_category) + formatTag(post.content_format);
      var meta = [post.product_title, post.topic_title].filter(Boolean).join(" · ");
      return '<article class="s-stash-card" data-post-id="' + post.id + '">' +
        '<div class="s-stash-tags">' + tags + "</div>" +
        '<h3>' + C.esc(post.title || "未命名文案") + "</h3>" +
        '<p class="s-stash-caption">' + C.esc(post.caption || "暂无正文，点击查看或先补充正文。") + "</p>" +
        (meta ? '<div class="s-stash-meta">' + C.esc(meta) + "</div>" : "") +
        '<div class="s-stash-actions">' +
          '<button class="btn btn-ghost btn-sm" type="button" data-view-post="' + post.id + '">查看文案</button>' +
          '<button class="btn btn-primary btn-sm" type="button" data-plan-post="' + post.id + '">安排日期</button>' +
        "</div></article>";
    }).join("");
    var pager = el("s-stash-pager");
    var pages = Math.max(1, Math.ceil(state.stashTotal / 30));
    pager.innerHTML = pages > 1
      ? '<button class="btn btn-ghost btn-sm" type="button" data-stash-prev ' + (state.stashPage <= 1 ? "disabled" : "") + ">上一页</button>" +
        '<span class="s-pager-info">' + state.stashPage + " / " + pages + "</span>" +
        '<button class="btn btn-ghost btn-sm" type="button" data-stash-next ' + (state.stashPage >= pages ? "disabled" : "") + ">下一页</button>"
      : "";
  }

  /* ---------------- 日历 ---------------- */
  function calendarRange() {
    if (state.view === "week") {
      var start = startOfWeek(state.anchor);
      return { from: start, to: addDays(start, 6), start: start, days: 7 };
    }
    var monthStart = startOfMonth(state.anchor);
    var gridStart = startOfWeek(monthStart);
    return { from: gridStart, to: addDays(gridStart, 41), start: gridStart, days: 42, monthStart: monthStart };
  }

  function loadCalendar() {
    var range = calendarRange();
    return C.api("/schedules?from=" + range.from + "&to=" + range.to + "&include_canceled=1")
      .then(function (data) {
        state.calendar = data.items || [];
        renderCalendar(range);
      })
      .catch(function (err) {
        C.toast(err.message || "日历加载失败", true);
      });
  }

  function itemsByDate() {
    var map = {};
    state.calendar.forEach(function (item) {
      (map[item.scheduled_date] = map[item.scheduled_date] || []).push(item);
    });
    Object.keys(map).forEach(function (key) {
      map[key].sort(function (a, b) {
        return String(a.scheduled_time || "00:00").localeCompare(String(b.scheduled_time || "00:00"));
      });
    });
    return map;
  }

  function scheduleItemHtml(item, compact) {
    var timeText = item.scheduled_time || "全天";
    return '<div class="s-cal-item ' + C.esc(item.status) + '" role="button" tabindex="0" ' +
      'data-schedule-id="' + item.id + '" title="' + C.esc(item.post_title + " · " + timeText) + '">' +
      '<span class="s-cal-time">' + C.esc(timeText) + "</span>" +
      '<span class="s-cal-platform ' + C.platformClass(item.platform) + '">' + C.esc(PLATFORM_LABELS[item.platform] || item.platform) + "</span>" +
      (compact ? "" : '<span class="s-cal-title">' + C.esc(item.post_title || "未命名文案") + "</span>") +
      (item.status !== "planned" ? '<span class="s-cal-status">' + C.esc(STATUS_LABELS[item.status] || item.status) + "</span>" : "") +
      "</div>";
  }

  function renderCalendar(range) {
    var isWeek = state.view === "week";
    el("s-week-view").hidden = !isWeek;
    el("s-month-view").hidden = isWeek;
    el("s-cal-prev").textContent = isWeek ? "上一周" : "上一月";
    el("s-cal-next").textContent = isWeek ? "下一周" : "下一月";
    var map = itemsByDate();
    var total = state.calendar.length;
    var published = state.calendar.filter(function (x) { return x.status === "published"; }).length;
    el("s-cal-summary").textContent = "当前范围 " + total + " 条排期，已发布 " + published + " 条";
    if (isWeek) {
      el("s-cal-label").textContent = fmtMonthDay(range.start) + " - " + fmtMonthDay(range.to);
      var html = "";
      for (var i = 0; i < 7; i++) {
        var day = addDays(range.start, i);
        var items = map[day] || [];
        html += '<div class="s-week-col" data-date="' + day + '">' +
          '<div class="s-week-head" data-open-day="' + day + '"><b>' + C.esc(fmtMonthDay(day)) + "</b><span>" + weekdayName(day) + "</span></div>" +
          '<div class="s-week-body">' + items.map(function (item) { return scheduleItemHtml(item); }).join("") +
          (items.length ? "" : '<span class="s-week-empty">拖入文案</span>') + "</div></div>";
      }
      el("s-week-view").innerHTML = html;
    } else {
      var d = parseDate(range.monthStart);
      el("s-cal-label").textContent = d.getFullYear() + "年" + (d.getMonth() + 1) + "月";
      var head = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
        .map(function (w) { return '<div class="s-month-head">' + w + "</div>"; }).join("");
      var cells = "";
      for (var j = 0; j < 42; j++) {
        var cur = addDays(range.start, j);
        var list = map[cur] || [];
        var outside = cur.slice(0, 7) !== range.monthStart.slice(0, 7);
        var shown = list.slice(0, 3);
        cells += '<div class="s-month-cell' + (outside ? " is-outside" : "") + (cur === todayStr() ? " is-today" : "") + '" data-date="' + cur + '" data-open-day="' + cur + '">' +
          '<div class="s-month-date">' + (parseDate(cur).getDate()) + "</div>" +
          '<div class="s-month-items">' + shown.map(function (item) { return scheduleItemHtml(item, true); }).join("") +
          (list.length > 3 ? '<span class="s-month-more">+' + (list.length - 3) + " 条</span>" : "") + "</div></div>";
      }
      el("s-month-view").innerHTML = head + cells;
    }
  }

  function switchView(view) {
    state.view = view;
    if (view === "stash") state.anchor = todayStr();
    document.querySelectorAll("#s-schedule-views button").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-view") === view);
    });
    var stashSection = el("s-schedule-stash");
    stashSection.hidden = false;
    stashSection.classList.toggle("is-compact", view !== "stash");
    el("s-schedule-calendar").hidden = view === "stash";
    if (view === "stash") loadStash(); else loadCalendar();
  }

  /* ---------------- 拖拽（鼠标指针实现，兼容桌面浏览器） ---------------- */
  function setupDrag() {
    var drag = null;
    var suppressClick = false;

    function dayAt(x, y) {
      var node = document.elementFromPoint(x, y);
      return node ? node.closest("[data-date]") : null;
    }
    function clearHighlight() {
      document.querySelectorAll(".s-week-col.is-drop, .s-month-cell.is-drop").forEach(function (node) {
        node.classList.remove("is-drop");
      });
    }
    function endDrag() {
      if (drag && drag.ghost) drag.ghost.remove();
      clearHighlight();
      document.body.classList.remove("s-is-dragging");
      drag = null;
    }

    document.addEventListener("pointerdown", function (event) {
      if (event.pointerType === "touch" || event.button !== 0) return;
      suppressClick = false;
      var card = event.target.closest(".s-stash-card");
      var item = card ? null : event.target.closest(".s-cal-item");
      if (!card && !item) return;
      drag = {
        type: card ? "stash" : "schedule",
        postId: card ? Number(card.getAttribute("data-post-id")) : 0,
        scheduleId: item ? Number(item.getAttribute("data-schedule-id")) : 0,
        startX: event.clientX,
        startY: event.clientY,
        started: false,
        ghost: null,
        day: null,
        title: card
          ? (card.querySelector("h3") ? card.querySelector("h3").textContent : "文案")
          : (item.getAttribute("title") || "排期"),
      };
    });

    document.addEventListener("pointermove", function (event) {
      if (!drag) return;
      if (!drag.started) {
        if (Math.abs(event.clientX - drag.startX) < 6 && Math.abs(event.clientY - drag.startY) < 6) return;
        drag.started = true;
        document.body.classList.add("s-is-dragging");
        var ghost = document.createElement("div");
        ghost.className = "s-drag-ghost";
        ghost.textContent = drag.title;
        document.body.appendChild(ghost);
        drag.ghost = ghost;
      }
      if (drag.ghost) {
        drag.ghost.style.left = event.clientX + 12 + "px";
        drag.ghost.style.top = event.clientY + 12 + "px";
      }
      var day = dayAt(event.clientX, event.clientY);
      if (day !== drag.day) {
        if (drag.day) drag.day.classList.remove("is-drop");
        drag.day = day;
        if (day) day.classList.add("is-drop");
      }
    });

    document.addEventListener("pointerup", function (event) {
      if (!drag) return;
      if (!drag.started) {
        drag = null;
        return;
      }
      var day = dayAt(event.clientX, event.clientY) || drag.day;
      var payload = drag.type === "stash"
        ? { type: "stash", postId: drag.postId }
        : { type: "schedule", scheduleId: drag.scheduleId };
      suppressClick = true;
      endDrag();
      if (day) openConfirm(payload, day.getAttribute("data-date"));
    });

    document.addEventListener("pointercancel", function () {
      endDrag();
    });

    window.addEventListener("click", function (event) {
      if (!suppressClick) return;
      event.preventDefault();
      event.stopPropagation();
      suppressClick = false;
    }, true);
  }

  /* ---------------- 确认框 ---------------- */
  function openConfirm(payload, date) {
    var form = el("s-schedule-confirm-form");
    form.reset();
    C.setAlert(form, "");
    state.pending = payload;
    var schedule = null;
    if (payload.type === "schedule") {
      schedule = state.calendar.filter(function (x) { return x.id === payload.scheduleId; })[0];
    }
    var post = null;
    if (payload.type === "stash") {
      post = state.stash.filter(function (x) { return x.id === payload.postId; })[0];
    }
    el("s-schedule-confirm-title").textContent = payload.type === "stash" ? "创建排期" : "调整排期";
    el("s-schedule-confirm-hint").textContent = post
      ? "文案：" + (post.title || "未命名") + "（" + (PLATFORM_LABELS[post.platform] || post.platform) + "）"
      : schedule
        ? "文案：" + (schedule.post_title || "未命名") + "（" + (PLATFORM_LABELS[schedule.platform] || schedule.platform) + "）"
        : "";
    // 拖拽到目标日期时以目标日期为准；从“安排日期”按钮进入时才回退到当前排期日期
    form.elements.scheduled_date.value = date || (schedule ? schedule.scheduled_date : todayStr());
    form.elements.scheduled_time.value = schedule ? schedule.scheduled_time || "" : "";
    form.elements.timezone.value = schedule ? schedule.timezone || "Asia/Shanghai" : "Asia/Shanghai";
    form.elements.note.value = schedule ? schedule.note || "" : "";
    C.openDialog(el("s-schedule-confirm-dialog"));
  }

  function submitConfirm(event) {
    event.preventDefault();
    var form = el("s-schedule-confirm-form");
    var payload = state.pending;
    if (!payload) return;
    var body = {
      scheduled_date: C.formValue(form, "scheduled_date"),
      scheduled_time: C.formValue(form, "scheduled_time"),
      timezone: C.formValue(form, "timezone"),
      note: C.formValue(form, "note"),
    };
    if (!body.scheduled_date) {
      C.setAlert(form, "请选择发布日期。");
      return;
    }
    var promise;
    if (payload.type === "stash") {
      body.post_id = payload.postId;
      promise = C.api("/schedules", { method: "POST", body: body });
    } else {
      promise = C.api("/schedules/" + payload.scheduleId, { method: "PATCH", body: body });
    }
    promise.then(function () {
      C.closeDialog(el("s-schedule-confirm-dialog"));
      state.pending = null;
      C.toast(payload.type === "stash" ? "排期已创建" : "排期已调整");
      refreshAll();
    }).catch(function (err) {
      C.setAlert(form, err.message || "保存失败");
    });
  }

  /* ---------------- 详情 ---------------- */
  function openDetail(id) {
    C.api("/schedules/" + id).then(function (data) {
      var item = data.item;
      state.detailId = id;
      var form = el("s-schedule-detail-form");
      C.setAlert(form, "");
      var postBox = el("s-schedule-post");
      postBox.innerHTML = '<div class="s-schedule-post-head">' + platformTag(item.platform) + statusTag(item.status) +
        '<b>' + C.esc(item.post_title || "未命名文案") + "</b></div>" +
        '<p class="s-hint">' + C.esc([item.product_title, item.topic_title].filter(Boolean).join(" · ") || "未关联产品/选题") + "</p>" +
        '<p class="s-readonly-inline">' + C.esc(item.post_excerpt || "暂无正文") + "</p>";
      el("s-schedule-detail-sub").textContent = (PLATFORM_LABELS[item.platform] || item.platform) + " · " + item.scheduled_date + (item.scheduled_time ? " " + item.scheduled_time : " 全天");
      form.elements.scheduled_date.value = item.scheduled_date;
      form.elements.scheduled_time.value = item.scheduled_time || "";
      form.elements.timezone.value = item.timezone || "Asia/Shanghai";
      form.elements.note.value = item.note || "";
      var publishSection = el("s-schedule-publish-section");
      publishSection.hidden = item.status === "canceled";
      form.elements.published_at.value = item.published_at ? item.published_at.slice(0, 16) : "";
      form.elements.published_url.value = item.published_url || "";
      form.elements.external_post_id.value = item.external_post_id || "";
      form.elements.publish_note.value = item.publish_note || "";
      var publishBtn = el("s-schedule-detail-form").querySelector("[data-publish]");
      publishBtn.hidden = item.status === "canceled";
      publishBtn.textContent = item.status === "published" ? "保存发布记录" : "标记已发布";
      el("s-schedule-detail-form").querySelector("[data-cancel-schedule]").hidden = item.status !== "planned";
      el("s-schedule-detail-form").querySelector("[data-save]").disabled = item.status === "canceled";
      el("s-schedule-detail-hint").textContent = item.status === "canceled" ? "该排期已取消，可删除记录或重新为文案安排日期。" : "";
      C.openDialog(el("s-schedule-detail-dialog"));
    }).catch(function (err) { C.toast(err.message || "排期加载失败", true); });
  }

  function submitDetail(event) {
    event.preventDefault();
    var form = el("s-schedule-detail-form");
    var body = {
      scheduled_date: C.formValue(form, "scheduled_date"),
      scheduled_time: C.formValue(form, "scheduled_time"),
      timezone: C.formValue(form, "timezone"),
      note: C.formValue(form, "note"),
    };
    C.api("/schedules/" + state.detailId, { method: "PATCH", body: body })
      .then(function () {
        C.closeDialog(el("s-schedule-detail-dialog"));
        C.toast("排期已保存");
        refreshAll();
      })
      .catch(function (err) { C.setAlert(form, err.message || "保存失败"); });
  }

  function publishDetail() {
    var form = el("s-schedule-detail-form");
    var body = {
      published_at: C.formValue(form, "published_at"),
      published_url: C.formValue(form, "published_url"),
      external_post_id: C.formValue(form, "external_post_id"),
      publish_note: C.formValue(form, "publish_note"),
    };
    C.api("/schedules/" + state.detailId + "/publish", { method: "POST", body: body })
      .then(function () {
        C.closeDialog(el("s-schedule-detail-dialog"));
        C.toast("已标记为已发布");
        refreshAll();
      })
      .catch(function (err) { C.setAlert(form, err.message || "操作失败"); });
  }

  function cancelDetail() {
    if (!window.confirm("确定取消这条排期吗？取消后文案会回到暂存区。")) return;
    C.api("/schedules/" + state.detailId + "/cancel", { method: "POST" })
      .then(function () {
        C.closeDialog(el("s-schedule-detail-dialog"));
        C.toast("排期已取消");
        refreshAll();
      })
      .catch(function (err) { C.toast(err.message || "操作失败", true); });
  }

  function deleteDetail() {
    if (!window.confirm("确定删除这条排期吗？删除后可重新安排。")) return;
    C.api("/schedules/" + state.detailId, { method: "DELETE" })
      .then(function () {
        C.closeDialog(el("s-schedule-detail-dialog"));
        C.toast("排期已删除");
        refreshAll();
      })
      .catch(function (err) { C.toast(err.message || "操作失败", true); });
  }

  /* ---------------- 查看文案 / 当天列表 ---------------- */
  function openStashView(id) {
    var post = state.stash.filter(function (x) { return x.id === id; })[0];
    if (!post) return;
    el("s-stash-view-title").textContent = post.title || "文案内容";
    el("s-stash-view-sub").textContent = (PLATFORM_LABELS[post.platform] || post.platform) +
      (post.content_category ? " · " + (CATEGORY_LABELS[post.content_category] || post.content_category) : "") +
      (post.content_format ? " · " + (FORMAT_LABELS[post.content_format] || post.content_format) : "");
    el("s-stash-view-caption").textContent = post.caption || "暂无正文";
    el("s-stash-view-prompt").textContent = post.prompt_text || "暂无提示词，可在平台文案编辑页生成。";
    C.openDialog(el("s-stash-view-dialog"));
  }

  function openDay(date) {
    var items = state.calendar.filter(function (x) { return x.scheduled_date === date; });
    el("s-day-title").textContent = fmtMonthDay(date) + " " + weekdayName(date);
    var box = el("s-day-list");
    box.innerHTML = items.length
      ? items.map(function (item) {
          return '<button class="s-day-item" type="button" data-schedule-id="' + item.id + '">' +
            '<span class="s-day-time">' + C.esc(item.scheduled_time || "全天") + "</span>" +
            platformTag(item.platform) + statusTag(item.status) +
            '<span class="s-day-title-text">' + C.esc(item.post_title || "未命名文案") + "</span></button>";
        }).join("")
      : '<p class="s-hint">这一天还没有排期。可以把暂存区文案拖到日期上创建。</p>';
    C.openDialog(el("s-day-dialog"));
  }

  /* ---------------- 刷新与事件 ---------------- */
  function refreshAll() {
    loadOptions();
    loadStash();
    if (state.view !== "stash") loadCalendar();
  }

  function bind() {
    document.querySelectorAll("#s-schedule-views button").forEach(function (btn) {
      btn.addEventListener("click", function () { switchView(btn.getAttribute("data-view")); });
    });

    var debounced = C.debounce(function () { state.stashPage = 1; loadStash(); }, 300);
    el("s-schedule-search").addEventListener("input", debounced);
    ["s-schedule-platform", "s-schedule-product", "s-schedule-topic", "s-schedule-category", "s-schedule-format"].forEach(function (id) {
      var node = el(id);
      if (node) node.addEventListener("change", function () { state.stashPage = 1; loadStash(); });
    });

    el("s-stash-list").addEventListener("click", function (event) {
      var viewBtn = event.target.closest("[data-view-post]");
      if (viewBtn) { openStashView(Number(viewBtn.getAttribute("data-view-post"))); return; }
      var planBtn = event.target.closest("[data-plan-post]");
      if (planBtn) {
        var postId = Number(planBtn.getAttribute("data-plan-post"));
        openConfirm({ type: "stash", postId: postId }, state.anchor && state.view !== "stash" ? state.anchor : todayStr());
      }
    });
    el("s-stash-pager").addEventListener("click", function (event) {
      if (event.target.closest("[data-stash-prev]")) { state.stashPage = Math.max(1, state.stashPage - 1); loadStash(); }
      if (event.target.closest("[data-stash-next]")) { state.stashPage += 1; loadStash(); }
    });

    el("s-cal-prev").addEventListener("click", function () {
      state.anchor = state.view === "week" ? addDays(state.anchor, -7) : addMonths(state.anchor, -1);
      loadCalendar();
    });
    el("s-cal-next").addEventListener("click", function () {
      state.anchor = state.view === "week" ? addDays(state.anchor, 7) : addMonths(state.anchor, 1);
      loadCalendar();
    });
    el("s-cal-today").addEventListener("click", function () {
      state.anchor = todayStr();
      loadCalendar();
    });

    el("s-schedule-calendar").addEventListener("click", function (event) {
      var item = event.target.closest("[data-schedule-id]");
      if (item) { openDetail(Number(item.getAttribute("data-schedule-id"))); return; }
      var day = event.target.closest("[data-open-day]");
      if (day) openDay(day.getAttribute("data-open-day"));
    });

    el("s-schedule-confirm-form").addEventListener("submit", submitConfirm);
    el("s-schedule-confirm-form").addEventListener("click", function (event) {
      if (event.target.closest("[data-close]")) { C.closeDialog(el("s-schedule-confirm-dialog")); state.pending = null; loadCalendar(); }
    });

    el("s-schedule-detail-form").addEventListener("submit", submitDetail);
    el("s-schedule-detail-form").addEventListener("click", function (event) {
      if (event.target.closest("[data-close]")) C.closeDialog(el("s-schedule-detail-dialog"));
      else if (event.target.closest("[data-publish]")) publishDetail();
      else if (event.target.closest("[data-cancel-schedule]")) cancelDetail();
      else if (event.target.closest("[data-delete]")) deleteDetail();
    });

    el("s-day-list").addEventListener("click", function (event) {
      var item = event.target.closest("[data-schedule-id]");
      if (item) { C.closeDialog(el("s-day-dialog")); openDetail(Number(item.getAttribute("data-schedule-id"))); }
    });
    el("s-stash-view-dialog").addEventListener("click", function (event) {
      if (event.target.closest("[data-close]")) C.closeDialog(el("s-stash-view-dialog"));
    });
    el("s-day-dialog").addEventListener("click", function (event) {
      if (event.target.closest("[data-close]")) C.closeDialog(el("s-day-dialog"));
    });

    setupDrag();
  }

  document.addEventListener("DOMContentLoaded", function () {
    bind();
    loadOptions();
    loadStash();
    loadCalendar();
  });
})();
