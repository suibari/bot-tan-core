import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeMisskeyText } from "../src/misskeyText.js";

test("第三者のメンションを無効にする", () => {
  assert.equal(sanitizeMisskeyText("@bob さんもすごい"), "＠bob さんもすごい");
  assert.equal(sanitizeMisskeyText("ね @bob@example.com"), "ね ＠bob@example.com");
});

test("メールアドレス風の @ はそのまま", () => {
  assert.equal(sanitizeMisskeyText("me@example.com"), "me@example.com");
});

test("ハッシュタグを無効にする", () => {
  assert.equal(sanitizeMisskeyText("#ケーキ 最高"), "＃ケーキ 最高");
  assert.equal(sanitizeMisskeyText("すごい #tag"), "すごい ＃tag");
  assert.equal(sanitizeMisskeyText("C# と &#123;"), "C# と &#123;");
});

test("MFM 関数を無効にする", () => {
  assert.equal(sanitizeMisskeyText("$[x2 でかい]"), "$​[x2 でかい]");
});

test("普通の文は変えない", () => {
  const text = "今日もえらい！がんばったね✨";
  assert.equal(sanitizeMisskeyText(text), text);
});

test("定期ポスト用はハッシュタグを残し、メンションと MFM は無効にする", () => {
  assert.equal(
    sanitizeMisskeyText("おはよう @bob $[x2 ね]\n\n#全肯定質問コーナー #BottansQuestion", { keepHashtags: true }),
    "おはよう ＠bob $\u200b[x2 ね]\n\n#全肯定質問コーナー #BottansQuestion",
  );
});
