/* 社媒工作台 · 图片 / 视频创作资料整理（规则生成，不调用 AI） */
(function () {
  "use strict";
  var C = window.SocialCore;
  if (!C) return;

  var FIELD_DEFS = {
    image: [
      { key: "purpose", label: "图片用途", placeholder: "例如：产品主图 / 场景图 / 穿搭图 / 社媒配图" },
      { key: "subject", label: "图片主体", placeholder: "例如：产品单品、佩戴效果、套装组合" },
      { key: "composition", label: "画面构图方向", placeholder: "例如：产品居右、左侧留白、近景细节" },
      { key: "scene", label: "场景与背景方向", placeholder: "例如：自然光窗边、纯色背景、生活方式场景" },
      { key: "lighting", label: "光线与氛围方向", placeholder: "例如：柔和自然光、暖色调、低对比" },
      { key: "visual_consistency", label: "品牌视觉一致性要求", placeholder: "留空则按品牌视觉规范整理" },
      { key: "product_authenticity", label: "产品真实性要求", placeholder: "留空则使用默认真实性约束" },
      { key: "avoid", label: "需要避免的画面内容", placeholder: "例如：不要出现其他品牌、不要改变配件" },
      { key: "extra", label: "补充说明", rows: 2, placeholder: "其他本次图片创作要求" },
    ],
    video: [
      { key: "purpose", label: "视频用途", placeholder: "例如：产品展示 / 使用演示 / 品牌故事 / 社媒短视频" },
      { key: "theme", label: "视频主题", placeholder: "例如：春日花卉耳环细节展示" },
      { key: "direction", label: "视频表现方向", placeholder: "例如：细节特写 + 佩戴场景 + 品牌氛围" },
      { key: "scene", label: "视频场景", placeholder: "例如：室内自然光桌面、户外花园" },
      { key: "shot_plan", label: "画面内容安排", rows: 2, placeholder: "例如：0-3 秒特写，3-8 秒佩戴，8 秒后 CTA" },
      { key: "camera", label: "镜头及画面切换方向", placeholder: "例如：固定机位 + 缓慢推进 + 特写切换" },
      { key: "pacing", label: "视频节奏", placeholder: "例如：前 3 秒快节奏，之后稳定展示" },
      { key: "subtitle", label: "字幕或口播要求", placeholder: "例如：英文字幕，无口播" },
      { key: "duration", label: "视频时长", placeholder: "例如：10 秒 / 15 秒" },
      { key: "shooting_scene", label: "拍摄场景", placeholder: "例如：室内桌面 / 户外自然场景 / 模特佩戴" },
      { key: "format", label: "表现形式", placeholder: "例如：产品展示 / 真人出镜 / 图文轮播视频" },
      { key: "visual_consistency", label: "品牌视觉一致性要求", placeholder: "留空则按品牌视觉规范整理" },
      { key: "product_authenticity", label: "产品真实性要求", placeholder: "留空则使用默认真实性约束" },
      { key: "avoid", label: "需要避免的画面内容", placeholder: "例如：不要出现其他品牌、不要改变配件" },
      { key: "extra", label: "补充说明", rows: 2, placeholder: "其他本次视频创作要求" },
    ],
  };

  var KIND_LABELS = { image: "图片创作资料", video: "视频创作资料" };
  var TOOL_LINKS = [
    { name: "ChatGPT", href: "https://chatgpt.com/", note: "粘贴全部资料改写" },
    { name: "Midjourney", href: "https://www.midjourney.com/", note: "图片生成" },
    { name: "可灵 AI", href: "https://klingai.com/", note: "视频生成" },
    { name: "Runway", href: "https://runwayml.com/", note: "视频生成" },
  ];

  var state = {
    kind: "image",
    productId: "",
    topicId: "",
    postId: "",
    platform: "",
    brandId: "",
    requirements: {},
    products: [],
    productsLoaded: false,
    brief: null,
    loading: false,
  };

  var dialog = null;
  var els = {};

  function tagClass(tag) {
    if (tag === "已确认") return "is-confirmed";
    if (tag === "AI 建议") return "is-ai";
    if (tag === "待确认") return "is-pending";
    if (tag === "缺失") return "is-missing";
    if (tag === "学员补充") return "is-user";
    if (tag === "产品资料") return "is-product";
    return "is-derived";
  }

  function buildDialog() {
    var wrap = document.createElement("dialog");
    wrap.className = "s-dialog s-dialog-wide";
    wrap.id = "s-brief-dialog";
    wrap.innerHTML =
      '<div class="s-dialog-form">' +
      '<header class="s-dialog-head">' +
      '<div><h2 id="s-brief-title">' + KIND_LABELS.image + "</h2>" +
      '<p>根据当前品牌、产品、选题和平台文案自动整理，可复制到外部创作工具使用。</p></div>' +
      '<button class="s-close" type="button" data-close aria-label="关闭">×</button>' +
      "</header>" +
      '<div class="s-dialog-scroll">' +
      '<div class="s-form-alert" data-alert hidden></div>' +
      '<div class="s-brief-toolbar">' +
      '<div class="s-seg" role="tablist" id="s-brief-kind">' +
      '<button type="button" data-kind="image" class="is-active">图片资料</button>' +
      '<button type="button" data-kind="video">视频资料</button>' +
      "</div>" +
      '<label class="s-field s-brief-product"><span>本次创作产品</span>' +
      '<select id="s-brief-product"><option value="">跟随当前选题 / 文案</option></select></label>' +
      "</div>" +
      '<p class="s-hint" id="s-brief-context">正在读取当前任务资料…</p>' +
      '<details class="s-brief-supplement" open>' +
      "<summary>补充本次创作要求（可选）</summary>" +
      '<div class="s-field-grid" id="s-brief-fields"></div>' +
      "</details>" +
      '<div class="s-prompt-actions s-brief-actions">' +
      '<button class="btn btn-primary btn-sm" type="button" id="s-brief-generate">重新整理资料</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" id="s-brief-refresh">重新获取关联资料</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" id="s-brief-copy" disabled>复制全部</button>' +
      "</div>" +
      '<div id="s-brief-warnings" class="s-brief-warnings" hidden></div>' +
      '<div id="s-brief-output"><div class="s-skeleton">正在整理资料…</div></div>' +
      '<section class="s-brief-tools"><h3>外部创作工具</h3>' +
      '<div class="s-brief-tool-list">' +
      TOOL_LINKS.map(function (tool) {
        return '<a href="' + tool.href + '" target="_blank" rel="noopener noreferrer"><b>' +
          C.esc(tool.name) + "</b><span>" + C.esc(tool.note) + "</span></a>";
      }).join("") +
      "</div></section>" +
      "</div>" +
      '<footer class="s-dialog-foot"><span class="s-foot-spacer"></span>' +
      '<button class="btn btn-ghost" type="button" data-close>关闭</button></footer>' +
      "</div>";
    document.body.appendChild(wrap);
    dialog = wrap;
    els = {
      title: wrap.querySelector("#s-brief-title"),
      alertBox: wrap.querySelector("[data-alert]"),
      kind: wrap.querySelector("#s-brief-kind"),
      product: wrap.querySelector("#s-brief-product"),
      context: wrap.querySelector("#s-brief-context"),
      fields: wrap.querySelector("#s-brief-fields"),
      generate: wrap.querySelector("#s-brief-generate"),
      refresh: wrap.querySelector("#s-brief-refresh"),
      copy: wrap.querySelector("#s-brief-copy"),
      warnings: wrap.querySelector("#s-brief-warnings"),
      output: wrap.querySelector("#s-brief-output"),
    };

    wrap.querySelectorAll("[data-close]").forEach(function (btn) {
      btn.addEventListener("click", function () { C.closeDialog(dialog); });
    });
    els.kind.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-kind]");
      if (!btn) return;
      var kind = btn.getAttribute("data-kind");
      if (kind === state.kind) return;
      state.kind = kind;
      syncKind();
      generate();
    });
    els.product.addEventListener("change", function () {
      state.productId = els.product.value;
      if (state.brief) generate();
      else updateContextHint();
    });
    els.generate.addEventListener("click", function () { generate(); });
    els.refresh.addEventListener("click", function () {
      state.requirements = {};
      renderFields();
      generate(true);
    });
    els.copy.addEventListener("click", function () {
      if (!state.brief || !state.brief.text) return;
      C.copyText(state.brief.text).then(
        function () {
          els.copy.textContent = "已复制";
          setTimeout(function () { els.copy.textContent = "复制全部"; }, 1600);
        },
        function () {
          C.toast("浏览器未允许自动复制，请分段复制资料", true);
        }
      );
    });
    els.output.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-copy-section]");
      if (!btn) return;
      event.preventDefault();
      event.stopPropagation();
      var key = btn.getAttribute("data-copy-section");
      var section = (state.brief && state.brief.sections || []).filter(function (item) { return item.key === key; })[0];
      if (!section) return;
      var text = section.title + "\n" + section.lines.map(function (item) {
        return "- " + item.text + (item.tag ? "［" + item.tag + "］" : "");
      }).join("\n");
      C.copyText(text).then(function () { C.toast("本段资料已复制"); }, function () {
        C.toast("浏览器未允许自动复制，请手动选择文本", true);
      });
    });
  }

  function syncKind() {
    if (els.title) els.title.textContent = KIND_LABELS[state.kind];
    if (els.kind) {
      els.kind.querySelectorAll("[data-kind]").forEach(function (btn) {
        btn.classList.toggle("is-active", btn.getAttribute("data-kind") === state.kind);
      });
    }
    renderFields();
  }

  function renderFields() {
    if (!els.fields) return;
    var defs = FIELD_DEFS[state.kind] || [];
    els.fields.innerHTML = defs.map(function (def) {
      var value = state.requirements[def.key] || "";
      var field = def.rows
        ? '<textarea rows="' + def.rows + '" data-req="' + def.key + '" maxlength="800" placeholder="' + C.esc(def.placeholder) + '">' + C.esc(value) + "</textarea>"
        : '<input data-req="' + def.key + '" maxlength="600" value="' + C.esc(value) + '" placeholder="' + C.esc(def.placeholder) + '">';
      var span = def.rows ? " s-span-2" : "";
      return '<label class="s-field' + span + '"><span>' + C.esc(def.label) + "</span>" + field + "</label>";
    }).join("");
  }

  function collectRequirements() {
    var out = {};
    if (!els.fields) return out;
    els.fields.querySelectorAll("[data-req]").forEach(function (input) {
      var value = String(input.value || "").trim();
      if (value) out[input.getAttribute("data-req")] = value;
    });
    return out;
  }

  function loadProducts() {
    if (state.productsLoaded) return Promise.resolve();
    return C.api("/products?page_size=50").then(function (data) {
      state.products = data.items || [];
      state.productsLoaded = true;
      var html = '<option value="">跟随当前选题 / 文案</option>' + state.products.map(function (p) {
        return '<option value="' + p.id + '">' + C.esc(p.title) + "</option>";
      }).join("");
      els.product.innerHTML = html;
      if (state.productId) els.product.value = String(state.productId);
    });
  }

  function updateContextHint() {
    if (!els.context) return;
    var bits = [];
    if (state.brief && state.brief.context) {
      var ctx = state.brief.context;
      if (ctx.brand_name) bits.push("品牌：" + ctx.brand_name);
      if (ctx.product_title) bits.push("产品：" + ctx.product_title);
      if (ctx.topic_title) bits.push("选题：" + ctx.topic_title);
      if (ctx.platform) bits.push("平台：" + C.platformLabel(ctx.platform));
      if (ctx.goal_label) bits.push("目标：" + ctx.goal_label);
    } else {
      if (state.productId) bits.push("产品 ID：" + state.productId);
      if (state.topicId) bits.push("选题 ID：" + state.topicId);
      if (state.postId) bits.push("文案 ID：" + state.postId);
      if (state.platform) bits.push("平台：" + C.platformLabel(state.platform));
    }
    els.context.textContent = bits.length
      ? "已关联 " + bits.join(" · ")
      : "当前任务未关联品牌或产品，资料中会明确标记缺失项。";
  }

  function renderBrief(brief) {
    if (!brief) return;
    var html = "";
    if (brief.summary) html += '<p class="s-brief-summary">' + C.esc(brief.summary) + "</p>";
    html += (brief.sections || []).map(function (section) {
      return '<details class="s-brief-section" open>' +
        "<summary><b>" + C.esc(section.title) + "</b>" +
        '<span class="s-brief-count">' + section.lines.length + " 条</span>" +
        '<button class="btn btn-ghost btn-sm" type="button" data-copy-section="' + C.esc(section.key) + '">复制本段</button>' +
        "</summary>" +
        '<ul class="s-brief-lines">' + section.lines.map(function (item) {
          return "<li><span>" + C.esc(item.text) + "</span>" +
            (item.tag ? '<em class="s-brief-tag ' + tagClass(item.tag) + '">' + C.esc(item.tag) + "</em>" : "") +
            "</li>";
        }).join("") + "</ul></details>";
    }).join("");
    els.output.innerHTML = html;
    els.copy.disabled = !brief.text;

    if (brief.warnings && brief.warnings.length) {
      els.warnings.hidden = false;
      els.warnings.innerHTML = brief.warnings.map(function (text) {
        return "<p>· " + C.esc(text) + "</p>";
      }).join("");
    } else {
      els.warnings.hidden = true;
      els.warnings.innerHTML = "";
    }
  }

  function generate(isRefresh) {
    if (!els.output || state.loading) return;
    state.loading = true;
    state.requirements = collectRequirements();
    els.generate.disabled = true;
    els.refresh.disabled = true;
    els.copy.disabled = true;
    els.output.innerHTML = '<div class="s-skeleton">正在整理资料…</div>';
    C.setAlert(dialog, "");
    C.api("/creative-brief", {
      method: "POST",
      body: {
        kind: state.kind,
        product_id: state.productId || "",
        topic_id: state.topicId || "",
        post_id: state.postId || "",
        brand_id: state.brandId || "",
        platform: state.platform || "",
        requirements: state.requirements,
      },
    })
      .then(function (data) {
        state.brief = data.brief;
        renderBrief(data.brief);
        updateContextHint();
        if (isRefresh) C.toast("已根据当前任务重新获取资料");
      })
      .catch(function (err) {
        state.brief = null;
        els.output.innerHTML = '<div class="s-empty"><b>资料整理失败</b><p>' + C.esc(err.message || "请稍后重试。") + "</p></div>";
        C.setAlert(dialog, err.message || "资料整理失败，请稍后重试。");
      })
      .then(function () {
        state.loading = false;
        els.generate.disabled = false;
        els.refresh.disabled = false;
      });
  }

  function open(options) {
    var opts = options || {};
    if (!dialog) buildDialog();
    state.kind = opts.kind === "video" ? "video" : "image";
    state.productId = opts.productId ? String(opts.productId) : "";
    state.topicId = opts.topicId ? String(opts.topicId) : "";
    state.postId = opts.postId ? String(opts.postId) : "";
    state.platform = opts.platform || "";
    state.brandId = opts.brandId ? String(opts.brandId) : "";
    state.requirements = {};
    state.brief = null;
    els.copy.disabled = true;
    els.warnings.hidden = true;
    els.warnings.innerHTML = "";
    C.setAlert(dialog, "");
    syncKind();
    updateContextHint();
    C.openDialog(dialog);
    loadProducts()
      .then(function () {
        if (state.productId) els.product.value = String(state.productId);
        generate();
      })
      .catch(function (err) {
        els.output.innerHTML = '<div class="s-empty"><b>无法读取产品列表</b><p>' + C.esc(err.message || "") + "</p></div>";
      });
  }

  window.SocialBrief = { open: open };
})();
