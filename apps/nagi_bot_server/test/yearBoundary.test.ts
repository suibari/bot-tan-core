import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adventYear,
  anniversaryCardNumber,
  SLOT_NAGI_REGISTERED_DAY,
} from "@bsky-affirmative-bot/shared-configs";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/unused";
const { isAdventWorkerSeason } = await import("../src/NagiAdventWorker.js");
const { buildAnniversaryInput } = await import("../src/NagiCardCommentFeature.js");

const jst = (iso: string) => new Date(`${iso}+09:00`);

test("アドカレのワーカーは12月のうちだけ動き、参照年が前年の1月には動かない（#462）", () => {
  const active = (iso: string) => isAdventWorkerSeason(adventYear(jst(iso)), jst(iso));
  assert.equal(active("2026-12-01T00:00:00"), true);
  assert.equal(active("2026-12-31T23:59:59"), true);
  for (const at of ["2027-01-01T00:00:00", "2027-01-07T12:00:00", "2027-01-31T23:59:59"])
    assert.equal(active(at), false, at);
  // 次の回は、選出が始まる 11/30 23:00 より前から動いている。
  assert.equal(active("2027-02-01T00:00:00"), true);
  assert.equal(active("2027-11-30T23:00:00"), true);
});

test("登録記念日の年数は、元日の朝（UTC では前年）に登録した人でも1年多くならない", () => {
  const years = (joined: string) =>
    buildAnniversaryInput(anniversaryCardNumber(2028, SLOT_NAGI_REGISTERED_DAY), null, jst(joined))
      ?.yearsSinceJoined;
  assert.equal(years("2027-01-01T04:00:00"), 1);
  assert.equal(years("2027-01-01T08:59:59"), 1);
  assert.equal(years("2027-01-01T09:00:00"), 1);
  // 4:00 より前はカードの日付では大晦日。記念日も 12/31 に祝う。
  assert.equal(years("2027-01-01T03:59:59"), 2);
});
