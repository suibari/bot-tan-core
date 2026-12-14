import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUZZWORD_MAX_CANDIDATES,
  buzzwordExcerpt,
  extractBuzzwordTerms,
  isNegativeTerm,
  pickBuzzwordCandidates,
  type WrappedPostInput,
  type WrappedWeek,
} from "../src/index.js";

const post = (text: string, valence: number | null, iso: string): WrappedPostInput => ({
  text,
  valence,
  createdAt: new Date(iso),
});

const base = { timeZone: "Asia/Tokyo", japanese: true, weeks: [] as WrappedWeek[] };

test("ポジティブな投稿でよく使った言葉を、出てきた投稿の多い順に拾う（SEASON-18）", () => {
  const posts = [
    post("カレー作った！おいしい", 3, "2026-03-01T12:00:00+09:00"),
    post("今日もカレー。カレーカレー", 2, "2026-04-01T12:00:00+09:00"),
    post("カレーの日", 1, "2026-05-01T12:00:00+09:00"),
    post("散歩たのしい", 2, "2026-06-01T07:00:00+09:00"),
    post("散歩してきた", 2, "2026-06-02T07:00:00+09:00"),
    post("散歩日和", 3, "2026-06-03T07:00:00+09:00"),
    post("散歩でねこ", 3, "2026-06-04T07:00:00+09:00"),
  ];
  const { candidates } = pickBuzzwordCandidates({ ...base, posts });
  assert.deepEqual(
    candidates.map((c) => c.term),
    ["散歩", "カレー"],
  );
  // 同じ投稿で何度使っても1回。
  assert.equal(candidates[1].excerpts.length, 3);
  assert.deepEqual(candidates[0].months, [6]);
  assert.equal(candidates[0].timeOfDay, "morning");
  assert.deepEqual(candidates[1].months, [3, 4, 5]);
});

test("ポジティブな投稿が少なすぎれば候補を出さない", () => {
  const posts = [
    post("カレー", 3, "2026-03-01T12:00:00+09:00"),
    post("カレー", 3, "2026-03-02T12:00:00+09:00"),
    post("カレー", 3, "2026-03-03T12:00:00+09:00"),
    post("カレー", 3, "2026-03-04T12:00:00+09:00"),
    post("カレー", null, "2026-03-05T12:00:00+09:00"),
    post("カレー", -2, "2026-03-06T12:00:00+09:00"),
  ];
  assert.deepEqual(pickBuzzwordCandidates({ ...base, posts }).candidates, []);
});

test("気分が読めない・マイナスの投稿だけの言葉は候補にしない", () => {
  const posts = [
    ...Array.from({ length: 5 }, (_, i) => post(`散歩${i}`, 2, `2026-06-0${i + 1}T07:00:00+09:00`)),
    ...Array.from({ length: 6 }, (_, i) => post("会議", null, `2026-07-0${i + 1}T10:00:00+09:00`)),
  ];
  assert.equal(
    pickBuzzwordCandidates({ ...base, posts }).candidates.some((c) => c.term === "会議"),
    false,
  );
});

test("マイナスの投稿でもよく使う言葉は外す", () => {
  const posts = [
    ...Array.from({ length: 4 }, (_, i) => post("仕事おわった", 2, `2026-06-0${i + 1}T20:00:00+09:00`)),
    ...Array.from({ length: 2 }, (_, i) => post("仕事きつい", -3, `2026-07-0${i + 1}T20:00:00+09:00`)),
    ...Array.from({ length: 3 }, (_, i) => post("ねこかわいい", 3, `2026-08-0${i + 1}T20:00:00+09:00`)),
  ];
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  assert.equal(terms.includes("仕事"), false);
  assert.equal(terms.includes("かわいい"), true);
});

test("つらい週によく使っていた言葉は、その投稿がポジティブでも外す", () => {
  // 2026-02-02 の週は中央値 -2 のつらい週。
  const weeks: WrappedWeek[] = [{ start: "2026-02-02", median: -2, q1: -3, q3: 1 }];
  const posts = [
    post("ココア飲んだ", 1, "2026-02-03T22:00:00+09:00"),
    post("ココアあったかい", 1, "2026-02-04T22:00:00+09:00"),
    post("ココアで一息", 2, "2026-03-10T22:00:00+09:00"),
    post("ねこかわいい", 3, "2026-05-01T20:00:00+09:00"),
    post("ねこかわいい", 3, "2026-05-02T20:00:00+09:00"),
  ];
  const terms = pickBuzzwordCandidates({ ...base, weeks, posts }).candidates.map((c) => c.term);
  assert.equal(terms.includes("ココア"), false);
  assert.equal(terms.includes("かわいい"), false); // 2件しかない
});

test("否定的な言葉そのものは気分によらず外す", () => {
  assert.equal(isNegativeTerm("疲れた"), true);
  assert.equal(isNegativeTerm("しんどい"), true);
  assert.equal(isNegativeTerm("tired"), true);
  assert.equal(isNegativeTerm("カレー"), false);
  assert.equal(isNegativeTerm("ご機嫌"), false);
  const posts = Array.from({ length: 6 }, (_, i) => post("疲れたけど楽しかった", 2, `2026-06-0${i + 1}T20:00:00+09:00`));
  const terms = pickBuzzwordCandidates({ ...base, posts }).candidates.map((c) => c.term);
  assert.equal(terms.includes("疲れた"), false);
});

test("候補は上限まで", () => {
  const words = "カレー 散歩 映画 音楽 読書 旅行 写真 料理 珈琲 紅茶 公園 図書館 自転車 温泉 花火 紅葉 桜 雪景色 海辺 山登り".split(" ");
  const posts = Array.from({ length: 5 }, (_, i) =>
    post(words.join(" "), 2, `2026-06-0${i + 1}T20:00:00+09:00`),
  );
  assert.equal(pickBuzzwordCandidates({ ...base, posts }).candidates.length, BUZZWORD_MAX_CANDIDATES);
});

test("抜粋は言葉の前後を切り出し、URLとメンションを除く", () => {
  const long = `${"あ".repeat(80)}カレーを作った${"い".repeat(80)} https://example.com @someone.bsky.social`;
  const excerpt = buzzwordExcerpt(long, "カレー");
  assert.match(excerpt, /^…あ+カレーを作ったい+…$/);
  assert.equal(excerpt.includes("example.com"), false);
  assert.equal(buzzwordExcerpt("Coffee time", "coffee"), "Coffee time");
});

test("続けて書かれたカタカナの語は1つの言葉にする", () => {
  assert.deepEqual(extractBuzzwordTerms("MGSDのガンダム！ポケモンカードゲーム楽しい"), [
    "mgsd",
    "ガンダム",
    "ポケモンカードゲーム",
    "楽しい",
  ]);
  assert.equal(extractBuzzwordTerms("ガンダムかっこいい").includes("ガンダム"), true);
  assert.equal(extractBuzzwordTerms("ガンダムかっこいい").includes("ガン"), false);
  assert.equal(extractBuzzwordTerms("音楽プレーヤー").includes("プレーヤー"), true);
});
