import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

// 使い捨ての DB 専用（drizzle:push 済みの雛形から作る DB）。アプリの DB に対してフィクスチャを流さない。
// アクティビティ解析（#407）を止めた人に、解析の結果をどこにも出さないことを確かめる。
const testUrl = process.env.NAGI_RECOMMENDED_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_recommended_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_recommended_test";
}
process.env.NAGI_BOT_DID = "did:plc:testbot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getPreferences, putPreferences } = await import("../src/queries/preferences.js");
const { getCurrentTitles } = await import("../src/queries/badges.js");
const { getActorProfile } = await import("../src/queries/profile.js");
const { loadNewsGenres } = await import("../src/queries/personalizedFeed.js");
const { loadPostAssistMaterials } = await import("../src/services/postAssist.js");
const { ApiError } = await import("../src/middleware/errors.js");

const skip = testUrl ? false : "NAGI_RECOMMENDED_TEST_DATABASE_URL が未設定";
const ME = "did:plc:me";
const TABLES = `nagi.actors, nagi.profiles, nagi.posts, nagi.diaries, nagi.actor_interest_keywords,
  nagi.news_reasons, nagi.activity_analysis_pauses, nagi.registrations, affirmative_bot.followers,
  affirmative_bot.feature_opt_outs`;

/** botたんの自動機能（#405）は既定で ON。 */
const BOT_FEATURES_ON = {
  drawingGift: true,
  postAssist: true,
  autoReaction: true,
  radio: true,
  spacesBadge: true,
  videoSelection: true,
  businessCard: true,
  homeDigest: true,
};

const reset = () => client.unsafe(`truncate ${TABLES}`);
beforeEach(async () => {
  if (testUrl) await reset();
});
after(async () => {
  if (testUrl) await reset();
  await client.end();
});

async function seed({ registered = true }: { registered?: boolean } = {}) {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${ME}, 'me.test', 'https://pds', 'active', now())`;
  if (registered)
    await client`insert into nagi.registrations (did, terms_version) values (${ME}, 'test')`;
  await client`insert into nagi.profiles (did, display_name, created_at, indexed_at)
    values (${ME}, 'me', now(), now())`;
  await client`insert into affirmative_bot.followers (did, current_title_ja, current_title_en)
    values (${ME}, 'ねぼすけ', 'Sleepyhead')`;
  await client`insert into nagi.actor_interest_keywords (did, keyword, source, updated_at)
    values (${ME}, '散歩', 'theme', now())`;
  await client`insert into nagi.news_reasons (did, news_uri, genre, updated_at)
    values (${ME}, 'at://did:plc:testbot/com.suibari.nagi.news/1', '暮らし', now())`;
  await client`insert into nagi.diaries
    (uri, cid, did, subject_did, diary_date, text, title_ja, is_private, record_created_at, indexed_at)
    values ('at://did:plc:testbot/com.suibari.nagi.diary/1', 'cid', 'did:plc:testbot', ${ME},
      '2026-12-20', '公園まで散歩した日。', '散歩の人', false, now(), now())`;
}

const assistInput = { text: "", lang: "ja" as const, today: "2026-12-22", previous: [] };

test("featureSwitches は既定で ON。止めると全経路から解析の結果が消え、再開すると戻る", { skip }, async () => {
  await seed();
  assert.deepEqual((await getPreferences(ME)).featureSwitches, { activityAnalysis: true, ...BOT_FEATURES_ON });
  assert.equal((await getCurrentTitles([ME])).get(ME)?.ja, "ねぼすけ");
  assert.deepEqual((await getActorProfile(ME)).interestKeywords, ["散歩"]);
  assert.equal((await loadNewsGenres(ME, null)).size, 1);
  const before = await loadPostAssistMaterials(ME, assistInput);
  assert.equal(before.recentDiaries.length, 1);
  assert.deepEqual(before.interests, ["散歩"]);

  const off = await putPreferences(ME, { featureSwitches: { activityAnalysis: false } });
  assert.deepEqual(off.featureSwitches, { activityAnalysis: false, ...BOT_FEATURES_ON });
  // 称号・関心タグ・おすすめの理由・おたすけの日記参照と関心テーマ。
  assert.equal((await getCurrentTitles([ME])).has(ME), false);
  const profile = await getActorProfile(ME);
  assert.equal(profile.currentTitle, undefined);
  assert.deepEqual(profile.interestKeywords, []);
  assert.equal((await loadNewsGenres(ME, null)).size, 0);
  const during = await loadPostAssistMaterials(ME, assistInput);
  assert.deepEqual(during.recentDiaries, []);
  assert.deepEqual(during.anniversaries, []);
  assert.deepEqual(during.interests, []);

  // 何度送っても期間は1つ。
  await putPreferences(ME, { featureSwitches: { activityAnalysis: false } });
  const [{ count }] = await client`select count(*)::int as count from nagi.activity_analysis_pauses`;
  assert.equal(count, 1);

  const on = await putPreferences(ME, { featureSwitches: { activityAnalysis: true } });
  assert.deepEqual(on.featureSwitches, { activityAnalysis: true, ...BOT_FEATURES_ON });
  assert.equal((await getCurrentTitles([ME])).get(ME)?.ja, "ねぼすけ");
  assert.deepEqual((await getActorProfile(ME)).interestKeywords, ["散歩"]);
  assert.equal((await loadNewsGenres(ME, null)).size, 1);
});

test("Nagi の利用登録が無い DID は、止める・再開するを送っても期間の行を足さない（台帳259）", { skip }, async () => {
  await seed({ registered: false });
  for (let i = 0; i < 5; i++) {
    await putPreferences(ME, { featureSwitches: { activityAnalysis: false } });
    await putPreferences(ME, { featureSwitches: { activityAnalysis: true } });
  }
  const off = await putPreferences(ME, { featureSwitches: { activityAnalysis: false } });
  assert.equal(off.featureSwitches?.activityAnalysis, true);
  const [{ count }] = await client`select count(*)::int as count from nagi.activity_analysis_pauses`;
  assert.equal(count, 0);
});

test("featureSwitches の不正な値は 400 で、何も書かない", { skip }, async () => {
  for (const featureSwitches of [{ unknown: false }, { activityAnalysis: "off" }, { radio: 0 }, [], null])
    await assert.rejects(
      putPreferences(ME, { featureSwitches } as never),
      (error) => error instanceof ApiError && error.status === 400,
    );
  assert.deepEqual((await getPreferences(ME)).featureSwitches, { activityAnalysis: true, ...BOT_FEATURES_ON });
});

test("botたんの自動機能（#405）は送ったキーだけを変え、ほかのスイッチと別に保存する", { skip }, async () => {
  const off = await putPreferences(ME, { featureSwitches: { drawingGift: false, videoSelection: false } });
  assert.deepEqual(off.featureSwitches, {
    activityAnalysis: true,
    ...BOT_FEATURES_ON,
    drawingGift: false,
    videoSelection: false,
  });
  // アクティビティ解析とは別の表。止めても解析の期間は作らない。
  const [{ count }] = await client`select count(*)::int as count from nagi.activity_analysis_pauses`;
  assert.equal(count, 0);
  assert.equal(await database.isBotFeatureEnabled(ME, "videoSelection"), false);

  const partly = await putPreferences(ME, { featureSwitches: { drawingGift: true, radio: false } });
  assert.deepEqual(partly.featureSwitches, {
    activityAnalysis: true,
    ...BOT_FEATURES_ON,
    radio: false,
    videoSelection: false,
  });
  assert.deepEqual((await getPreferences(ME)).featureSwitches, partly.featureSwitches);
  assert.deepEqual([...(await database.disabledBotFeatures(ME))].sort(), ["radio", "videoSelection"]);
});
