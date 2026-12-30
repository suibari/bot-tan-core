import assert from "node:assert/strict";
import test from "node:test";
import { getJapaneseHolidayName, getSchoolBreakName, isJapaneseDayOff, isSchoolDayOff } from "../src/util/jpHolidays.js";

const name = (iso: string) => {
  const [year, month, date] = iso.split("-").map(Number);
  return getJapaneseHolidayName(year, month, date);
};
const dayOff = (iso: string) => {
  const [year, month, date] = iso.split("-").map(Number);
  return isJapaneseDayOff(year, month, date);
};

test("固定日・ハッピーマンデー・春分秋分を祝日にする", () => {
  assert.equal(name("2026-01-01"), "元日");
  assert.equal(name("2026-01-12"), "成人の日");
  assert.equal(name("2026-03-20"), "春分の日");
  assert.equal(name("2026-07-20"), "海の日");
  assert.equal(name("2026-09-21"), "敬老の日");
  assert.equal(name("2026-09-23"), "秋分の日");
  assert.equal(name("2026-10-12"), "スポーツの日");
  assert.equal(name("2026-11-23"), "勤労感謝の日");
});

test("日曜の祝日の翌日は振替休日", () => {
  // 2026-05-03（憲法記念日）は日曜。5/4・5/5 も祝日なので、振替は 5/6 まで押し出される。
  assert.equal(name("2026-05-06"), "振替休日");
  // 2027 年は 5/3 が月曜で日曜の祝日が無いので、5/6 は平日のまま。
  assert.equal(name("2027-05-06"), undefined);
  // 2027-03-21（春分の日）は日曜 → 3/22 が振替。
  assert.equal(name("2027-03-22"), "振替休日");
});

test("祝日に挟まれた平日は国民の休日", () => {
  assert.equal(name("2026-09-22"), "国民の休日");
});

test("祝日でない平日は undefined、土日は休日", () => {
  assert.equal(name("2026-09-29"), undefined);
  assert.equal(dayOff("2026-09-29"), false);
  assert.equal(dayOff("2026-09-26"), true);
  assert.equal(dayOff("2026-09-27"), true);
  assert.equal(dayOff("2026-09-21"), true);
});

const schoolBreak = (iso: string) => {
  const [, month, date] = iso.split("-").map(Number);
  return getSchoolBreakName(month, date);
};
const schoolOff = (iso: string) => {
  const [year, month, date] = iso.split("-").map(Number);
  return isSchoolDayOff(year, month, date);
};

test("長期休暇は両端の日を含み、その前後の日は含まない", () => {
  for (const [name, before, first, last, after] of [
    ["冬休み", "2026-12-24", "2026-12-25", "2027-01-07", "2027-01-08"],
    ["春休み", "2026-03-25", "2026-03-26", "2026-04-06", "2026-04-07"],
    ["夏休み", "2026-07-20", "2026-07-21", "2026-08-31", "2026-09-01"],
  ]) {
    assert.equal(schoolBreak(before), undefined, before);
    assert.equal(schoolBreak(first), name, first);
    assert.equal(schoolBreak(last), name, last);
    assert.equal(schoolBreak(after), undefined, after);
  }
  // 年をまたぐ両側
  assert.equal(schoolBreak("2026-12-31"), "冬休み");
  assert.equal(schoolBreak("2027-01-01"), "冬休み");
  // 月の途中が抜けたり、ほかの月へはみ出したりしない
  assert.equal(schoolBreak("2026-03-31"), "春休み");
  assert.equal(schoolBreak("2026-08-01"), "夏休み");
  assert.equal(schoolBreak("2026-06-30"), undefined);
});

test("長期休暇の平日は学校が休み。期間外の平日は登校日で、祝日判定は変わらない", () => {
  for (const iso of ["2026-12-25", "2026-12-29", "2027-01-07", "2026-03-26", "2026-04-06", "2026-07-21", "2026-08-31"]) {
    assert.equal(schoolOff(iso), true, iso);
    assert.equal(dayOff(iso), false, iso);
  }
  for (const iso of ["2026-12-24", "2027-01-08", "2026-03-25", "2026-04-07", "2026-07-17", "2026-09-01"]) {
    assert.equal(schoolOff(iso), false, iso);
  }
  // 期間外の土日・祝日は従来どおり休み
  assert.equal(schoolOff("2026-09-26"), true);
  assert.equal(schoolOff("2026-09-22"), true);
});
