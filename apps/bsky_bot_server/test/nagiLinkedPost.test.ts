import assert from "node:assert/strict";
import test from "node:test";
import { buildNagiLinkedPost } from "../src/bsky/nagiLinkedPost.js";

test("Nagi の AT URI から投稿ページの URL を作る", () => {
  assert.deepEqual(
    buildNagiLinkedPost({ label: "🌐 日本語" }, "at://did:plc:bot/com.suibari.nagi.post/3kpost"),
    { label: "🌐 日本語", uri: "https://nagi.suibari.com/thread/did%3Aplc%3Abot/3kpost" },
  );
});

test("Nagi の投稿でない URI ならリンクを作らない", () => {
  assert.equal(
    buildNagiLinkedPost({ label: "🌐 English" }, "at://did:plc:bot/app.bsky.feed.post/1"),
    undefined,
  );
});
