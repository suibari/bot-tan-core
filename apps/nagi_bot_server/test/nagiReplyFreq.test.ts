import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
const { toNagiReplyFreq } = await import("../src/nagiReplyFreq.js");

test("返信確率が未設定・不正なら100として扱う", () => {
  assert.equal(toNagiReplyFreq(50), 50);
  assert.equal(toNagiReplyFreq(0), 0);
  assert.equal(toNagiReplyFreq(null), 100);
  assert.equal(toNagiReplyFreq(undefined), 100);
  assert.equal(toNagiReplyFreq("x"), 100);
});
