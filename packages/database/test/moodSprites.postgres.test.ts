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

test("Sleep の使い回しは家と学校で混ざらず、掃除しても両方の手持ちが残る", { skip: !databaseUrl }, async () => {
  await setup!`truncate affirmative_bot.bot_mood_sprites restart identity`;
  const draw = async (schoolNap: boolean) => {
    const id = await database!.enqueueMoodSprite("Sleep", "寝ています", schoolNap);
    assert.equal((await database!.takeLatestQueuedMoodSprite())?.school_nap, schoolNap);
    await database!.completeMoodSprite(id, { plan: {}, image: schoolNap ? "school" : "home" });
  };
  for (let i = 0; i < 4; i++) await draw(false);
  // 家の手持ちが揃っていても、学校の絵が無ければ描く
  assert.equal(await database!.pickSleepSprite(true), undefined);
  for (let i = 0; i < 4; i++) await draw(true);
  for (const random of [0, 0.5, 0.99]) {
    assert.equal((await database!.pickSleepSprite(false, () => random))?.image, "home");
    assert.equal((await database!.pickSleepSprite(true, () => random))?.image, "school");
  }

  await setup!`update affirmative_bot.bot_mood_sprites set created_at = now() - interval '30 days'`;
  await database!.pruneMoodSprites();
  const rows = await setup!`
    select school_nap, count(*)::int as count from affirmative_bot.bot_mood_sprites group by 1 order by 1`;
  assert.deepEqual(rows.map((row) => [row.school_nap, row.count]), [[false, 4], [true, 4]]);
});

test("id を指定して読むと、その行の状態だけを返す（新しい行が先に描けても前の絵を返さない）", { skip: !databaseUrl }, async () => {
  await setup!`truncate affirmative_bot.bot_mood_sprites restart identity`;
  const older = await database!.enqueueMoodSprite("Sleep", "寝ています");
  await database!.completeMoodSprite(older, { plan: {}, image: "sleeping" });
  const mine = await database!.enqueueMoodSprite("WakeUp", "起きた");
  assert.deepEqual(await database!.getMoodSpriteState(mine), {
    id: mine, state: "queued", status: "WakeUp", mood: "起きた", image: null,
  });
  await database!.completeMoodSprite(mine, { plan: {}, image: "awake" });
  assert.equal((await database!.getMoodSpriteState(mine))?.image, "awake");
  assert.equal(await database!.getMoodSpriteState(9999), undefined);
});
