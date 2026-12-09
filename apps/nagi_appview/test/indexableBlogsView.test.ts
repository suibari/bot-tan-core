import assert from "node:assert/strict";
import test from "node:test";
// db.ts が接続文字列を要求するので、import より先にダミーを入れておく（接続はしない）。
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";

const { toIndexableBlogView } = await import("../src/queries/indexableBlogs.js");

const base = {
  uri: "at://did:plc:alice/com.suibari.nagi.post/1",
  text: "本文",
  indexedAt: new Date("2026-12-01T00:00:00Z"),
  createdAt: new Date("2026-11-30T23:59:00Z"),
  did: "did:plc:alice",
  handle: "alice.test",
  displayName: "Alice",
  avatarCid: "bafyavatar",
  tags: ["日記", "nagi"],
};

test("記事のタグとアバターURLを返す", () => {
  const view = toIndexableBlogView(base, []);
  assert.deepEqual(view.tags, ["日記", "nagi"]);
  assert.equal(view.author.avatar, "/api/blob/did%3Aplc%3Aalice/bafyavatar");
  assert.equal(view.indexedAt, "2026-12-01T00:00:00.000Z");
});

test("タグが無ければ空配列、アバターが無ければ avatar を欠落させる", () => {
  const view = toIndexableBlogView({ ...base, tags: null, avatarCid: null, displayName: null }, []);
  assert.deepEqual(view.tags, []);
  assert.ok(!("avatar" in view.author));
  assert.equal(JSON.parse(JSON.stringify(view)).author.displayName, undefined);
});

test("既存のフィールドはそのまま残る", () => {
  const view = toIndexableBlogView({ ...base, handle: null }, ["r"]);
  assert.deepEqual(Object.keys(view).sort(), ["author", "createdAt", "indexedAt", "reactions", "tags", "text", "uri"]);
  assert.equal(view.author.handle, "did:plc:alice");
  assert.deepEqual(view.reactions, ["r"]);
});
