import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  EMOJI_COMMENT_MAX_BYTES,
  EMOJI_COMMENT_MAX_GRAPHEMES,
  EMOJI_COMMENT_TEXT_CASES,
  countEmojiCommentGraphemes,
  emojiCommentTextStatus,
  normalizeEmojiCommentText,
} from "../index.js";

for (const testCase of EMOJI_COMMENT_TEXT_CASES) {
  test(`共通ケース: ${testCase.name}`, () => {
    assert.equal(countEmojiCommentGraphemes(testCase.text), testCase.graphemes);
    const status = emojiCommentTextStatus(testCase.text);
    assert.equal(status.graphemes, testCase.graphemes);
    assert.equal(status.ok, testCase.ok);
    assert.equal(status.reason, testCase.reason);
  });
}

test("共通ケースは 150/151 の境目と各理由をすべて含む", () => {
  const counts = new Set(EMOJI_COMMENT_TEXT_CASES.map((c) => c.graphemes));
  assert.ok(counts.has(EMOJI_COMMENT_MAX_GRAPHEMES));
  assert.ok(counts.has(EMOJI_COMMENT_MAX_GRAPHEMES + 1));
  const reasons = new Set(EMOJI_COMMENT_TEXT_CASES.map((c) => c.reason));
  for (const reason of ["empty", "tooLong", "tooManyBytes", undefined])
    assert.ok(reasons.has(reason as never), `reason=${reason} のケースが無い`);
  const names = EMOJI_COMMENT_TEXT_CASES.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, "ケース名が重複している");
});

test("正規化は NFC と前後の空白だけで、途中は変えない", () => {
  assert.equal(normalizeEmojiCommentText(" é \n é "), "é \n é");
});

test("上限の値は Lexicon の maxGraphemes・maxLength と同じ", () => {
  const lexicon = JSON.parse(
    readFileSync(
      new URL("../../lexicons/com/suibari/nagi/emojiExplanationComment.json", import.meta.url),
      "utf8",
    ),
  );
  const text = lexicon.defs.main.record.properties.text;
  assert.equal(text.maxGraphemes, EMOJI_COMMENT_MAX_GRAPHEMES);
  assert.equal(text.maxLength, EMOJI_COMMENT_MAX_BYTES);
});
