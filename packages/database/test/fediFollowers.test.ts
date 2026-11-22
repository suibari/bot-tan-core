import assert from "node:assert/strict";
import test, { after } from "node:test";
import { buildClaimFediReplySlotQuery, client } from "../src/index.js";

after(async () => {
  await client.end();
});

test("返信枠のクエリは params に Date インスタンスを残さない", () => {
  const { params } = buildClaimFediReplySlotQuery("misskey.io:abc", {
    now: new Date("2026-11-22T00:00:00.000Z"),
    intervalMs: 10 * 60 * 1000,
  }).toSQL();
  assert.ok(params.length > 0);
  assert.equal(params.some((param) => param instanceof Date), false);
  assert.ok(params.includes("2026-11-21T23:50:00.000Z"));
});

test("機能の枠のクエリも params に Date インスタンスを残さない", async () => {
  const { buildClaimFediTimedSlotQuery } = await import("../src/index.js");
  const { params } = buildClaimFediTimedSlotQuery("misskey.io:abc", "last_fortune_at", {
    now: new Date("2026-11-22T08:00:00.000Z"),
    intervalMs: 8 * 60 * 60 * 1000,
  }).toSQL();
  assert.equal(params.some((param) => param instanceof Date), false);
  assert.ok(params.includes("2026-11-22T00:00:00.000Z"));
});
