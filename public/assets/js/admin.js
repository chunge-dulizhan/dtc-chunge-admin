/**
 * 独立站春哥 · 管理后台交互
 * 所有权限与数据校验都在 Cloudflare Worker 服务端完成，
 * 本文件只负责表单提交、列表渲染与弹层交互。
 */
(function () {
  "use strict";

  var page = document.body.getAttribute("data-page");
  var $ = function (selector, root) {
    return (root || document).querySelector(selector);
  };
  var $$ = function (selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  };

  /* ---------------- slug 输入框：实时标准化为 小写字母+数字+短横线 ----------------
   * 与服务端 normalizeSlugInput 规则一致：
   * "Budget List" → "budget-list"，"Hello_World!" → "hello-world"
   * 在 blur（失焦）时统一转换，避免输入过程中打断用户。
   */
  function normalizeSlugValue(value) {
    return String(value || "")
      .trim()
      .toLowerCase()
      .replace(/[\s_./\\,，、:：;；!！?？'"()[\]{}\u3000]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "");
  }
  $$('input[name="slug"], input[data-slug-auto]').forEach(function (input) {
    input.addEventListener("blur", function () {
      var normalized = normalizeSlugValue(input.value);
      if (normalized !== input.value) {
        input.value = normalized;
      }
    });
  });

  /* ---------------- 富文本工具栏：统一按钮与命令分发 ---------------- */
  var RT_TOOLBAR_ITEMS = [
    { cmd: "formatBlock", val: "h2", label: "H2", title: "二级标题" },
    { cmd: "formatBlock", val: "h3", label: "H3", title: "三级标题" },
    { cmd: "formatBlock", val: "p", label: "P", title: "正文段落" },
    "sep",
    { cmd: "bold", label: "<b>B</b>", title: "加粗" },
    { cmd: "italic", label: "<i>I</i>", title: "斜体" },
    { cmd: "underline", label: "<u>U</u>", title: "下划线" },
    { cmd: "strikeThrough", label: "<s>S</s>", title: "删除线" },
    "sep",
    { cmd: "insertUnorderedList", label: "•", title: "无序列表" },
    { cmd: "insertOrderedList", label: "1.", title: "有序列表" },
    { cmd: "formatBlock", val: "blockquote", label: "❝", title: "引用" },
    "sep",
    { cmd: "justifyLeft", label: "⇤", title: "左对齐" },
    { cmd: "justifyCenter", label: "⇔", title: "居中对齐" },
    { cmd: "justifyRight", label: "⇥", title: "右对齐" },
    "sep",
    { cmd: "createLink", label: "🔗", title: "插入链接" },
    { cmd: "insertImage", label: "🖼", title: "插入图片" },
    { cmd: "insertVideo", label: "🎬", title: "插入视频（B站/腾讯/YouTube）" },
    { cmd: "insertTable", label: "▦", title: "插入表格" },
    { cmd: "tableOps", label: "⊞", title: "增删表格行/列" },
    { cmd: "insertHorizontalRule", label: "—", title: "分割线" },
    { cmd: "formatBlock", val: "pre", label: "{ }", title: "代码块" },
    "sep",
    { cmd: "foreColor", val: "#e65100", label: "A", title: "强调色文字" },
    { cmd: "hiliteColor", val: "#fff59d", label: "🖍", title: "文字高亮" },
    "sep",
    { cmd: "removeFormat", label: "⌫", title: "清除格式" },
    { cmd: "undo", label: "↶", title: "撤销" },
    { cmd: "redo", label: "↷", title: "重做" },
  ];

  // 给页面里（含动态生成的）工具栏填充同一套按钮
  function paintRtToolbars(root) {
    $$(".a-rt-toolbar", root || document).forEach(function (bar) {
      if (bar.getAttribute("data-painted") === "1") return;
      bar.setAttribute("data-painted", "1");
      var html = "";
      RT_TOOLBAR_ITEMS.forEach(function (item) {
        if (item === "sep") {
          html += '<span class="a-rt-sep"></span>';
          return;
        }
        html += '<button type="button" data-cmd="' + item.cmd + '"' +
          (item.val ? ' data-val="' + item.val + '"' : "") +
          ' title="' + item.title + '">' + item.label + "</button>";
      });
      bar.innerHTML = html;
    });
  }

  var tablePickerEl = null;

  function closeTablePicker() {
    if (!tablePickerEl) return;
    if (tablePickerEl.parentNode) tablePickerEl.parentNode.removeChild(tablePickerEl);
    tablePickerEl = null;
  }

  /* ---------------- 表格：增删行/列（浮层面板） ---------------- */
  var tableOpsEl = null;

  function closeTableOps() {
    if (!tableOpsEl) return;
    if (tableOpsEl.parentNode) tableOpsEl.parentNode.removeChild(tableOpsEl);
    tableOpsEl = null;
  }

  var TABLE_OPS = [
    { act: "row-above", label: "↑ 上方插行" },
    { act: "row-below", label: "↓ 下方插行" },
    { act: "col-left", label: "← 左侧插列" },
    { act: "col-right", label: "→ 右侧插列" },
    { act: "row-del", label: "✕ 删除当前行" },
    { act: "col-del", label: "✕ 删除当前列" },
  ];

  function openTableOps(btn) {
    var toolbar = btn.closest(".a-rt-toolbar") || btn.parentNode;
    if (tableOpsEl && tableOpsEl.__host === toolbar) {
      closeTableOps();
      return;
    }
    closeTableOps();
    closeTablePicker();
    closeImagePicker();

    var el = document.createElement("div");
    el.className = "a-table-ops";
    el.__host = toolbar;
    var grid = '<div class="a-table-ops-grid">';
    TABLE_OPS.forEach(function (op) {
      grid += '<button type="button" data-act="' + op.act + '">' + op.label + "</button>";
    });
    grid += "</div>";
    el.innerHTML = '<div class="a-table-ops-label">表格操作：先把光标放到要操作的那一格</div>' + grid;

    toolbar.insertAdjacentElement("afterend", el);
    tableOpsEl = el;

    // 保持编辑器焦点，避免表格内的光标丢失
    el.addEventListener("mousedown", function (event) { event.preventDefault(); });
    el.addEventListener("click", function (event) {
      var opBtn = event.target.closest("button[data-act]");
      if (!opBtn) return;
      applyTableOp(opBtn.getAttribute("data-act"));
    });
  }

  function buildTableHtml(rows, cols) {
    var pct = (100 / cols).toFixed(2) + "%";
    var colHtml = "";
    var c;
    for (c = 0; c < cols; c++) colHtml += '<col style="width:' + pct + '">';
    // 全部用普通单元格，避免 th 的默认加粗导致表格文字无法自由加粗/取消加粗
    var bodyHtml = "";
    for (var r = 0; r < rows; r++) {
      var cells = "";
      for (c = 0; c < cols; c++) cells += "<td><br></td>";
      bodyHtml += "<tr>" + cells + "</tr>";
    }
    return '<table style="width:100%"><colgroup>' + colHtml + "</colgroup><tbody>" +
      bodyHtml + "</tbody></table><p><br></p>";
  }

  function openTablePicker(btn) {
    var toolbar = btn.closest(".a-rt-toolbar") || btn.parentNode;
    // 再次点击同一个按钮 → 收起
    if (tablePickerEl && tablePickerEl.__host === toolbar) {
      closeTablePicker();
      return;
    }
    closeTablePicker();
    closeTableOps();
    closeImagePicker();

    var MAX_ROWS = 5;
    var MAX_COLS = 6;
    var el = document.createElement("div");
    el.className = "a-table-picker";
    el.__host = toolbar;
    var grid = '<div class="a-table-picker-grid">';
    for (var r = 1; r <= MAX_ROWS; r++) {
      for (var c = 1; c <= MAX_COLS; c++) {
        grid += '<button type="button" data-r="' + r + '" data-c="' + c + '"></button>';
      }
    }
    grid += "</div>";
    el.innerHTML = '<div class="a-table-picker-label">插入表格（选择行列）</div>' + grid;

    // 内联插在工具栏下方：弹窗是 showModal 顶层渲染，挂 body 上会被遮罩挡住
    toolbar.insertAdjacentElement("afterend", el);
    tablePickerEl = el;

    // 保持编辑器焦点，避免插入点丢失
    el.addEventListener("mousedown", function (event) { event.preventDefault(); });
    el.addEventListener("mousemove", function (event) {
      var cell = event.target.closest("button[data-r]");
      if (!cell) return;
      var hoverRow = +cell.getAttribute("data-r");
      var hoverCol = +cell.getAttribute("data-c");
      el.querySelector(".a-table-picker-label").textContent = hoverRow + " 行 × " + hoverCol + " 列";
      $$("button[data-r]", el).forEach(function (b) {
        var on = +b.getAttribute("data-r") <= hoverRow && +b.getAttribute("data-c") <= hoverCol;
        b.classList.toggle("is-on", on);
      });
    });
    el.addEventListener("mouseleave", function () {
      el.querySelector(".a-table-picker-label").textContent = "插入表格（选择行列）";
      $$("button[data-r]", el).forEach(function (b) { b.classList.remove("is-on"); });
    });
    el.addEventListener("click", function (event) {
      var cell = event.target.closest("button[data-r]");
      if (!cell) return;
      var rows = +cell.getAttribute("data-r");
      var cols = +cell.getAttribute("data-c");
      closeTablePicker();
      insertBlockHtml(buildTableHtml(rows, cols));
    });
  }

  var rtImageInput = null;

  // 把光标恢复到指定编辑器内（工具栏/浮动面板点击后焦点可能已转移）
  function restoreRtSelection(editor) {
    if (!editor) return null;
    editor.focus();
    var sel = window.getSelection && window.getSelection();
    if (!sel) return null;
    if (savedEditor === editor && savedRange && savedRange.startContainer &&
        editor.contains(savedRange.startContainer)) {
      try {
        sel.removeAllRanges();
        sel.addRange(savedRange);
      } catch (err) { /* 忽略失效 range */ }
    }
    if (!sel.rangeCount) return null;
    var range = sel.getRangeAt(0);
    if (!editor.contains(range.startContainer)) return null;
    return range;
  }

  // 找到光标所在的编辑器直接子块（p / div / h2 / li …）
  function closestEditorBlock(node, editor) {
    var el = node && (node.nodeType === 3 ? node.parentNode : node);
    while (el && el !== editor) {
      if (el.parentNode === editor) return el;
      el = el.parentNode;
    }
    return null;
  }

  // 当前要操作的富文本编辑器：优先最近聚焦的，其次取当前可见的第一个
  function currentRtEditor() {
    if (lastFocusedEditor && document.contains(lastFocusedEditor) &&
        lastFocusedEditor.offsetParent !== null) {
      return lastFocusedEditor;
    }
    var list = $$(".a-rt-editor, .a-chapter-rt");
    for (var i = 0; i < list.length; i++) {
      if (list[i].offsetParent !== null) return list[i];
    }
    return null;
  }

  // 插入块级内容（表格、分割线）：插到当前段落之后，避免嵌套进 <p>
  function insertBlockHtml(html) {
    var editor = currentRtEditor() || savedEditor;
    if (!editor) return false;
    var range = restoreRtSelection(editor);
    var block = range ? closestEditorBlock(range.startContainer, editor) : null;
    if (block) block.insertAdjacentHTML("afterend", html);
    else editor.insertAdjacentHTML("beforeend", html);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }

  // 插入行内图片：在恢复后的光标处插入
  function insertImageHtml(src) {
    var editor = currentRtEditor() || savedEditor;
    if (!editor) return false;
    restoreRtSelection(editor);
    insertHtmlAtCursor(editor, '<img src="' + src + '" alt="">');
    return true;
  }

  /* ---------------- 视频：把 B站/腾讯/YouTube 链接转成嵌入 iframe ---------------- */

  // 解析用户输入的视频链接 → 返回嵌入用的 iframe src；无法识别返回 null
  // 支持格式：
  //   B站：https://www.bilibili.com/video/BV1xx... 、BV号直接粘贴、b23.tv/短链、B站分享代码
  //   YouTube：https://www.youtube.com/watch?v=xxx、https://youtu.be/xxx
  //   腾讯视频：https://v.qq.com/x/cover/xxx/yyy.html
  //   西瓜视频：https://www.ixigua.com/xxxxx
  function parseVideoEmbedUrl(input) {
    var raw = String(input || "").trim();
    if (!raw) return null;

    // 1) 用户直接贴了一段 iframe 代码 → 直接提取其中的 src
    var iframeMatch = raw.match(/<iframe[^>]+src=["']([^"']+)["'][^>]*>/i);
    if (iframeMatch) {
      var src = iframeMatch[1];
      return isSafeEmbedSrc(src) ? src : null;
    }

    // 2) 截取链接本身（如果用户贴了多行分享文案）
    var urlMatch = raw.match(/https?:\/\/[^\s"'\]<>]+/i);
    var url = urlMatch ? urlMatch[0] : raw;

    var m;
    // YouTube: watch?v=xxx 或 youtu.be/xxx
    m = url.match(/(?:youtube\.com\/(?:watch\?[^#]*v=|embed\/)|youtu\.be\/)([\w-]{6,})/i);
    if (m) return "https://www.youtube.com/embed/" + m[1];

    // B站：BV号
    m = url.match(/(BV[0-9A-Za-z]{10})/);
    if (m) return "https://player.bilibili.com/player.html?bvid=" + m[1] + "&autoplay=0&danmaku=0";

    // 腾讯视频：v.qq.com/x/cover/xxx/yyy.html 或 v.qq.com/x/page/yyy.html
    m = url.match(/v\.qq\.com\/(?:x\/cover\/[^/]+\/|x\/page\/)([\w]+)\.html/i);
    if (m) return "https://v.qq.com/txp/iframe/player.html?vid=" + m[1];

    // 西瓜视频：ixigua.com/xxx
    m = url.match(/ixigua\.com\/(\d+)/i);
    if (m) return "https://www.ixigua.com/iframe/" + m[1];

    return null;
  }

  // 校验嵌入源是不是我们白名单的几个域名（防止用户贴任意 iframe 被恶意利用）
  function isSafeEmbedSrc(src) {
    return /^https?:\/\/(player\.bilibili\.com|www\.youtube\.com|www\.youtube-nocookie\.com|v\.qq\.com|www\.ixigua\.com)\//i.test(src);
  }

  // 弹窗让用户粘贴视频链接 → 解析 → 插入嵌入片段
  function insertVideoAtCursor() {
    var editor = currentRtEditor() || savedEditor;
    if (!editor) {
      window.alert("请先把光标放到正文编辑区。");
      return;
    }
    var input = window.prompt(
      "粘贴视频链接（支持 B站 / YouTube / 腾讯视频）：\n" +
      "示例：\n" +
      "  https://www.bilibili.com/video/BV1xx...\n" +
      "  https://youtu.be/xxxx\n" +
      "  https://v.qq.com/x/cover/xxx/yyy.html",
      ""
    );
    if (!input) return;
    var embedSrc = parseVideoEmbedUrl(input);
    if (!embedSrc || !isSafeEmbedSrc(embedSrc)) {
      window.alert("无法识别这个链接，仅支持 B站 / YouTube / 腾讯视频。\n请检查链接格式，或直接粘贴平台分享的嵌入代码。");
      return;
    }
    restoreRtSelection(editor);
    // 用 div 包一层：1) 后端 sanitizeHtml 会保留这个 div；2) CSS 控制 16:9 比例
    var html =
      '<div class="video-embed">' +
        '<div class="video-embed-wrap">' +
          '<iframe src="' + embedSrc + '" frameborder="0" ' +
          'allowfullscreen="allowfullscreen" ' +
          'allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"></iframe>' +
        '</div>' +
      '</div>' +
      '<p><br></p>';
    insertHtmlAtCursor(editor, html);
  }

  // 选本地图片 → 上传 R2 → 插入正文（替代手输地址）
  function pickRtImage(onDone) {
    if (!rtImageInput) {
      rtImageInput = document.createElement("input");
      rtImageInput.type = "file";
      rtImageInput.accept = "image/*";
      rtImageInput.style.display = "none";
      rtImageInput.addEventListener("change", function () {
        var file = rtImageInput.files && rtImageInput.files[0];
        rtImageInput.value = "";
        if (!file) return;
        uploadImageFile(file).then(function (url) {
          insertImageHtml(url);
          if (typeof onDone === "function") onDone(url);
        }).catch(function (err) {
          window.alert((err && err.message) || "图片上传失败，请稍后重试。");
        });
      });
      document.body.appendChild(rtImageInput);
    }
    rtImageInput.click();
  }

  var imagePickerEl = null;

  function closeImagePicker() {
    if (!imagePickerEl) return;
    if (imagePickerEl.parentNode) imagePickerEl.parentNode.removeChild(imagePickerEl);
    imagePickerEl = null;
  }

  function fillImagePickerGrid(el, items, append) {
    var grid = el.querySelector(".a-img-picker-grid");
    if (!append) grid.innerHTML = "";
    if (!items.length && !append) {
      grid.innerHTML = '<div class="a-img-picker-empty">图库里还没有图片，点左上角「上传本地图片」试试。</div>';
      return;
    }
    items.forEach(function (item) {
      var cell = document.createElement("div");
      cell.className = "a-img-picker-item";
      cell.setAttribute("data-url", item.url);
      cell.setAttribute("data-key", item.key || "");
      cell.title = "点击插入这张图片";
      cell.innerHTML =
        '<img src="' + esc(item.url) + '" alt="" loading="lazy">' +
        '<button type="button" class="a-img-picker-del" data-img-del="1" title="从图库删除这张图片" aria-label="删除图片">×</button>';
      grid.appendChild(cell);
    });
  }

  // 图库删除：服务端会先做引用检查，被正文使用的图片不会被删除
  function deleteGalleryImage(cell) {
    if (!cell) return;
    var key = cell.getAttribute("data-key");
    if (!key) return;
    if (!window.confirm("确认从图库中删除这张图片？\n\n删除前会检查是否仍被正文或封面使用，使用中的图片不会被删除。")) {
      return;
    }
    fetch("/api/admin/uploads/images/delete", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key }),
    })
      .then(function (res) {
        return res.json().then(function (data) { return { status: res.status, data: data }; });
      })
      .then(function (r) {
        var data = r.data || {};
        if (r.status === 200 && data.ok) {
          if (cell.parentNode) cell.parentNode.removeChild(cell);
          toast("图片已从图库删除");
          return;
        }
        if (r.status === 409 && data.references && data.references.length) {
          var names = data.references.slice(0, 3).map(function (ref) {
            return ref.kind + "「" + (ref.title || ("#" + ref.id)) + "」";
          }).join("、");
          var more = data.references.length > 3 ? " 等 " + data.references.length + " 处" : "";
          window.alert("该图片仍在以下内容中使用，无法删除：\n\n" + names + more +
            "\n\n请先从这些内容里移除该图片，再回来删除。");
          return;
        }
        toast(data.message || "删除失败，请稍后重试", true);
      })
      .catch(function () { toast("删除失败，请稍后重试", true); });
  }

  // 图库大图预览：缩略图太小看不清，先放大确认再插入
  var imgPreviewDialog = null;

  function openImagePreview(url, onInsert) {
    if (!imgPreviewDialog) {
      var dlg = document.createElement("dialog");
      dlg.className = "a-img-preview";
      dlg.innerHTML =
        '<div class="a-img-preview-body"><img alt="图片预览"></div>' +
        '<div class="a-img-preview-actions">' +
          '<button type="button" class="btn btn-sm" data-preview-close>关闭</button>' +
          '<button type="button" class="btn btn-primary btn-sm" data-preview-insert>插入到正文</button>' +
        "</div>";
      dlg.addEventListener("click", function (event) {
        if (event.target === dlg || event.target.closest("[data-preview-close]")) {
          dlg.close();
          return;
        }
        if (event.target.closest("[data-preview-insert]")) {
          var picked = dlg.__url;
          dlg.close();
          if (typeof dlg.__onInsert === "function") dlg.__onInsert(picked);
        }
      });
      document.body.appendChild(dlg);
      imgPreviewDialog = dlg;
    }
    imgPreviewDialog.querySelector("img").src = url;
    imgPreviewDialog.__url = url;
    imgPreviewDialog.__onInsert = onInsert;
    if (typeof imgPreviewDialog.showModal === "function") imgPreviewDialog.showModal();
    else imgPreviewDialog.setAttribute("open", "");
  }

  // 插入图片：本地文件上传 + 从 R2 图库选已有图片
  function openImagePicker(btn) {
    var toolbar = btn.closest(".a-rt-toolbar") || btn.parentNode;
    if (imagePickerEl && imagePickerEl.__host === toolbar) {
      closeImagePicker();
      return;
    }
    closeTablePicker();
    closeTableOps();
    closeImagePicker();

    var el = document.createElement("div");
    el.className = "a-img-picker";
    el.__host = toolbar;
    el.innerHTML =
      '<div class="a-img-picker-head">' +
        '<button type="button" class="btn btn-sm" data-img-upload>上传本地图片</button>' +
        '<span class="a-img-picker-tip" data-img-tip>正在读取图库…</span>' +
      "</div>" +
      '<div class="a-img-picker-grid"></div>' +
      '<div class="a-img-picker-foot" hidden>' +
        '<button type="button" class="btn btn-sm" data-img-more>加载更多</button>' +
      "</div>";

    // 内联插在工具栏下方（模态 dialog 在顶层渲染，挂 body 的浮层会被遮罩挡住）
    toolbar.insertAdjacentElement("afterend", el);
    imagePickerEl = el;
    el.addEventListener("mousedown", function (event) { event.preventDefault(); });

    var nextOffset = 0;
    var loading = false;

    function load(append) {
      if (loading) return;
      loading = true;
      var tip = el.querySelector("[data-img-tip]");
      tip.textContent = append ? "正在加载…" : "正在读取图库…";
      fetch("/api/admin/uploads/images?offset=" + (append ? nextOffset : 0) + "&limit=24", {
        credentials: "same-origin",
      })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (!data || !data.ok) throw new Error((data && data.message) || "读取图库失败");
          var items = data.items || [];
          fillImagePickerGrid(el, items, append);
          nextOffset = data.nextOffset || 0;
          tip.textContent = data.total ? ("共 " + data.total + " 张，点击即可插入") : "图库为空";
          var foot = el.querySelector(".a-img-picker-foot");
          foot.hidden = !data.nextOffset;
          foot.style.display = data.nextOffset ? "" : "none";
        })
        .catch(function (err) {
          tip.textContent = (err && err.message) || "读取图库失败";
          if (!append) fillImagePickerGrid(el, [], false);
        })
        .then(function () { loading = false; });
    }

    el.addEventListener("click", function (event) {
      if (event.target.closest("[data-img-upload]")) {
        pickRtImage(function () { closeImagePicker(); });
        return;
      }
      if (event.target.closest("[data-img-more]")) {
        load(true);
        return;
      }
      if (event.target.closest("[data-img-del]")) {
        event.preventDefault();
        deleteGalleryImage(event.target.closest(".a-img-picker-item"));
        return;
      }
      var item = event.target.closest(".a-img-picker-item");
      if (!item) return;
      var url = item.getAttribute("data-url");
      // 缩略图太小看不清，先放大预览，再决定是否插入
      openImagePreview(url, function (picked) {
        closeImagePicker();
        if (!insertImageHtml(picked)) toast("请先把光标放到正文编辑区", true);
      });
    });

    load(false);
  }

  // 把任意颜色写法统一成浏览器计算后的 rgb，便于比较
  function normalizedColor(color) {
    if (!color) return "";
    var probe = document.createElement("span");
    probe.style.color = color;
    probe.style.display = "none";
    document.body.appendChild(probe);
    var rgb = window.getComputedStyle(probe).color;
    document.body.removeChild(probe);
    return rgb;
  }

  // 光标所在位置的实际文字颜色（用于光标落在强调色文字中的场景）
  function caretColor() {
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount) return "";
    var node = sel.anchorNode;
    var el = node ? (node.nodeType === 1 ? node : node.parentElement) : null;
    return el ? window.getComputedStyle(el).color : "";
  }

  // 强调色开关：已是指定强调色时再次点击恢复正文默认色
  function toggleForeColor(val) {
    var target = normalizedColor(val);
    var current = "";
    try {
      current = String(document.queryCommandValue("foreColor") || "");
    } catch (err) {
      current = "";
    }
    var caret = caretColor();
    var applied = (current && normalizedColor(current) === target) || (caret && normalizedColor(caret) === target);
    if (applied) {
      var editor = document.activeElement;
      if (!editor || !editor.isContentEditable) editor = document.querySelector(".a-rt-editor");
      var base = editor ? window.getComputedStyle(editor).color : "";
      document.execCommand("foreColor", false, base || null);
      return;
    }
    document.execCommand("foreColor", false, val);
  }

  function runRtCommand(btn) {
    var cmd = btn.getAttribute("data-cmd");
    var val = btn.getAttribute("data-val") || null;
    if (cmd === "foreColor" && val) {
      toggleForeColor(val);
      return;
    }
    if (cmd === "createLink") {
      var url = window.prompt("输入链接地址（http/https）：", "https://");
      if (url) document.execCommand("createLink", false, url);
      return;
    }
    if (cmd === "insertImage") {
      openImagePicker(btn);
      return;
    }
    if (cmd === "insertVideo") {
      insertVideoAtCursor();
      return;
    }
    if (cmd === "insertTable") {
      openTablePicker(btn);
      return;
    }
    if (cmd === "tableOps") {
      openTableOps(btn);
      return;
    }
    if (cmd === "insertHorizontalRule") {
      insertBlockHtml("<hr><p><br></p>");
      return;
    }
    if (val) document.execCommand(cmd, false, val);
    else document.execCommand(cmd, false, null);
  }

  document.addEventListener("mousedown", function (event) {
    if (event.target.closest && event.target.closest(".a-rt-toolbar")) event.preventDefault();
  });

  document.addEventListener("click", function (event) {
    var btn = event.target.closest ? event.target.closest(".a-rt-toolbar button[data-cmd]") : null;
    if (!btn) return;
    runRtCommand(btn);
  });

  function esc(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmt(iso) {
    if (!iso) return "—";
    var s = String(iso);
    // 纯日期（如 2026-11-26）直接返回，不做时区换算
    if (s.length <= 10) return s;
    var d = new Date(s);
    if (isNaN(d.getTime())) return s;
    // 统一按北京时间（UTC+8）展示
    var bj = new Date(d.getTime() + 8 * 3600 * 1000);
    var p = function (n) { return ("0" + n).slice(-2); };
    return (
      bj.getUTCFullYear() + "-" + p(bj.getUTCMonth() + 1) + "-" + p(bj.getUTCDate()) +
      " " + p(bj.getUTCHours()) + ":" + p(bj.getUTCMinutes())
    );
  }

  function statusTag(status) {
    var map = {
      active: "正常",
      paused: "已暂停",
      disabled: "已停用",
      published: "已发布",
      draft: "草稿",
      archived: "已下架",
    };
    return '<span class="a-tag ' + esc(status) + '">' + esc(map[status] || status) + "</span>";
  }

  function accessTag(level) {
    return level === "free"
      ? '<span class="a-tag free">免费</span>'
      : '<span class="a-tag member">会员</span>';
  }

  var toastTimer = null;

  /* ---------------- Markdown → HTML 辅助（历史正文兼容） ---------------- */

  // 粗略判断一段正文是否为 Markdown（不含明显 HTML 标签）
  function looksLikeMarkdown(text) {
    if (!text) return false;
    var t = String(text).trim();
    // 含常见 HTML 标签 → 已是 HTML
    if (/<\s*(div|p|h[1-6]|span|table|thead|tbody|tr|td|th|ul|ol|li|img|br|hr|blockquote|pre|code|strong|em|b|i|u|a|section|article|header|footer|nav)[\s>]/i.test(t)) return false;
    if (/<\s*\/?\s*(html|body|head|style|script|meta|link)[\s>]/i.test(t)) return false;
    // 纯文本但有 HTML 标签（比如 <br />）
    if (/<[^>]+>/.test(t)) return false;
    return true;
  }

  // 调用 Worker /api/admin/utils/md2html 将 Markdown 正文转为 HTML
  async function convertMdToHtml(md) {
    if (!md) return "";
    var res = await fetch("/api/admin/utils/md2html", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: String(md) })
    });
    if (res.status === 401) { location.href = "/admin/"; throw new Error("登录已过期"); }
    var data = await res.json().catch(function () { return null; });
    if (!res.ok || !data || !data.ok) throw new Error((data && data.message) || "Markdown 转换失败");
    return data.html || "";
  }

  /* ---------------- 弹窗内正文编辑全屏（只放大正文编辑器，不放大整个表单） ---------------- */

  function isShown(el) {
    return !!(el && el.getClientRects && el.getClientRects().length);
  }

  // 找到元素在表单里的最外层块（表单的直接子元素）
  function topBlockInForm(el, form) {
    var cur = el;
    while (cur && cur.parentElement !== form) cur = cur.parentElement;
    return cur && cur.parentElement === form ? cur : null;
  }

  // 当前弹窗里可见的正文编辑器：优先富文本，其次 Markdown
  function activeEditorOf(dialog) {
    var editors = $$(".a-rt-editor", dialog).filter(isShown);
    if (editors.length) return editors[0];
    var areas = $$("textarea.a-code-input", dialog).filter(isShown);
    return areas[0] || null;
  }

  function toolbarOfEditor(dialog, editor, includeHidden) {
    if (!editor || !editor.classList.contains("a-rt-editor")) return null;
    var field = editor.closest(".a-field");
    if (field) {
      var inField = field.querySelector(".a-rt-toolbar");
      if (inField) return inField;
    }
    if (editor.parentElement) {
      var near = $$(".a-rt-toolbar", editor.parentElement);
      if (near.length) return near[0];
    }
    var bars = $$(".a-rt-toolbar", dialog).filter(function (bar) {
      if (bar.closest("#chapter-list")) return false;
      return includeHidden || isShown(bar);
    });
    return bars[0] || null;
  }

  // 进入/退出「只保留正文编辑块」的布局状态
  function applyEditorFull(dialog, on) {
    var form = dialog.querySelector("form.a-form");
    if (!form) return false;

    var rec = dialog.__fullRec || null;
    if (!on) {
      if (rec) {
        rec.hidden.forEach(function (item) { item[0].style.display = item[1]; });
        rec.marked.forEach(function (el) {
          el.classList.remove("a-full-keep", "a-full-keep-barblock", "a-full-keep-bar", "a-full-keep-field");
        });
        dialog.__fullRec = null;
      }
      return true;
    }
    if (rec) return true;

    var editor = activeEditorOf(dialog);
    if (!editor) return false;
    var bar = toolbarOfEditor(dialog, editor);
    var field = editor.closest(".a-field") || editor;

    var blocks = [];
    [editor, bar].forEach(function (el) {
      if (!el) return;
      var block = topBlockInForm(el, form);
      if (block && blocks.indexOf(block) === -1) blocks.push(block);
    });
    if (!blocks.length) return false;

    var marked = [];
    blocks.forEach(function (block) {
      block.classList.add("a-full-keep");
      // 只装工具栏的块不参与撑高，避免占掉编辑区高度
      if (!block.contains(editor)) block.classList.add("a-full-keep-barblock");
      marked.push(block);
    });
    if (bar) {
      bar.classList.add("a-full-keep-bar");
      marked.push(bar);
    }
    field.classList.add("a-full-keep-field");
    marked.push(field);

    var hidden = [];
    function hide(el) {
      hidden.push([el, el.style.display]);
      el.style.display = "none";
    }

    // 表单内除标题栏、底部操作栏、正文编辑块外，其余字段暂时收起
    Array.prototype.forEach.call(form.children, function (el) {
      if (el.classList.contains("a-dialog-head")) return;
      if (el.classList.contains("a-dialog-foot")) return;
      if (el.classList.contains("a-full-keep")) return;
      hide(el);
    });

    // 正文编辑块内部只保留工具栏与编辑器字段，例如隐藏资源弹窗的「内容摘要」
    blocks.forEach(function (block) {
      Array.prototype.forEach.call(block.children, function (child) {
        if (child === bar || child === field) return;
        if (bar && child.contains(bar)) return;
        if (child.contains(field)) return;
        hide(child);
      });
    });

    dialog.__fullRec = { hidden: hidden, marked: marked };
    return true;
  }

  function paintFullBtn(dialog, on) {
    var btn = dialog.querySelector("[data-dialog-full]");
    if (!btn) return;
    btn.textContent = on ? "⤡" : "⛶";
    btn.title = on ? "退出全屏" : "正文全屏";
    btn.setAttribute("aria-label", btn.title);
  }

  function setDialogFull(dialog, on) {
    if (!on) {
      if (document.fullscreenElement === dialog && document.exitFullscreen) {
        try { document.exitFullscreen().catch(function () {}); } catch (e) {}
      }
      dialog.__fullMode = "";
      dialog.classList.remove("is-full");
      applyEditorFull(dialog, false);
      paintFullBtn(dialog, false);
      return true;
    }

    if (!applyEditorFull(dialog, true)) return false;
    dialog.classList.add("is-full");
    paintFullBtn(dialog, true);

    if (!dialog.requestFullscreen) {
      dialog.__fullMode = "css";
      return true;
    }
    try {
      var p = dialog.requestFullscreen();
      if (p && p.then) {
        p.then(function () { dialog.__fullMode = "native"; })
          .catch(function () { dialog.__fullMode = "css"; });
      } else {
        dialog.__fullMode = "native";
      }
    } catch (e) {
      dialog.__fullMode = "css";
    }
    return true;
  }

  // 全屏时切换 Markdown / 富文本，重新绑定到当前可见的编辑器
  function rebuildEditorFull(dialog) {
    if (!dialog.classList.contains("is-full")) return;
    var mode = dialog.__fullMode;
    applyEditorFull(dialog, false);
    if (applyEditorFull(dialog, true)) {
      dialog.classList.add("is-full");
      dialog.__fullMode = mode;
    }
  }

  function initDialogFullscreen() {
    $$(".a-dialog").forEach(function (dialog) {
      var head = dialog.querySelector(".a-dialog-head");
      if (!head) return;
      // 只有含富文本编辑器的弹窗才加按钮；按钮放到工具栏「撤销/重做」后面
      var mainEditor = dialog.querySelector(".a-rt-editor");
      if (!mainEditor) return;
      if (dialog.querySelector("[data-dialog-full]")) return;

      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "a-full-btn";
      btn.setAttribute("data-dialog-full", "1");
      btn.textContent = "⛶";
      btn.title = "正文全屏";
      btn.setAttribute("aria-label", "正文全屏");

      var bar = toolbarOfEditor(dialog, mainEditor, true);
      if (bar) {
        var sep = document.createElement("span");
        sep.className = "a-rt-sep";
        sep.setAttribute("data-dialog-full-sep", "1");
        bar.appendChild(sep);
        bar.appendChild(btn);
      } else {
        // 兜底：没有工具栏时仍放在标题栏，避免功能丢失
        var close = head.querySelector("[data-close-dialog]");
        if (close) head.insertBefore(btn, close);
        else head.appendChild(btn);
      }

      btn.addEventListener("click", function () {
        setDialogFull(dialog, !dialog.classList.contains("is-full"));
      });

      // Esc：全屏状态下只退出全屏，不关闭弹窗，避免编辑内容丢失
      dialog.addEventListener("cancel", function (event) {
        if (!dialog.classList.contains("is-full")) return;
        event.preventDefault();
        setDialogFull(dialog, false);
      });

      // 每次打开都保持正常小窗，只有关闭时确保退出全屏
      dialog.addEventListener("toggle", function () {
        if (!dialog.open && dialog.classList.contains("is-full")) {
          setDialogFull(dialog, false);
        }
      });

      // 全屏状态下切换 Markdown / 富文本，重新绑定当前可见的编辑器
      dialog.addEventListener("click", function (event) {
        if (!dialog.classList.contains("is-full")) return;
        if (!event.target.closest(".a-seg-btn")) return;
        rebuildEditorFull(dialog);
      });
    });

    document.addEventListener("fullscreenchange", function () {
      if (document.fullscreenElement) return;
      var d = document.querySelector(".a-dialog.is-full");
      if (d && d.__fullMode === "native") {
        setDialogFull(d, false);
      }
    });
  }

  /* ---------------- 统一富文本编辑器 paste 监听（图片 + 表格） ---------------- */

  function sanitizeEditorHtml(html) {
    if (!html) return "";
    var tmp = document.createElement("div");
    tmp.innerHTML = html;
    // 1. 移除 script / style / link / meta / iframe / object / embed
    var bad = tmp.querySelectorAll("script, style, link, meta, iframe, object, embed, base");
    bad.forEach(function (n) { n.remove(); });
    // 2. 移除剪贴板残留的注释节点（如 Excel 的 <!--StartFragment-->）
    var walker = document.createTreeWalker(tmp, NodeFilter.SHOW_COMMENT);
    var commentNodes = [];
    while (walker.nextNode()) commentNodes.push(walker.currentNode);
    commentNodes.forEach(function (n) { n.remove(); });
    // 3. 移除所有 on* 内联事件属性
    tmp.querySelectorAll("*").forEach(function (n) {
      var attrs = Array.from(n.attributes || []);
      attrs.forEach(function (a) {
        if (/^on/i.test(a.name) || /^(javascript|data):/i.test(a.value || "")) {
          n.removeAttribute(a.name);
        }
      });
    });
    // 3. 确保表格单元格的 src/href 非危险协议（允许 http/https/mailto/#/data:image/... 临时）
    tmp.querySelectorAll("[src],[href]").forEach(function (n) {
      ["src", "href"].forEach(function (attr) {
        var v = n.getAttribute(attr);
        if (v && /^(javascript|vbscript):/i.test(v)) n.removeAttribute(attr);
      });
    });
    return tmp.innerHTML;
  }

  // 剥离粘贴内容里来自外部的「外观样式」：背景色、字体族/字号、外边距等，
  // 只保留颜色、加粗、斜体、下划线、对齐等语义样式，避免每次粘贴都要手动调整
  function stripPastedCosmetics(el) {
    if (!el) return;
    el.querySelectorAll("*").forEach(function (node) {
      node.removeAttribute("class");
      node.removeAttribute("id");
      node.removeAttribute("bgcolor");
      var attrs = Array.from(node.attributes || []);
      attrs.forEach(function (a) {
        if (/^data-/i.test(a.name)) node.removeAttribute(a.name);
      });
      var style = node.getAttribute("style") || "";
      if (!style) return;
      var keep = style.split(";").map(function (s) { return s.trim(); }).filter(function (s) {
        if (!s) return false;
        var k = s.split(":")[0].trim().toLowerCase();
        // 边框/轮廓/阴影：外部粘贴常带「背景色 + 边框」的提示框，背景去掉后只剩黑框，必须一并清除
        if (/^(border|outline|box-shadow|text-shadow|filter|transform)/i.test(k)) return false;
        if (k === "font") return false; // font 简写会带回字号/行高/字体族
        return !/^(background|font-family|font-size|line-height|letter-spacing|text-indent|margin|padding|word-spacing|white-space|text-transform|vertical-align|float|clear|position|top|right|bottom|left|width|height|min-width|max-width|min-height|max-height|display|overflow|mso-)/i.test(k);
      });
      if (keep.length) node.setAttribute("style", keep.join("; "));
      else node.removeAttribute("style");
    });
    // 只保留语义标签。外部粘贴常夹带 input/select/button/fieldset 等表单控件，
    // 或 mark/kbd/font 等自带默认样式的标签，保留会渲染成带边框/底色的框，一律拆掉外壳只留文字
    var PASTE_KEEP_TAGS = {
      P: 1, BR: 1, STRONG: 1, B: 1, EM: 1, I: 1, U: 1, S: 1, A: 1, SPAN: 1, DIV: 1,
      H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
      UL: 1, OL: 1, LI: 1, BLOCKQUOTE: 1, HR: 1, IMG: 1, CODE: 1, PRE: 1,
      TABLE: 1, THEAD: 1, TBODY: 1, TFOOT: 1, TR: 1, TD: 1, TH: 1, COLGROUP: 1, COL: 1
    };
    Array.prototype.slice.call(el.querySelectorAll("*")).forEach(function (node) {
      var tag = node.tagName;
      if (PASTE_KEEP_TAGS[tag] || !node.parentNode) return;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "IFRAME" || tag === "OBJECT" || tag === "EMBED") {
        node.parentNode.removeChild(node);
        return;
      }
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        var text = node.value || node.textContent || "";
        if (text.trim()) node.parentNode.replaceChild(el.ownerDocument.createTextNode(text), node);
        else node.parentNode.removeChild(node);
        return;
      }
      // font / mark / kbd / button / fieldset / label 等：拆掉标签，保留内容
      while (node.firstChild) node.parentNode.insertBefore(node.firstChild, node);
      node.parentNode.removeChild(node);
    });
  }

  // 把粘贴内容里的纯文本网址自动转成可点击链接（已在 <a>/<code>/<pre> 内的跳过，避免重复套链）
  function autoLinkUrls(root) {
    if (!root) return;
    var skipTags = { A: 1, CODE: 1, PRE: 1, SCRIPT: 1, STYLE: 1, TEXTAREA: 1, BUTTON: 1 };
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var p = node.parentNode;
        while (p) {
          if (skipTags[p.tagName]) return NodeFilter.FILTER_REJECT;
          p = p.parentNode;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    var nodes = [];
    var n;
    while ((n = walker.nextNode())) nodes.push(n);

    // 网址匹配：遇到空白、引号、尖括号、闭合括号，以及中日韩字符/全角标点即停（避免把紧跟的中文吃进链接）
    var urlRe = /(https?:\/\/[^\s<>"'\]\)\}\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\u2000-\u206f]+)/gi;
    nodes.forEach(function (textNode) {
      var text = textNode.nodeValue;
      if (!text || !/https?:\/\//i.test(text)) return;
      var frag = document.createDocumentFragment();
      var last = 0;
      var changed = false;
      var m;
      urlRe.lastIndex = 0;
      while ((m = urlRe.exec(text))) {
        var raw = m[1];
        var trimmed = raw.replace(/[.,;:!?，。；：！？、）】》]+$/g, "");
        var trailing = raw.slice(trimmed.length);
        if (trimmed.length < 8) continue;
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        var a = document.createElement("a");
        a.setAttribute("href", trimmed);
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener");
        a.appendChild(document.createTextNode(trimmed));
        frag.appendChild(a);
        if (trailing) frag.appendChild(document.createTextNode(trailing));
        last = m.index + raw.length;
        changed = true;
      }
      if (!changed) return;
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      textNode.parentNode.replaceChild(frag, textNode);
    });
  }

  // 粘贴 HTML 中的 blob:/data:image 图片 → 上传并替换为永久地址
  async function resolvePastedImages(dom) {
    var pending = [];
    dom.querySelectorAll("img").forEach(function (img) {
      var src = img.getAttribute("src") || "";
      if (/^(blob:|data:image\/)/i.test(src)) {
        pending.push(new Promise(function (resolve) {
          fetch(src).then(function (r) { return r.blob(); }).then(function (blob) {
            var ext = "png";
            var m = src.match(/^data:image\/(\w+)/i);
            if (m) ext = m[1];
            var file = new File([blob], "paste-" + Date.now() + "." + ext, { type: blob.type || "image/" + ext });
            return uploadImageFile(file);
          }).then(function (url) {
            img.setAttribute("src", url);
            resolve();
          }).catch(function () { resolve(); });
        }));
      }
    });
    if (pending.length) toast("粘贴：上传图片中…");
    await Promise.all(pending);
    return pending.length;
  }

  // 提交前清理：删除正文表格中整列为空的列（对已粘贴保存过的历史内容同样生效）
  // 手动增删过行列的表格带 data-keep-cols 标记，跳过清理，避免刚插入的空列被删掉
  document.addEventListener("submit", function () {
    Array.prototype.forEach.call(
      document.querySelectorAll(".a-rt-editor, .a-chapter-rt"),
      function (editor) {
        Array.prototype.forEach.call(editor.querySelectorAll("table"), function (table) {
          if (table.getAttribute("data-keep-cols") === "1") return;
          removeEmptyTableColumns(table);
        });
      }
    );
  }, true);

  document.addEventListener("paste", async function (e) {
    var cd = e.clipboardData;
    if (!cd) return;

    var target = e.target;
    if (target && target.nodeType === 3) target = target.parentNode;

    // 1) 焦点在普通表单控件（标题、slug 等）里 → 一律交给浏览器默认粘贴，
    //    避免把内容插入正文并把焦点从输入框拉回编辑区
    var active = document.activeElement;
    if (active && active.closest && active.closest("input, textarea, select")) return;

    // 2) 只接管粘贴目标确实位于正文编辑器内的场景
    var editor = target && target.closest ? target.closest(RICH_EDITOR_SELECTOR) : null;
    if (!editor) return;

    // 3) 光标不在该编辑器内时不接管，否则会把粘贴内容插到旧的正文光标位置
    var sel = window.getSelection && window.getSelection();
    var anchor = sel && sel.rangeCount > 0 ? sel.anchorNode : null;
    if (!anchor || !editor.contains(anchor)) return;

    var items = cd.items || [];
    var htmlItem = null;
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === "string" && /html/i.test(items[i].type)) { htmlItem = items[i]; break; }
    }
    var clipHtml = htmlItem ? (cd.getData("text/html") || "") : "";
    var hasTable = !!clipHtml && /<table[\s>]/i.test(clipHtml);

    // 保存光标（已确认位于该编辑器内）
    savedEditor = editor;
    savedRange = null;
    try { savedRange = sel.getRangeAt(0).cloneRange(); } catch (err) { savedRange = null; }

    // 优先级 1：HTML 表格粘贴（从 Excel/Word/网页来的 text/html）
    if (hasTable) {
      var htmlText = clipHtml;
      e.preventDefault();
      try {
        var clean = sanitizeEditorHtml(htmlText);
        var dom = new DOMParser().parseFromString(clean, "text/html");
        var imgCount = await resolvePastedImages(dom);
        // 先剥离外部来源的背景色/字体外观，再归一化表格几何（避免几何被一并清掉）
        stripPastedCosmetics(dom.body);
        Array.prototype.forEach.call(dom.querySelectorAll("table"), normalizePastedTable);
        autoLinkUrls(dom.body);
        var finalHtml = sanitizeEditorHtml(dom.body.innerHTML);
        // 恢复光标 + 插入 HTML（insertHtmlAtCursor 内置 execCommand + Range fallback）
        insertHtmlAtCursor(editor, finalHtml);
        toast(imgCount ? "表格已插入，图片已上传：拖动单元格边框可调整列宽/行高" : "表格已插入：拖动单元格边框可调整列宽/行高");
      } catch (err) {
        console.error("[paste table]", err);
        toast("表格粘贴失败：" + err.message, true);
      }
      return;
    }

    // 优先级 2：图片文件粘贴（剪贴板里直接有 image/*）
    var imageItem = null;
    for (var j = 0; j < items.length; j++) {
      if (items[j].kind === "file" && /^image\//i.test(items[j].type)) { imageItem = items[j]; break; }
    }
    if (imageItem) {
      e.preventDefault();
      var file = imageItem.getAsFile();
      if (!file) return;
      toast("图片粘贴：上传中…");
      try {
        var url = await uploadImageFile(file);
        insertImageIntoEditor(editor, url);
        toast("图片已上传");
      } catch (err) {
        console.error("[paste image]", err);
        toast("图片上传失败：" + err.message, true);
      }
      return;
    }

    // 优先级 3：普通富文本粘贴（ChatGPT / 网页 / Word）→ 清洗背景色与字体外观后再插入
    if (clipHtml) {
      e.preventDefault();
      try {
        var cleanHtml = sanitizeEditorHtml(clipHtml);
        var htmlDom = new DOMParser().parseFromString(cleanHtml, "text/html");
        await resolvePastedImages(htmlDom);
        stripPastedCosmetics(htmlDom.body);
        autoLinkUrls(htmlDom.body);
        var pasted = sanitizeEditorHtml(htmlDom.body.innerHTML);
        if (pasted) insertHtmlAtCursor(editor, pasted);
      } catch (err) {
        console.error("[paste html]", err);
      }
      return;
    }

    // 优先级 4：纯文本粘贴里含网址 → 自动转成可点击链接（复制源可能只给 text/plain）
    var plainText = cd.getData("text/plain") || "";
    if (/https?:\/\//i.test(plainText)) {
      e.preventDefault();
      try {
        var tmp = document.createElement("div");
        plainText.split(/\r?\n/).forEach(function (line, idx) {
          if (idx > 0) tmp.appendChild(document.createElement("br"));
          tmp.appendChild(document.createTextNode(line));
        });
        autoLinkUrls(tmp);
        var pastedPlain = sanitizeEditorHtml(tmp.innerHTML);
        if (pastedPlain) insertHtmlAtCursor(editor, pastedPlain);
      } catch (err) {
        console.error("[paste text]", err);
      }
      return;
    }
    // 以上都不命中 → 不拦截，浏览器默认粘贴（纯文字等）
  });

  /* ---------------- 图片上传 / 光标插入（正文、章节、案例共用） ---------------- */

  var savedRange = null;
  var savedEditor = null;
  var lastFocusedEditor = null;

  var RICH_EDITOR_SELECTOR = '.a-rt-editor, [contenteditable="true"]';

  // 跟踪最近聚焦的富文本编辑器（对话框内可能先聚焦标题框，再粘贴到正文）
  document.addEventListener("focusin", function (e) {
    var el = e.target;
    var ed = el && el.closest ? el.closest(RICH_EDITOR_SELECTOR) : null;
    if (ed) lastFocusedEditor = ed;
  });

  // 记录最后一次在 contenteditable 中的光标位置，供图片/格式插入使用
  document.addEventListener("selectionchange", function () {
    var sel = window.getSelection && window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    var node = sel.anchorNode;
    var el = node && (node.nodeType === 3 ? node.parentNode : node);
    var ed = el && el.closest ? el.closest(RICH_EDITOR_SELECTOR) : null;
    if (!ed) return;
    lastFocusedEditor = ed;
    savedEditor = ed;
    try {
      savedRange = sel.getRangeAt(0).cloneRange();
    } catch (err) {
      savedRange = null;
    }
  });

  async function uploadImageFile(file) {
    var fd = new FormData();
    fd.append("file", file);
    var res = await fetch("/api/admin/uploads/image", { method: "POST", credentials: "same-origin", body: fd });
    var data = await res.json().catch(function () { return null; });
    if (res.status === 401) {
      location.href = "/admin/";
      throw new Error("登录已过期，请重新登录。");
    }
    if (!res.ok || !data || !data.ok) {
      throw new Error((data && data.message) || "图片上传失败，请稍后重试。");
    }
    return data.url;
  }

  // 可靠地在 contenteditable 光标位置插入 HTML 片段
  // 优先用 execCommand('insertHTML')，失败时用 DOM Range API fallback
  function insertHtmlAtCursor(editor, html) {
    if (!editor) return false;
    editor.focus();
    var sel = window.getSelection();

    // 恢复或创建光标位置
    var range;
    if (savedEditor === editor && savedRange) {
      range = savedRange.cloneRange();
      sel.removeAllRanges();
      sel.addRange(range);
    } else if (sel.rangeCount > 0 && editor.contains(sel.anchorNode)) {
      range = sel.getRangeAt(0).cloneRange();
    } else {
      range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    // 记录插入点引用，用于 fallback 里精确定位插入后的光标
    var marker = document.createTextNode("\u200B__MARK__\u200B");

    // 光标位于表格单元格内时，execCommand 插入表格会把原有行列打散，直接用 Range 插入
    var cellNode = range.startContainer;
    if (cellNode && cellNode.nodeType === 3) cellNode = cellNode.parentNode;
    var inCell = !!(cellNode && cellNode.closest && cellNode.closest("td, th"));

    // 先尝试 execCommand（仅非表格内插入路径）
    var ok = !inCell && document.execCommand("insertHTML", false, html);

    if (!ok) {
      // Fallback: 用 DOM Range API 直接插入
      var wrap = document.createElement("div");
      wrap.innerHTML = html;
      var frag = document.createDocumentFragment();
      while (wrap.firstChild) frag.appendChild(wrap.firstChild);

      try { range.deleteContents(); } catch (e) {}

      var cursorRef; // 插入片段的最后一个节点，用于定位光标
      if (frag.lastChild) {
        cursorRef = frag.lastChild;
        frag.appendChild(marker);
      } else {
        cursorRef = marker;
      }

      try {
        range.insertNode(frag);
      } catch (err) {
        // Range 已失效（例如节点被重新渲染）→ 退化为追加到编辑区末尾
        var wrap2 = document.createElement("div");
        wrap2.innerHTML = html;
        while (wrap2.firstChild) editor.appendChild(wrap2.firstChild);
        editor.appendChild(marker);
        cursorRef = marker;
      }
    }

    // 统一：把光标移到插入内容末尾
    // execCommand 路径下用 marker 定位（execCommand 不返回任何引用，只能靠 marker 找）
    if (!marker.parentNode) {
      // execCommand 成功时 marker 没被插入 → 退化为 selectNodeContents 编辑器末尾
      // 但这会导致用户反馈的「光标跑到整个内容末尾」的问题
      // 解决方案：execCommand 成功后尝试从选区拿光标位置；若选区异常则退化为末尾
      try {
        if (sel.rangeCount > 0 && editor.contains(sel.anchorNode)) {
          // execCommand 通常把光标放到插入内容之后
          var postRange = sel.getRangeAt(0);
          var afterNode = postRange.startContainer;
          // 若光标已跑出编辑器（execCommand 偶发 bug）→ 回退到编辑器末尾
          if (!editor.contains(afterNode)) {
            postRange = document.createRange();
            postRange.selectNodeContents(editor);
            postRange.collapse(false);
          }
          sel.removeAllRanges();
          sel.addRange(postRange);
          savedRange = postRange.cloneRange();
        }
      } catch (e) {
        var rFold = document.createRange();
        rFold.selectNodeContents(editor);
        rFold.collapse(false);
        sel.removeAllRanges();
        sel.addRange(rFold);
        savedRange = rFold.cloneRange();
      }
    } else {
      // 用 marker 定位：marker 前就是插入内容的末尾
      var newRange = document.createRange();
      newRange.setStartAfter(marker);
      newRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(newRange);
      savedRange = newRange.cloneRange();
      marker.parentNode.removeChild(marker);
    }

    editor.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }

  // 在指定 contenteditable 的光标处插入图片；无光标时追加到末尾
  function insertImageIntoEditor(editor, url) {
    if (!editor) return false;
    var imgHtml = '<img src="' + url + '" alt="" class="a-rt-img">';
    return insertHtmlAtCursor(editor, imgHtml);
  }

  /* ---------------- 表格：列宽 / 行高（粘贴归一化 + 拖拽调整） ---------------- */
  var MIN_COL_PCT = 6;

  function tableColumnCount(table) {
    var count = 0;
    Array.prototype.forEach.call(table.rows, function (row) {
      var n = 0;
      Array.prototype.forEach.call(row.cells, function (cell) { n += cell.colSpan || 1; });
      if (n > count) count = n;
    });
    return count;
  }

  function ensureTableColgroup(table) {
    var count = tableColumnCount(table);
    if (!count) return null;
    var cg = table.querySelector("colgroup");
    if (!cg) {
      cg = document.createElement("colgroup");
      table.insertBefore(cg, table.firstChild);
    }
    while (cg.children.length < count) cg.appendChild(document.createElement("col"));
    while (cg.children.length > count) cg.removeChild(cg.lastElementChild);
    return cg;
  }

  // 读取首行每个逻辑列的实际宽度（px），跨列单元格按列数均分
  function measureColumnWidths(table) {
    var count = tableColumnCount(table);
    var widths = [];
    for (var i = 0; i < count; i++) widths.push(0);
    var row = table.rows[0];
    if (!row) return widths;
    var index = 0;
    Array.prototype.forEach.call(row.cells, function (cell) {
      var span = cell.colSpan || 1;
      var per = cell.getBoundingClientRect().width / span;
      for (var k = 0; k < span && index < count; k++, index++) widths[index] = per;
    });
    return widths;
  }

  function cellColumnIndex(cell) {
    var index = 0;
    var prev = cell;
    while ((prev = prev.previousElementSibling)) index += prev.colSpan || 1;
    return index;
  }

  /* ---------------- 表格增删行/列：核心操作 ---------------- */

  // 光标所在的单元格（必须在富文本编辑器内的表格里）
  function currentTableCell() {
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    var node = sel.getRangeAt(0).startContainer;
    var el = node ? (node.nodeType === 1 ? node : node.parentElement) : null;
    if (!el || !el.closest) return null;
    var cell = el.closest("td, th");
    if (!cell) return null;
    var table = cell.closest("table");
    if (!table) return null;
    var editor = table.closest(RICH_EDITOR_SELECTOR);
    if (!editor) return null;
    return { cell: cell, table: table, editor: editor };
  }

  // 表格是否含合并单元格（含则不做行列增删，避免结构错位）
  function tableHasSpan(table) {
    return Array.prototype.some.call(table.querySelectorAll("td, th"), function (cell) {
      return (parseInt(cell.getAttribute("colspan"), 10) || 1) > 1 ||
        (parseInt(cell.getAttribute("rowspan"), 10) || 1) > 1;
    });
  }

  // 读取每列宽度百分比；缺失或非百分比的列按剩余空间均分
  function readColPercents(table, count) {
    var cols = table.querySelectorAll("colgroup > col");
    var pcts = [];
    for (var i = 0; i < count; i++) {
      var raw = cols[i] ? String(cols[i].style.width || "") : "";
      pcts.push(/%$/.test(raw) ? parseFloat(raw) : NaN);
    }
    var knownSum = 0;
    var unknown = 0;
    pcts.forEach(function (v) {
      if (isFinite(v) && v > 0) knownSum += v;
      else unknown += 1;
    });
    var fill = unknown > 0 ? Math.max(0, 100 - knownSum) / unknown : 0;
    return pcts.map(function (v) { return isFinite(v) && v > 0 ? v : fill; });
  }

  // 把百分比数组归一到总和 100
  function normalizePcts(pcts) {
    var sum = pcts.reduce(function (a, b) { return a + b; }, 0) || 1;
    return pcts.map(function (p) { return (p / sum) * 100; });
  }

  // 按百分比数组重写 colgroup
  function applyColPercents(table, pcts) {
    var cg = table.querySelector("colgroup");
    if (!cg) {
      cg = document.createElement("colgroup");
      table.insertBefore(cg, table.firstChild);
    }
    while (cg.children.length > pcts.length) cg.removeChild(cg.lastElementChild);
    for (var i = 0; i < pcts.length; i++) {
      var col = cg.children[i];
      if (!col) {
        col = document.createElement("col");
        cg.appendChild(col);
      }
      col.style.width = pcts[i].toFixed(2) + "%";
    }
  }

  function makeEmptyCell() {
    var td = document.createElement("td");
    td.appendChild(document.createElement("br"));
    return td;
  }

  // 用 execCommand 替换整张表格，使操作可被 Ctrl+Z 撤销；失败时退化为 DOM 替换
  function replaceTableNode(editor, table, newTable) {
    editor.focus();
    var sel = window.getSelection && window.getSelection();
    if (!sel) return null;
    var marker = "tbl-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7);
    newTable.setAttribute("data-tbl-ops", marker);
    var range = document.createRange();
    range.selectNode(table);
    sel.removeAllRanges();
    sel.addRange(range);

    var ok = false;
    try { ok = document.execCommand("insertHTML", false, newTable.outerHTML); } catch (err) { ok = false; }

    var inserted = editor.querySelector('table[data-tbl-ops="' + marker + '"]');
    if (!inserted) {
      // execCommand 不可用或未生效 → 直接 DOM 替换（此时不支持撤销，但结果正确）
      if (table.parentNode) table.parentNode.replaceChild(newTable, table);
      inserted = newTable;
    }
    inserted.removeAttribute("data-tbl-ops");
    // 标记为"手动调过结构"：提交时不再自动删除空列
    inserted.setAttribute("data-keep-cols", "1");
    return inserted;
  }

  // 把光标放到单元格开头
  function focusCellStart(cell) {
    if (!cell) return;
    var editor = cell.closest(RICH_EDITOR_SELECTOR);
    if (editor) editor.focus();
    var sel = window.getSelection && window.getSelection();
    if (!sel) return;
    var range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    if (editor) {
      savedEditor = editor;
      savedRange = range.cloneRange();
    }
  }

  function applyTableOp(act) {
    var hit = currentTableCell();
    if (!hit) {
      toast("请先在表格里点一下要操作的那一格", true);
      return;
    }
    var table = hit.table;
    var editor = hit.editor;
    if (tableHasSpan(table)) {
      toast("该表格含合并单元格，暂不支持调整行列", true);
      return;
    }

    var rowIdx = Array.prototype.indexOf.call(table.rows, hit.cell.parentNode);
    var cellIdx = Array.prototype.indexOf.call(hit.cell.parentNode.cells, hit.cell);
    var colCount = tableColumnCount(table);
    var rowCount = table.rows.length;
    if (rowIdx < 0 || cellIdx < 0) {
      toast("没能定位到当前单元格，请重新点一下表格", true);
      return;
    }
    if (act === "row-del" && rowCount <= 1) { toast("表格至少要保留一行", true); return; }
    if (act === "col-del" && colCount <= 1) { toast("表格至少要保留一列", true); return; }

    var pcts = readColPercents(table, colCount);
    var clone = table.cloneNode(true);
    var newRows = clone.rows;
    var focusRow = rowIdx;
    var focusCol = cellIdx;
    var colsChanged = false;
    var label = "";

    if (act === "row-above" || act === "row-below") {
      var refTr = newRows[rowIdx];
      var newTr = document.createElement("tr");
      for (var c = 0; c < colCount; c++) newTr.appendChild(makeEmptyCell());
      if (act === "row-above") refTr.parentNode.insertBefore(newTr, refTr);
      else refTr.parentNode.insertBefore(newTr, refTr.nextSibling);
      focusRow = act === "row-above" ? rowIdx : rowIdx + 1;
      focusCol = 0;
      label = act === "row-above" ? "上方已插入一行" : "下方已插入一行";
    } else if (act === "col-left" || act === "col-right") {
      var at = act === "col-left" ? cellIdx : cellIdx + 1;
      Array.prototype.forEach.call(newRows, function (row) {
        var ref = row.cells[at] || null;
        var td = makeEmptyCell();
        if (ref) row.insertBefore(td, ref);
        else row.appendChild(td);
      });
      pcts.splice(at, 0, 100 / colCount);
      pcts = normalizePcts(pcts);
      colsChanged = true;
      focusCol = at;
      label = act === "col-left" ? "左侧已插入一列" : "右侧已插入一列";
    } else if (act === "row-del") {
      var delTr = newRows[rowIdx];
      if (delTr && delTr.parentNode) delTr.parentNode.removeChild(delTr);
      focusRow = Math.min(rowIdx, newRows.length - 1);
      focusCol = 0;
      label = "已删除当前行";
    } else if (act === "col-del") {
      Array.prototype.forEach.call(newRows, function (row) {
        var cell = row.cells[cellIdx];
        if (cell && cell.parentNode) cell.parentNode.removeChild(cell);
      });
      pcts.splice(cellIdx, 1);
      pcts = normalizePcts(pcts);
      colsChanged = true;
      focusCol = Math.min(cellIdx, colCount - 2);
      label = "已删除当前列";
    } else {
      return;
    }

    if (colsChanged) applyColPercents(clone, pcts);

    var inserted = replaceTableNode(editor, table, clone);
    if (!inserted) { toast("表格调整失败，请重试", true); return; }
    // 插入后再写一次列宽，避免浏览器在 insertHTML 时丢弃 col 的 style
    applyColPercents(inserted, pcts);
    inserted.style.tableLayout = "fixed";

    var focusTr = inserted.rows[focusRow] || inserted.rows[0];
    var focusCell = focusTr ? (focusTr.cells[focusCol] || focusTr.cells[0]) : null;
    focusCellStart(focusCell);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    toast(label);
  }

  // 删除"整列都是空"的列：从网页/Excel 粘贴常带多余空列，看起来像表格超格
  function removeEmptyTableColumns(table) {
    var rows = Array.prototype.slice.call(table.rows || []);
    if (rows.length < 1) return;
    var hasSpan = rows.some(function (row) {
      return Array.prototype.some.call(row.cells || [], function (cell) {
        return (parseInt(cell.getAttribute("colspan"), 10) || 1) > 1 ||
          (parseInt(cell.getAttribute("rowspan"), 10) || 1) > 1;
      });
    });
    if (hasSpan) return; // 含合并单元格时不动结构，避免错位

    var cols = 0;
    rows.forEach(function (row) { cols = Math.max(cols, row.cells.length); });
    if (cols <= 1) return;

    var isEmpty = [];
    var keepCount = 0;
    for (var i = 0; i < cols; i++) {
      var empty = rows.every(function (row) {
        var cell = row.cells[i];
        if (!cell) return true;
        if (cell.querySelector("img, video, iframe, svg, input")) return false;
        return !String(cell.textContent || "").trim();
      });
      isEmpty.push(empty);
      if (!empty) keepCount += 1;
    }
    if (!keepCount) return; // 全空表格保留原样

    for (var idx = cols - 1; idx >= 0; idx--) {
      if (!isEmpty[idx]) continue;
      rows.forEach(function (row) {
        var cell = row.cells[idx];
        if (cell && cell.parentNode) cell.parentNode.removeChild(cell);
      });
    }
  }

  // 粘贴表格归一化：丢弃源文档的固定宽高，改为等宽列 + 固定布局，图片不再撑破列宽
  function normalizePastedTable(table) {
    Array.prototype.forEach.call(table.querySelectorAll("colgroup, col"), function (n) { n.remove(); });
    var cells = [table];
    Array.prototype.push.apply(cells, table.querySelectorAll("tr, th, td"));
    cells.forEach(function (el) {
      el.removeAttribute("width");
      el.removeAttribute("height");
      el.removeAttribute("nowrap");
      var style = el.getAttribute("style") || "";
      if (!style) return;
      var kept = style.split(";").map(function (part) { return part.trim(); }).filter(function (part) {
        if (!part) return false;
        return !/^(width|height|min-width|max-width|min-height|max-height|layout-grid|white-space|background|mso-)/i.test(part);
      });
      if (kept.length) el.setAttribute("style", kept.join("; "));
      else el.removeAttribute("style");
    });

    removeEmptyTableColumns(table);

    var count = tableColumnCount(table);
    if (count) {
      var cg = document.createElement("colgroup");
      for (var i = 0; i < count; i++) {
        var col = document.createElement("col");
        col.style.width = (100 / count).toFixed(2) + "%";
        cg.appendChild(col);
      }
      table.insertBefore(cg, table.firstChild);
      table.style.tableLayout = "fixed";
    }
    table.style.width = "100%";

    Array.prototype.forEach.call(table.querySelectorAll("img"), function (img) {
      img.removeAttribute("width");
      img.removeAttribute("height");
      img.style.maxWidth = "100%";
      img.style.height = "auto";
    });
    return table;
  }

  var tableDrag = null;
  var tableCursorEditor = null;

  function clearTableCursor() {
    if (tableCursorEditor) {
      tableCursorEditor.style.cursor = "";
      tableCursorEditor = null;
    }
  }

  function hitTableBorder(target, clientX, clientY) {
    var cell = target && target.closest ? target.closest("td,th") : null;
    if (!cell) return null;
    var editor = cell.closest(RICH_EDITOR_SELECTOR);
    if (!editor || !editor.isContentEditable) return null;
    var table = cell.closest("table");
    if (!table) return null;
    var rect = cell.getBoundingClientRect();
    if (Math.abs(clientX - rect.right) <= 5) return { mode: "col", cell: cell, table: table, editor: editor };
    if (Math.abs(clientY - rect.bottom) <= 5) return { mode: "row", cell: cell, table: table, editor: editor };
    return null;
  }

  function beginTableDrag(hit, startEvent) {
    var table = hit.table;
    clearTableCursor();
    if (hit.mode === "col") {
      var cg = ensureTableColgroup(table);
      if (!cg) return;
      table.style.tableLayout = "fixed";
      table.style.width = "100%";
      var widths = measureColumnWidths(table);
      var total = widths.reduce(function (a, b) { return a + b; }, 0) || table.getBoundingClientRect().width;
      var pcts = widths.map(function (w) { return (w / total) * 100; });
      Array.prototype.forEach.call(cg.children, function (col, i) {
        col.style.width = (pcts[i] || 0).toFixed(2) + "%";
      });
      var colIndex = cellColumnIndex(hit.cell);
      var invert = false;
      var nextIndex = colIndex + 1 < pcts.length ? colIndex + 1 : colIndex - 1;
      if (nextIndex < 0) return;
      // 拖最后一列的右边缘时，改为「左邻列 ↔ 最后一列」，方向相反
      if (colIndex + 1 >= pcts.length) {
        nextIndex = colIndex;
        colIndex = colIndex - 1;
        invert = true;
      }
      tableDrag = {
        mode: "col",
        table: table,
        editor: hit.editor,
        cg: cg,
        startX: startEvent.clientX,
        totalPx: table.getBoundingClientRect().width,
        colIndex: colIndex,
        nextIndex: nextIndex,
        invert: invert,
        startPcts: pcts
      };
    } else {
      tableDrag = {
        mode: "row",
        table: table,
        editor: hit.editor,
        row: hit.cell.parentNode,
        startY: startEvent.clientY,
        startHeight: hit.cell.getBoundingClientRect().height
      };
    }
    document.body.style.userSelect = "none";
    document.body.style.cursor = hit.mode === "col" ? "col-resize" : "row-resize";
  }

  document.addEventListener("mousemove", function (e) {
    if (tableDrag) {
      var d = tableDrag;
      if (d.mode === "col") {
        var deltaPct = ((e.clientX - d.startX) / d.totalPx) * 100;
        if (d.invert) deltaPct = -deltaPct;
        var left = d.startPcts[d.colIndex] + deltaPct;
        var right = d.startPcts[d.nextIndex] - deltaPct;
        var sum = d.startPcts[d.colIndex] + d.startPcts[d.nextIndex];
        if (left < MIN_COL_PCT) { left = MIN_COL_PCT; right = sum - left; }
        if (right < MIN_COL_PCT) { right = MIN_COL_PCT; left = sum - right; }
        if (d.cg.children[d.colIndex]) d.cg.children[d.colIndex].style.width = left.toFixed(2) + "%";
        if (d.cg.children[d.nextIndex]) d.cg.children[d.nextIndex].style.width = right.toFixed(2) + "%";
      } else {
        var h = Math.max(24, d.startHeight + (e.clientY - d.startY));
        Array.prototype.forEach.call(d.row.cells, function (cell) { cell.style.height = h + "px"; });
      }
      return;
    }
    var hover = hitTableBorder(e.target, e.clientX, e.clientY);
    if (!hover) { clearTableCursor(); return; }
    if (tableCursorEditor !== hover.editor) { clearTableCursor(); tableCursorEditor = hover.editor; }
    hover.editor.style.cursor = hover.mode === "col" ? "col-resize" : "row-resize";
  });

  document.addEventListener("mousedown", function (e) {
    if (e.button !== 0 || tableDrag) return;
    var hit = hitTableBorder(e.target, e.clientX, e.clientY);
    if (!hit) return;
    // 命中单元格边框时改为调整列宽/行高，不移动光标
    e.preventDefault();
    e.stopPropagation();
    beginTableDrag(hit, e);
  }, true);

  document.addEventListener("mouseup", function () {
    if (!tableDrag) return;
    // 拖动结束后同步一次编辑器内容，避免逐帧序列化大段 HTML
    var editor = tableDrag.editor;
    tableDrag = null;
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
    if (editor) editor.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // 在 textarea 的光标处插入 Markdown 图片，并保持光标可见
  function insertImageIntoTextarea(ta, url) {
    if (!ta) return false;
    var insert = "\n\n![图片说明](" + url + ")\n\n";
    var start = typeof ta.selectionStart === "number" ? ta.selectionStart : ta.value.length;
    var end = typeof ta.selectionEnd === "number" ? ta.selectionEnd : ta.value.length;
    ta.value = ta.value.slice(0, start) + insert + ta.value.slice(end);
    ta.focus();
    var pos = start + insert.length;
    try { ta.setSelectionRange(pos, pos); } catch (err) {}
    // 触发 input 事件，保证章节数据同步
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }

  // 从正文中提取图片地址（兼容 Markdown 与 HTML）
  function extractImageUrls(body) {
    var urls = [];
    var re = /!\[[^\]]*\]\(([^)\s]+)\)|<img[^>]+src=["']([^"']+)["']/gi;
    var m;
    while ((m = re.exec(body || "")) !== null) {
      var url = m[1] || m[2];
      if (url) urls.push(url);
    }
    return urls;
  }

  function renderImagePreview(container, body) {
    if (!container) return;
    var urls = extractImageUrls(body);
    if (!urls.length) {
      container.innerHTML = "";
      container.hidden = true;
      return;
    }
    container.hidden = false;
    container.innerHTML = urls
      .map(function (u) {
        return '<span class="a-thumb">' +
          '<img src="' + esc(u) + '" alt="" loading="lazy">' +
          '<button type="button" class="a-thumb-del" data-del-src="' + esc(u) + '"' +
          ' title="从正文中删除这张图片" aria-label="删除这张图片">×</button>' +
          "</span>";
      })
      .join("");
  }

  // 从正文里移除指定图片（同时兼容 HTML <img> 与 Markdown 图片语法）
  function stripImageFromBody(body, src) {
    if (!body || !src) return body || "";
    var safe = String(src).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    var out = String(body).replace(new RegExp("!\\[[^\\]]*\\]\\(\\s*" + safe + "\\s*\\)", "g"), "");
    return out.replace(/<img\b[^>]*>/gi, function (tag) {
      var m = tag.match(/src\s*=\s*["']([^"']*)["']/i);
      return m && m[1] === src ? "" : tag;
    });
  }

  // 小图预览上的 × ：直接从正文删除该图片
  document.addEventListener("click", function (event) {
    var btn = event.target.closest ? event.target.closest(".a-thumb-del") : null;
    if (!btn) return;
    var wrap = btn.closest(".a-image-preview");
    var src = btn.getAttribute("data-del-src");
    if (!wrap || !src) return;
    event.preventDefault();

    var chAttr = wrap.getAttribute("data-ch-preview");
    if (chAttr !== null) {
      var idx = +chAttr;
      var ch = contentChapters[idx];
      if (!ch) return;
      ch.body = stripImageFromBody(ch.body, src);
      var rt = document.querySelector('div.a-chapter-rt[data-idx="' + idx + '"]');
      if (rt) rt.innerHTML = ch.body;
      var ta = document.querySelector('textarea.a-chapter-body[data-idx="' + idx + '"]');
      if (ta) ta.value = ch.body;
      renderImagePreview(wrap, ch.body);
    } else {
      var rtMain = $("#content-rt");
      var taMain = document.querySelector("#content-form textarea[name='body']");
      if (contentFormat === "html" && rtMain) {
        rtMain.innerHTML = stripImageFromBody(rtMain.innerHTML, src);
        renderImagePreview(wrap, rtMain.innerHTML);
      } else if (taMain) {
        taMain.value = stripImageFromBody(taMain.value, src);
        renderImagePreview(wrap, taMain.value);
      }
    }
    toast("图片已从正文中删除");
  });

  // 课程封面预览（打开编辑、上传、清空时共用）
  function syncContentCoverPreview() {
    var input = $("#content-cover-url");
    var preview = $("#content-cover-preview");
    var removeBtn = $("#content-cover-remove");
    var hint = $("#content-cover-hint");
    var url = (input && input.value || "").trim();
    var img = preview ? preview.querySelector("img") : null;
    if (url) {
      if (preview) preview.hidden = false;
      if (img) img.src = url;
      if (hint) hint.textContent = "";
      if (removeBtn) removeBtn.hidden = false;
    } else {
      if (preview) preview.hidden = true;
      if (img) img.removeAttribute("src");
      if (removeBtn) removeBtn.hidden = true;
    }
  }

  function currentContentBody() {
    if (contentFormat === "html") {
      var rt = $("#content-rt");
      return rt ? rt.innerHTML : "";
    }
    var ta = document.querySelector("#content-form textarea[name='body']");
    return ta ? ta.value : "";
  }

  function syncContentBodyPreview() {
    renderImagePreview($("#content-body-preview"), currentContentBody());
  }

  // 原生 dialog 位于浏览器 top layer，提示条需移入弹窗才能显示在弹窗上方。
  document.addEventListener("close", function (event) {
    var el = $("#a-toast");
    if (el && event.target && event.target.tagName === "DIALOG" && el.parentNode === event.target) {
      document.body.appendChild(el);
    }
  }, true);

  function toast(message, isError) {
    var el = $("#a-toast");
    if (!el) return;
    var host = $("dialog[open]") || document.body;
    if (el.parentNode !== host) host.appendChild(el);
    el.textContent = message;
    el.className = "a-toast show" + (isError ? " error" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.className = "a-toast";
    }, 2600);
  }

  async function api(path, options) {
    var opt = options || {};
    var init = {
      method: opt.method || "GET",
      credentials: "same-origin",
      headers: {},
    };
    if (opt.body) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opt.body);
    }
    var res = await fetch(path, init);
    var data = null;
    try {
      data = await res.json();
    } catch (err) {
      data = null;
    }
    if (res.status === 401) {
      location.href = "/admin/";
      throw new Error("登录状态已失效");
    }
    if (!res.ok || !data || data.ok === false) {
      var error = new Error((data && data.message) || "请求失败，请稍后重试。");
      error.status = res.status;
      error.code = data && data.error;
      throw error;
    }
    return data;
  }

  /* ---------------- 标题 -> 访问路径（slug）自动生成 ---------------- */
  /**
   * 新建时按标题自动生成 slug；管理员手动改过 slug 后，标题变化不再覆盖。
   * 生成规则统一在服务端（拼音转换 + 唯一性后缀），前端只负责回填。
   */
  function bindSlugAuto(form, scope) {
    if (!form || !form.elements.title || !form.elements.slug) return null;
    var titleEl = form.elements.title;
    var slugEl = form.elements.slug;
    var manual = false;
    var autoValue = "";
    var timer = null;

    slugEl.addEventListener("input", function () {
      manual = String(slugEl.value || "").trim() !== autoValue;
    });

    titleEl.addEventListener("input", function () {
      if (manual) return;
      clearTimeout(timer);
      var title = String(titleEl.value || "").trim();
      if (!title) {
        slugEl.value = "";
        autoValue = "";
        return;
      }
      timer = setTimeout(function () {
        api("/api/admin/slug-preview?title=" + encodeURIComponent(title) + "&scope=" + encodeURIComponent(scope))
          .then(function (data) {
            if (manual) return;
            if (String(titleEl.value || "").trim() !== title) return;
            autoValue = (data && data.slug) || "";
            slugEl.value = autoValue;
          })
          .catch(function () {
            // 预览失败不打断录入：保存时服务端仍会按标题生成
          });
      }, 250);
    });

    return {
      // isEdit=true：编辑历史内容默认保留原 slug，不随标题变化重新生成
      reset: function (isEdit) {
        clearTimeout(timer);
        manual = !!isEdit;
        autoValue = isEdit ? String(slugEl.value || "").trim() : "";
      },
    };
  }

  function showAlert(el, message, ok) {
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
    el.className = "a-form-alert" + (ok ? " ok" : "");
  }

  function hideAlert(el) {
    if (el) el.hidden = true;
  }

  function bindDialogBasics() {
    $$("[data-close-dialog]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var dialog = btn.closest("dialog");
        if (dialog) dialog.close();
      });
    });
    $$(".a-dialog").forEach(function (dialog) {
      dialog.addEventListener("click", function (event) {
        if (event.target !== dialog) return;
        // 含表单的编辑/新建弹窗不响应遮罩点击，避免误触导致填写内容丢失；只能通过取消/关闭按钮退出
        if (dialog.querySelector("form")) return;
        dialog.close();
      });
    });
    $$("[data-admin-logout]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        btn.disabled = true;
        fetch("/api/admin/logout", { method: "POST", credentials: "same-origin" })
          .catch(function () {})
          .then(function () {
            location.href = "/admin/";
          });
      });
    });
  }

  /* ---------------- 登录 / 初始化 ---------------- */

  function initAuth() {
    var form = $("#admin-auth-form");
    var alertEl = $("#admin-auth-alert");
    var submit = $("#admin-auth-submit");
    if (!form) return;

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      hideAlert(alertEl);
      submit.disabled = true;

      var fd = new FormData(form);
      var username = String(fd.get("username") || "").trim();
      var password = String(fd.get("password") || "");
      var setupToken = String(fd.get("setup_token") || "");

      try {
        if (page === "setup") {
          var payload = { username: username, password: password };
          if (setupToken) payload.setup_token = setupToken;
          await api("/api/admin/setup", { method: "POST", body: payload });
          await api("/api/admin/login", { method: "POST", body: { username: username, password: password } });
          location.href = "/admin/";
          return;
        }
        await api("/api/admin/login", { method: "POST", body: { username: username, password: password } });
        location.href = "/admin/";
      } catch (err) {
        showAlert(alertEl, err.message);
        submit.disabled = false;
      }
    });
  }

  /* ---------------- 概览 ---------------- */

  async function initOverview() {
    try {
      var data = await api("/api/admin/overview");

      var stats = $("[id=overview-stats]") || $("#overview-stats");
      if (stats) {
        stats.innerHTML =
          '<div class="a-stat"><span>会员总数</span><b>' + data.members.total + "</b><small>正常 " +
          data.members.active + " · 暂停 " + data.members.paused + " · 停用 " + data.members.disabled + "</small></div>" +
          '<div class="a-stat"><span>已发布课程</span><b>' + data.contents.published + "</b><small>草稿 " +
          data.contents.draft + " · 下架 " + data.contents.archived + "</small></div>" +
          '<div class="a-stat"><span>可下载资料</span><b>' + data.resources + "</b><small>已发布资料 " +
          (data.resources_published === undefined ? data.resources : data.resources_published) + " 条</small></div>" +
          '<div class="a-stat"><span>网页工具</span><b>' + data.tools + "</b><small>第五轮接入受保护入口</small></div>";
      }

      var auditBox = $("#overview-audit");
      if (auditBox) {
        auditBox.innerHTML = data.recent.length
          ? data.recent
              .map(function (row) {
                return '<div class="a-audit-row"><time>' + esc(fmt(row.created_at)) + "</time><div><b>" +
                  esc(row.action) + "</b><p>" + esc(row.detail || "—") + "</p></div></div>";
              })
              .join("")
          : '<p class="a-empty">暂无操作记录。</p>';
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  /* ---------------- 会员管理 ---------------- */

  var memberState = { q: "", status: "", page: 1, pageSize: 20 };
  var memberEditingId = null;
  var MEMBER_STATUS_LABEL = { active: "正常", paused: "已暂停", disabled: "已停用" };

  function renderMembers(data) {
    var rows = $("#member-rows");
    if (!rows) return;

    if (!data.items.length) {
      rows.innerHTML = '<tr><td colspan="7" class="a-empty">没有符合条件的会员。</td></tr>';
    } else {
      rows.innerHTML = data.items
        .map(function (m) {
          var subParts = [];
          if (m.contact) subParts.push("联系方式：" + m.contact);
          if (m.wechat_note) subParts.push("微信：" + m.wechat_note);
          if (m.notes) subParts.push("备注：" + m.notes);

          var actions =
            '<button class="a-mini" data-act="edit" data-id="' + m.id + '">编辑</button>' +
            '<button class="a-mini" data-act="rotate" data-id="' + m.id + '">重置访问码</button>' +
            (m.status === "active"
              ? '<button class="a-mini" data-act="pause" data-id="' + m.id + '">暂停</button>'
              : '<button class="a-mini" data-act="resume" data-id="' + m.id + '">恢复</button>') +
            (m.status !== "disabled"
              ? '<button class="a-mini danger" data-act="disable" data-id="' + m.id + '">停用</button>'
              : "") +
            '<button class="a-mini" data-act="revoke" data-id="' + m.id + '">下线所有会话</button>' +
            '<button class="a-mini danger" data-act="delete" data-id="' + m.id + '">删除</button>';

          return '<tr><td><span class="a-mono">' + esc(m.member_code) + "</span></td>" +
            "<td><span class=\"a-cell-title\">" + esc(m.name) + '</span>' +
            (subParts.length ? '<span class="a-cell-sub">' + esc(subParts.join(" ｜ ")) + "</span>" : "") +
            "</td>" +
            '<td><span class="a-mono">' + (m.code_hint ? esc(m.code_hint) : '<span class="a-tag disabled">未生成</span>') + "</span></td>" +
            "<td>" + statusTag(m.status) + "</td>" +
            '<td><span class="a-mono">' + esc(fmt(m.created_at)) + "</span></td>" +
            '<td><span class="a-mono">' + esc(m.last_active_at ? fmt(m.last_active_at) : "从未登录") + "</span></td>" +
            '<td><div class="a-actions">' + actions + "</div></td></tr>";
        })
        .join("");
    }

    var pager = $("#member-pager");
    if (pager) {
      var totalPages = Math.max(1, Math.ceil(data.total / data.page_size));
      pager.innerHTML =
        '<button type="button" data-page-to="' + (data.page - 1) + '"' + (data.page <= 1 ? " disabled" : "") + ">上一页</button>" +
        "<span>第 " + data.page + " / " + totalPages + " 页 · 共 " + data.total + " 名会员</span>" +
        '<button type="button" data-page-to="' + (data.page + 1) + '"' + (data.page >= totalPages ? " disabled" : "") + ">下一页</button>";
      $$("[data-page-to]", pager).forEach(function (btn) {
        btn.addEventListener("click", function () {
          memberState.page = parseInt(btn.getAttribute("data-page-to"), 10);
          loadMembers();
        });
      });
    }

    $$("#member-rows [data-act]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        handleMemberAction(btn.getAttribute("data-act"), parseInt(btn.getAttribute("data-id"), 10), btn);
      });
    });
  }

  async function loadMembers() {
    var params = new URLSearchParams();
    if (memberState.q) params.set("q", memberState.q);
    if (memberState.status) params.set("status", memberState.status);
    params.set("page", String(memberState.page));
    params.set("page_size", String(memberState.pageSize));

    try {
      var data = await api("/api/admin/members?" + params.toString());
      renderMembers(data);
    } catch (err) {
      toast(err.message, true);
    }
  }

  function askConfirm(message) {
    return window.confirm(message);
  }

  async function handleMemberAction(action, id, button) {
    if (action === "edit") {
      openMemberEdit(id, button);
      return;
    }
    var messages = {
      rotate: "重新生成后，旧访问码立即失效。确认要重置吗？",
      pause: "暂停后该会员的已有登录会立即失效，确认暂停？",
      disable: "停用后该会员无法再进入会员中心，确认停用？",
      resume: "确认恢复该会员的访问权限？",
      revoke: "确认让该会员的所有登录会话立即失效？",
      delete: "删除为软删除，会员将无法登录。确认删除？",
    };
    if (!askConfirm(messages[action] || "确认执行该操作？")) return;

    button.disabled = true;
    try {
      if (action === "rotate") {
        var rotated = await api("/api/admin/members/" + id + "/rotate-code", { method: "POST" });
        toast("访问码已重置");
        showCodeDialog(rotated.access_code, "会员编号 " + rotated.member_code + " · 旧访问码已失效");
        loadMembers();
        return;
      }
      if (action === "delete") {
        var del = await api("/api/admin/members/" + id, { method: "DELETE" });
        toast("会员已删除");
        loadMembers();
        return;
      }
      if (action === "revoke") {
        await api("/api/admin/members/" + id + "/revoke-sessions", { method: "POST" });
        toast("该会员的所有会话已失效");
        return;
      }
      var statusMap = { pause: "paused", disable: "disabled", resume: "active" };
      await api("/api/admin/members/" + id + "/status", { method: "POST", body: { status: statusMap[action] } });
      toast("会员状态已更新");
      loadMembers();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
    }
  }

  function showCodeDialog(code, meta) {
    var dialog = $("#code-dialog");
    if (!dialog) return;
    $("#code-value").textContent = code;
    $("#code-meta").textContent = meta || "";
    dialog.showModal();
  }

  // 编辑会员：只回显并允许修改名称，编号与状态为只读
  async function openMemberEdit(id, button) {
    var dialog = $("#member-edit-dialog");
    var form = $("#member-edit-form");
    var alertEl = $("#member-edit-alert");
    var submitBtn = $("#member-edit-submit");
    if (!dialog || !form) return;
    if (button) button.disabled = true;
    try {
      var data = await api("/api/admin/members/" + id);
      var m = data.member;
      memberEditingId = m.id;
      form.reset();
      hideAlert(alertEl);
      submitBtn.disabled = false;
      $("#member-edit-code").value = m.member_code || "";
      $("#member-edit-status").value = MEMBER_STATUS_LABEL[m.status] || m.status || "";
      form.elements.name.value = m.name || "";
      form.elements.contact.value = m.contact || "";
      form.elements.wechat_note.value = m.wechat_note || "";
      form.elements.source.value = m.source || "";
      form.elements.notes.value = m.notes || "";
      dialog.showModal();
      form.elements.name.focus();
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function initMembers() {
    bindDialogBasics();

    var dialog = $("#member-dialog");
    var form = $("#member-form");
    var alertEl = $("#member-alert");
    var submit = $("#member-submit");

    $$("[data-open-member]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        form.reset();
        hideAlert(alertEl);
        submit.disabled = false;
        dialog.showModal();
      });
    });

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      hideAlert(alertEl);
      submit.disabled = true;
      var fd = new FormData(form);
      try {
        var created = await api("/api/admin/members", {
          method: "POST",
          body: {
            name: fd.get("name"),
            contact: fd.get("contact"),
            wechat_note: fd.get("wechat_note"),
            source: fd.get("source"),
            notes: fd.get("notes"),
          },
        });
        dialog.close();
        showCodeDialog(created.access_code, "会员编号 " + created.member.member_code + " · VIP会员");
        loadMembers();
      } catch (err) {
        showAlert(alertEl, err.message);
        submit.disabled = false;
      }
    });

    // 编辑会员名称（会员编号、访问码、状态不可修改）
    var editDialog = $("#member-edit-dialog");
    var editForm = $("#member-edit-form");
    var editAlert = $("#member-edit-alert");
    var editSubmit = $("#member-edit-submit");
    if (editForm) {
      editForm.addEventListener("submit", async function (event) {
        event.preventDefault();
        if (!memberEditingId) return;
        var name = String(editForm.elements.name.value || "").trim();
        if (!name) {
          showAlert(editAlert, "会员名称不能为空。");
          return;
        }
        editSubmit.disabled = true;
        hideAlert(editAlert);
        try {
          var updated = await api("/api/admin/members/" + memberEditingId, {
            method: "POST",
            body: {
              name: name,
              contact: String(editForm.elements.contact.value || "").trim(),
              wechat_note: String(editForm.elements.wechat_note.value || "").trim(),
              source: String(editForm.elements.source.value || "").trim(),
              notes: String(editForm.elements.notes.value || "").trim(),
            },
          });
          editDialog.close();
          toast("会员资料已保存");
          loadMembers();
        } catch (err) {
          showAlert(editAlert, err.message);
          editSubmit.disabled = false;
        }
      });
      editDialog.addEventListener("close", function () {
        memberEditingId = null;
      });
    }

    var copyBtn = $("#code-copy");
    if (copyBtn) {
      copyBtn.addEventListener("click", function () {
        var value = $("#code-value").textContent || "";
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(value).then(function () {
            toast("访问码已复制");
          }, function () {
            toast("复制失败，请手动选择文本复制", true);
          });
        } else {
          toast("请手动选择访问码复制");
        }
      });
    }

    $("#member-search-btn").addEventListener("click", function () {
      memberState.q = String($("#member-search").value || "").trim();
      memberState.status = String($("#member-status").value || "");
      memberState.page = 1;
      loadMembers();
    });
    $("#member-search").addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        $("#member-search-btn").click();
      }
    });
    $("#member-status").addEventListener("change", function () {
      $("#member-search-btn").click();
    });

    loadMembers();
  }

  /* ---------------- 分类选项 ---------------- */

  var categoriesPromise = null;
  function loadCategories() {
    if (!categoriesPromise) {
      categoriesPromise = api("/api/admin/categories")
        .then(function (data) {
          return data.items || [];
        })
        .catch(function (err) {
          categoriesPromise = null;
          throw err;
        });
    }
    return categoriesPromise;
  }

  /**
   * 填充分类下拉框
   * @param {string} mode "course"（课程表单，只出现六个正式课程分类）| "resource"（资料表单，只出现资料分类）
   */
  function fillCategorySelect(select, items, placeholder, mode) {
    if (!select) return;
    mode = mode === "resource" ? "resource" : "course";
    var html = '<option value="">' + esc(placeholder || "未分类") + "</option>";

    if (mode === "resource") {
      items
        .filter(function (c) { return c.type === "resource"; })
        .forEach(function (c) {
          html += '<option value="' + c.id + '">' + esc(c.name) + "</option>";
        });
      select.innerHTML = html;
      return;
    }

    // 课程表单：只出现 type='course' 且 status!='disabled' 的六个正式课程分类
    var courseList = items.filter(function (c) {
      return c.type === "course" && c.status !== "disabled";
    });
    if (courseList.length) {
      html += '<optgroup label="课程分类">';
      courseList.forEach(function (c) {
        html += '<option value="' + c.id + '">' + esc(c.name) + "</option>";
      });
      html += "</optgroup>";
    }
    select.innerHTML = html;
  }

  /* ---------------- 课程管理 ---------------- */

  var contentState = { q: "", status: "", stage: "", category_id: "" };
  // "member_course" = 图文实战课程（后台「图文实战课程」入口）；"free_course" = 首页免费课程
  var contentScope = "member_course";
  var contentApiBase = "/api/admin/member-courses";
  var contentEditingId = null;
  var contentAttachment = null;
  var contentFormat = "markdown"; // markdown | html
  var contentChapters = []; // [{title, body, sort_order}]
  var contentSlugAuto = null; // 标题 -> slug 自动生成绑定

  function syncAttachment(attachment) {
    contentAttachment = attachment || null;
    var hint = $("#content-attach-hint");
    var removeBtn = $("#content-attach-remove");
    if (!hint || !removeBtn) return;

    if (!contentEditingId) {
      hint.textContent = "先保存课程，再上传附件（≤200 MB）。";
      removeBtn.hidden = true;
      return;
    }
    if (contentAttachment) {
      hint.textContent = "当前附件：" + contentAttachment.file_name;
      removeBtn.hidden = false;
    } else {
      hint.textContent = "尚未上传附件，≤200 MB，存 R2 私有存储，仅授权用户可下载。";
      removeBtn.hidden = true;
    }
  }

  var NAV_LABEL = { guide: "独立站入门", products: "选品知识库", build: "建站教程", marketing: "营销知识", member: "图文实战课程" };

  /* 图文实战课程列表：平铺表格（封面 / 课程名称 / 所属阶段 / 课程类型 / 会员权限 / 状态 / 排序 / 更新时间 / 操作） */
  function renderMemberContents(items) {
    var tbody = $("#content-rows");
    if (!tbody) return;
    if (!items.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="a-empty">暂无图文实战课程。点击右上角「新建图文实战课程」开始。</td></tr>';
      return;
    }
    tbody.innerHTML = items.map(function (c) {
      var isNotes = contentScope === "product_notes";
      var actions =
        '<button class="a-mini" data-act="edit" data-id="' + c.id + '">编辑</button>' +
        (c.status === "published"
          ? '<button class="a-mini" data-act="archive" data-id="' + c.id + '">下架</button>'
          : '<button class="a-mini" data-act="publish" data-id="' + c.id + '">发布</button>') +
        '<button class="a-mini danger" data-act="delete" data-id="' + c.id + '" data-name="' + esc(c.title) + '">删除</button>';
      var cover = c.cover_image
        ? '<img class="a-cell-cover" src="' + esc(c.cover_image) + '" alt="" loading="lazy">'
        : '<span class="a-cell-cover is-empty">—</span>';
      // 研究笔记：第三列显示发布时间、第四列显示正文长度；会员课程仍显示阶段与课程类型
      var col3 = isNotes
        ? (c.published_at ? esc(fmt(c.published_at)) : "未发布")
        : esc(c.stage_label || "未归阶段");
      var col4 = isNotes
        ? (Number(c.body_length) ? esc(c.body_length) + " 字" : "—")
        : "图文实战课程";
      return (
        "<tr><td>" + cover + "</td>" +
        '<td><span class="a-cell-title">' + esc(c.title) + '</span><span class="a-cell-sub mono">' +
        esc(c.slug) + (c.content_type === "chapter" ? " · 章节" : "") + "</span></td>" +
        "<td>" + col3 + "</td>" +
        "<td>" + col4 + "</td>" +
        "<td>VIP会员</td>" +
        "<td>" + statusTag(c.status) + "</td>" +
        '<td><span class="a-mono">' + esc(c.sort_order) + "</span></td>" +
        '<td><span class="a-mono">' + esc(fmt(c.updated_at)) + "</span></td>" +
        '<td><div class="a-actions">' + actions + "</div></td></tr>"
      );
    }).join("");
    bindContentRowActions();
  }

  /* 首页免费课程列表：平铺表格（标题 / 分类 / 首页精选 / 发布时间 / 状态 / 操作） */
  function renderFreeContents(items) {
    var box = $("#content-accordion");
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="a-empty-row">暂无免费课程。点击右上角「新建免费课程」开始。</div>';
      return;
    }
    var rows = items.map(function (c) {
      var actions =
        '<button class="a-mini" data-act="edit" data-id="' + c.id + '">编辑</button>' +
        (c.status === "published"
          ? '<button class="a-mini" data-act="archive" data-id="' + c.id + '">下架</button>'
          : '<button class="a-mini" data-act="publish" data-id="' + c.id + '">发布</button>') +
        '<button class="a-mini danger" data-act="delete" data-id="' + c.id + '" data-name="' + esc(c.title) + '">删除</button>';
      // 首页精选：已发布文章才能勾选，序号决定首页展示顺序
      var picked = Number(c.featured_order) > 0;
      var locked = c.status === "published" ? "" : ' disabled title="发布后才能加入首页精选"';
      var pick =
        '<label class="a-pick"><input type="checkbox" data-pick-check data-slug="' + esc(c.slug) + '"' +
        (picked ? " checked" : "") + locked + '>' +
        '<input type="number" class="a-pick-order" data-pick-order min="1" max="8" aria-label="精选排序"' +
        ' value="' + (picked ? esc(c.featured_order) : "") + '"' + (picked ? "" : " disabled") + '></label>';
      return (
        "<tr><td><span class=\"a-cell-title\">" + esc(c.title) + '</span><span class="a-cell-sub mono">' +
        esc(c.slug) + "</span></td>" +
        "<td>" + esc(c.link_names || c.category_name || "仅总列表") + "</td>" +
        "<td>" + pick + "</td>" +
        '<td><span class="a-mono">' + esc(fmt(c.published_at || c.created_at)) + "</span></td>" +
        "<td>" + statusTag(c.status) + "</td>" +
        '<td><div class="a-actions">' + actions + "</div></td></tr>"
      );
    }).join("");
    box.innerHTML =
      '<div class="a-table-wrap"><table class="a-table"><thead><tr>' +
      '<th>课程标题</th><th>栏目 / 专题</th><th>首页精选</th><th>发布时间</th><th>状态</th><th class="a-right">操作</th>' +
      "</tr></thead><tbody>" + rows + "</tbody></table></div>";
    bindContentRowActions();
    bindFeaturedCells();
  }

  /* 首页精选勾选：勾选后自动补序号，取消即清空序号 */
  function bindFeaturedCells() {
    var box = $("#content-accordion");
    if (!box) return;
    $$("[data-pick-check]", box).forEach(function (chk) {
      chk.addEventListener("change", function () {
        var order = chk.parentNode.querySelector("[data-pick-order]");
        if (!order) return;
        if (!chk.checked) {
          order.value = "";
          order.disabled = true;
          return;
        }
        order.disabled = false;
        if (order.value) return;
        var max = 0;
        $$("[data-pick-check]", box).forEach(function (other) {
          if (!other.checked) return;
          var val = parseInt(other.parentNode.querySelector("[data-pick-order]").value, 10);
          if (!isNaN(val) && val > max) max = val;
        });
        order.value = max + 1;
      });
    });
  }

  /* 保存首页精选：按序号升序写入，最多 8 篇 */
  async function saveFeatured(button) {
    var box = $("#content-accordion");
    if (!box) return;
    var picks = [];
    $$("[data-pick-check]", box).forEach(function (chk) {
      if (!chk.checked) return;
      var order = parseInt(chk.parentNode.querySelector("[data-pick-order]").value, 10);
      picks.push({ slug: chk.getAttribute("data-slug"), order: isNaN(order) ? 999 : order });
    });
    if (picks.length > 8) {
      toast("首页精选最多 8 篇，请先取消部分勾选", true);
      return;
    }
    picks.sort(function (a, b) { return a.order - b.order; });
    var original = button.textContent;
    button.disabled = true;
    button.textContent = "保存中…";
    try {
      await api("/api/admin/free-courses/featured", {
        method: "POST",
        body: { slugs: picks.map(function (p) { return p.slug; }) },
      });
      toast(picks.length ? "首页精选已保存" : "已清空首页精选，首页恢复自动选取");
      loadContents();
    } catch (err) {
      toast(err.message, true);
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  function bindContentRowActions() {
    $$("#content-accordion [data-act], #content-rows [data-act]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = parseInt(btn.getAttribute("data-id"), 10);
        var act = btn.getAttribute("data-act");
        if (act === "edit") {
          openContentEditor(id);
          return;
        }
        if (act === "delete") {
          deleteContent(id, btn.getAttribute("data-name") || "", btn);
          return;
        }
        setContentStatus(id, act === "publish" ? "published" : "archived", btn);
      });
    });
  }

  async function deleteContent(id, name, button) {
    if (!askConfirm("确认删除课程「" + name + "」吗？\n\n删除后前台与会员中心都不再显示该课程，操作会记录到安全日志。此操作不可撤销。")) {
      return;
    }
    var purgeFiles = window.confirm(
      "是否同时彻底删除该课程的附件文件？\n\n" +
      "「确定」= 连存储中的附件一起删除（永久，不可恢复）\n" +
      "「取消」= 只隐藏课程，保留附件文件"
    );
    button.disabled = true;
    try {
      var delRes = await api(contentApiBase + "/" + id + "/delete", { method: "POST", body: { purge_files: purgeFiles } });
      var purge = delRes && delRes.purge;
      if (purge && purge.storageFailed) {
        toast("课程已删除，但有 " + purge.storageFailed + " 个附件存储清理失败", true);
      } else if (purge && purge.total) {
        toast("课程已删除，已彻底清理 " + purge.storageDeleted + " 个附件文件");
      } else {
        toast(contentScope === "free_course" ? "免费课程已删除" : "图文实战课程已删除");
      }
      loadContents();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
    }
  }

  async function loadContents() {
    var params = new URLSearchParams();
    if (contentState.q) params.set("q", contentState.q);
    if (contentState.status) params.set("status", contentState.status);
    if (contentState.stage) params.set("stage", contentState.stage);
    if (contentState.category_id && contentScope === "free_course") params.set("category_id", contentState.category_id);
    try {
      var data = await api(contentApiBase + "?" + params.toString());
      if (contentScope === "free_course") renderFreeContents(data.items || []);
      else renderMemberContents(data.items || []);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function setContentStatus(id, status, button) {
    button.disabled = true;
    try {
      await api(contentApiBase + "/" + id + "/status", { method: "POST", body: { status: status } });
      toast(status === "published" ? "内容已发布" : "内容已下架");
      loadContents();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
    }
  }

  function openContentEditor(id) {
    var dialog = $("#content-dialog");
    var form = $("#content-form");
    var alertEl = $("#content-alert");
    var submit = $("#content-submit");
    if (!dialog || !form) return;
    hideAlert(alertEl);
    // 复位保存按钮状态：上一次保存成功后对话框关闭，按钮可能仍处于 disabled
    if (submit) {
      submit.disabled = false;
      submit.textContent = "保存";
    }

    Promise.all([loadCategories(), id ? api(contentApiBase + "/" + id) : Promise.resolve(null)])
      .then(async function (result) {
        var items = result[0];
        var data = result[1];
        // 首页免费课程的分类下拉由服务端按四固定分类渲染，不再动态覆盖
        var catSelect = form.elements.category_id;
        if (catSelect && catSelect.getAttribute("data-fixed") !== "1") {
          fillCategorySelect(catSelect, items, "未分类", "course");
        }

        if (data) {
          contentEditingId = data.item.id;
          $("#content-dialog-title").textContent =
            contentScope === "free_course"
              ? "编辑免费课程"
              : contentScope === "product_notes"
                ? "编辑研究笔记"
                : "编辑图文实战课程";
          form.elements.title.value = data.item.title || "";
          form.elements.slug.value = data.item.slug || "";
          // 编辑历史内容：保留原 slug，标题变化不重新生成
          if (contentSlugAuto) contentSlugAuto.reset(true);
          // 免费课程已取消单选分类，字段仅图文实战课程存在
          if (form.elements.category_id) form.elements.category_id.value = data.item.category_id || "";
          form.elements.nav_category.value = data.item.nav_category || "";
          // 产品研究笔记：市场/品类标签回填（由服务端从 nav_category 拆出）
          if (contentScope === "product_notes") {
            if (form.elements.note_market) form.elements.note_market.value = data.item.market || "";
            if (form.elements.note_category) form.elements.note_category.value = data.item.category || "";
          }
          form.elements.cover_image.value = data.item.cover_image || "";
          form.elements.content_type.value = data.item.content_type || "article";
          form.elements.access_level.value = data.item.access_level || "member";
          form.elements.status.value = data.item.status || "draft";
          form.elements.sort_order.value = data.item.sort_order || 0;
          form.elements.excerpt.value = data.item.excerpt || "";
          // 分类关联（多选）：回填已关联的固定分类与专题
          var linkBoxes = form.querySelectorAll('input[name="category_ids"]');
          if (linkBoxes.length) {
            var linkedIds = (data.item.category_ids || []).map(Number);
            linkBoxes.forEach(function (box) {
              box.checked = linkedIds.indexOf(Number(box.value)) !== -1;
            });
          }
          contentChapters = (data.item.chapters || []).map(function (c) {
            return { title: c.title, body: c.body, sort_order: c.sort_order };
          });
          // 统一富文本：强制 HTML 模式，历史 Markdown 自动调用 md2html 转换
          contentFormat = "html";
          var bodyText = data.item.body || "";
          if (looksLikeMarkdown(bodyText)) {
            try {
              var htmlBody = await convertMdToHtml(bodyText);
              setContentFormat("html", htmlBody);
            } catch (err) {
              toast("历史 Markdown 转换失败：" + err.message, true);
              setContentFormat("html", bodyText); // 降级：原文作为纯文本块显示，不丢内容
            }
          } else {
            setContentFormat("html", bodyText);
          }
          $("#content-meta").textContent =
            "创建 " + fmt(data.item.created_at) + " · 更新 " + fmt(data.item.updated_at);
          syncAttachment(data.item.attachment);
        } else {
          contentEditingId = null;
          $("#content-dialog-title").textContent =
            contentScope === "free_course" ? "新建免费课程" : "新建图文实战课程";
          form.reset();
          // 新建：标题输入后自动生成 slug
          if (contentSlugAuto) contentSlugAuto.reset(false);
          form.elements.access_level.value = contentScope === "free_course" ? "free" : "member";
          form.elements.status.value = "draft";
          form.elements.sort_order.value = 0;
          form.elements.nav_category.value = contentScope === "free_course" ? "" : "member";
          form.elements.cover_image.value = "";
          contentFormat = "html";
          contentChapters = [];
          setContentFormat("html", "");
          $("#content-meta").textContent =
            contentScope === "free_course"
              ? "权限固定为免费公开；保存草稿或下架后不会出现在首页、免费课程页与分类页。"
              : "权限固定为 VIP会员；保存草稿或下架后不会出现在会员中心。";
          syncAttachment(null);
        }
        syncStageChecks();
        applyContentTypeUI();
        renderChapters();
        syncContentCoverPreview();
        syncContentBodyPreview();
        syncContentVisibilityHint();
        dialog.showModal();
      })
      .catch(function (err) {
        toast(err.message, true);
      });
  }

  // 设置正文格式（markdown/html），并把已有正文灌入对应编辑器
  function setContentFormat(format, body) {
    contentFormat = format;
    var seg = $("#content-format-seg");
    if (seg) {
      seg.querySelectorAll(".a-seg-btn").forEach(function (b) {
        b.classList.toggle("is-active", b.getAttribute("data-format") === format);
      });
    }
    $("#content-body-markdown").hidden = format !== "markdown";
    $("#content-body-html").hidden = format !== "html";
    $("#content-rt-toolbar-wrap").hidden = format !== "html";
    var ta = document.querySelector("#content-form textarea[name='body']");
    var rt = $("#content-rt");
    if (format === "markdown") {
      if (ta) ta.value = body || "";
    } else {
      if (rt) rt.innerHTML = body || "";
      if (ta) ta.value = "";
    }
  }

  // 根据「权限 + 状态」组合提示课程在前台的可见性，避免免费课程误存为草稿后前台找不到
  function syncContentVisibilityHint() {
    var form = $("#content-form");
    var hint = $("#content-visibility-hint");
    if (!form || !hint) return;
    var status = form.elements.status.value;
    if (contentScope === "member_course") {
      hint.textContent =
        status === "published"
          ? "VIP会员专属：公开站不显示，仅 VIP 会员登录后在会员中心五阶段课程中可见。"
          : "VIP会员专属：当前状态不是「发布」，会员中心暂时不显示。";
      return;
    }
    var level = form.elements.access_level.value;
    if (level === "free") {
      hint.textContent =
        status === "published"
          ? "免费公开：所有访客无需登录即可在公开站课程列表与详情页访问。"
          : "注意：已选「免费公开」，但状态不是「发布」，公开站与会员中心都不会显示。状态改为「发布」后立即对访客可见。";
    } else {
      hint.textContent =
        status === "published"
          ? "会员专属：公开站不显示，仅 VIP 会员登录后在会员中心可见。"
          : "会员专属：仅 VIP 会员可见；当前状态不是「发布」，会员中心也暂时不显示。";
    }
  }

  // 根据内容类型显示正文区或章景区
  function applyContentTypeUI() {
    var form = $("#content-form");
    if (!form) return;
    var type = form.elements.content_type.value;
    var isChapter = type === "chapter";
    $("#content-body-markdown").hidden = isChapter || contentFormat !== "markdown";
    $("#content-body-html").hidden = isChapter || contentFormat !== "html";
    $("#content-rt-toolbar-wrap").hidden = isChapter || contentFormat !== "html";
    $("#content-chapters").hidden = !isChapter;
    var preview = $("#content-body-preview");
    if (preview) preview.hidden = isChapter || preview.innerHTML === "";
  }

  // 渲染章节目录
  function renderChapters() {
    var list = $("#chapter-list");
    if (!list) return;
    if (!contentChapters.length) {
      list.innerHTML = '<p class="a-hint">还没有章节，点击「添加章节」开始。</p>';
      return;
    }
    var isHtml = contentFormat === "html";
    list.innerHTML = contentChapters
      .map(function (ch, i) {
        var bodyField = isHtml
          ? '<div class="a-rt-toolbar"></div><div class="a-chapter-rt" contenteditable="true" data-idx="' + i + '">' + (ch.body || "") + "</div>"
          : '<textarea class="a-chapter-body" data-idx="' + i + '" rows="6" placeholder="章节正文（Markdown）…">' + esc(ch.body || "") + "</textarea>";
        return '<div class="a-chapter-item" data-ch-item="' + i + '">' +
          '<div class="a-chapter-head">' +
            '<span class="a-mono">第 ' + (i + 1) + " 章</span>" +
            '<input type="text" placeholder="章节标题" data-ch-title data-idx="' + i + '" value="' + esc(ch.title || "") + '">' +
            '<button type="button" class="a-mini" data-ch-up data-idx="' + i + '">↑</button>' +
            '<button type="button" class="a-mini" data-ch-down data-idx="' + i + '">↓</button>' +
            '<button type="button" class="a-mini danger" data-ch-del data-idx="' + i + '">删</button>' +
          "</div>" +
          bodyField +
          '<div class="a-image-preview" data-ch-preview="' + i + '"' + (ch.body && extractImageUrls(ch.body).length ? "" : " hidden") + "></div>" +
          "</div>";
      })
      .join("");

    // 章节编辑器共用同一套富文本工具栏
    if (isHtml) paintRtToolbars(list);

    // 章节图片预览
    contentChapters.forEach(function (ch, i) {
      renderImagePreview(list.querySelector('[data-ch-preview="' + i + '"]'), ch.body);
    });

    list.querySelectorAll("[data-ch-title]").forEach(function (el) {
      el.addEventListener("input", function () {
        var i = +el.getAttribute("data-idx");
        if (contentChapters[i]) contentChapters[i].title = el.value;
      });
    });
    list.querySelectorAll("textarea.a-chapter-body").forEach(function (el) {
      el.addEventListener("input", function () {
        var i = +el.getAttribute("data-idx");
        if (contentChapters[i]) contentChapters[i].body = el.value;
      });
    });
    list.querySelectorAll("div.a-chapter-rt").forEach(function (el) {
      el.addEventListener("input", function () {
        var i = +el.getAttribute("data-idx");
        if (contentChapters[i]) contentChapters[i].body = el.innerHTML;
      });
    });
    list.querySelectorAll("[data-ch-up]").forEach(function (b) {
      b.addEventListener("click", function () {
        var i = +b.getAttribute("data-idx");
        if (i > 0) {
          var tmp = contentChapters[i];
          contentChapters[i] = contentChapters[i - 1];
          contentChapters[i - 1] = tmp;
          renderChapters();
        }
      });
    });
    list.querySelectorAll("[data-ch-down]").forEach(function (b) {
      b.addEventListener("click", function () {
        var i = +b.getAttribute("data-idx");
        if (i < contentChapters.length - 1) {
          var tmp = contentChapters[i];
          contentChapters[i] = contentChapters[i + 1];
          contentChapters[i + 1] = tmp;
          renderChapters();
        }
      });
    });
    list.querySelectorAll("[data-ch-del]").forEach(function (b) {
      b.addEventListener("click", function () {
        var i = +b.getAttribute("data-idx");
        if (window.confirm("删除第 " + (i + 1) + " 章？")) {
          contentChapters.splice(i, 1);
          renderChapters();
        }
      });
    });
  }

  // 从编辑器采集正文
  function collectContentBody() {
    if (contentFormat === "html") {
      var rt = $("#content-rt");
      return rt ? rt.innerHTML : "";
    }
    var ta = document.querySelector("#content-form textarea[name='body']");
    return ta ? ta.value : "";
  }

  // 阶段单选：用勾选样式呈现，值写入隐藏字段 category_id，规则仍是单选必填
  function syncStageChecks() {
    var form = $("#content-form");
    if (!form) return;
    var hidden = form.elements.category_id;
    var boxes = form.querySelectorAll("[data-stage-check]");
    if (!boxes.length) return;
    var current = hidden ? String(hidden.value || "") : "";
    boxes.forEach(function (box) {
      box.checked = String(box.value) === current;
    });
  }

  function initContent(options) {
    var scope = options && options.scope || "member_course";
    contentScope = scope;
    if (scope === "free_course") {
      contentApiBase = "/api/admin/free-courses";
    } else if (scope === "product_notes") {
      contentApiBase = "/api/admin/product-notes";
    } else {
      contentApiBase = "/api/admin/member-courses";
    }
    bindDialogBasics();
    var dialog = $("#content-dialog");
    var form = $("#content-form");
    contentSlugAuto = bindSlugAuto(form, contentScope);
    var alertEl = $("#content-alert");
    var submit = $("#content-submit");

    // 产品研究笔记没有"所属阶段"，隐藏该字段并跳过校验
    if (scope === "product_notes") {
      var catField = $("#content-category");
      if (catField) catField.value = "";
      var stageWrap = $("#content-stage-checks");
      if (stageWrap) stageWrap.closest(".a-field").style.display = "none";
    }

    $$("[data-new-content]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        openContentEditor(null);
      });
    });

    // 正文格式切换
    $$("#content-format-seg .a-seg-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        var fmt = b.getAttribute("data-format");
        var current = collectContentBody();
        setContentFormat(fmt, current);
        applyContentTypeUI();
        renderChapters();
      });
    });

    // 阶段勾选保持单选：勾选新阶段时自动取消其他
    $$("#content-stage-checks [data-stage-check]").forEach(function (box) {
      box.addEventListener("change", function () {
        var hidden = form.elements.category_id;
        if (!hidden) return;
        if (!box.checked) {
          if (hidden.value === box.value) hidden.value = "";
          return;
        }
        hidden.value = box.value;
        $$("#content-stage-checks [data-stage-check]").forEach(function (other) {
          if (other !== box) other.checked = false;
        });
      });
    });

    // 内容类型切换
    var contentTypeSelect = form.elements.content_type;
    if (contentTypeSelect) {
      contentTypeSelect.addEventListener("change", applyContentTypeUI);
    }

    // 权限 / 状态变化时刷新前台可见性提示
    ["access_level", "status"].forEach(function (name) {
      var el = form.elements[name];
      if (el) el.addEventListener("change", syncContentVisibilityHint);
    });

    // 添加章节
    var addChapterBtn = $("#chapter-add");
    if (addChapterBtn) {
      addChapterBtn.addEventListener("click", function () {
        contentChapters.push({ title: "", body: "", sort_order: contentChapters.length });
        renderChapters();
      });
    }

    // 富文本工具栏的命令分发统一在文件顶部（paintRtToolbars + document 委托）

    // ---------- 封面图上传 / 更换 / 清除 ----------
    var coverUrlInput = $("#content-cover-url");
    var coverFileInput = $("#content-cover-file");
    var coverUploadBtn = $("#content-cover-upload");
    var coverRemoveBtn = $("#content-cover-remove");

    if (coverUrlInput) {
      coverUrlInput.addEventListener("input", syncContentCoverPreview);
      coverUrlInput.addEventListener("change", syncContentCoverPreview);
    }
    if (coverUploadBtn) {
      coverUploadBtn.addEventListener("click", function () {
        if (coverFileInput) coverFileInput.click();
      });
    }
    if (coverFileInput) {
      coverFileInput.addEventListener("change", async function () {
        var file = coverFileInput.files && coverFileInput.files[0];
        if (!file) return;
        var originText = coverUploadBtn.textContent;
        coverUploadBtn.disabled = true;
        coverUploadBtn.textContent = "上传中…";
        hideAlert(alertEl);
        try {
          var url = await uploadImageFile(file);
          if (coverUrlInput) coverUrlInput.value = url;
          syncContentCoverPreview();
          toast("封面已上传");
        } catch (err) {
          showAlert(alertEl, "封面上传失败：" + err.message);
        } finally {
          coverFileInput.value = "";
          coverUploadBtn.disabled = false;
          coverUploadBtn.textContent = originText;
        }
      });
    }
    if (coverRemoveBtn) {
      coverRemoveBtn.addEventListener("click", function () {
        if (coverUrlInput) coverUrlInput.value = "";
        syncContentCoverPreview();
      });
    }

    var attachBtn = $("#content-attach-upload");
    if (attachBtn) {
      attachBtn.addEventListener("click", async function () {
        if (!contentEditingId) {
          showAlert(alertEl, "请先保存课程，再上传附件。");
          return;
        }
        var input = $("#content-attach");
        var file = input && input.files && input.files[0];
        if (!file) {
          showAlert(alertEl, "请选择要上传的附件。");
          return;
        }

        attachBtn.disabled = true;
        attachBtn.textContent = "上传中…";
        hideAlert(alertEl);
        try {
          var fd = new FormData();
          fd.append("file", file);
          var res = await fetch("/api/admin/contents/" + contentEditingId + "/attachment", {
            method: "POST",
            credentials: "same-origin",
            body: fd,
          });
          var data = await res.json().catch(function () {
            return null;
          });
          if (res.status === 401) {
            location.href = "/admin/";
            return;
          }
          if (!res.ok || !data || !data.ok) {
            throw new Error((data && data.message) || "附件上传失败，请稍后重试。");
          }
          syncAttachment(data.item);
          toast("附件已上传");
          loadContents();
        } catch (err) {
          showAlert(alertEl, err.message);
        } finally {
          attachBtn.disabled = false;
          attachBtn.textContent = "上传附件";
        }
      });
    }

    var attachRemoveBtn = $("#content-attach-remove");
    if (attachRemoveBtn) {
      attachRemoveBtn.addEventListener("click", async function () {
        if (!contentEditingId || !contentAttachment) return;
        if (!window.confirm("删除后文件将从存储中永久删除，会员将无法再下载，且不可恢复。确认删除？")) return;

        attachRemoveBtn.disabled = true;
        hideAlert(alertEl);
        try {
          var removeRes = await api("/api/admin/contents/" + contentEditingId + "/attachment/remove", { method: "POST" });
          syncAttachment(null);
          if (removeRes && removeRes.storageFailed) {
            toast("附件已删除，但有 " + removeRes.storageFailed + " 个存储文件清理失败", true);
          } else {
            toast("附件已彻底删除");
          }
          loadContents();
        } catch (err) {
          showAlert(alertEl, err.message);
        } finally {
          attachRemoveBtn.disabled = false;
        }
      });
    }

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      if (submit.disabled) return; // 防重复提交
      hideAlert(alertEl);
      submit.disabled = true;
      var originalText = submit.textContent || "保存";
      submit.textContent = "保存中…";

      var fd = new FormData(form);
      var categoryId = fd.get("category_id") || null;
      // 图文实战课程：阶段为必填；免费课程不再要求必选分类，归属由多选决定
      if (contentScope === "member_course" && !categoryId) {
        showAlert(alertEl, "请选择所属阶段后再保存（五选一，阶段不能为空）。");
        submit.disabled = false;
        submit.textContent = originalText;
        return;
      }
      var contentType = fd.get("content_type");
      var payload = {
        title: fd.get("title"),
        slug: fd.get("slug"),
        category_id: categoryId,
        nav_category: fd.get("nav_category") || null,
        cover_image: fd.get("cover_image") || "",
        content_type: contentType,
        content_format: "html",
        access_level: fd.get("access_level"),
        status: fd.get("status"),
        sort_order: fd.get("sort_order"),
        excerpt: fd.get("excerpt"),
        body: contentType === "chapter" ? "" : collectContentBody(),
        chapters: contentType === "chapter"
          ? contentChapters.map(function (c, i) {
              return { title: c.title, body: c.body, sort_order: i };
            })
          : [],
      };
      // 免费课程：分类关联为多选（四个固定分类 + 13 个专题）
      if (contentScope === "free_course") {
        payload.category_ids = fd.getAll("category_ids").map(Number);
      }
      // 产品研究笔记：市场/品类标签（服务端存进 nav_category）
      if (contentScope === "product_notes") {
        payload.note_market = fd.get("note_market") || "";
        payload.note_category = fd.get("note_category") || "";
      }

      try {
        if (contentEditingId) {
          await api(contentApiBase + "/" + contentEditingId, { method: "POST", body: payload });
          toast(contentScope === "free_course" ? "免费课程已保存" : "图文实战课程已保存");
        } else {
          var created = await api(contentApiBase, { method: "POST", body: payload });
          toast(contentScope === "free_course" ? "免费课程已创建" : "图文实战课程已创建");
          // 访问路径重名时服务端会自动追加 -2/-3，这里把最终结果告知管理员
          if (created && created.item && created.item.slug && created.item.slug !== payload.slug) {
            toast("访问路径已存在，已自动使用 " + created.item.slug);
          }
        }
        dialog.close();
        loadContents();
      } catch (err) {
        showAlert(alertEl, err.message);
      } finally {
        submit.disabled = false;
        submit.textContent = originalText;
      }
    });

    $("#content-search-btn").addEventListener("click", function () {
      contentState.q = String($("#content-search").value || "").trim();
      contentState.status = String($("#content-status").value || "");
      var stageSelect = $("#content-stage");
      contentState.stage = stageSelect ? String(stageSelect.value || "") : "";
      // 免费课程：读分类筛选下拉
      var catFilter = $("#content-category-filter");
      if (catFilter && contentScope === "free_course") {
        contentState.category_id = String(catFilter.value || "");
      } else {
        contentState.category_id = "";
      }
      loadContents();
    });
    $("#content-search").addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        $("#content-search-btn").click();
      }
    });
    $("#content-status").addEventListener("change", function () {
      $("#content-search-btn").click();
    });
    // 免费课程分类筛选也触发即时筛选
    var catFilter = $("#content-category-filter");
    if (catFilter) {
      catFilter.addEventListener("change", function () {
        $("#content-search-btn").click();
      });
    }
    var stageFilter = $("#content-stage");
    if (stageFilter) {
      stageFilter.addEventListener("change", function () {
        $("#content-search-btn").click();
      });
    }

    var featuredSave = $("#featured-save");
    if (featuredSave) {
      featuredSave.addEventListener("click", function () {
        saveFeatured(featuredSave);
      });
    }

    loadContents();
  }

  /* ---------------- 课程分类管理（独立页面） ---------------- */

  function initCategoriesPage() {
    initCategoryManagement(null);
  }

  function initCategoryManagement(onChange) {
    var rowsEl = $("#category-rows");
    if (!rowsEl) return;
    var itemsCache = [];

    function renderCategories(items) {
      itemsCache = items || [];
      if (!itemsCache.length) {
        rowsEl.innerHTML = '<tr><td colspan="6" class="a-empty">暂无分类，添加一个开始。</td></tr>';
        return;
      }
      var typeLabel = { course: "课程", resource: "资料", tool: "工具", topic: "专题" };
      rowsEl.innerHTML = itemsCache.map(function (c) {
        // 三个板块的固定二级分类只允许改名称，标识/类型/排序/状态锁定且不可删除
        var fixed = !!c.fixed;
        return '<tr>' +
          '<td>' + esc(c.name) + (fixed ? ' <span class="m-tag">固定</span>' : '') + '</td>' +
          '<td class="a-mono">' + esc(c.slug) + '</td>' +
          '<td>' + (typeLabel[c.type] || c.type) + '</td>' +
          '<td>' + (c.status === "disabled" ? '<span class="m-tag">已禁用</span>' : '<span class="m-tag free">启用</span>') + '</td>' +
          '<td class="a-mono">' + esc(c.sort_order) + '</td>' +
          '<td class="a-right"><div class="a-actions">' +
            '<button class="a-mini" data-cat-edit="' + c.id + '">' + (fixed ? "改名称" : "编辑") + '</button>' +
            (fixed ? '' : '<button class="a-mini danger" data-cat-del="' + c.id + '" data-name="' + esc(c.name) + '">删除</button>') +
          '</div></td>' +
        '</tr>';
      }).join("");

      rowsEl.querySelectorAll("[data-cat-edit]").forEach(function (b) {
        b.addEventListener("click", function () { editCategory(+b.getAttribute("data-cat-edit")); });
      });
      rowsEl.querySelectorAll("[data-cat-del]").forEach(function (b) {
        b.addEventListener("click", function () { deleteCategory(+b.getAttribute("data-cat-del"), b.getAttribute("data-name")); });
      });
    }

    async function loadCategories() {
      try {
        var data = await api("/api/admin/categories");
        renderCategories(data.items || []);
      } catch (err) {
        rowsEl.innerHTML = '<tr><td colspan="6" class="a-empty">' + esc(err.message) + "</td></tr>";
      }
    }

    async function createCategory() {
      var name = ($("#cat-name").value || "").trim();
      var slug = ($("#cat-slug").value || "").trim().toLowerCase();
      if (!name || !slug) { toast("请填写分类名称和标识", true); return; }
      try {
        await api("/api/admin/categories", {
          method: "POST",
          body: {
            name: name, slug: slug,
            type: $("#cat-type").value,
            sort_order: Number($("#cat-sort").value || 0),
            status: $("#cat-status").value,
          },
        });
        $("#cat-name").value = "";
        $("#cat-slug").value = "";
        toast("分类已添加");
        loadCategories();
        if (onChange) onChange();
      } catch (err) { toast(err.message, true); }
    }

    function editCategory(id) {
      var c = itemsCache.filter(function (x) { return x.id === id; })[0];
      if (!c) return;
      if (c.fixed) {
        var fixedName = window.prompt("分类名称（固定分类仅名称可改）：", c.name);
        if (fixedName === null) return;
        if (!fixedName.trim()) { toast("分类名称不能为空", true); return; }
        api("/api/admin/categories/" + id, { method: "POST", body: { name: fixedName.trim() } })
          .then(function () { toast("分类名称已更新"); loadCategories(); if (onChange) onChange(); })
          .catch(function (err) { toast(err.message, true); });
        return;
      }
      var name = window.prompt("分类名称：", c.name);
      if (name === null) return;
      var slug = window.prompt("标识 slug：", c.slug);
      if (slug === null) return;
      api("/api/admin/categories/" + id, {
        method: "POST",
        body: { name: name.trim(), slug: slug.trim().toLowerCase(), type: c.type, sort_order: c.sort_order, status: c.status },
      })
        .then(function () { toast("分类已更新"); loadCategories(); if (onChange) onChange(); })
        .catch(function (err) { toast(err.message, true); });
    }

    function deleteCategory(id, name) {
      api("/api/admin/categories/" + id, { method: "DELETE" })
        .then(function () { toast("分类已删除"); loadCategories(); if (onChange) onChange(); })
        .catch(async function (err) {
          // 409：分类仍有关联课程，询问是否迁移后删除
          if (err.code === "category_in_use") {
            var target = window.prompt(
              "该分类仍有关联课程，无法直接删除。\n输入目标分类 ID 进行迁移后删除（留空则设为未分类）：",
              ""
            );
            if (target === null) return;
            var targetId = target.trim() === "" ? null : Number(target.trim());
            if (target !== "" && !Number.isFinite(targetId)) { toast("目标分类 ID 无效", true); return; }
            try {
              await api("/api/admin/categories/" + id + "/migrate", {
                method: "POST",
                body: { target_category_id: targetId },
              });
              toast("已迁移并删除分类");
              loadCategories();
              if (onChange) onChange();
            } catch (e) { toast(e.message, true); }
          } else {
            toast(err.message, true);
          }
        });
    }

    var createBtn = $("#cat-create");
    if (createBtn) createBtn.addEventListener("click", createCategory);

    loadCategories();
  }

  /* ---------------- 运营资料库 ---------------- */

  var resourceEditingId = null;
  var resourceEditorRequestSeq = 0;
  var resourceState = { q: "", status: "", category: "", type: "" };
  var resourceSlugAuto = null; // 标题 -> slug 自动生成绑定
  var resourceCategories = [];

  function fillResourceCategorySelects() {
    var filter = $("#resource-filter-category");
    if (filter) {
      var cur = filter.value;
      var html = '<option value="">全部分类</option>';
      resourceCategories.forEach(function (c) {
        html += '<option value="' + esc(c.slug) + '">' + esc(c.label) + "</option>";
      });
      filter.innerHTML = html;
      filter.value = cur;
    }
    // 资料分类改为勾选样式：按当前隐藏值回填勾选状态，并绑定单选行为
    var checkBox = $("#resource-category-checks");
    var hiddenCat = $("#resource-category");
    if (checkBox && hiddenCat) {
      var curId = String(hiddenCat.value || "");
      checkBox.innerHTML = resourceCategories
        .map(function (c) {
          return (
            '<label class="a-check"><input type="checkbox" data-resource-category-check value="' + c.id + '"' +
            (String(c.id) === curId ? " checked" : "") +
            '><span>' + esc(c.label) + "</span></label>"
          );
        })
        .join("");
      bindResourceCategoryChecks();
    }
  }

  // 资料分类单选：勾选一个自动取消其他，值写入隐藏字段 category_id
  function syncResourceCategoryChecks() {
    var form = $("#resource-form");
    if (!form) return;
    var hidden = form.elements.category_id;
    var checks = $$("#resource-category-checks [data-resource-category-check]");
    if (!checks.length) return;
    var current = hidden ? String(hidden.value || "") : "";
    checks.forEach(function (box) {
      box.checked = String(box.value) === current;
    });
  }

  function bindResourceCategoryChecks() {
    var form = $("#resource-form");
    if (!form) return;
    $$("#resource-category-checks [data-resource-category-check]").forEach(function (box) {
      box.addEventListener("change", function () {
        var hidden = form.elements.category_id;
        if (!hidden) return;
        if (!box.checked) {
          if (hidden.value === box.value) hidden.value = "";
          return;
        }
        hidden.value = box.value;
        $$("#resource-category-checks [data-resource-category-check]").forEach(function (other) {
          if (other !== box) other.checked = false;
        });
      });
    });
  }

  // 资料封面预览（打开编辑、上传、清除时共用）
  function syncResourceCoverPreview() {
    var input = $("#resource-cover-url");
    var preview = $("#resource-cover-preview");
    var removeBtn = $("#resource-cover-remove");
    var url = (input && input.value || "").trim();
    var img = preview ? preview.querySelector("img") : null;
    if (url) {
      if (preview) preview.hidden = false;
      if (img) img.src = url;
      if (removeBtn) removeBtn.hidden = false;
    } else {
      if (preview) preview.hidden = true;
      if (img) img.removeAttribute("src");
      if (removeBtn) removeBtn.hidden = true;
    }
  }

  function renderResources(items) {
    var rows = $("#resource-rows");
    if (!rows) return;

    if (!items.length) {
      rows.innerHTML = '<tr><td colspan="9" class="a-empty">没有符合条件的资料，调整筛选或先新建一份。</td></tr>';
      return;
    }

    rows.innerHTML = items
      .map(function (r) {
        var actions =
          '<button class="a-mini" data-act="edit" data-id="' + r.id + '">编辑</button>' +
          (r.status === "published"
            ? '<button class="a-mini" data-act="archive" data-id="' + r.id + '">下架</button>'
            : '<button class="a-mini" data-act="publish" data-id="' + r.id + '">发布</button>') +
          '<button class="a-mini danger" data-act="delete" data-id="' + r.id + '" data-name="' + esc(r.title) + '">删除</button>';

        var hasFile = Boolean(r.file_key);
        var cover = r.cover_image
          ? '<img src="' + esc(r.cover_image) + '" alt="" loading="lazy" style="width:56px;height:38px;object-fit:cover;border-radius:4px">'
          : '<span class="a-tag">' + (hasFile ? "附件" : "正文") + "</span>";
        var fileMeta = [r.file_name || "", r.file_type || "", r.file_size ? Math.max(1, Math.round(r.file_size / 1024)) + " KB" : ""].filter(Boolean).join(" · ");
        var sub = r.excerpt || r.description || (hasFile ? fileMeta : (r.slug || ""));
        var typeTag = hasFile
          ? '<span class="a-tag">包含文件资料</span>'
          : '<span class="a-tag">仅正文</span>';

        return "<tr><td>" + cover + "</td>" +
          "<td><span class=\"a-cell-title\">" + esc(r.title) + '</span><span class="a-cell-sub">' + esc(sub || "") + "</span></td>" +
          "<td>" + esc(r.category_label || r.category_name || "未分类") + "</td>" +
          "<td>" + typeTag + "</td>" +
          '<td><span class="a-tag member">VIP会员</span></td>' +
          "<td>" + statusTag(r.status) + "</td>" +
          '<td><span class="a-mono">' + esc(String(r.sort_order || 0)) + "</span></td>" +
          '<td><span class="a-mono">' + esc(fmt(r.updated_at)) + "</span></td>" +
          '<td><div class="a-actions">' + actions + "</div></td></tr>";
      })
      .join("");

    $$("#resource-rows [data-act]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = parseInt(btn.getAttribute("data-id"), 10);
        var act = btn.getAttribute("data-act");
        if (act === "edit") {
          openResourceEditor(id);
          return;
        }
        if (act === "delete") {
          deleteResource(id, btn.getAttribute("data-name") || "", btn);
          return;
        }
        setResourceStatus(id, act === "publish" ? "published" : "archived", btn);
      });
    });
  }

  async function deleteResource(id, name, button) {
    if (!askConfirm("确认删除资料「" + name + "」吗？\n\n删除后会员中心不再显示该资料，操作会记录到安全日志。此操作不可撤销。")) {
      return;
    }
    var purgeFiles = window.confirm(
      "是否同时彻底删除该资料的附件文件？\n\n" +
      "「确定」= 连存储中的附件一起删除（永久，不可恢复）\n" +
      "「取消」= 只隐藏资料，保留附件文件"
    );
    button.disabled = true;
    try {
      var delRes = await api("/api/admin/resources/" + id + "/delete", { method: "POST", body: { purge_files: purgeFiles } });
      var purge = delRes && delRes.purge;
      if (purge && purge.storageFailed) {
        toast("资料已删除，但有 " + purge.storageFailed + " 个附件存储清理失败", true);
      } else if (purge && purge.total) {
        toast("资料已删除，已彻底清理 " + purge.storageDeleted + " 个附件文件");
      } else {
        toast("资料已删除");
      }
      loadResources();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
    }
  }

  async function loadResources() {
    try {
      var qs = [];
      if (resourceState.q) qs.push("q=" + encodeURIComponent(resourceState.q));
      if (resourceState.status) qs.push("status=" + encodeURIComponent(resourceState.status));
      if (resourceState.category) qs.push("category=" + encodeURIComponent(resourceState.category));
      if (resourceState.type) qs.push("type=" + encodeURIComponent(resourceState.type));
      var data = await api("/api/admin/resources" + (qs.length ? "?" + qs.join("&") : ""));
      if (data.categories) {
        resourceCategories = data.categories;
        fillResourceCategorySelects();
      }
      renderResources(data.items || []);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function setResourceStatus(id, status, button) {
    button.disabled = true;
    try {
      await api("/api/admin/resources/" + id + "/status", { method: "POST", body: { status: status } });
      toast(status === "published" ? "资料已发布" : "资料已下架");
      loadResources();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
    }
  }

  async function openResourceEditor(id) {
    var dialog = $("#resource-dialog");
    var form = $("#resource-form");
    var alertEl = $("#resource-alert");
    if (!dialog || !form) return;
    var requestSeq = ++resourceEditorRequestSeq;
    hideAlert(alertEl);

    // 每次打开都复位保存按钮，避免上次保存后 disabled 残留导致「点击没反应」
    var submitBtn = $("#resource-submit");
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "保存";
    }

    var bodyEditor = $("#resource-body-editor");
    var bodyHidden = $("#resource-body-input");
    // 加载期间不得暂留上一条资料的正文。
    if (bodyEditor) bodyEditor.innerHTML = "";
    if (bodyHidden) bodyHidden.value = "";

    try {
      var data = id ? await api("/api/admin/resources") : null;
      if (requestSeq !== resourceEditorRequestSeq) return;
      var item = data ? (data.items || []).filter(function (r) { return r.id === id; })[0] : null;
      if (id && !item) throw new Error("未找到要编辑的资料，请刷新列表后重试。");
      if (data && data.categories) resourceCategories = data.categories;
      fillResourceCategorySelects();

      if (item) {
        resourceEditingId = item.id;
        $("#resource-dialog-title").textContent = "编辑资料";
        form.elements.title.value = item.title || "";
        form.elements.slug.value = item.slug || "";
        // 编辑历史资料：保留原 slug，标题变化不重新生成
        if (resourceSlugAuto) resourceSlugAuto.reset(true);
        form.elements.category_id.value = item.category_id || "";
        form.elements.status.value = item.status === "deleted" ? "draft" : (item.status || "draft");
        form.elements.sort_order.value = item.sort_order || 0;
        form.elements.tags.value = item.tags || "";
        form.elements.cover_image.value = item.cover_image || "";
        form.elements.excerpt.value = item.excerpt || "";
        form.elements.description.value = item.description || "";
        form.elements.file_key.value = item.file_key || "";
        form.elements.file_name.value = item.file_name || "";
        form.elements.file_type.value = item.file_type || "";
        form.elements.file_size.value = item.file_size || 0;
        form.elements.version.value = item.version || "v1.0";

        var rawBody = item.body || "";
        var bodyHtml = rawBody;
        if (looksLikeMarkdown(rawBody)) {
          try {
            bodyHtml = await convertMdToHtml(rawBody);
          } catch (err) {
            if (requestSeq !== resourceEditorRequestSeq) return;
            toast("历史 Markdown 转换失败：" + err.message, true);
            bodyHtml = "<pre style=\"white-space:pre-wrap;\">" + esc(rawBody) + "</pre>";
          }
        }
        // 只允许最后一次打开操作写入正文，避免慢请求覆盖新资料。
        if (requestSeq !== resourceEditorRequestSeq) return;
        if (bodyEditor) bodyEditor.innerHTML = bodyHtml;
        if (bodyHidden) bodyHidden.value = bodyHtml;

        // 多附件列表回显
        renderResourceAttachments((item.resource_files && item.resource_files.length)
          ? item.resource_files
          : (item.file_key ? [{ id: 0, file_key: item.file_key, file_name: item.file_name, file_type: item.file_type, file_size: item.file_size, sort_order: 0 }] : []));
      } else {
        resourceEditingId = null;
        $("#resource-dialog-title").textContent = "新建资料";
        form.reset();
        // 新建：标题输入后自动生成 slug
        if (resourceSlugAuto) resourceSlugAuto.reset(false);
        form.elements.status.value = "draft";
        form.elements.sort_order.value = 0;
        form.elements.version.value = "v1.0";
        renderResourceAttachments([]);
      }
      if (requestSeq !== resourceEditorRequestSeq) return;
      syncResourceCategoryChecks();
      syncResourceCoverPreview();
      dialog.showModal();
    } catch (err) {
      if (requestSeq === resourceEditorRequestSeq) toast(err.message, true);
    }
  }

  function renderResourceAttachments(files) {
    var existing = $("#resource-attachments-list");
    var target = existing ? existing : (document.createElement("div"));
    if (!existing) {
      target.id = "resource-attachments-list";
      target.className = "a-attach-list";
      var uploadBox = document.getElementById("resource-upload-box");
      if (uploadBox && uploadBox.parentNode) {
        uploadBox.parentNode.insertBefore(target, uploadBox);
      }
    }
    files = files || [];
    if (!files.length) {
      target.innerHTML = '<p class="a-hint">暂无附件，可在下方上传。</p>';
      return;
    }
    // 用原生 textContent 方式安全渲染，避免 escapeHtml 未定义
    target.innerHTML = "";
    files.forEach(function (f) {
      var size = f.file_size ? (f.file_size > 1048576 ? (f.file_size / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(f.file_size / 1024)) + " KB") : "—";
      var isOldSingle = f.id === 0;
      var row = document.createElement("div");
      row.className = "a-attach-item";
      row.setAttribute("data-attach-id", f.id);
      var nameEl = document.createElement("span");
      nameEl.className = "a-attach-name";
      nameEl.title = f.file_key || "";
      nameEl.textContent = f.file_name || "";
      var metaEl = document.createElement("span");
      metaEl.className = "a-attach-meta";
      metaEl.textContent = (f.file_type || "") + " · " + size;
      var removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "btn btn-ghost btn-sm";
      if (isOldSingle) {
        removeBtn.textContent = "移除（将清空资料主附件）";
        removeBtn.setAttribute("data-remove-single", "1");
      } else {
        removeBtn.textContent = "删除";
        removeBtn.setAttribute("data-remove-file", f.id);
      }
      row.appendChild(nameEl);
      row.appendChild(metaEl);
      row.appendChild(removeBtn);
      target.appendChild(row);
    });

    // 历史单附件（resource_files 中无记录，仅 resources.file_key）：移除 = 解除引用并彻底删除 R2 文件
    target.querySelectorAll("[data-remove-single]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        if (!resourceEditingId) { toast("请先保存资料。", true); return; }
        if (!window.confirm("移除后该文件将从存储中永久删除，会员将无法再下载，且不可恢复。确认移除？")) return;
        btn.disabled = true;
        try {
          var clearRes = await api("/api/admin/resources/" + resourceEditingId + "/attachment/clear", { method: "POST" });
          var form = $("#resource-form");
          if (form) {
            form.elements.file_key.value = "";
            form.elements.file_name.value = "";
            form.elements.file_type.value = "";
            form.elements.file_size.value = "0";
          }
          if (clearRes && clearRes.storageDeleted === false) {
            toast("已解除引用，但存储文件删除失败，请稍后重试", true);
          } else {
            toast("主附件已彻底删除");
          }
          renderResourceAttachments([]);
        } catch (err) {
          toast(err.message, true);
          btn.disabled = false;
        }
      });
    });

    target.querySelectorAll("[data-remove-file]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        if (!resourceEditingId) { toast("请先保存资料。", true); return; }
        var fid = btn.getAttribute("data-remove-file");
        if (!window.confirm("删除后该文件将从存储中永久删除，会员将无法再下载，且不可恢复。确认删除？")) return;
        try {
          var delRes = await api("/api/admin/resources/" + resourceEditingId + "/files/" + fid + "/delete", { method: "POST" });
          if (delRes && delRes.storageDeleted === false) {
            toast("记录已删除，但存储文件清理失败，请稍后重试", true);
          } else {
            toast("附件已彻底删除");
          }
          var data = await api("/api/admin/resources");
          var item = (data.items || []).filter(function (r) { return r.id === resourceEditingId; })[0];
          renderResourceAttachments(item && item.resource_files ? item.resource_files : []);
        } catch (err) { toast(err.message, true); }
      });
    });
  }

  function initResources() {
    bindDialogBasics();

    var dialog = $("#resource-dialog");
    var form = $("#resource-form");
    resourceSlugAuto = bindSlugAuto(form, "resource");
    var alertEl = $("#resource-alert");
    var submit = $("#resource-submit");

    if (dialog) {
      dialog.addEventListener("close", function () {
        // 关闭后忽略仍在途的加载或 Markdown 转换响应，禁止重新弹出旧窗口。
        resourceEditorRequestSeq++;
      });
    }

    // 富文本工具栏（资源正文）
    $$("[data-new-resource]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        openResourceEditor(null);
      });
    });

    // 搜索与筛选
    var qInput = $("#resource-q");
    if (qInput) {
      var qTimer = null;
      qInput.addEventListener("input", function () {
        clearTimeout(qTimer);
        qTimer = setTimeout(function () {
          resourceState.q = qInput.value.trim();
          loadResources();
        }, 250);
      });
    }
    var filterCategory = $("#resource-filter-category");
    if (filterCategory) {
      filterCategory.addEventListener("change", function () {
        resourceState.category = filterCategory.value;
        loadResources();
      });
    }
    var filterType = $("#resource-filter-type");
    if (filterType) {
      filterType.addEventListener("change", function () {
        resourceState.type = filterType.value;
        loadResources();
      });
    }
    var filterStatus = $("#resource-filter-status");
    if (filterStatus) {
      filterStatus.addEventListener("change", function () {
        resourceState.status = filterStatus.value;
        loadResources();
      });
    }
    // 与图文实战课程页一致的「筛选」按钮：一次性读取所有条件
    var resourceSearchBtn = $("#resource-search-btn");
    if (resourceSearchBtn) {
      resourceSearchBtn.addEventListener("click", function () {
        if (qInput) resourceState.q = qInput.value.trim();
        if (filterCategory) resourceState.category = filterCategory.value;
        if (filterType) resourceState.type = filterType.value;
        if (filterStatus) resourceState.status = filterStatus.value;
        loadResources();
      });
    }

    // 封面上传 / 清除
    var coverUrlInput = $("#resource-cover-url");
    var coverFileInput = $("#resource-cover-file");
    var coverUploadBtn = $("#resource-cover-upload");
    var coverRemoveBtn = $("#resource-cover-remove");
    if (coverUrlInput) {
      coverUrlInput.addEventListener("input", syncResourceCoverPreview);
      coverUrlInput.addEventListener("change", syncResourceCoverPreview);
    }
    if (coverUploadBtn) {
      coverUploadBtn.addEventListener("click", function () {
        if (coverFileInput) coverFileInput.click();
      });
    }
    if (coverFileInput) {
      coverFileInput.addEventListener("change", async function () {
        var file = coverFileInput.files && coverFileInput.files[0];
        if (!file) return;
        var originText = coverUploadBtn.textContent;
        coverUploadBtn.disabled = true;
        coverUploadBtn.textContent = "上传中…";
        hideAlert(alertEl);
        try {
          var url = await uploadImageFile(file);
          if (coverUrlInput) coverUrlInput.value = url;
          syncResourceCoverPreview();
          toast("封面已上传");
        } catch (err) {
          showAlert(alertEl, "封面上传失败：" + err.message);
        } finally {
          coverFileInput.value = "";
          coverUploadBtn.disabled = false;
          coverUploadBtn.textContent = originText;
        }
      });
    }
    if (coverRemoveBtn) {
      coverRemoveBtn.addEventListener("click", function () {
        if (coverUrlInput) coverUrlInput.value = "";
        syncResourceCoverPreview();
      });
    }

    async function uploadResourceAttachment(file) {
      if (!resourceEditingId) throw new Error("资料尚未保存，无法上传附件。");
      var uploadData = new FormData();
      uploadData.append("file", file);
      var res = await fetch("/api/admin/resources/" + resourceEditingId + "/file", {
        method: "POST",
        credentials: "same-origin",
        body: uploadData,
      });
      var data = await res.json().catch(function () { return null; });
      if (res.status === 401) {
        location.href = "/admin/";
        throw new Error("登录已失效，请重新登录。");
      }
      if (!res.ok || !data || !data.ok) {
        throw new Error((data && data.message) || "上传失败，请稍后重试。");
      }
      var item = data.item;
      form.elements.file_key.value = item.file_key || "";
      form.elements.file_name.value = item.file_name || "";
      form.elements.file_type.value = item.file_type || "";
      form.elements.file_size.value = item.file_size || 0;
      var hint = $("#resource-upload-hint");
      if (hint) hint.textContent = "已上传：" + item.file_name + "（" + Math.max(1, Math.round(item.file_size / 1024)) + " KB）";
      return item;
    }

    var uploadBtn = $("#resource-upload");
    if (uploadBtn) {
      uploadBtn.addEventListener("click", async function () {
        var fileInput = $("#resource-file");
        var file = fileInput && fileInput.files && fileInput.files[0];
        if (!resourceEditingId) {
          showAlert(alertEl, "新建资料请先点击保存，系统会自动上传已选择的附件。");
          return;
        }
        if (!file) {
          showAlert(alertEl, "请选择要上传的文件。");
          return;
        }
        uploadBtn.disabled = true;
        uploadBtn.textContent = "上传中…";
        hideAlert(alertEl);
        try {
          await uploadResourceAttachment(file);
          await loadResources();
          toast("文件已上传到 R2 私有存储");
        } catch (err) {
          showAlert(alertEl, err.message);
        } finally {
          uploadBtn.disabled = false;
          uploadBtn.textContent = "上传并保存";
        }
      });
    }

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      if (submit.disabled) return; // 防重复提交
      hideAlert(alertEl);

      var fd = new FormData(form);
      if (!fd.get("category_id")) {
        showAlert(alertEl, "请选择所属分类（六个固定分类之一）。");
        return;
      }
      // 正文与附件可独立或同时提供；发布前至少具备其中一项
      var editorBox = $("#resource-body-editor");
      if (editorBox) fd.set("body", editorBox.innerHTML || "");
      var hasBody = Boolean(editorBox && (
        (editorBox.textContent || "").replace(/\u00a0/g, " ").trim() ||
        editorBox.querySelector("img,video,iframe,table")
      ));
      var fileInput = $("#resource-file");
      var pendingFile = fileInput && fileInput.files && fileInput.files[0];
      var existingFileKey = String(fd.get("file_key") || "").trim();
      var desiredStatus = String(fd.get("status") || "draft");
      if (desiredStatus === "published" && !hasBody && !existingFileKey && !pendingFile) {
        showAlert(alertEl, "发布前请填写正文或上传附件，至少保留一项。");
        return;
      }
      var originalText = submit.textContent || "保存";
      submit.disabled = true;
      submit.textContent = "保存中…";
      var payload = {
        title: fd.get("title"),
        slug: fd.get("slug"),
        category_id: fd.get("category_id"),
        status: desiredStatus,
        sort_order: fd.get("sort_order"),
        tags: fd.get("tags"),
        cover_image: fd.get("cover_image"),
        excerpt: fd.get("excerpt"),
        body: fd.get("body"),
        description: fd.get("description"),
        file_key: fd.get("file_key"),
        file_name: fd.get("file_name"),
        file_type: fd.get("file_type"),
        file_size: fd.get("file_size"),
        version: fd.get("version"),
      };
      var isNew = !resourceEditingId;
      // 新建带附件时先落草稿，上传成功后再按用户选择发布，避免产生空的已发布资料
      if (pendingFile && isNew) payload.status = "draft";
      if (pendingFile && desiredStatus === "published" && !hasBody && !existingFileKey) payload.status = "draft";
      var publishAfterUpload = Boolean(pendingFile && desiredStatus === "published" && payload.status === "draft");
      var metadataSaved = false;

      try {
        var result;
        if (resourceEditingId) {
          result = await api("/api/admin/resources/" + resourceEditingId, { method: "POST", body: payload });
        } else {
          result = await api("/api/admin/resources", { method: "POST", body: payload });
          resourceEditingId = (result && result.item && result.item.id) || (result && result.id) || null;
          if (!resourceEditingId) throw new Error("资料已新建，但未获取到资料 ID，请刷新列表后继续编辑。");
        }
        metadataSaved = true;
        await loadResources();
        if (pendingFile) {
          submit.textContent = "上传附件…";
          await uploadResourceAttachment(pendingFile);
          if (publishAfterUpload) {
            submit.textContent = "发布中…";
            await api("/api/admin/resources/" + resourceEditingId + "/status", {
              method: "POST",
              body: { status: "published" },
            });
          }
          await loadResources();
        }
        if (result.item && result.item.slug && result.item.slug !== payload.slug) {
          toast("运营资料已保存，访问路径已自动设为 " + result.item.slug);
        } else {
          toast(pendingFile ? "运营资料与附件已保存" : (isNew ? "运营资料已创建" : "运营资料已保存"));
        }
        dialog.close();
      } catch (err) {
        showAlert(alertEl, metadataSaved ? "资料已保存，但附件上传或发布未完成：" + err.message : err.message);
      } finally {
        // 无论成功失败都恢复按钮，避免保存过一次后按钮永久禁用
        submit.disabled = false;
        submit.textContent = originalText;
      }
    });

    loadResources();
  }

  /* ---------------- 安全日志 ---------------- */

  async function initAudit() {
    var rows = $("#audit-rows");
    async function load() {
      try {
        var data = await api("/api/admin/audit?limit=150");
        var items = data.items || [];
        if (!items.length) {
          rows.innerHTML = '<tr><td colspan="5" class="a-empty">暂无日志。</td></tr>';
          return;
        }
        rows.innerHTML = items
          .map(function (row) {
            return "<tr><td><span class=\"a-mono\">" + esc(fmt(row.created_at)) + "</span></td>" +
              "<td>" + esc(row.actor_type) + (row.actor_id ? " #" + esc(row.actor_id) : "") + "</td>" +
              "<td><span class=\"a-mono\">" + esc(row.action) + "</span></td>" +
              "<td>" + esc(row.detail || "—") + "</td>" +
              '<td><span class="a-mono">' + esc(row.ip_hash || "—") + "</span></td></tr>";
          })
          .join("");
      } catch (err) {
        toast(err.message, true);
      }
    }

    var refresh = $("#audit-refresh");
    if (refresh) refresh.addEventListener("click", load);
    load();
  }

  async function initTools() {
    var rows = $("#tool-rows");
    var dialog = $("#tool-dialog");
    var form = $("#tool-form");
    var alertEl = $("#tool-alert");
    var editingId = null;
    var cache = [];

    function render(items) {
      cache = items;
      if (!items.length) {
        rows.innerHTML = '<tr><td colspan="6" class="a-empty">暂无工具。</td></tr>';
        return;
      }
      rows.innerHTML = items
        .map(function (t) {
          var actions =
            '<button class="a-link" type="button" data-act="edit" data-id="' + t.id + '">编辑</button>';
          actions +=
            t.status === "published"
              ? '<button class="a-link danger" type="button" data-act="archive" data-id="' + t.id + '">下架</button>'
              : '<button class="a-link" type="button" data-act="publish" data-id="' + t.id + '">发布</button>';
          actions +=
            '<button class="a-link danger" type="button" data-act="delete" data-id="' + t.id + '" data-name="' + esc(t.name) + '">删除</button>';
          return "<tr><td><span class=\"a-cell-title\">" + esc(t.name) + '</span><span class="a-cell-sub mono">' +
            esc(t.slug) + "</span></td>" +
            '<td><span class="a-mono">' + esc(t.entry_url) + "</span></td>" +
            "<td>" + accessTag(t.access_level) + "</td>" +
            "<td>" + statusTag(t.status) + "</td>" +
            '<td><span class="a-mono">' + esc(fmt(t.updated_at)) + "</span></td>" +
            '<td><div class="a-actions">' + actions + "</div></td></tr>";
        })
        .join("");

      $$("#tool-rows [data-act]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var id = parseInt(btn.getAttribute("data-id"), 10);
          var act = btn.getAttribute("data-act");
          if (act === "edit") {
            openEditor(id);
            return;
          }
          if (act === "delete") {
            deleteTool(id, btn.getAttribute("data-name") || "", btn);
            return;
          }
          setStatus(id, act === "publish" ? "published" : "archived", btn);
        });
      });
    }

    async function deleteTool(id, name, button) {
      if (!askConfirm("确认删除工具「" + name + "」吗？\n\n删除后会员中心不再显示该工具，操作会记录到安全日志。此操作不可撤销。")) {
        return;
      }
      button.disabled = true;
      try {
        await api("/api/admin/tools/" + id + "/delete", { method: "POST" });
        toast("工具已删除");
        load();
      } catch (err) {
        toast(err.message, true);
        button.disabled = false;
      }
    }

    async function load() {
      try {
        var data = await api("/api/admin/tools");
        render(data.items || []);
      } catch (err) {
        toast(err.message, true);
      }
    }

    function openEditor(id) {
      if (!dialog || !form) return;
      hideAlert(alertEl);
      var item = cache.filter(function (t) {
        return t.id === id;
      })[0];

      if (item) {
        editingId = item.id;
        $("#tool-dialog-title").textContent = "编辑工具";
        form.elements.name.value = item.name || "";
        form.elements.slug.value = item.slug || "";
        form.elements.entry_url.value = item.entry_url || "";
        form.elements.intro.value = item.intro || "";
        form.elements.usage_text.value = item.usage_text || "";
        form.elements.access_level.value = item.access_level || "member";
        form.elements.status.value = item.status || "draft";
        form.elements.sort_order.value = item.sort_order || 0;
      } else {
        editingId = null;
        $("#tool-dialog-title").textContent = "添加工具";
        form.reset();
        form.elements.access_level.value = "member";
        form.elements.status.value = "draft";
      }
      dialog.showModal();
    }

    async function setStatus(id, status, button) {
      button.disabled = true;
      try {
        await api("/api/admin/tools/" + id + "/status", { method: "POST", body: { status: status } });
        toast(status === "published" ? "工具已发布" : "工具已下架");
        load();
      } catch (err) {
        toast(err.message, true);
        button.disabled = false;
      }
    }

    $$("[data-new-tool]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        openEditor(null);
      });
    });

    if (form) {
      form.addEventListener("submit", async function (event) {
        event.preventDefault();
        hideAlert(alertEl);
        var submit = $("#tool-submit");
        submit.disabled = true;
        try {
          var payload = {
            name: form.elements.name.value,
            slug: form.elements.slug.value,
            entry_url: form.elements.entry_url.value,
            intro: form.elements.intro.value,
            usage_text: form.elements.usage_text.value,
            access_level: form.elements.access_level.value,
            status: form.elements.status.value,
            sort_order: Number(form.elements.sort_order.value || 0),
          };
          if (editingId) {
            await api("/api/admin/tools/" + editingId, { method: "POST", body: payload });
            toast("工具已更新");
          } else {
            await api("/api/admin/tools", { method: "POST", body: payload });
            toast("工具已创建");
          }
          dialog.close();
          load();
        } catch (err) {
          showAlert(alertEl, err.message);
        } finally {
          submit.disabled = false;
        }
      });
    }

    load();
  }

  /* ---------------- 案例管理 ---------------- */

  function initCases() {
    var rows = $("#case-rows");
    var dialog = $("#case-dialog");
    var form = $("#case-form");
    var alertEl = $("#case-alert");
    var editingId = null;
    var cache = [];
    var state = { q: "", status: "" };
    var caseFormat = "markdown";

    function render(items) {
      cache = items;
      if (!items.length) {
        rows.innerHTML = '<tr><td colspan="7" class="a-empty">还没有案例，先新建一个。</td></tr>';
        return;
      }
      rows.innerHTML = items
        .map(function (c) {
          var actions =
            '<button class="a-mini" data-act="edit" data-id="' + c.id + '">编辑</button>' +
            (c.status === "published"
              ? '<button class="a-mini" data-act="archive" data-id="' + c.id + '">下架</button>'
              : '<button class="a-mini" data-act="publish" data-id="' + c.id + '">发布</button>') +
            '<button class="a-mini danger" data-act="delete" data-id="' + c.id + '" data-name="' + esc(c.title) + '">删除</button>';

          return "<tr><td><span class=\"a-cell-title\">" + esc(c.title) + '</span><span class="a-cell-sub mono">' +
            esc(c.slug) + "</span></td>" +
            "<td>" + esc(c.category || "未分类") + "</td>" +
            "<td>" + statusTag(c.status) + "</td>" +
            "<td>" + (c.show_on_home ? '<span class="a-tag free">首页</span>' : "—") + "</td>" +
            '<td><span class="a-mono">' + esc(c.sort_order) + "</span></td>" +
            '<td><span class="a-mono">' + esc(fmt(c.updated_at)) + "</span></td>" +
            '<td><div class="a-actions">' + actions + "</div></td></tr>";
        })
        .join("");

      $$("#case-rows [data-act]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var id = parseInt(btn.getAttribute("data-id"), 10);
          var act = btn.getAttribute("data-act");
          if (act === "edit") {
            openEditor(id);
            return;
          }
          if (act === "delete") {
            deleteCase(id, btn.getAttribute("data-name") || "", btn);
            return;
          }
          setStatus(id, act === "publish" ? "published" : "archived", btn);
        });
      });
    }

    async function load() {
      var params = new URLSearchParams();
      if (state.q) params.set("q", state.q);
      if (state.status) params.set("status", state.status);
      try {
        var data = await api("/api/admin/cases?" + params.toString());
        render(data.items || []);
      } catch (err) {
        toast(err.message, true);
      }
    }

    function toLocalInput(iso) {
      if (!iso) return "";
      var d = new Date(iso);
      if (!Number.isFinite(d.getTime())) return "";
      var pad = function (n) { return String(n).padStart(2, "0"); };
      return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
        "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
    }

    function setCaseFormat(format, body) {
      caseFormat = format;
      var seg = $("#case-format-seg");
      if (seg) {
        seg.querySelectorAll(".a-seg-btn").forEach(function (b) {
          b.classList.toggle("is-active", b.getAttribute("data-format") === format);
        });
      }
      $("#case-body-markdown").hidden = format !== "markdown";
      $("#case-body-html").hidden = format !== "html";
      var ta = document.querySelector("#case-form textarea[name='body']");
      var rt = $("#case-rt");
      if (format === "markdown") {
        if (ta) ta.value = body || "";
      } else {
        if (rt) rt.innerHTML = body || "";
        if (ta) ta.value = "";
      }
    }
    function collectCaseBody() {
      if (caseFormat === "html") {
        var rt = $("#case-rt");
        return rt ? rt.innerHTML : "";
      }
      var ta = document.querySelector("#case-form textarea[name='body']");
      return ta ? ta.value : "";
    }

    function openEditor(id) {
      if (!dialog || !form) return;
      hideAlert(alertEl);
      var caseSubmit = $("#case-submit");
      if (caseSubmit) {
        caseSubmit.disabled = false;
        caseSubmit.textContent = "保存";
      }

      function populate(item) {
        if (item) {
          editingId = item.id;
          $("#case-dialog-title").textContent = "编辑案例";
          form.elements.title.value = item.title || "";
          form.elements.slug.value = item.slug || "";
          form.elements.category.value = item.category || "";
          form.elements.status.value = item.status || "draft";
          form.elements.sort_order.value = item.sort_order || 0;
          form.elements.show_on_home.value = item.show_on_home ? "1" : "0";
          form.elements.published_at.value = toLocalInput(item.published_at);
          form.elements.external_link.value = item.external_link || "";
          form.elements.summary.value = item.summary || "";
          form.elements.student_background.value = item.student_background || "";
          form.elements.project_direction.value = item.project_direction || "";
          form.elements.main_features.value = item.main_features || "";
          form.elements.cover_image.value = item.cover_image || "";
          // 统一富文本：强制 HTML 模式，历史 Markdown 自动转换
          caseFormat = "html";
          var bodyText = item.body || "";
          if (looksLikeMarkdown(bodyText)) {
            convertMdToHtml(bodyText).then(function (htmlBody) {
              setCaseFormat("html", htmlBody);
            }).catch(function (err) {
              toast("历史 Markdown 转换失败：" + err.message, true);
              setCaseFormat("html", bodyText);
            });
          } else {
            setCaseFormat("html", bodyText);
          }
          $("#case-meta").textContent = "创建 " + fmt(item.created_at) + " · 更新 " + fmt(item.updated_at);
        } else {
          editingId = null;
          $("#case-dialog-title").textContent = "新建案例";
          form.reset();
          form.elements.status.value = "draft";
          form.elements.sort_order.value = 0;
          form.elements.show_on_home.value = "0";
          caseFormat = "html";
          setCaseFormat("html", "");
          $("#case-meta").textContent = "发布后前台 /cases/ 立即可见；勾选首页展示才会出现在首页板块。";
        }
        dialog.showModal();
      }

      if (id) {
        // 列表接口不返回正文，编辑时必须拉取完整记录，避免空正文覆盖原内容
        api("/api/admin/cases/" + id)
          .then(function (data) {
            populate(data.item);
          })
          .catch(function (err) {
            toast(err.message, true);
          });
        return;
      }
      populate(null);
    }

    async function setStatus(id, status, button) {
      button.disabled = true;
      try {
        await api("/api/admin/cases/" + id + "/status", { method: "POST", body: { status: status } });
        toast(status === "published" ? "案例已发布" : "案例已下架");
        load();
      } catch (err) {
        toast(err.message, true);
        button.disabled = false;
      }
    }

    async function deleteCase(id, name, button) {
      if (!askConfirm("确认删除案例「" + name + "」吗？\n\n删除后首页与 /cases/ 都不再显示该案例，操作会记录到安全日志。此操作不可撤销。")) {
        return;
      }
      button.disabled = true;
      try {
        await api("/api/admin/cases/" + id + "/delete", { method: "POST" });
        toast("案例已删除");
        load();
      } catch (err) {
        toast(err.message, true);
        button.disabled = false;
      }
    }

    $$("[data-new-case]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        openEditor(null);
      });
    });

    var searchInput = $("#case-search");
    var searchBtn = $("#case-search-btn");
    var statusSelect = $("#case-status");
    if (searchBtn) {
      searchBtn.addEventListener("click", function () {
        state.q = searchInput ? searchInput.value.trim() : "";
        state.status = statusSelect ? statusSelect.value : "";
        load();
      });
    }
    if (searchInput) {
      searchInput.addEventListener("keydown", function (event) {
        if (event.key === "Enter") {
          event.preventDefault();
          state.q = searchInput.value.trim();
          state.status = statusSelect ? statusSelect.value : "";
          load();
        }
      });
    }

    var coverBtn = $("#case-cover-upload");
    if (coverBtn) {
      coverBtn.addEventListener("click", async function () {
        var input = $("#case-cover");
        var hint = $("#case-cover-hint");
        var file = input && input.files && input.files[0];
        if (!file) {
          showAlert(alertEl, "请选择要上传的封面图片。");
          return;
        }
        coverBtn.disabled = true;
        coverBtn.textContent = "上传中…";
        hideAlert(alertEl);
        try {
          var fd = new FormData();
          fd.append("file", file);
          var res = await fetch("/api/admin/uploads/image", {
            method: "POST",
            credentials: "same-origin",
            body: fd,
          });
          var data = await res.json().catch(function () { return null; });
          if (res.status === 401) {
            location.href = "/admin/";
            return;
          }
          if (!res.ok || !data || !data.ok) {
            throw new Error((data && data.message) || "封面上传失败，请稍后重试。");
          }
          form.elements.cover_image.value = data.url;
          if (hint) hint.textContent = "已上传：" + data.url;
        } catch (err) {
          showAlert(alertEl, err.message);
        } finally {
          coverBtn.disabled = false;
          coverBtn.textContent = "上传封面";
        }
      });
    }

    // 案例正文格式切换
    $$("#case-format-seg .a-seg-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        var fmt = b.getAttribute("data-format");
        var current = collectCaseBody();
        setCaseFormat(fmt, current);
      });
    });

    // 案例富文本工具栏同样走文件顶部的统一分发

    if (form) {
      form.addEventListener("submit", async function (event) {
        event.preventDefault();
        var submit = $("#case-submit");
        if (submit && submit.disabled) return; // 防重复提交
        hideAlert(alertEl);
        if (submit) {
          submit.disabled = true;
          var originText = submit.textContent || "保存";
          submit.textContent = "保存中…";
        }
        try {
          var publishedRaw = form.elements.published_at.value;
          var payload = {
            title: form.elements.title.value,
            slug: form.elements.slug.value,
            category: form.elements.category.value,
            status: form.elements.status.value,
            sort_order: Number(form.elements.sort_order.value || 0),
            show_on_home: form.elements.show_on_home.value === "1" ? 1 : 0,
            published_at: publishedRaw ? new Date(publishedRaw).toISOString() : "",
            external_link: form.elements.external_link.value,
            summary: form.elements.summary.value,
            student_background: form.elements.student_background.value,
            project_direction: form.elements.project_direction.value,
            main_features: form.elements.main_features.value,
            cover_image: form.elements.cover_image.value,
            content_format: "html",
            body: collectCaseBody(),
          };
          if (editingId) {
            await api("/api/admin/cases/" + editingId, { method: "POST", body: payload });
            toast("案例已更新");
          } else {
            await api("/api/admin/cases", { method: "POST", body: payload });
            toast("案例已创建");
          }
          dialog.close();
          load();
        } catch (err) {
          showAlert(alertEl, err.message);
        } finally {
          if (submit) {
            submit.disabled = false;
            submit.textContent = originText || "保存";
          }
        }
      });
    }

    load();
  }

  /* ---------------- 网站设置 ---------------- */

  function initSettings() {
    var form = $("#settings-form");
    if (!form) return;

    var alertEl = $("#settings-alert");
    var submit = $("#settings-submit");

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      hideAlert(alertEl);
      submit.disabled = true;

      var payload = {
        brand_name: form.elements.brand_name.value,
        tagline: form.elements.tagline.value,
        intro: form.elements.intro.value,
        wechat: form.elements.wechat.value,
        footer_text: form.elements.footer_text.value,
      };

      try {
        await api("/api/admin/settings", { method: "POST", body: payload });
        showAlert(alertEl, "设置已保存，约 1 分钟后所有页面生效。", true);
        toast("网站设置已保存");
      } catch (err) {
        showAlert(alertEl, err.message);
      } finally {
        submit.disabled = false;
      }
    });

    /* ---------------- 页面文案与导航配置 ---------------- */
    var copyForm = $("#copy-form");
    if (copyForm) {
      var copyAlert = $("#copy-alert");
      var copySubmit = $("#copy-submit");
      var copyReset = $("#copy-reset");
      var copyDefaults = {};
      try {
        copyDefaults = JSON.parse(copyForm.getAttribute("data-defaults") || "{}");
      } catch (e) {
        copyDefaults = {};
      }

      function collectCopy() {
        var payload = {};
        $$("input[name], textarea[name]", copyForm).forEach(function (el) {
          if (el.name && el.name.indexOf(".") > 0) payload[el.name] = el.value;
        });
        return payload;
      }

      /* 微信二维码：复用图片上传接口，上传后自动填入地址并实时预览 */
      var qrField = $(".a-qr-field", copyForm);
      var syncQrPreview = function () {};

      if (qrField) {
        var qrInput = $('input[name="public.home.wechat.qr"]', qrField);
        var qrFile = $("[data-qr-file]", qrField);
        var qrPreview = $("[data-qr-preview]", qrField);
        var qrPreviewImg = qrPreview ? $("img", qrPreview) : null;
        var qrUploadBtn = $("[data-qr-upload]", qrField);
        var qrClearBtn = $("[data-qr-clear]", qrField);

        syncQrPreview = function () {
          var url = qrInput ? qrInput.value.trim() : "";
          if (qrPreviewImg) qrPreviewImg.setAttribute("src", url);
          if (qrPreview) qrPreview.hidden = !url;
        };

        if (qrUploadBtn && qrFile) {
          qrUploadBtn.addEventListener("click", function () {
            qrFile.click();
          });
          qrFile.addEventListener("change", async function () {
            var file = qrFile.files && qrFile.files[0];
            if (!file) return;
            var original = qrUploadBtn.textContent;
            qrUploadBtn.disabled = true;
            qrUploadBtn.textContent = "上传中…";
            try {
              var url = await uploadImageFile(file);
              if (qrInput) qrInput.value = url;
              syncQrPreview();
              toast("二维码已上传，请点击「保存文案」后生效");
            } catch (err) {
              toast(err.message);
            } finally {
              qrUploadBtn.disabled = false;
              qrUploadBtn.textContent = original;
              qrFile.value = "";
            }
          });
        }

        if (qrClearBtn) {
          qrClearBtn.addEventListener("click", function () {
            if (qrInput) qrInput.value = "";
            syncQrPreview();
          });
        }

        if (qrInput) qrInput.addEventListener("input", syncQrPreview);
      }

      copyForm.addEventListener("submit", async function (event) {
        event.preventDefault();
        hideAlert(copyAlert);
        copySubmit.disabled = true;
        try {
          await api("/api/admin/copy", { method: "POST", body: collectCopy() });
          showAlert(copyAlert, "文案已保存，刷新页面即可看到最新效果。", true);
          toast("文案配置已保存");
        } catch (err) {
          showAlert(copyAlert, err.message);
        } finally {
          copySubmit.disabled = false;
        }
      });

      copyReset.addEventListener("click", function () {
        if (!window.confirm("确定要将全部页面文案恢复为默认值吗？此操作不可撤销。")) return;
        hideAlert(copyAlert);
        copyReset.disabled = true;
        api("/api/admin/copy/reset", { method: "POST" })
          .then(function () {
            $$("input[name], textarea[name]", copyForm).forEach(function (el) {
              el.value = copyDefaults[el.name] || "";
            });
            syncQrPreview();
            showAlert(copyAlert, "已恢复为默认文案，刷新页面生效。", true);
            toast("文案已恢复默认");
          })
          .catch(function (err) {
            showAlert(copyAlert, err.message);
          })
          .finally(function () {
            copyReset.disabled = false;
          });
      });

      /* 配置项搜索：按名称、key 或当前文案过滤，命中分组自动展开 */
      var copySearch = $("#copy-search");
      if (copySearch) {
        var copyGroups = $$(".a-copy-group", copyForm);
        var copyFields = $$(".a-copy-field", copyForm);
        var copySearchHint = $("#copy-search-hint");
        var copySearchEmpty = $("#copy-search-empty");
        var copyGroupCounts = copyGroups.map(function (group) {
          var countEl = $("summary small", group);
          return countEl ? countEl.textContent : "";
        });

        var applyCopySearch = function () {
          var q = copySearch.value.trim().toLowerCase();
          var matched = 0;

          copyFields.forEach(function (field) {
            var input = $("input, textarea", field);
            var label = $("span", field);
            var text = [
              label ? label.textContent : "",
              field.getAttribute("data-key") || "",
              input ? input.value : "",
            ]
              .join(" ")
              .toLowerCase();
            field.hidden = !!q && text.indexOf(q) === -1;
            if (!field.hidden) matched++;
          });

          copyGroups.forEach(function (group, index) {
            var visible = $$(".a-copy-field", group).filter(function (field) {
              return !field.hidden;
            }).length;
            group.hidden = !!q && visible === 0;
            if (q) group.open = visible > 0;
            var countEl = $("summary small", group);
            if (countEl) countEl.textContent = q ? visible + " 项匹配" : copyGroupCounts[index];
          });

          if (copySearchHint) {
            copySearchHint.textContent = q ? "匹配 " + matched + " 项" : "共 " + copyFields.length + " 项配置";
          }
          if (copySearchEmpty) copySearchEmpty.hidden = !q || matched > 0;
        };

        copySearch.addEventListener("input", applyCopySearch);
        copySearch.addEventListener("keydown", function (event) {
          if (event.key === "Enter") event.preventDefault();
        });
      }
    }

    /* ---------------- 首页成长路线 ---------------- */
    var roadmapForm = $("#roadmap-form");
    if (roadmapForm) {
      var roadmapAlert = $("#roadmap-alert");
      var roadmapSubmit = $("#roadmap-submit");

      roadmapForm.addEventListener("submit", async function (event) {
        event.preventDefault();
        hideAlert(roadmapAlert);
        roadmapSubmit.disabled = true;

        var stages = $$("[data-roadmap-stage]", roadmapForm).map(function (card) {
          var stageIndex = card.getAttribute("data-stage-index");
          var topics = $$("[data-roadmap-topic]", card).map(function (topicEl) {
            var topicIndex = topicEl.getAttribute("data-topic-index");
            return {
              id: topicEl.getAttribute("data-topic-id") || "",
              name: roadmapForm.elements["stage-" + stageIndex + "-topic-" + topicIndex + "-name"].value,
              description: roadmapForm.elements["stage-" + stageIndex + "-topic-" + topicIndex + "-description"].value,
            };
          });
          return {
            id: card.getAttribute("data-stage-id") || "",
            name: roadmapForm.elements["stage-" + stageIndex + "-name"].value,
            summary: roadmapForm.elements["stage-" + stageIndex + "-summary"].value,
            link: roadmapForm.elements["stage-" + stageIndex + "-link"].value,
            link_label: roadmapForm.elements["stage-" + stageIndex + "-link-label"].value,
            topics: topics,
          };
        });

        try {
          await api("/api/admin/roadmap", { method: "POST", body: { stages: stages } });
          showAlert(roadmapAlert, "成长路线已保存，刷新首页或会员中心即可看到最新内容。", true);
          toast("成长路线已保存");
        } catch (err) {
          showAlert(roadmapAlert, err.message);
        } finally {
          roadmapSubmit.disabled = false;
        }
      });
    }
  }

  /* ---------------- 入口 ---------------- */

  if (page === "login" || page === "setup") {
    initAuth();
    return;
  }

  bindDialogBasics();
  paintRtToolbars();

  if (page === "overview") initOverview();
  else if (page === "members") initMembers();
  else if (page === "content") initContent();
  else if (page === "free-courses") initContent({ scope: "free_course" });
  else if (page === "product-notes") initContent({ scope: "product_notes" });
  else if (page === "categories") initCategoriesPage();
  else if (page === "resources") initResources();
  else if (page === "tools") initTools();
  else if (page === "cases") initCases();
  else if (page === "settings") initSettings();
  else if (page === "audit") initAudit();

  initDialogFullscreen();
})();
