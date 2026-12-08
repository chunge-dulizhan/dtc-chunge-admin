/* 时区转换算法单元测试：node tests/tz.test.mjs */
import assert from "node:assert/strict";
import "../public/assets/js/social/tz.js";
const TZ = globalThis.SocialTZ;

let passed = 0;
function ok(name) { passed++; console.log("  ✓ " + name); }
function bj(date, time, iana) {
  const r = TZ.wallToUtc(date, time, iana);
  assert.ok(!r.error, "转换出错");
  assert.equal(r.nonexistent, false, `${date} ${time} ${iana} 不应为不存在时间`);
  const b = TZ.utcToBeijing(r.utc);
  return b.date + " " + b.time;
}

console.log("=== 北美：冬令时（1 月） ===");
assert.equal(bj("2026-01-15", "09:00", "America/New_York"), "2026-01-15 22:00"); ok("纽约 UTC-5，同日");
assert.equal(bj("2026-01-15", "09:00", "America/Chicago"), "2026-01-15 23:00"); ok("芝加哥 UTC-6，同日");
assert.equal(bj("2026-01-15", "09:00", "America/Denver"), "2026-01-16 00:00"); ok("丹佛 UTC-7，跨日 00:00");
assert.equal(bj("2026-01-15", "09:00", "America/Los_Angeles"), "2026-01-16 01:00"); ok("洛杉矶 UTC-8，跨日 01:00");
assert.equal(bj("2026-01-15", "09:00", "America/Toronto"), "2026-01-15 22:00"); ok("多伦多同纽约");
assert.equal(bj("2026-01-15", "09:00", "America/Vancouver"), "2026-01-16 01:00"); ok("温哥华同洛杉矶");

console.log("=== 北美：夏令时（7 月） ===");
assert.equal(bj("2026-07-15", "09:00", "America/New_York"), "2026-07-15 21:00"); ok("纽约 UTC-4");
assert.equal(bj("2026-07-15", "09:00", "America/Los_Angeles"), "2026-07-16 00:00"); ok("洛杉矶 UTC-7，跨日");
assert.equal(bj("2026-07-15", "09:00", "America/Chicago"), "2026-07-15 22:00"); ok("芝加哥 UTC-5");
assert.equal(bj("2026-07-15", "09:00", "America/Denver"), "2026-07-15 23:00"); ok("丹佛 UTC-6");

console.log("=== 欧洲：冬令时 / 夏令时 ===");
assert.equal(bj("2026-01-15", "09:00", "Europe/London"), "2026-01-15 17:00"); ok("伦敦冬令时 UTC+0");
assert.equal(bj("2026-07-15", "09:00", "Europe/London"), "2026-07-15 16:00"); ok("伦敦夏令时 UTC+1");
assert.equal(bj("2026-01-15", "09:00", "Europe/Paris"), "2026-01-15 16:00"); ok("巴黎冬令时 UTC+1");
assert.equal(bj("2026-07-15", "09:00", "Europe/Paris"), "2026-07-15 15:00"); ok("巴黎夏令时 UTC+2");
assert.equal(bj("2026-01-15", "09:00", "Europe/Berlin"), "2026-01-15 16:00"); ok("柏林冬令时");
assert.equal(bj("2026-07-15", "09:00", "Europe/Berlin"), "2026-07-15 15:00"); ok("柏林夏令时");
assert.equal(bj("2026-01-15", "09:00", "Europe/Rome"), "2026-01-15 16:00"); ok("罗马冬令时");
assert.equal(bj("2026-01-15", "09:00", "Europe/Madrid"), "2026-01-15 16:00"); ok("马德里冬令时");
assert.equal(bj("2026-01-15", "09:00", "Europe/Amsterdam"), "2026-01-15 16:00"); ok("阿姆斯特丹冬令时");
assert.equal(bj("2026-01-15", "09:00", "Europe/Zurich"), "2026-01-15 16:00"); ok("苏黎世冬令时");
assert.equal(bj("2026-07-15", "09:00", "Europe/Stockholm"), "2026-07-15 15:00"); ok("斯德哥尔摩夏令时");

console.log("=== 夏令时边界：不存在时间（春季跳时） ===");
let r = TZ.wallToUtc("2026-03-08", "02:30", "America/New_York");
assert.equal(r.nonexistent, true); ok("美国 2026-03-08 02:30 纽约不存在");
r = TZ.wallToUtc("2026-03-08", "01:30", "America/New_York");
assert.equal(r.nonexistent, false); ok("跳时前 01:30 正常");
r = TZ.wallToUtc("2026-03-08", "03:30", "America/New_York");
assert.equal(r.nonexistent, false); ok("跳时后 03:30 正常");
r = TZ.wallToUtc("2026-03-29", "01:30", "Europe/London");
assert.equal(r.nonexistent, true); ok("英国 2026-03-29 01:30 伦敦不存在");
r = TZ.wallToUtc("2026-03-29", "02:30", "Europe/Paris");
assert.equal(r.nonexistent, true); ok("欧洲大陆 2026-03-29 02:30 巴黎不存在");

console.log("=== 夏令时边界：重复时间（秋季回拨，取较早一次） ===");
r = TZ.wallToUtc("2026-11-01", "01:30", "America/New_York");
assert.equal(r.nonexistent, false);
assert.equal(r.ambiguous, true);
assert.equal(r.utc, "2026-11-01T05:30:00.000Z"); ok("美国 2026-11-01 01:30 重复，取 EDT（UTC-4）→ 北京 13:30");
r = TZ.wallToUtc("2026-10-25", "01:30", "Europe/London");
assert.equal(r.ambiguous, true);
assert.equal(r.utc, "2026-10-25T00:30:00.000Z"); ok("英国 2026-10-25 01:30 重复，取 BST（UTC+1）");
r = TZ.wallToUtc("2026-10-25", "02:30", "Europe/Berlin");
assert.equal(r.ambiguous, true);
assert.equal(r.utc, "2026-10-25T00:30:00.000Z"); ok("柏林 2026-10-25 02:30 重复，取 CEST（UTC+2）");

console.log("=== 跨日转换 ===");
assert.equal(bj("2026-01-15", "18:00", "America/Los_Angeles"), "2026-01-16 10:00"); ok("洛杉矶傍晚 → 北京次日上午");
assert.equal(bj("2026-01-15", "23:30", "Europe/London"), "2026-01-16 07:30"); ok("伦敦深夜 → 北京次日早晨");
assert.equal(bj("2026-12-31", "20:00", "America/New_York"), "2027-01-01 09:00"); ok("纽约跨年 → 北京元旦");

console.log("=== 往返一致性与北京日历工具 ===");
for (const [d, t, z] of [["2026-03-08", "09:30", "America/New_York"], ["2026-10-25", "09:00", "Europe/Paris"], ["2026-06-01", "12:00", "America/Denver"]]) {
  const conv = TZ.wallToUtc(d, t, z);
  const back = TZ.utcToWall(conv.utc, z);
  assert.equal(back.date + " " + back.time, d + " " + t);
}
ok("当地→UTC→当地往返一致");
assert.equal(TZ.beijingDayStartUtc("2026-12-07"), "2026-12-06T16:00:00.000Z"); ok("北京日起点换算");
assert.equal(TZ.addDays("2026-12-31", 1), "2027-01-01"); ok("日期加天跨年");
assert.equal(TZ.utcToBeijing("2026-12-06T16:00:00.000Z").date, "2026-12-07"); ok("UTC→北京日期");
assert.equal(TZ.cityLabel("new_york"), "美国 · 纽约"); ok("城市标签");
assert.equal(Object.keys(TZ.MARKET_CITY_MAP).length, 15); ok("15 个目标市场城市");

console.log(`\n全部通过：${passed} 项`);
