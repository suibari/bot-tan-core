import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

// 使い捨ての DB 専用（drizzle:push 済みの雛形から作る DB）。アプリの DB に対してフィクスチャを流さない。
// botたんの自動機能の ON/OFF とアクティビティ解析の停止期間を space から取り込む（#421）。
// Drizzle と postgres.js の実ドライバを通し、時刻の列が Date のまま渡って落ちないことも確かめる。
const testUrl = process.env.NAGI_RECOMMENDED_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_recommended_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_recommended_test";
}
process.env.NAGI_BOT_DID = "did:plc:testbot";
process.env.NAGI_PRIVATE_SPACE_ENABLED = "true";

const database = await import("@bsky-affirmative-bot/database");
const { client, ACTIVITY_ANALYSIS_PAUSE_LIMIT } = database;
const { NAGI_PRIVATE, nagiPrivateSpaceUri } = await import("@bsky-affirmative-bot/nagi-lexicon");
const { getPreferences, putPreferences } = await import("../src/queries/preferences.js");
const { applySpaceSettings } = await import("../src/privateSpace/settings.js");
const { loadPrivateStorage } = await import("../src/privateSpace/guard.js");
const storage = await import("../src/privateSpace/storage.js");
const { parsePrivateSpaceRecord } = await import("../src/privateSpace/records.js");
const { activityAnalysisPauseRkey } = await import("../src/privateSpace/rkeys.js");
const { ApiError } = await import("../src/middleware/errors.js");

const skip = testUrl ? false : "NAGI_RECOMMENDED_TEST_DATABASE_URL が未設定";
const ME = "did:plc:settings-me";
const TABLES = `nagi.private_spaces, nagi.activity_analysis_pauses, affirmative_bot.feature_opt_outs,
  nagi.actor_analyses, nagi.actor_card_candidates, nagi.analysis_jobs, nagi.notifications,
  nagi.registrations`;
const status = (code: number) => (error: unknown) => error instanceof ApiError && error.status === code;
const ctx = { ownerDid: ME, botDid: "did:plc:testbot" };

const reset = () => client.unsafe(`truncate ${TABLES}`);
beforeEach(async () => {
  if (testUrl) await reset();
});
after(async () => {
  if (testUrl) await reset();
  await client.end();
});

/** 移行済みの人。settingsMoved が false なら、設定はまだ AppView（段階移行の前）。 */
async function migrated(settingsMoved: boolean) {
  // 期間の行と名刺の作り直しは Nagi の利用者だけ（台帳258・259）。
  await client`insert into nagi.registrations (did, terms_version) values (${ME}, 'test')`;
  await client`insert into nagi.private_spaces (did, storage, space_uri, notify_token, settings_moved_at)
    values (${ME}, 'space', ${nagiPrivateSpaceUri(ME)}, 'token',
      ${settingsMoved ? new Date().toISOString() : null}::timestamptz)`;
  return (await loadPrivateStorage(ME))!;
}

const switchRecord = (feature: string, enabled: boolean, updatedAt: string) =>
  parsePrivateSpaceRecord(NAGI_PRIVATE.featureSwitch, feature, { enabled, updatedAt }, ctx);
const pauseRecord = (startedAt: string, endedAt?: string) =>
  parsePrivateSpaceRecord(
    NAGI_PRIVATE.activityAnalysisPause,
    activityAnalysisPauseRkey(new Date(startedAt)),
    { startedAt, ...(endedAt ? { endedAt } : {}) },
    ctx,
  );

const optOuts = async () =>
  (await client`select feature from affirmative_bot.feature_opt_outs where did = ${ME} order by feature`).map(
    (row) => row.feature as string,
  );
const pauses = async () =>
  (await database.listActivityAnalysisPauses(ME)).map((row) => [
    row.startedAt.toISOString(),
    row.endedAt ? row.endedAt.toISOString() : null,
  ]);

test("設定を移し終えていない人には、space の設定を取り込まない（AppView の OFF を消さない）", { skip }, async () => {
  const row = await migrated(false);
  await putPreferences(ME, { featureSwitches: { radio: false } });
  // 段階移行の前は、ON も今までどおり AppView が受け付ける。
  await putPreferences(ME, { featureSwitches: { autoReaction: false } });
  await putPreferences(ME, { featureSwitches: { autoReaction: true } });
  assert.equal(await applySpaceSettings(row, []), undefined);
  assert.deepEqual(await optOuts(), ["radio"]);
  assert.equal((await storage.getPrivateSpaceStatus(ME)).settingsStorage, "appview");

  // 設定だけの書き出しは、この状態の人だけが使える。
  const { records } = await storage.exportPrivateData(ME, "settings");
  assert.deepEqual(
    records.map((record) => [record.collection, record.rkey]),
    [[NAGI_PRIVATE.featureSwitch, "radio"]],
  );
  await client`update nagi.private_spaces set settings_moved_at = now() where did = ${ME}`;
  await assert.rejects(storage.exportPrivateData(ME, "settings"), status(409));
});

test("切り替わったスイッチだけを設定画面と同じ書き込みに通す（後始末を重ねない）", { skip }, async () => {
  const row = await migrated(true);
  await client`insert into nagi.actor_analyses (did, analysis_ja, analysis_en, source)
    values (${ME}, 'ja', 'en', 'nagi')`;
  const space = [
    switchRecord("businessCard", false, "2026-12-24T00:00:00.000Z"),
    switchRecord("videoSelection", false, "2026-12-24T00:00:00.000Z"),
    switchRecord("spacesBadge", false, "2026-12-24T00:00:00.000Z"),
    switchRecord("radio", true, "2026-12-24T00:00:00.000Z"),
  ];
  assert.deepEqual(await applySpaceSettings(row, space), { switched: 3, pausesChanged: false });
  assert.deepEqual(await optOuts(), ["businessCard", "spacesBadge", "videoSelection"]);
  // 名刺を止めたので、今の名刺を出さない（setBusinessCardEnabled の後始末）。
  const [card] = await client`select withdrawn_at from nagi.actor_analyses where did = ${ME}`;
  assert.ok(card!.withdrawn_at);
  // 同じ中身をもう一度取り込んでも何も書かない。
  assert.deepEqual(await applySpaceSettings(row, space), { switched: 0, pausesChanged: false });

  // space で名刺を再開すると、候補の作り直しを1回だけ積む。
  const resumed = [switchRecord("businessCard", true, "2026-12-24T01:00:00.000Z"), ...space.slice(1)];
  assert.deepEqual(await applySpaceSettings(row, resumed), { switched: 1, pausesChanged: false });
  assert.deepEqual(await applySpaceSettings(row, resumed), { switched: 0, pausesChanged: false });
  const [{ jobs }] = await client`select count(*)::int as jobs from nagi.analysis_jobs where did = ${ME}`;
  assert.equal(jobs, 1);

  const preferences = await getPreferences(ME);
  assert.equal(preferences.featureSwitches?.businessCard, true);
  assert.equal(preferences.featureSwitches?.videoSelection, false);
  assert.equal(preferences.featureSwitches?.spacesBadge, false);
});

test("設定を移した人の OFF は同期の失敗中でも受け付け、space に新しい記録が入るまで優先する", { skip }, async () => {
  const row = await migrated(true);
  // 再開（ON）は space への書き込みだけ。
  await assert.rejects(putPreferences(ME, { featureSwitches: { radio: true } }), status(409));
  await assert.rejects(
    putPreferences(ME, { featureSwitches: { radio: false, postAssist: true } }),
    status(409),
  );
  assert.deepEqual(await optOuts(), []);

  await putPreferences(ME, { featureSwitches: { radio: false, activityAnalysis: false } });
  assert.deepEqual(await optOuts(), ["radio"]);
  const paused = await pauses();
  assert.equal(paused.length, 1);
  assert.equal(paused[0]![1], null);
  const view = await storage.getPrivateSpaceStatus(ME);
  assert.equal(view.settingsStorage, "space");
  assert.deepEqual(view.pendingFeatureOffs?.map((item) => item.feature).sort(), ["activityAnalysis", "radio"]);
  const acceptedAt = view.pendingFeatureOffs!.find((item) => item.feature === "activityAnalysis")!.at;

  // space がまだ古いまま（書き込みに失敗した）：止めた状態を保つ。
  await applySpaceSettings(row, [switchRecord("radio", true, "2026-12-01T00:00:00.000Z")]);
  assert.deepEqual(await optOuts(), ["radio"]);
  assert.deepEqual(await pauses(), paused);
  assert.equal((await storage.getPrivateSpaceStatus(ME)).pendingFeatureOffs?.length, 2);

  // クライアントが space へ書き直した：space に従い、印を消す。
  const later = new Date(Date.parse(acceptedAt) + 60_000).toISOString();
  await applySpaceSettings(row, [
    switchRecord("radio", false, later),
    pauseRecord(acceptedAt, later),
  ]);
  assert.deepEqual(await optOuts(), ["radio"]);
  assert.deepEqual(await pauses(), [[acceptedAt, later]]);
  assert.equal((await storage.getPrivateSpaceStatus(ME)).pendingFeatureOffs, undefined);

  // Nagi に戻すと、設定も AppView が正本に戻る（表はそのまま）。
  const reverted = await storage.abortPrivateSpaceMigration(ME);
  assert.equal(reverted.settingsStorage, "appview");
  assert.deepEqual(await optOuts(), ["radio"]);
  await putPreferences(ME, { featureSwitches: { radio: true } });
  assert.deepEqual(await optOuts(), []);
});

test("停止期間は space のとおりに置き換え、上限を超えた分は束ねて件数を返す", { skip }, async () => {
  const row = await migrated(true);
  await putPreferences(ME, { featureSwitches: { activityAnalysis: false } });
  // 本人が space で、止めている期間を消して過去の1つだけにした：そのとおりにする（再開になる）。
  await client`update nagi.private_spaces set pending_feature_offs = '{}'::jsonb where did = ${ME}`;
  const current = (await loadPrivateStorage(ME))!;
  await applySpaceSettings(current, [pauseRecord("2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z")]);
  assert.deepEqual(await pauses(), [["2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z"]]);
  assert.equal((await getPreferences(ME)).featureSwitches?.activityAnalysis, true);

  const many = Array.from({ length: ACTIVITY_ANALYSIS_PAUSE_LIMIT + 1 }, (_, i) => {
    const start = Date.UTC(2026, 0, 1) + i * 86_400_000;
    return pauseRecord(new Date(start).toISOString(), new Date(start + 3_600_000).toISOString());
  });
  await applySpaceSettings(row, many);
  const rows = await pauses();
  assert.equal(rows.length, ACTIVITY_ANALYSIS_PAUSE_LIMIT);
  assert.deepEqual(rows[0], ["2026-01-01T00:00:00.000Z", "2026-01-02T01:00:00.000Z"]);
  assert.equal((await storage.getPrivateSpaceStatus(ME)).bundledPausePeriods, 2);
});
