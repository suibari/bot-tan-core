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

test("定期ポストへの返答枠は同じノートに1回だけ取れ、失敗時に戻せる", { skip: !databaseUrl }, async () => {
  await setup!`truncate affirmative_bot.fedi_followers`;
  await database!.upsertFediFollower("misskey.io:alice", "alice");
  const both = await Promise.all([
    database!.claimFediScheduledReply("misskey.io:alice", "question_note_id", "q1"),
    database!.claimFediScheduledReply("misskey.io:alice", "question_note_id", "q1"),
  ]);
  assert.equal(both.filter(Boolean).length, 1);
  // 別のノート（翌日の質問）ならまた取れる
  assert.equal(await database!.claimFediScheduledReply("misskey.io:alice", "question_note_id", "q2"), true);
  // 失敗したら戻すと、同じノートでもう一度取れる
  await database!.releaseFediScheduledReply("misskey.io:alice", "question_note_id", "q2");
  assert.equal(await database!.claimFediScheduledReply("misskey.io:alice", "question_note_id", "q2"), true);
  // 列は独立している
  assert.equal(await database!.claimFediScheduledReply("misskey.io:alice", "last_whimsical_note_id", "q2"), true);
  // 未登録の相手には出さない
  assert.equal(await database!.claimFediScheduledReply("misskey.io:nobody", "question_note_id", "q1"), false);
});

test("Fedi の定期ポストの状態を読み書きできる", { skip: !databaseUrl }, async () => {
  await setup!`delete from affirmative_bot.bot_state where key in ('fedi_question_state', 'fedi_scheduled_post_context')`;
  assert.equal(await database!.getFediQuestionState(), undefined);
  await database!.setFediQuestionState({ noteId: "q1", theme: "犬派？猫派？" });
  assert.deepEqual(await database!.getFediQuestionState(), { noteId: "q1", theme: "犬派？猫派？" });
  await database!.setFediScheduledPostContext({ noteId: "w1", text: "今日はいい天気" });
  assert.deepEqual(await database!.getFediScheduledPostContext(), { noteId: "w1", text: "今日はいい天気" });
});

test("占い・性格分析の枠は列ごとに独立し、失敗時に戻せる", { skip: !databaseUrl }, async () => {
  await setup!`truncate affirmative_bot.fedi_followers`;
  await database!.upsertFediFollower("misskey.io:alice", "alice");
  const now = new Date("2026-11-22T00:00:00.000Z");
  const EIGHT_HOURS = 8 * 60 * 60 * 1000;
  assert.equal(await database!.claimFediTimedSlot("misskey.io:alice", "last_fortune_at", { now, intervalMs: EIGHT_HOURS }), true);
  assert.equal(await database!.claimFediTimedSlot("misskey.io:alice", "last_fortune_at", { now, intervalMs: EIGHT_HOURS }), false);
  // 列は独立している
  assert.equal(await database!.claimFediTimedSlot("misskey.io:alice", "last_analyze_at", { now, intervalMs: EIGHT_HOURS }), true);
  // 戻せばすぐまた取れる
  await database!.releaseFediTimedSlot("misskey.io:alice", "last_fortune_at", now);
  assert.equal(await database!.claimFediTimedSlot("misskey.io:alice", "last_fortune_at", { now, intervalMs: EIGHT_HOURS }), true);
  // 別の時刻で取り直された枠は、古い claimedAt では消えない
  const later = new Date(now.getTime() + EIGHT_HOURS);
  assert.equal(await database!.claimFediTimedSlot("misskey.io:alice", "last_fortune_at", { now: later, intervalMs: EIGHT_HOURS }), true);
  await database!.releaseFediTimedSlot("misskey.io:alice", "last_fortune_at", now);
  const row = await database!.getFediFollower("misskey.io:alice");
  assert.equal(row?.last_fortune_at?.toISOString(), later.toISOString());
});
