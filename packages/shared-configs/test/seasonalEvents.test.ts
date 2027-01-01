import assert from "node:assert/strict";
import { test } from "node:test";
import { adventYear } from "../src/adventCalendar.js";
import {
  isHatsunagiMenuSeason,
  isOmikujiDrawSeason,
  isWrappedTabSeason,
  omikujiRowCount,
  omikujiYear,
  wrappedSnapshotAt,
  wrappedYear,
} from "../src/seasonalEvents.js";
import {
  computeWrappedStats,
  extractCustomEmojis,
  extractUnicodeEmojis,
  extractWords,
  rankInteractionTargets,
} from "../src/wrappedStats.js";

const jst = (iso: string) => new Date(`${iso}+09:00`);

test("ふりかえりは 12/25 24:00 JST で固定し、タブは 12/26〜1/31", () => {
  assert.equal(wrappedSnapshotAt(2026).toISOString(), "2026-12-25T15:00:00.000Z");
  assert.equal(isWrappedTabSeason(jst("2026-12-25T23:59:59")), false);
  assert.equal(isWrappedTabSeason(jst("2026-12-26T00:00:00")), true);
  assert.equal(isWrappedTabSeason(jst("2027-01-31T23:59:59")), true);
  assert.equal(isWrappedTabSeason(jst("2027-02-01T00:00:00")), false);
  assert.equal(wrappedYear(jst("2027-01-10T12:00:00")), 2026);
});

test("初凪は 1/1〜1/7 に引けて、メニューは 1/15 まで", () => {
  assert.equal(isOmikujiDrawSeason(jst("2026-12-31T23:59:59")), false);
  assert.equal(isOmikujiDrawSeason(jst("2027-01-01T00:00:00")), true);
  assert.equal(isOmikujiDrawSeason(jst("2027-01-08T00:00:00")), false);
  assert.equal(isHatsunagiMenuSeason(jst("2027-01-15T23:59:59")), true);
  assert.equal(isHatsunagiMenuSeason(jst("2027-01-16T00:00:00")), false);
});

// 季節イベントを足したら列を足す（AGENTS.md「季節イベントの参照年」）。境界の直前と直後を必ず並べる。
test("参照年の境界：12月のイベントは1月のうち前年、初凪は暦年（SEASON-01・06・08、#462）", () => {
  const table: Array<[at: string, advent: number, wrapped: number, hatsunagi: number]> = [
    ["2026-11-30T23:59:59", 2026, 2026, 2026],
    ["2026-12-01T00:00:00", 2026, 2026, 2026],
    ["2026-12-31T23:59:59", 2026, 2026, 2026],
    ["2027-01-01T00:00:00", 2026, 2026, 2027],
    // UTC でも年が明ける時刻。
    ["2027-01-01T09:00:00", 2026, 2026, 2027],
    ["2027-01-07T23:59:59", 2026, 2026, 2027],
    ["2027-01-08T00:00:00", 2026, 2026, 2027],
    ["2027-01-31T23:59:59", 2026, 2026, 2027],
    ["2027-02-01T00:00:00", 2027, 2027, 2027],
    ["2027-12-01T00:00:00", 2027, 2027, 2027],
  ];
  for (const [at, ...years] of table)
    assert.deepEqual([adventYear(jst(at)), wrappedYear(jst(at)), omikujiYear(jst(at))], years, at);
});

test("紐は3段から始まり、すべて埋まると1段足す", () => {
  assert.equal(omikujiRowCount(0), 3);
  assert.equal(omikujiRowCount(23), 3);
  assert.equal(omikujiRowCount(24), 4);
  assert.equal(omikujiRowCount(32), 5);
});

test("言葉は機能語・URL・メンション・タグを除く", () => {
  const words = extractWords("今日はカレーを作った！ https://example.com #ごはん @alice.bsky.social とても美味しかった");
  assert.ok(words.includes("カレー"));
  assert.ok(!words.some((w) => w.includes("example")));
  assert.ok(!words.includes("ごはん"));
  assert.ok(!words.includes("は"));
});

test("絵文字は書記素で数え、肌の色と文字表示の記号は分けない", () => {
  assert.deepEqual(extractUnicodeEmojis("よかった🎉🎉👍🏽 ©"), ["🎉", "🎉", "👍"]);
  // 絵文字として書かれた ☀️ は異体字セレクタ付きで数え（白黒の文字にならない）、素の ☀ は文字として数えない。
  assert.deepEqual(extractUnicodeEmojis("☀️と☀"), ["☀\uFE0F"]);
  assert.deepEqual(
    extractCustomEmojis([
      { features: [{ $type: "com.suibari.nagi.richtext#bluemoji", name: "neko", ref: { uri: "at://did:plc:a/blue.moji.collection.item/neko" } }] },
    ]),
    [{ emoji: ":neko:", emojiUri: "at://did:plc:a/blue.moji.collection.item/neko" }],
  );
});

test("送ったリアクションは投稿の絵文字と同じ順位にまとめ、時間帯には使わない", () => {
  const stats = computeWrappedStats({
    posts: [
      { text: "うれしい🎉", createdAt: jst("2026-03-02T21:30:00"), valence: 3 },
      { text: "ねむい", createdAt: jst("2026-03-03T21:10:00"), valence: -1 },
    ],
    reactions: [{ emoji: "🎉", emojiUri: null }, { emoji: "🙏", emojiUri: null }],
    timeZone: "Asia/Tokyo",
    from: "2026-03-01",
    to: "2026-03-08",
  });
  assert.equal(stats.hours[21], 2);
  // 3/2 は月曜、3/3 は火曜。
  assert.deepEqual(stats.weekdays, [1, 1, 0, 0, 0, 0, 0]);
  assert.equal(stats.hours.reduce((a, b) => a + b, 0), 2);
  assert.deepEqual(stats.emojis[0], { emoji: "🎉", count: 2 });
  const week = stats.weeks.find((w) => w.start === "2026-03-02");
  assert.equal(week?.median, 1);
  assert.equal(stats.weeks[0].start, "2026-02-23");
  assert.equal(stats.weeks[0].median, undefined);
});

test("よく関わった人は回数の多い順、同数なら最後に関わった順で、自分は数えない（SEASON-05）", () => {
  const events = [
    { targetDid: "did:plc:bob", at: jst("2026-03-01T10:00:00") },
    { targetDid: "did:plc:bob", at: jst("2026-03-02T10:00:00") },
    { targetDid: "did:plc:carol", at: jst("2026-03-01T10:00:00") },
    { targetDid: "did:plc:dave", at: jst("2026-03-05T10:00:00") },
    { targetDid: "did:plc:me", at: jst("2026-03-06T10:00:00") },
  ];
  assert.deepEqual(
    rankInteractionTargets(events, "did:plc:me", 10).map(({ did, count }) => [did, count]),
    [["did:plc:bob", 2], ["did:plc:dave", 1], ["did:plc:carol", 1]],
  );
  const stats = computeWrappedStats({
    posts: [],
    reactions: [],
    interactions: Array.from({ length: 40 }, (_, i) => ({ targetDid: `did:plc:u${i}`, at: jst("2026-03-01T10:00:00") })),
    selfDid: "did:plc:me",
    timeZone: "Asia/Tokyo",
    from: "2026-03-01",
    to: "2026-03-08",
  });
  assert.equal(stats.people?.length, 30);
  assert.deepEqual(stats.people?.[0], { did: "did:plc:u0", count: 1 });
});
