/* 社媒运营 · 全球目标市场时区转换
 * 单文件双端共用：浏览器 classic script 加载后挂 window.SocialTZ；
 * 后端（Node / Worker）用副作用 import 后从 globalThis.SocialTZ 取用。
 * 仅依赖 Intl API，按 IANA 时区与具体日期计算，自动处理夏令时/冬令时。
 */
(function () {
  "use strict";

  // 目标市场城市（按地区分组）。蒙特利尔与多伦多同属加拿大东部时区。
  var MARKET_GROUPS = [
    {
      region: "北美",
      cities: [
        { key: "new_york", name: "纽约", country: "美国", iana: "America/New_York" },
        { key: "los_angeles", name: "洛杉矶", country: "美国", iana: "America/Los_Angeles" },
        { key: "chicago", name: "芝加哥", country: "美国", iana: "America/Chicago" },
        { key: "denver", name: "丹佛", country: "美国", iana: "America/Denver" },
        { key: "toronto", name: "多伦多", country: "加拿大", iana: "America/Toronto" },
        { key: "vancouver", name: "温哥华", country: "加拿大", iana: "America/Vancouver" },
        { key: "montreal", name: "蒙特利尔", country: "加拿大", iana: "America/Toronto" },
      ],
    },
    {
      region: "欧洲",
      cities: [
        { key: "london", name: "伦敦", country: "英国", iana: "Europe/London" },
        { key: "paris", name: "巴黎", country: "法国", iana: "Europe/Paris" },
        { key: "berlin", name: "柏林", country: "德国", iana: "Europe/Berlin" },
        { key: "rome", name: "罗马", country: "意大利", iana: "Europe/Rome" },
        { key: "madrid", name: "马德里", country: "西班牙", iana: "Europe/Madrid" },
        { key: "amsterdam", name: "阿姆斯特丹", country: "荷兰", iana: "Europe/Amsterdam" },
        { key: "zurich", name: "苏黎世", country: "瑞士", iana: "Europe/Zurich" },
        { key: "stockholm", name: "斯德哥尔摩", country: "瑞典", iana: "Europe/Stockholm" },
      ],
    },
  ];

  var MARKET_CITY_MAP = {};
  MARKET_GROUPS.forEach(function (g) {
    g.cities.forEach(function (c) { MARKET_CITY_MAP[c.key] = c; });
  });

  var BEIJING_TZ = "Asia/Shanghai";
  var DEFAULT_CITY = "new_york";

  function pad(n) { return String(n).padStart(2, "0"); }

  var fmtCache = {};
  function formatter(tz) {
    if (!fmtCache[tz]) {
      fmtCache[tz] = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hourCycle: "h23",
      });
    }
    return fmtCache[tz];
  }

  function wallParts(ms, tz) {
    var parts = formatter(tz).formatToParts(new Date(ms));
    var o = {};
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].type !== "literal") o[parts[i].type] = parts[i].value;
    }
    return {
      y: +o.year, mo: +o.month, d: +o.day,
      h: (+o.hour) % 24, mi: +o.minute, s: +o.second,
    };
  }

  // UTC 时刻 → 某时区墙钟日期/时间
  function utcToWall(utc, tz) {
    var ms = typeof utc === "number" ? utc : Date.parse(utc);
    if (!isFinite(ms)) return { date: "", time: "" };
    var p = wallParts(ms, tz);
    return {
      date: p.y + "-" + pad(p.mo) + "-" + pad(p.d),
      time: pad(p.h) + ":" + pad(p.mi),
    };
  }

  function offsetAt(ms, tz) {
    var p = wallParts(ms, tz);
    return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - ms;
  }

  // 某时区墙钟日期/时间 → UTC 时刻。
  // 返回 { utc, nonexistent, ambiguous }：
  // - nonexistent：夏令时春季跳时导致该当地时间不存在（utc 为最接近的映射，仅供提示，不应保存）
  // - ambiguous：夏令时秋季回拨导致该当地时间出现两次，utc 取较早一次
  function wallToUtc(date, time, tz) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ""));
    if (!m) return { error: "invalid_date" };
    var t = /^(\d{1,2}):(\d{2})/.exec(String(time || ""));
    var h = t ? +t[1] : 0;
    var mi = t ? +t[2] : 0;
    if (h > 23 || mi > 59) return { error: "invalid_time" };
    var y = +m[1], mo = +m[2], d = +m[3];
    var guess = Date.UTC(y, mo - 1, d, h, mi);
    var utc = guess - offsetAt(guess, tz);
    utc = guess - offsetAt(utc, tz);

    var target = pad(h) + ":" + pad(mi);
    var back = utcToWall(utc, tz);
    var nonexistent = back.date !== date || back.time !== target;
    var ambiguous = false;
    if (!nonexistent) {
      var minus = utcToWall(utc - 3600000, tz);
      var plus = utcToWall(utc + 3600000, tz);
      if (minus.date === date && minus.time === target) {
        ambiguous = true;
        utc = utc - 3600000; // 取较早一次
      } else if (plus.date === date && plus.time === target) {
        ambiguous = true;
      }
    }
    return { utc: new Date(utc).toISOString(), nonexistent: nonexistent, ambiguous: ambiguous };
  }

  function utcToBeijing(utc) { return utcToWall(utc, BEIJING_TZ); }

  // 北京日期（YYYY-MM-DD）当天 00:00 对应的 UTC ISO，用于按北京日/周/月过滤
  function beijingDayStartUtc(date) {
    var r = wallToUtc(date, "00:00", BEIJING_TZ);
    return r.utc;
  }

  function addDays(date, days) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m) return date;
    var ms = Date.UTC(+m[1], +m[2] - 1, +m[3]) + days * 86400000;
    var d = new Date(ms);
    return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
  }

  function cityLabel(key) {
    var c = MARKET_CITY_MAP[key];
    return c ? c.country + " · " + c.name : "";
  }

  globalThis.SocialTZ = {
    MARKET_GROUPS: MARKET_GROUPS,
    MARKET_CITY_MAP: MARKET_CITY_MAP,
    BEIJING_TZ: BEIJING_TZ,
    DEFAULT_CITY: DEFAULT_CITY,
    utcToWall: utcToWall,
    wallToUtc: wallToUtc,
    utcToBeijing: utcToBeijing,
    beijingDayStartUtc: beijingDayStartUtc,
    addDays: addDays,
    cityLabel: cityLabel,
  };
})();
