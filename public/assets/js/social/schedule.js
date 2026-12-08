/* 社媒工作台 · 内容排期（第三阶段） */
(function () {
  "use strict";

  var C = window.SocialCore;
  var PLATFORM_LABELS = {
    instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", youtube: "YouTube",
    pinterest: "Pinterest", x: "X / Twitter", threads: "Threads", reddit: "Reddit",
  };
  var CATEGORY_LABELS = {
    education: "教育科普", brand_story: "品牌故事", product_intro: "产品介绍", promotion: "促销活动",
    case_study: "用户案例", testimonial: "用户评价", engagement: "互动话题", trend: "行业趋势", other: "其他",
  };
  var FORMAT_LABELS = {
    single_image: "单张图片", carousel: "多图轮播", reels: "Reels 短视频", koc_video: "真人 KOC 视频",
    ai_video: "AI 视频", product_video: "产品展示视频", talking_video: "口播视频", other: "其他",
  };
  var STATUS_LABELS = { planned: "待发布", published: "已发布", canceled: "已取消" };
  var STAT_KEYS = ["views", "likes", "comments", "shares", "saves", "new_followers"];
  var STAT_LABELS = { views: "播放", likes: "点赞", comments: "评论", shares: "分享", saves: "收藏", new_followers: "涨粉" };
  var PERF_LABELS = { hit: "爆款", potential: "潜力", normal: "正常", low: "低效", abnormal: "异常" };

  var state = {
    view: "week",
    anchor: todayStr(),
    stashPage: 1,
    stashTotal: 0,
    stash: [],
    pubPage: 1,
    pubTotal: 0,
    pub: [],
    calendar: [],
    pending: null,
    detailId: 0,
    stashEditing: 0,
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
    return '<span class="s-badge ' + C.platformClass(p) + '">' + C.platformIcon(p) + C.esc(PLATFORM_LABELS[p] || p) + "</span>";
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
    el("s-schedule-stash-count").textContent = "共 " + state.stashTotal + " 条待制作";
    var compact = el("s-schedule-stash").classList.contains("is-compact");
    if (compact) el("s-schedule-stash").hidden = state.stashTotal === 0;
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
          '<button class="btn btn-ghost btn-sm" type="button" data-view-post="' + post.id + '">查看 / 编辑</button>' +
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

  /* ---------------- 发布记录（已发布汇总） ---------------- */
  function pubQuery(page) {
    var parts = ["page=" + page, "page_size=20"];
    var q = val("s-pub-search");
    var platform = val("s-pub-platform");
    var month = val("s-pub-month");
    if (q) parts.push("q=" + encodeURIComponent(q));
    if (platform) parts.push("platform=" + encodeURIComponent(platform));
    if (month) parts.push("month=" + encodeURIComponent(month));
    return "/schedules/published?" + parts.join("&");
  }

  function fillPubMonths(months) {
    var box = el("s-pub-month");
    if (!box) return;
    var current = box.value;
    var html = '<option value="">全部月份</option>';
    months.forEach(function (m) {
      var p = String(m).split("-");
      html += '<option value="' + C.esc(m) + '">' + C.esc(p[0] + "年" + Number(p[1]) + "月") + "</option>";
    });
    box.innerHTML = html;
    box.value = current;
  }

  function loadPublished() {
    return C.api(pubQuery(state.pubPage)).then(function (data) {
      state.pub = data.items || [];
      state.pubTotal = data.total || 0;
      fillPubMonths(data.months || []);
      renderPublished();
    }).catch(function (err) {
      C.toast(err.message || "发布记录加载失败", true);
    });
  }

  function fmtStat(n) {
    n = Number(n) || 0;
    if (n >= 10000) return (Math.round(n / 1000) / 10).toString().replace(/\.0$/, "") + "万";
    return String(n);
  }

  function pubStatsHtml(item) {
    var perf = item.performance
      ? '<span class="s-perf-tag is-' + C.esc(item.performance) + '">' + C.esc(PERF_LABELS[item.performance] || item.performance) + "</span>"
      : "";
    var has = STAT_KEYS.some(function (key) { return Number(item[key]) > 0; });
    var metrics = has
      ? '<div class="s-pub-metrics">' + STAT_KEYS.map(function (key) {
          return "<span>" + STAT_LABELS[key] + " <b>" + C.esc(fmtStat(item[key])) + "</b></span>";
        }).join("") + "</div>"
      : "";
    if (!perf && !metrics) return "";
    return '<div class="s-pub-stats">' + perf + metrics + "</div>";
  }

  function renderPublished() {
    var list = el("s-pub-list");
    if (!list) return;
    el("s-pub-count").textContent = "共 " + state.pubTotal + " 条已发布";
    el("s-pub-empty").hidden = state.pub.length > 0;
    list.innerHTML = state.pub.map(function (item) {
      // 发布记录主显北京时间（国内实际操作时间），当地时间为辅助信息
      var when = item.published_at
        ? String(item.published_at).replace("T", " ").slice(0, 16)
        : (item.beijing_text || item.scheduled_date);
      var date = String(item.beijing_date || item.scheduled_date || "");
      var localText = item.market_city_label
        ? item.market_city_label + " " + (item.local_text || "")
        : "";
      return '<article class="s-pub-row" data-schedule-id="' + item.id + '">' +
        '<div class="s-pub-date"><b>' + C.esc(date.slice(5).replace("-", "/")) + "</b><i>" + C.esc(date.slice(0, 4)) + "</i></div>" +
        '<div class="s-pub-body">' +
          "<h3>" + C.esc(item.post_title || "未命名文案") + "</h3>" +
          '<div class="s-pub-meta">' + platformTag(item.platform) +
            "<span>发布 " + C.esc((when || "").trim() || "未填写时间") + (item.published_at ? "" : "（北京）") + "</span>" +
            (localText ? '<span class="s-pub-local">' + C.esc(localText) + "</span>" : "") +
            (item.published_url ? '<a class="s-pub-link" data-pub-link href="' + C.esc(item.published_url) + '" target="_blank" rel="noopener">原链接 ↗</a>' : "") +
          "</div>" +
        "</div>" +
        pubStatsHtml(item) +
        '<button class="btn btn-ghost btn-sm" type="button" data-pub-open>查看</button>' +
      "</article>";
    }).join("");
    var pager = el("s-pub-pager");
    var pages = Math.max(1, Math.ceil(state.pubTotal / 20));
    pager.innerHTML = pages > 1
      ? '<button class="btn btn-ghost btn-sm" type="button" data-pub-prev ' + (state.pubPage <= 1 ? "disabled" : "") + ">上一页</button>" +
        '<span class="s-pager-info">' + state.pubPage + " / " + pages + "</span>" +
        '<button class="btn btn-ghost btn-sm" type="button" data-pub-next ' + (state.pubPage >= pages ? "disabled" : "") + ">下一页</button>"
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
    // 只渲染当月实际需要的周数，避免底部多出一整行空白
    var first = parseDate(monthStart);
    var daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    var lead = Math.round((parseDate(gridStart) - first) / 86400000);
    var weeks = Math.ceil((lead + daysInMonth) / 7);
    return { from: gridStart, to: addDays(gridStart, weeks * 7 - 1), start: gridStart, days: weeks * 7, monthStart: monthStart };
  }

  function loadCalendar() {
    var range = calendarRange();
    var view = state.view;
    return C.api("/schedules?from=" + range.from + "&to=" + range.to + "&include_canceled=1")
      .then(function (data) {
        // 切换视图后丢弃过期的日历响应，避免用周视图数据渲染月视图报错
        if (state.view !== view || (view !== "week" && view !== "month")) return;
        state.calendar = data.items || [];
        renderCalendar(range);
      })
      .catch(function (err) {
        C.toast(err.message || "日历加载失败", true);
      });
  }

  function itemsByDate() {
    // 日历按北京时间日期分组（后端 DTO 已统一换算）
    var map = {};
    state.calendar.forEach(function (item) {
      var day = item.beijing_date || item.scheduled_date;
      (map[day] = map[day] || []).push(item);
    });
    Object.keys(map).forEach(function (key) {
      map[key].sort(function (a, b) {
        return String(a.utc || "").localeCompare(String(b.utc || ""));
      });
    });
    return map;
  }

  function scheduleItemHtml(item, compact) {
    var timeText = item.beijing_time || item.scheduled_time || "全天";
    var localTip = item.market_city_label
      ? " · " + item.market_city_label + " " + (item.local_text || "")
      : "";
    // 卡片直接展示双时：主时间为北京时间，下方小字为目标市场当地时间（跨日带当地日期）
    var localLine = "";
    if (item.market_city_label && item.local_text) {
      var cityShort = item.market_city_label.split(" · ").pop();
      var localDate = item.local_text.split(" ")[0] || "";
      var localTime = item.local_text.split(" ")[1] || "";
      var datePrefix = localDate && localDate !== (item.beijing_date || item.scheduled_date)
        ? localDate.slice(5).replace("-", "/") + " "
        : "";
      localLine = '<span class="s-cal-local">' + C.esc(cityShort + " " + datePrefix + localTime) + "</span>";
    }
    return '<div class="s-cal-item ' + C.esc(item.status) + '" role="button" tabindex="0" ' +
      'data-schedule-id="' + item.id + '" title="' + C.esc(item.post_title + " · 北京 " + timeText + localTip) + '">' +
      '<span class="s-cal-time">' + C.esc(timeText) + "<i>北京</i></span>" +
      '<span class="s-cal-platform ' + C.platformClass(item.platform) + '">' + C.platformIcon(item.platform) + C.esc(PLATFORM_LABELS[item.platform] || item.platform) + "</span>" +
      (compact ? "" : '<span class="s-cal-title">' + C.esc(item.post_title || "未命名文案") + "</span>") +
      localLine +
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
        html += '<div class="s-week-col' + (day === todayStr() ? " is-today" : "") + '" data-date="' + day + '">' +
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
      for (var j = 0; j < range.days; j++) {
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
    stashSection.classList.toggle("is-compact", view === "week" || view === "month");
    // 周/月视图下，待制作没有内容时不再占用一整块空白；发布记录视图不显示待制作
    stashSection.hidden = view === "week" || view === "month"
      ? state.stashTotal === 0
      : view !== "stash";
    el("s-schedule-calendar").hidden = !(view === "week" || view === "month");
    el("s-schedule-published").hidden = view !== "published";
    if (view === "stash") loadStash();
    else if (view === "published") loadPublished();
    else loadCalendar();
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
    // 日历按北京时间展示：拖拽目标日是北京日期，保持北京时间时刻不变，
    // 自动反算目标市场当地日期/时间填入表单（用户仍可在确认框中修改）。
    var TZ = window.SocialTZ;
    var cityKey = schedule && schedule.market_city && TZ.MARKET_CITY_MAP[schedule.market_city]
      ? schedule.market_city
      : TZ.DEFAULT_CITY;
    form.elements.market_city.value = cityKey;
    var iana = TZ.MARKET_CITY_MAP[cityKey].iana;
    var bjDate = date || (schedule ? schedule.beijing_date : todayStr());
    var bjTime = schedule ? (schedule.beijing_time || "09:00") : "21:00";
    var utcAt = TZ.wallToUtc(bjDate, bjTime, "Asia/Shanghai").utc;
    var local = TZ.utcToWall(utcAt, iana);
    form.elements.scheduled_date.value = local.date;
    form.elements.scheduled_time.value = local.time;
    C.updateMarketForm(form);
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
      market_city: C.formValue(form, "market_city"),
      note: C.formValue(form, "note"),
    };
    if (!body.scheduled_date) {
      C.setAlert(form, "请选择发布日期。");
      return;
    }
    var tzErr = C.marketFormError(form);
    if (tzErr) { C.setAlert(form, tzErr); return; }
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
        (item.post_title_zh ? '<p class="s-hint">中文标题：' + C.esc(item.post_title_zh) + "</p>" : "") +
        '<p class="s-readonly-inline">' + C.esc(item.post_excerpt || "暂无正文") + "</p>" +
        (item.post_caption_zh ? '<p class="s-hint">中文正文：' + C.esc(item.post_caption_zh) + "</p>" : "");
      // 详情副标题：北京时间为主，目标市场当地时间并列显示
      el("s-schedule-detail-sub").textContent = (PLATFORM_LABELS[item.platform] || item.platform) +
        " · 北京时间 " + (item.beijing_text || item.scheduled_date) +
        (item.market_city_label ? " · " + item.market_city_label + " " + (item.local_text || "") : "");
      form.elements.scheduled_date.value = item.scheduled_date;
      form.elements.scheduled_time.value = item.scheduled_time || "";
      form.elements.market_city.value = item.market_city && window.SocialTZ.MARKET_CITY_MAP[item.market_city]
        ? item.market_city
        : window.SocialTZ.DEFAULT_CITY;
      C.updateMarketForm(form);
      form.elements.note.value = item.note || "";
      var publishSection = el("s-schedule-publish-section");
      publishSection.hidden = item.status === "canceled";
      form.elements.published_at.value = item.published_at ? item.published_at.slice(0, 16) : "";
      form.elements.published_url.value = item.published_url || "";
      form.elements.publish_note.value = item.publish_note || "";
      STAT_KEYS.forEach(function (key) {
        form.elements[key].value = item[key] ? String(item[key]) : "";
      });
      form.querySelectorAll("[name=performance]").forEach(function (radio) {
        radio.checked = radio.value === (item.performance || "");
      });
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
      market_city: C.formValue(form, "market_city"),
      note: C.formValue(form, "note"),
    };
    var tzErr = C.marketFormError(form);
    if (tzErr) { C.setAlert(form, tzErr); return; }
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
      publish_note: C.formValue(form, "publish_note"),
      performance: (form.querySelector("[name=performance]:checked") || {}).value || "",
    };
    STAT_KEYS.forEach(function (key) {
      var n = Number(C.formValue(form, key));
      body[key] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    });
    C.api("/schedules/" + state.detailId + "/publish", { method: "POST", body: body })
      .then(function () {
        C.closeDialog(el("s-schedule-detail-dialog"));
        C.toast("已标记为已发布");
        refreshAll();
      })
      .catch(function (err) { C.setAlert(form, err.message || "操作失败"); });
  }

  function cancelDetail() {
    if (!window.confirm("确定取消这条排期吗？取消后内容会回到待制作。")) return;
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

  /* ---------------- 查看 / 编辑文案 ---------------- */
  function ensureSelectOption(select, value) {
    if (!select || !value) return;
    var found = Array.prototype.some.call(select.options, function (o) { return o.value === value; });
    if (!found) select.add(new Option(value, value));
    select.value = value;
  }

  function openStashView(id) {
    var post = state.stash.filter(function (x) { return x.id === id; })[0];
    if (!post) return;
    var form = el("s-stash-view-form");
    form.reset();
    C.setAlert(form, "");
    state.stashEditing = id;
    el("s-stash-view-sub").textContent =
      (PLATFORM_LABELS[post.platform] || post.platform) +
      (post.content_category ? " · " + (CATEGORY_LABELS[post.content_category] || post.content_category) : "") +
      (post.content_format ? " · " + (FORMAT_LABELS[post.content_format] || post.content_format) : "");
    form.elements.platform.value = post.platform || "";
    ensureSelectOption(form.elements.content_category, post.content_category || "");
    ensureSelectOption(form.elements.content_format, post.content_format || "");
    form.elements.title.value = post.title || "";
    form.elements.title_zh.value = post.title_zh || "";
    form.elements.caption.value = post.caption || "";
    form.elements.caption_zh.value = post.caption_zh || "";
    form.elements.scheduled_date.value = "";
    form.elements.scheduled_time.value = "";
    form.elements.market_city.value = window.SocialTZ.DEFAULT_CITY;
    C.updateMarketForm(form);
    form.elements.note.value = "";
    C.openDialog(el("s-stash-view-dialog"));
  }

  function submitStashView(event) {
    event.preventDefault();
    var form = el("s-stash-view-form");
    C.setAlert(form, "");
    var body = {
      platform: C.formValue(form, "platform"),
      content_category: C.formValue(form, "content_category"),
      content_format: C.formValue(form, "content_format"),
      title: C.formValue(form, "title"),
      title_zh: C.formValue(form, "title_zh"),
      caption: C.formValue(form, "caption"),
      caption_zh: C.formValue(form, "caption_zh"),
    };
    if (!body.platform) return C.setAlert(form, "请选择发布平台。");
    if (!body.title) return C.setAlert(form, "请填写内容标题。");
    var date = C.formValue(form, "scheduled_date");
    if (date) {
      var tzErr = C.marketFormError(form);
      if (tzErr) return C.setAlert(form, tzErr);
    }
    var saveBtn = form.querySelector("[data-save]");
    saveBtn.disabled = true;
    C.api("/posts/" + state.stashEditing, { method: "PATCH", body: body })
      .then(function () {
        if (!date) return null;
        return C.api("/schedules", {
          method: "POST",
          body: {
            post_id: state.stashEditing,
            scheduled_date: date,
            scheduled_time: C.formValue(form, "scheduled_time"),
            market_city: C.formValue(form, "market_city"),
            note: C.formValue(form, "note"),
          },
        }).then(function (res) {
          // 日历锚点用北京时间日期，保证保存后落在正确的一周
          if (res && res.item && res.item.beijing_date) state.anchor = res.item.beijing_date;
        });
      })
      .then(function () {
        C.closeDialog(el("s-stash-view-dialog"));
        C.toast(date ? "已保存并加入排期" : "文案已保存");
        if (date && !state.anchor) state.anchor = date;
        refreshAll();
      })
      .catch(function (err) {
        C.setAlert(form, date ? "内容已保存，但排期未创建：" + (err.message || "请稍后重试") : (err.message || "保存失败"));
        if (date) loadStash();
      })
      .then(function () { saveBtn.disabled = false; });
  }

  function deleteStashPost() {
    if (!window.confirm("确定删除这条内容吗？删除后不可恢复，关联排期也会一并取消。")) return;
    var form = el("s-stash-view-form");
    C.api("/posts/" + state.stashEditing, { method: "DELETE" })
      .then(function () {
        C.closeDialog(el("s-stash-view-dialog"));
        C.toast("内容已删除");
        loadStash();
      })
      .catch(function (err) { C.setAlert(form, err.message || "删除失败"); });
  }

  function openDay(date) {
    var items = state.calendar.filter(function (x) { return (x.beijing_date || x.scheduled_date) === date; });
    el("s-day-title").textContent = fmtMonthDay(date) + " " + weekdayName(date);
    var box = el("s-day-list");
    box.innerHTML = items.length
      ? items.map(function (item) {
          return '<button class="s-day-item" type="button" data-schedule-id="' + item.id + '">' +
            '<span class="s-day-time">' + C.esc(item.beijing_time || item.scheduled_time || "全天") + "</span>" +
            platformTag(item.platform) + statusTag(item.status) +
            '<span class="s-day-title-text">' + C.esc(item.post_title || "未命名文案") + "</span></button>";
        }).join("")
      : '<p class="s-hint">这一天还没有排期。可以把待制作里的内容拖到日期上，或直接新建发布计划。</p>';
    C.openDialog(el("s-day-dialog"));
  }

  /* ---------------- 新建发布计划 ---------------- */
  function openPlanDialog(date) {
    var form = el("s-plan-form");
    form.reset();
    C.setAlert(form, "");
    // 日历日期为北京时间：默认落在该北京日 21:00（对应海外上午），自动反算当地时间
    var TZ = window.SocialTZ;
    var cityKey = TZ.DEFAULT_CITY;
    form.elements.market_city.value = cityKey;
    var bjDate = date || todayStr();
    var utcAt = TZ.wallToUtc(bjDate, "21:00", "Asia/Shanghai").utc;
    var local = TZ.utcToWall(utcAt, TZ.MARKET_CITY_MAP[cityKey].iana);
    form.elements.scheduled_date.value = local.date;
    form.elements.scheduled_time.value = local.time;
    C.updateMarketForm(form);
    var customBox = form.querySelector("[data-category-custom]");
    if (customBox) customBox.hidden = true;
    C.openDialog(el("s-plan-dialog"));
  }

  function submitPlan(event) {
    event.preventDefault();
    var form = el("s-plan-form");
    var title = C.formValue(form, "title");
    var date = C.formValue(form, "scheduled_date");
    if (!title) { C.setAlert(form, "请填写内容标题。"); return; }
    if (!date) { C.setAlert(form, "请选择发布日期。"); return; }
    var tzErr = C.marketFormError(form);
    if (tzErr) { C.setAlert(form, tzErr); return; }
    var save = form.querySelector("[data-save]");
    save.disabled = true;
    var category = C.formValue(form, "content_category");
    if (category === "__custom__") category = C.formValue(form, "content_category_custom");
    C.api("/posts", {
      method: "POST",
      body: {
        title: title,
        title_zh: C.formValue(form, "title_zh"),
        caption: C.formValue(form, "caption"),
        caption_zh: C.formValue(form, "caption_zh"),
        platform: C.formValue(form, "platform") || "instagram",
        content_category: category,
        content_format: C.formValue(form, "content_format"),
      },
    }).then(function (data) {
      var postId = data && data.item ? data.item.id : 0;
      if (!postId) throw new Error("内容创建失败，请稍后重试");
      return C.api("/schedules", {
        method: "POST",
        body: {
          post_id: postId,
          scheduled_date: date,
          scheduled_time: C.formValue(form, "scheduled_time"),
          market_city: C.formValue(form, "market_city"),
          note: C.formValue(form, "note"),
        },
      });
    }).then(function (res) {
      C.closeDialog(el("s-plan-dialog"));
      C.toast("发布计划已创建");
      state.anchor = (res && res.item && res.item.beijing_date) || date;
      refreshAll();
      if (state.view !== "stash") loadCalendar();
    }).catch(function (err) {
      C.setAlert(form, err.message || "保存失败，请稍后重试");
    }).then(function () { save.disabled = false; });
  }

  /* ---------------- 刷新与事件 ---------------- */
  function refreshAll() {
    loadOptions();
    loadStash();
    if (state.view === "published") loadPublished();
    else if (state.view !== "stash") loadCalendar();
  }

  function bind() {
    document.querySelectorAll("#s-schedule-views button").forEach(function (btn) {
      btn.addEventListener("click", function () { switchView(btn.getAttribute("data-view")); });
    });

    // 目标市场时区换算：四个含排期时间的表单统一绑定（事件只绑一次，打开时刷新预览）
    ["s-plan-form", "s-schedule-detail-form", "s-schedule-confirm-form", "s-stash-view-form"].forEach(function (id) {
      C.initMarketForm(el(id));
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

    var pubDebounced = C.debounce(function () { state.pubPage = 1; loadPublished(); }, 300);
    el("s-pub-search").addEventListener("input", pubDebounced);
    ["s-pub-platform", "s-pub-month"].forEach(function (id) {
      var node = el(id);
      if (node) node.addEventListener("change", function () { state.pubPage = 1; loadPublished(); });
    });
    el("s-pub-list").addEventListener("click", function (event) {
      if (event.target.closest("[data-pub-link]")) return;
      var row = event.target.closest("[data-schedule-id]");
      if (row) openDetail(Number(row.getAttribute("data-schedule-id")));
    });
    el("s-pub-pager").addEventListener("click", function (event) {
      if (event.target.closest("[data-pub-prev]")) { state.pubPage = Math.max(1, state.pubPage - 1); loadPublished(); }
      if (event.target.closest("[data-pub-next]")) { state.pubPage += 1; loadPublished(); }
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
    var perfGroup = el("s-perf-group");
    if (perfGroup) {
      // 已选中的标签再次点击可取消勾选。
      // 注意：label 激活 radio 后浏览器会把 click 转发到 input（此时已选中），
      // 不能简单在 click 里按 checked 取反，否则每次勾选都会被立即取消。
      var perfPressed = null;
      perfGroup.addEventListener("mousedown", function (event) {
        var label = event.target.closest("label.s-perf");
        if (!label) { perfPressed = null; return; }
        var input = label.querySelector("input");
        perfPressed = input ? { input: input, wasChecked: input.checked } : null;
      });
      perfGroup.addEventListener("click", function (event) {
        var label = event.target.closest("label.s-perf");
        if (label && event.target.tagName !== "INPUT") {
          var input = label.querySelector("input");
          if (input && perfPressed && perfPressed.input === input && perfPressed.wasChecked) {
            event.preventDefault();
            input.checked = false;
          }
        }
        perfPressed = null;
      });
    }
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
      else if (event.target.closest("[data-delete-stash]")) deleteStashPost();
    });
    el("s-stash-view-form").addEventListener("submit", submitStashView);
    el("s-day-dialog").addEventListener("click", function (event) {
      if (event.target.closest("[data-close]")) C.closeDialog(el("s-day-dialog"));
    });

    document.querySelectorAll("#s-plan-new, [data-new-plan]").forEach(function (btn) {
      btn.addEventListener("click", function (event) {
        event.preventDefault();
        openPlanDialog();
      });
    });
    el("s-plan-form").addEventListener("submit", submitPlan);
    el("s-plan-form").addEventListener("click", function (event) {
      if (event.target.closest("[data-close]")) C.closeDialog(el("s-plan-dialog"));
    });
    var catSelect = el("s-plan-form").querySelector("[data-category-select]");
    if (catSelect) {
      catSelect.addEventListener("change", function () {
        var box = el("s-plan-form").querySelector("[data-category-custom]");
        if (box) box.hidden = this.value !== "__custom__";
      });
    }

    setupDrag();
  }

  document.addEventListener("DOMContentLoaded", function () {
    bind();
    loadOptions();
    loadStash();
    var params = new URLSearchParams(location.search);
    var view = params.get("view");
    // 支持 ?date=YYYY-MM-DD 定位到对应周/月（首页本周日程深链使用）
    var anchorDate = params.get("date") || "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(anchorDate)) state.anchor = anchorDate;
    switchView(view === "published" || view === "month" || view === "stash" ? view : "week");
    if (params.get("new") === "1") openPlanDialog();
    var deepLinkId = Number(params.get("schedule") || 0);
    if (deepLinkId) openDetail(deepLinkId);
  });
})();
