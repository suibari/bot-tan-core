import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { EMOJI_EXPLANATION_RKEY_LENGTH, emojiExplanationRkey } from "../emojiExplanation.js";

const URI = "at://did:plc:abc/blue.moji.collection.item/happy";

test("rkey は絵文字の URI から決まり、26文字の小文字 base32 になる", () => {
  const rkey = emojiExplanationRkey(URI);
  assert.equal(rkey, emojiExplanationRkey(URI));
  assert.equal(rkey.length, EMOJI_EXPLANATION_RKEY_LENGTH);
  assert.match(rkey, /^[a-z2-7]{26}$/);
  assert.notEqual(rkey, emojiExplanationRkey("at://did:plc:xyz/blue.moji.collection.item/happy"));
});

test("base32 は RFC 4648 どおり（既知のベクトル）", () => {
  // sha256 のビット列を5ビットずつ区切って数える、素朴な実装と一致すること。
  const digest = createHash("sha256").update(URI, "utf8").digest();
  const expected = Buffer.from(digest)
    .toString("hex")
    .match(/../g)!
    .map((hex) => parseInt(hex, 16).toString(2).padStart(8, "0"))
    .join("")
    .slice(0, 130)
    .match(/.{5}/g)!
    .map((bits) => "abcdefghijklmnopqrstuvwxyz234567"[parseInt(bits, 2)])
    .join("");
  assert.equal(emojiExplanationRkey(URI), expected);
});

test("did:web の % を含む URI でも rkey に使える文字だけになる", () => {
  assert.match(emojiExplanationRkey("at://did:web:example.com%3A8080/blue.moji.collection.item/x"), /^[a-z2-7]{26}$/);
});
