import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
const { toNagiReplyLength } = await import("../src/nagiReplyLength.js");

test("返事の長さが未設定・不正なら normal として扱う", () => {
  assert.equal(toNagiReplyLength("short"), "short");
  assert.equal(toNagiReplyLength("long"), "long");
  assert.equal(toNagiReplyLength(null), "normal");
  assert.equal(toNagiReplyLength(undefined), "normal");
  assert.equal(toNagiReplyLength("medium"), "normal");
});
