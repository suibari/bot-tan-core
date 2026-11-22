import assert from "node:assert/strict";
import test, { after } from "node:test";
import postgres from "postgres";

const databaseUrl = process.env.BOT_MEMORY_TEST_DATABASE_URL;
if (databaseUrl) {
  assert.equal(new URL(databaseUrl).pathname, "/bot_memory_phase1_test");
  process.env.DATABASE_URL = databaseUrl;
}

const setup = databaseUrl ? postgres(databaseUrl, { max: 1 }) : null;
const database = databaseUrl ? await import("@bsky-affirmative-bot/database") : null;

after(async () => {
  await database?.client.end();
  await setup?.end();
});

const TEN_MINUTES = 10 * 60 * 1000;

test("返信枠は10分に1回だけ取れ、同時に取りにいっても1件だけ成功する", { skip: !databaseUrl }, async () => {
  await setup!`truncate affirmative_bot.fedi_followers`;
  await database!.upsertFediFollower("misskey.io:alice", "alice");
  const now = new Date("2026-11-22T00:00:00.000Z");

  const first = await Promise.all([
    database!.claimFediReplySlot("misskey.io:alice", { now, intervalMs: TEN_MINUTES }),
    database!.claimFediReplySlot("misskey.io:alice", { now, intervalMs: TEN_MINUTES }),
  ]);
  assert.equal(first.filter(Boolean).length, 1);

  const fiveMinutesLater = new Date(now.getTime() + 5 * 60 * 1000);
  assert.equal(
    await database!.claimFediReplySlot("misskey.io:alice", { now: fiveMinutesLater, intervalMs: TEN_MINUTES }),
    false,
  );
  const tenMinutesLater = new Date(now.getTime() + TEN_MINUTES);
  assert.equal(
    await database!.claimFediReplySlot("misskey.io:alice", { now: tenMinutesLater, intervalMs: TEN_MINUTES }),
    true,
  );
});

test("未登録の相手には返信枠を出さない", { skip: !databaseUrl }, async () => {
  await setup!`truncate affirmative_bot.fedi_followers`;
  assert.equal(
    await database!.claimFediReplySlot("misskey.io:nobody", { now: new Date(), intervalMs: TEN_MINUTES }),
    false,
  );
});

test("再フォローでは返信頻度を引き継ぐ", { skip: !databaseUrl }, async () => {
  await setup!`truncate affirmative_bot.fedi_followers`;
  await database!.upsertFediFollower("misskey.io:bob", "bob");
  await database!.setFediReplyFrequency("misskey.io:bob", 30);
  await database!.upsertFediFollower("misskey.io:bob", "bob@example.com");
  const row = await database!.getFediFollower("misskey.io:bob");
  assert.equal(row?.reply_freq, 30);
  assert.equal(row?.acct, "bob@example.com");
  await assert.rejects(database!.setFediReplyFrequency("misskey.io:bob", 101), RangeError);
});
