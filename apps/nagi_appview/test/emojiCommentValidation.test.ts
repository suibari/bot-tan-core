import assert from "node:assert/strict";
import test from "node:test";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { validateRecord } from "../src/ingest/validateRecord.js";

const SUBJECT = "at://did:plc:maker/blue.moji.collection.item/neko";
const valid = {
  $type: NAGI.emojiExplanationComment,
  subject: SUBJECT,
  text: "かわいい",
  langs: ["ja"],
  createdAt: "2026-12-22T00:00:00.000Z",
};

test("えもじずかんのコメントは形だけを見る", () => {
  assert.equal(validateRecord(NAGI.emojiExplanationComment, valid), true);
  // 150書記素を超えた・空白だけの本文は取り込んで表示しない（形としては受け付ける）。
  assert.equal(
    validateRecord(NAGI.emojiExplanationComment, { ...valid, text: "あ".repeat(151) }),
    true,
  );
  assert.equal(validateRecord(NAGI.emojiExplanationComment, { ...valid, text: "  " }), true);
  assert.equal(validateRecord(NAGI.emojiExplanationComment, { ...valid, langs: undefined }), true);
});

test("subject が絵文字の URI でない・バイト数の上限を超える・時刻が無いものは受け付けない", () => {
  for (const record of [
    { ...valid, subject: "at://did:plc:maker/com.suibari.nagi.post/abc" },
    { ...valid, subject: `${SUBJECT}/extra` },
    { ...valid, subject: undefined },
    { ...valid, text: 1 },
    { ...valid, text: "a".repeat(1501) },
    { ...valid, langs: ["ja", "en", "fr", "de"] },
    { ...valid, createdAt: "yesterday" },
  ])
    assert.equal(validateRecord(NAGI.emojiExplanationComment, record), false, JSON.stringify(record).slice(0, 80));
});
