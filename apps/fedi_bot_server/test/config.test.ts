import assert from "node:assert/strict";
import test from "node:test";
import { acctOf, fediUserId, loadFediConfig } from "../src/config.js";

test("接続先とトークンは必須", () => {
  assert.throws(() => loadFediConfig({}), /FEDI_MISSKEY_ORIGIN/);
  assert.throws(() => loadFediConfig({ FEDI_MISSKEY_ORIGIN: "https://misskey.io" }), /FEDI_MISSKEY_TOKEN/);
});

test("既定値とホスト名", () => {
  const config = loadFediConfig({ FEDI_MISSKEY_ORIGIN: "https://misskey.io/", FEDI_MISSKEY_TOKEN: "t" });
  assert.equal(config.origin, "https://misskey.io");
  assert.equal(config.host, "misskey.io");
  assert.equal(config.dryRun, false);
  assert.equal(config.maxNotesPerMinute, 10);
  assert.equal(config.followerSyncIntervalMs, 3_600_000);
  assert.equal(config.autoReaction, true);
  assert.equal(config.emojiPoolRefreshMs, 6 * 3_600_000);
});

test("自動リアクションは FEDI_AUTO_REACTION=0 で止める", () => {
  const base = { FEDI_MISSKEY_ORIGIN: "https://misskey.io", FEDI_MISSKEY_TOKEN: "t" };
  assert.equal(loadFediConfig({ ...base, FEDI_AUTO_REACTION: "0" }).autoReaction, false);
  assert.equal(loadFediConfig({ ...base, FEDI_AUTO_REACTION: "false" }).autoReaction, false);
  assert.equal(loadFediConfig({ ...base, FEDI_AUTO_REACTION: "1" }).autoReaction, true);
});

test("ドライランと上限の指定", () => {
  const config = loadFediConfig({
    FEDI_MISSKEY_ORIGIN: "http://localhost:3000",
    FEDI_MISSKEY_TOKEN: "t",
    FEDI_DRY_RUN: "1",
    FEDI_MAX_NOTES_PER_MINUTE: "5",
  });
  assert.equal(config.dryRun, true);
  assert.equal(config.host, "localhost:3000");
  assert.equal(config.maxNotesPerMinute, 5);
  assert.throws(
    () => loadFediConfig({ FEDI_MISSKEY_ORIGIN: "https://x", FEDI_MISSKEY_TOKEN: "t", FEDI_MAX_NOTES_PER_MINUTE: "0" }),
    /positive/,
  );
});

test("識別子の組み立て", () => {
  assert.equal(fediUserId("misskey.io", "9abc"), "misskey.io:9abc");
  assert.equal(acctOf({ username: "alice", host: null }), "alice");
  assert.equal(acctOf({ username: "bob", host: "example.com" }), "bob@example.com");
});
