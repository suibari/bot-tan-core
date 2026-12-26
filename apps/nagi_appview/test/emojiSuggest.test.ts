import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_APPVIEW_DID ??= "did:web:localhost";
process.env.NAGI_BOT_DID ??= "did:plc:testbot";

const {
  BLOG_OPENING_GRAPHEMES,
  EMOJI_SUGGEST_TEXT_GRAPHEMES,
  blogQueryText,
  draftQueryText,
  parseEmojiSuggestInput,
  postQueryText,
} = await import("../src/services/emojiSuggest.js");

const POST = "at://did:plc:alice/com.suibari.nagi.post/3abc";

test("text と uri はどちらか1つだけ受け付け、既定は8件・Unicode なし", () => {
  assert.deepEqual(parseEmojiSuggestInput({ text: "合格した！" }), {
    kind: "text",
    text: "合格した！",
    includeUnicode: false,
    limit: 8,
  });
  assert.deepEqual(parseEmojiSuggestInput({ uri: POST, includeUnicode: true, limit: 20 }), {
    kind: "uri",
    uri: POST,
    includeUnicode: true,
    limit: 20,
  });
  for (const body of [
    {},
    { text: "a", uri: POST },
    { text: 1 },
    { uri: "at://did:plc:alice/app.bsky.feed.post/3abc" },
    { uri: "https://nagi.example/post/3abc" },
    { uri: `${POST}/extra` },
    { text: "a", limit: 0 },
    { text: "a", limit: 21 },
    { text: "a", limit: 1.5 },
    { text: "a", includeUnicode: "yes" },
    { text: "あ".repeat(3_001) },
    null,
    [],
  ])
    assert.throws(() => parseEmojiSuggestInput(body), { status: 400 }, JSON.stringify(body));
});

test("書きかけは末尾側を、投稿は書き出しを使う", () => {
  const long = `${"前".repeat(EMOJI_SUGGEST_TEXT_GRAPHEMES)}${"後".repeat(EMOJI_SUGGEST_TEXT_GRAPHEMES)}`;
  assert.equal(draftQueryText(long), "後".repeat(EMOJI_SUGGEST_TEXT_GRAPHEMES));
  assert.equal(postQueryText(long), "前".repeat(EMOJI_SUGGEST_TEXT_GRAPHEMES));
  // 書記素で数える（合字の絵文字を途中で切らない）。
  assert.equal([...new Intl.Segmenter().segment(draftQueryText("👨‍👩‍👧".repeat(500)))].length, EMOJI_SUGGEST_TEXT_GRAPHEMES);
});

test("投稿の URL と改行は意味を持たないので外す", () => {
  assert.equal(postQueryText("見て！\n\nhttps://example.com/a?b=c すごい"), "見て！ すごい");
});

test("ブログはタイトルと本文の冒頭だけを、Markdown の記号を外して使う", () => {
  const body = `## はじめに\n\n**今日は** [合格発表](https://example.com) の日。\n\n![写真](https://img.example/a.png)\n\n${"続".repeat(1_000)}`;
  const text = blogQueryText(`# 試験に *合格* しました\n\n${body}`);
  const [title, opening] = text.split("\n");
  assert.equal(title, "試験に 合格 しました");
  assert.ok(opening.startsWith("はじめに 今日は 合格発表 の日。 写真 続"), opening);
  assert.equal([...new Intl.Segmenter().segment(opening)].length, BLOG_OPENING_GRAPHEMES);
  assert.ok(!text.includes("https://"));
  // 見出しの無い記事は冒頭だけ。
  assert.equal(blogQueryText("タイトルなし"), "タイトルなし");
});
