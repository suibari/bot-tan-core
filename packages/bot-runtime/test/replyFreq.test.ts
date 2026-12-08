import assert from "node:assert/strict";
import test from "node:test";
import { isJudgeByFreq, normalizeReplyFreq, replyFreqRoll } from "../src/replyFreq.js";

test("返信確率0%は常に見送り、100%は常に対象", () => {
  for (const roll of [0, 0.25, 0.5, 0.999999]) {
    assert.equal(isJudgeByFreq(0, roll), false);
    assert.equal(isJudgeByFreq(100, roll), true);
  }
});

test("境界値: roll*100 が確率ちょうどなら見送り、未満なら対象（Bluesky と同じ式）", () => {
  assert.equal(isJudgeByFreq(50, 0.5), false);
  assert.equal(isJudgeByFreq(50, 0.4999), true);
  assert.equal(isJudgeByFreq(1, 0), true);
  assert.equal(isJudgeByFreq(1, 0.01), false);
  assert.equal(isJudgeByFreq(99, 0.98999), true);
  assert.equal(isJudgeByFreq(99, 0.99), false);
});

test("範囲外の確率は投げる", () => {
  assert.throws(() => isJudgeByFreq(-1, 0));
  assert.throws(() => isJudgeByFreq(101, 0));
});

test("roll を省けば Math.random を使う", () => {
  assert.equal(typeof isJudgeByFreq(50), "boolean");
});

test("未設定・不正な返信確率は100、範囲外は丸める", () => {
  assert.equal(normalizeReplyFreq(null), 100);
  assert.equal(normalizeReplyFreq(undefined), 100);
  assert.equal(normalizeReplyFreq("abc"), 100);
  assert.equal(normalizeReplyFreq(50), 50);
  assert.equal(normalizeReplyFreq("30"), 30);
  assert.equal(normalizeReplyFreq(0), 0);
  assert.equal(normalizeReplyFreq(150), 100);
  assert.equal(normalizeReplyFreq(-5), 0);
});

test("URI 由来の乱数は [0,1) に収まり、同じ URI なら同じ値", () => {
  for (let i = 0; i < 200; i++) {
    const uri = `at://did:plc:user/app.suibari.nagi.post/${i}`;
    const roll = replyFreqRoll(uri);
    assert.ok(roll >= 0 && roll < 1);
    assert.equal(replyFreqRoll(uri), roll);
  }
  assert.notEqual(replyFreqRoll("at://a/b/1"), replyFreqRoll("at://a/b/2"));
});
