import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import postgres from "postgres";

// drizzle:push 済みの使い捨て DB（ci-test-databases.txt の schema）。表は drizzle の定義どおりにある。
const databaseUrl = process.env.BOT_MEMORY_TEST_DATABASE_URL;
if (databaseUrl) {
  assert.equal(new URL(databaseUrl).pathname, "/bot_memory_phase1_test");
  process.env.DATABASE_URL = databaseUrl;
}

const setup = databaseUrl ? postgres(databaseUrl, { max: 1 }) : null;
const database = databaseUrl ? await import("@bsky-affirmative-bot/database") : null;

beforeEach(async () => {
  if (setup) await setup`truncate affirmative_bot.feature_opt_outs`;
});
after(async () => {
  await database?.client.end();
  await setup?.end();
});

const alice = "did:plc:alice";
const bob = "did:plc:bob";

test("行が無ければ全部 ON。止める・戻すは、すでにその状態なら何もしない", { skip: !databaseUrl }, async () => {
  const db = database!;
  for (const feature of db.BOT_FEATURE_SWITCHES) assert.equal(await db.isBotFeatureEnabled(alice, feature), true);
  assert.deepEqual([...(await db.disabledBotFeatures(alice))], []);

  assert.equal(await db.setBotFeatureEnabled(alice, "drawingGift", true), false);
  assert.equal(await db.setBotFeatureEnabled(alice, "drawingGift", false), true);
  assert.equal(await db.setBotFeatureEnabled(alice, "drawingGift", false), false);
  assert.equal(await db.isBotFeatureEnabled(alice, "drawingGift"), false);
  // ほかの機能・ほかの人には効かない。
  assert.equal(await db.isBotFeatureEnabled(alice, "radio"), true);
  assert.equal(await db.isBotFeatureEnabled(bob, "drawingGift"), true);

  assert.equal(await db.setBotFeatureEnabled(alice, "drawingGift", true), true);
  assert.equal(await db.isBotFeatureEnabled(alice, "drawingGift"), true);
  assert.equal((await setup!`select count(*)::int as n from affirmative_bot.feature_opt_outs`)[0].n, 0);
});

test("同時に止めても行は1つ", { skip: !databaseUrl }, async () => {
  const db = database!;
  const results = await Promise.all([
    db.setBotFeatureEnabled(alice, "radio", false),
    db.setBotFeatureEnabled(alice, "radio", false),
  ]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal((await setup!`select count(*)::int as n from affirmative_bot.feature_opt_outs`)[0].n, 1);
});

test("まとめて引く・一覧の条件にする", { skip: !databaseUrl }, async () => {
  const db = database!;
  await db.setBotFeatureEnabled(alice, "videoSelection", false);
  await db.setBotFeatureEnabled(bob, "radio", false);
  assert.deepEqual([...(await db.botFeatureDisabledDids([alice, bob, alice], "videoSelection"))], [alice]);
  assert.deepEqual([...(await db.disabledBotFeatures(bob))], ["radio"]);

  const { sql } = await import("drizzle-orm");
  const query = db.db
    .select({ did: sql<string>`d.did` })
    .from(sql`(values (${alice}), (${bob})) as d(did)`)
    .where(db.botFeatureEnabledFor(sql`d.did`, "videoSelection"));
  // Date をパラメータに残さない（AGENTS.md「Database timestamp parameters」）。
  assert.ok(query.toSQL().params.every((param) => !(param instanceof Date)));
  assert.deepEqual((await query).map((row) => row.did), [bob]);
});

test("止めた時刻は実ドライバを通って入る", { skip: !databaseUrl }, async () => {
  const db = database!;
  const now = new Date("2026-12-23T01:02:03.000Z");
  await db.setBotFeatureEnabled(alice, "autoReaction", false, now);
  const [row] = await setup!`select created_at from affirmative_bot.feature_opt_outs where did = ${alice}`;
  assert.deepEqual(new Date(row.created_at), now);
});

test("全データ削除では Nagi だけの機能を消し、動画選出は残す", { skip: !databaseUrl }, async () => {
  const db = database!;
  for (const feature of db.BOT_FEATURE_SWITCHES) await db.setBotFeatureEnabled(alice, feature, false);
  await db.setBotFeatureEnabled(bob, "radio", false);
  await db.deleteNagiBotFeatureSwitches(alice);
  assert.deepEqual([...(await db.disabledBotFeatures(alice))], ["videoSelection"]);
  assert.deepEqual([...(await db.disabledBotFeatures(bob))], ["radio"]);
});
