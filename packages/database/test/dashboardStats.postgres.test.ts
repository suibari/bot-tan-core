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

test("共有カウンターは未作成の行への同時更新をすべて数える", { skip: !databaseUrl }, async () => {
  await setup!`delete from affirmative_bot.bot_state where key = 'totalStats'`;
  const { MemoryService } = database!;
  await Promise.all(Array.from({ length: 10 }, () => MemoryService.incrementStats("fediReaction")));
  assert.equal((await MemoryService.getTotalStats()).fediReaction, 10);
});

test("古い統計に Fediverse・Gemini・言語の同時更新を反映する", { skip: !databaseUrl }, async () => {
  const { MemoryService } = database!;
  await MemoryService.setBotState("totalStats", JSON.stringify({ rpd: 20, lang: { "日本語": 4 } }));
  await Promise.all(Array.from({ length: 10 }, () => [
    MemoryService.incrementStats("fediAffirmation"),
    MemoryService.incrementStats("rpd"),
    MemoryService.incrementLang("日本語"),
  ]).flat());
  const stats = await MemoryService.getTotalStats();
  assert.equal(stats.fediAffirmation, 10);
  assert.equal(stats.rpd, 30);
  assert.equal(stats.lang["日本語"], 14);
});

test("Fediverse 履歴は JST の日単位で人数を累積し、指定件数だけ返す", { skip: !databaseUrl }, async () => {
  await setup!`truncate affirmative_bot.fedi_followers`;
  await setup!`
    insert into affirmative_bot.fedi_followers (user_id, acct, created_at) values
      ('example.test:a', 'alice', '2026-11-27 14:59:00+00'),
      ('example.test:b', 'bob', '2026-11-27 15:00:00+00'),
      ('example.test:c', 'carol', '2026-11-28 15:00:00+00')
  `;
  const { MemoryService } = database!;
  assert.deepEqual(await MemoryService.getFediFollowerHistory(2), [
    { date: "2026-11-28", count: 2 },
    { date: "2026-11-29", count: 3 },
  ]);
});
