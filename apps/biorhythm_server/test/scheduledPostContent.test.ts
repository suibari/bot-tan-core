import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGoodNightPostTexts,
  buildWhimsicalPostTexts,
  getNagiThreadUrl,
  getBlueskyPostUrl,
  selectGoodNightLearnedTerms,
  summarizeQuestionAnswers,
} from "../src/scheduledPostContent.js";

test("本文にニュースURLを足さない（Nagiは引用、Blueskyはリンクカードで見せる）", () => {
  const result = buildWhimsicalPostTexts({
    textJa: "うれしいニュースだよ",
    textEn: "Here is some happy news",
    moodSong: "MyMoodSong:\nSong - Artist\nhttps://youtube.example/song",
  });

  const expectedJa = "うれしいニュースだよ\n\nMyMoodSong:\nSong - Artist\nhttps://youtube.example/song";
  assert.equal(result.nagiJa, expectedJa);
  assert.equal(result.nagiEn, "Here is some happy news\n\nMyMoodSong:\nSong - Artist\nhttps://youtube.example/song");
});

test("曲を確認できなければMyMoodSongを省略し、ニュースURLも増やさない", () => {
  const result = buildWhimsicalPostTexts({
    textJa: "今日はのんびりだよ",
    textEn: "Taking it easy today",
  });

  assert.equal(result.nagiJa, "今日はのんびりだよ");
  assert.doesNotMatch(result.nagiJa, /MyMoodSong|Not found/);
  assert.equal(result.nagiEn, "Taking it easy today");
});

test("おやすみ本文は出来事だけ。紹介元のURLは足さない", () => {
  const result = buildGoodNightPostTexts({
    textJa: "今日もありがとう。おやすみー！",
    textEn: "Thank you for today. Good night!",
  });

  assert.equal("bskyVideoComment" in result, false);
  assert.equal(result.nagiJa, "今日もありがとう。おやすみー！");
  assert.equal(result.nagiEn, "Thank you for today. Good night!");
});


test("不正なAT URIからNagiスレッドURLを作らない", () => {
  assert.equal(
    getNagiThreadUrl("at://did:plc:example/app.bsky.feed.post/rkey"),
    undefined,
  );
  assert.equal(getNagiThreadUrl("https://example.com/post"), undefined);
});

test("今日覚えた言葉は件数と日本語文字数の両方で絞る", () => {
  const selected = selectGoodNightLearnedTerms([
    { label: "葬送のフリーレン" },
    { label: "ぬいぐるみ" },
    { label: "ブルアカ" },
    { label: "4件目" },
  ]);

  assert.deepEqual(selected.map((term) => term.label), [
    "葬送のフリーレン",
    "ぬいぐるみ",
    "ブルアカ",
  ]);
});

test("長い言葉は飛ばして後続を拾い、日本語文字数の上限は超えない", () => {
  // 1件目だけで textEn の日本語混入ガードを埋め切る長さ。ここで打ち切ると
  // 「今日は何も覚えなかった」になってしまう。
  const selected = selectGoodNightLearnedTerms([
    { label: "とても長い名前のついた架空の作品タイトルその一" },
    { label: "ブルアカ" },
  ]);

  assert.deepEqual(selected.map((term) => term.label), ["ブルアカ"]);
});

test("候補が無ければ空のまま返す", () => {
  assert.deepEqual(selectGoodNightLearnedTerms([]), []);
});

test("Bluesky投稿URLはDIDを使い、別collectionや不正なURIを拒否する", () => {
  assert.equal(getBlueskyPostUrl("at://did:web:example.com/app.bsky.feed.post/abc"),
    "https://bsky.app/profile/did:web:example.com/post/abc");
  for (const uri of ["https://example.com/post", "at://did:plc:example/com.suibari.nagi.post/abc",
    "at://did:plc:example/app.bsky.feed.post/", "at://did:plc:example/app.bsky.feed.post/abc/extra"]) {
    assert.equal(getBlueskyPostUrl(uri), undefined);
  }
});

test("朝の質問の答えは同じものを数にまとめ、多い順に絞る", () => {
  const result = summarizeQuestionAnswers("猫派？ 犬派？", [
    "猫派", "犬派", "猫派", " 猫派 ", "両方派",
    "https://example.com", "@someone", "改行\nあり", "あ".repeat(21), 42, "",
  ]);
  assert.deepEqual(result, {
    theme: "猫派？ 犬派？",
    answers: [
      { summary: "猫派", count: 3 },
      { summary: "犬派", count: 1 },
      { summary: "両方派", count: 1 },
    ],
  });
});

test("答えが無い日・質問が無い日は触れない", () => {
  assert.equal(summarizeQuestionAnswers("猫派？ 犬派？", []), undefined);
  assert.equal(summarizeQuestionAnswers("猫派？ 犬派？", ["https://example.com"]), undefined);
  assert.equal(summarizeQuestionAnswers(null, ["猫派"]), undefined);
  assert.equal(summarizeQuestionAnswers("猫派？ 犬派？", null), undefined);
  // つらい答えは材料に入れない。それしか無ければ、質問コーナーに触れない（#366）。
  assert.deepEqual(summarizeQuestionAnswers("今年の漢字は？", ["休", "うつ病で休職", "休"])?.answers, [{ summary: "休", count: 2 }]);
  assert.equal(summarizeQuestionAnswers("今年の漢字は？", ["うつ病で休職"]), undefined);
});
