/* ================================================================
   正文图片点击放大（轻量 lightbox）
   仅处理正文内容图，不影响导航、图标与链接图片。
   ================================================================ */
(function () {
  "use strict";

  var IMG_SELECTOR = ".prose img, .m-article-body img, figure img";
  var MIN_WIDTH = 120;

  var box = null;
  var boxImg = null;

  function build() {
    box = document.createElement("div");
    box.className = "img-lightbox";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-label", "图片预览");
    box.hidden = true;

    boxImg = document.createElement("img");
    boxImg.className = "img-lightbox-img";
    boxImg.alt = "";

    var closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "img-lightbox-close";
    closeBtn.setAttribute("aria-label", "关闭预览");
    closeBtn.textContent = "×";

    box.appendChild(boxImg);
    box.appendChild(closeBtn);
    document.body.appendChild(box);

    // 点遮罩或关闭按钮退出；点图片本身保持打开
    box.addEventListener("click", function (event) {
      if (event.target === boxImg) return;
      hide();
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && !box.hidden) hide();
    });
  }

  function show(src, alt) {
    if (!box) build();
    boxImg.src = src;
    boxImg.alt = alt || "";
    box.hidden = false;
    document.body.classList.add("img-lightbox-open");
  }

  function hide() {
    if (!box) return;
    box.hidden = true;
    boxImg.removeAttribute("src");
    document.body.classList.remove("img-lightbox-open");
  }

  document.addEventListener("click", function (event) {
    var img = event.target && event.target.closest ? event.target.closest(IMG_SELECTOR) : null;
    if (!img) return;
    if (img.classList.contains("img-lightbox-img")) return;
    // 图片外层是链接时，保持原链接行为
    if (img.closest("a")) return;
    // 小图标（如标记、徽标）不放大
    if (img.width < MIN_WIDTH) return;
    var src = img.getAttribute("data-zoom-src") || img.currentSrc || img.getAttribute("src");
    if (!src) return;
    event.preventDefault();
    show(src, img.getAttribute("alt"));
  });
})();
