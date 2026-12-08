/* 社媒工作台 · 前端核心工具（第一阶段） */
(function () {
  "use strict";

  var API_BASE = "/api/member/social";

  function api(path, options) {
    var opts = options || {};
    var init = {
      method: opts.method || "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    };
    if (opts.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return fetch(API_BASE + path, init)
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return { ok: false, message: "服务返回异常，请稍后重试。" };
          })
          .then(function (data) {
            if (res.status === 401) {
              var next = encodeURIComponent(location.pathname + location.search);
              location.href = "/member/?next=" + next;
              return Promise.reject(new Error("not_logged_in"));
            }
            if (!res.ok || !data.ok) {
              var err = new Error((data && data.message) || "操作失败，请稍后重试。");
              err.code = data && data.error;
              err.status = res.status;
              return Promise.reject(err);
            }
            return data;
          });
      })
      .catch(function (err) {
        if (err && err.message === "Failed to fetch") {
          throw new Error("网络异常，请检查连接后重试。");
        }
        throw err;
      });
  }

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toast(message, isError) {
    // 原生 dialog 位于浏览器顶层（top layer），普通 z-index 的提示会被挡住；
    // 弹窗打开时把提示挂到弹窗内部，确保始终可见。
    var dialog = document.querySelector("dialog[open]");
    var host = dialog || document.body;
    var wrap = null;
    for (var i = 0; i < host.children.length; i++) {
      var child = host.children[i];
      if (child.classList && child.classList.contains("s-toast-wrap")) {
        wrap = child;
        break;
      }
    }
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = "s-toast-wrap";
      host.appendChild(wrap);
    }
    var el = document.createElement("div");
    el.className = "s-toast" + (isError ? " is-error" : "");
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 2600);
  }

  function fmtDate(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 10);
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(d);
    } catch (e) {
      return String(iso).slice(0, 10);
    }
  }

  function debounce(fn, wait) {
    var timer = null;
    return function () {
      var args = arguments;
      var self = this;
      clearTimeout(timer);
      timer = setTimeout(function () {
        fn.apply(self, args);
      }, wait || 260);
    };
  }

  function openDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
  }

  function closeDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === "function") {
      if (dialog.open) dialog.close();
    } else {
      dialog.removeAttribute("open");
    }
  }

  function platformLabel(p) {
    return p === "instagram" ? "Instagram" : p === "facebook" ? "Facebook" : p === "tiktok" ? "TikTok" : p;
  }

  function platformClass(p) {
    return p === "instagram" ? "is-ig" : p === "facebook" ? "is-fb" : p === "tiktok" ? "is-tt" : "";
  }

  function setAlert(form, message) {
    var box = form ? form.querySelector("[data-alert]") : null;
    if (!box) return;
    if (!message) {
      box.hidden = true;
      box.textContent = "";
      return;
    }
    box.hidden = false;
    box.textContent = message;
  }

  function formValue(form, name) {
    var el = form.elements[name];
    if (!el) return "";
    return String(el.value || "").trim();
  }

  function readPlatforms(form) {
    var out = [];
    form.querySelectorAll('input[name="platforms"]:checked').forEach(function (el) {
      out.push(el.value);
    });
    return out;
  }

  function setPlatforms(form, list) {
    var set = {};
    (list || []).forEach(function (p) {
      set[p] = true;
    });
    form.querySelectorAll('input[name="platforms"]').forEach(function (el) {
      el.checked = !!set[el.value];
    });
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error("copy_failed"));
      } catch (err) {
        reject(err);
      }
    });
  }

  window.SocialCore = {
    api: api,
    esc: esc,
    toast: toast,
    fmtDate: fmtDate,
    debounce: debounce,
    openDialog: openDialog,
    closeDialog: closeDialog,
    platformLabel: platformLabel,
    platformClass: platformClass,
    setAlert: setAlert,
    formValue: formValue,
    readPlatforms: readPlatforms,
    setPlatforms: setPlatforms,
    copyText: copyText,
  };
})();
