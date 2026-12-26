import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";

// 使い捨ての DB 専用（drizzle:push 済みの雛形から作る DB）。アプリの DB に対してフィクスチャを流さない。
// 名刺の承認フローと ON/OFF（#406）。候補は本人が選ぶまでどこにも出ないことを確かめる。
const testUrl = process.env.NAGI_RECOMMENDED_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_recommended_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_recommended_test";
}
process.env.NAGI_BOT_DID = "did:plc:testbot";
// 人物検索の埋め込みに何を入れたかを見る（Ollama は呼ばない）。
process.env.OLLAMA_EMBED_MODEL = "qwen3-embedding:0.6b";
process.env.OLLAMA_EMBED_BASE_URL = "http://embed.test/v1";
process.env.OLLAMA_EMBED_COOLDOWN_MS = "1";
let embedInputs: string[] = [];
const realFetch = globalThis.fetch;
mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
  if (!String(url).startsWith("http://embed.test/")) return realFetch(url, init);
  const { input } = JSON.parse(String(init.body));
  const inputs: string[] = Array.isArray(input) ? input : [input];
  embedInputs.push(...inputs);
  return Response.json({ data: inputs.map(() => ({ embedding: new Array(1024).fill(0.01) })) });
});
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getPreferences, putPreferences } = await import("../src/queries/preferences.js");
const { getActorProfile } = await import("../src/queries/profile.js");
const { getNotifications, getUnreadCount } = await import("../src/queries/notifications.js");
const { createBusinessCardCandidateNotification } = await import("../src/services/businessCard.js");
const { putFeatureSwitches } = await import("../src/services/featureSwitches.js");
const { ApiError } = await import("../src/middleware/errors.js");
const { embedPendingBatch } = await import("../src/ingest/embeddingWorker.js");

const skip = testUrl ? false : "NAGI_RECOMMENDED_TEST_DATABASE_URL が未設定";
const ME = "did:plc:me";
const TABLES = `nagi.actors, nagi.profiles, nagi.posts, nagi.actor_analyses, nagi.actor_card_candidates,
  nagi.notifications, nagi.notification_preferences, nagi.analysis_jobs, nagi.registrations,
  affirmative_bot.feature_opt_outs`;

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
  // 埋め込みが入っている状態から始め、名刺が変わったときに作り直させる（null に戻す）ことを見る。
  await client.unsafe(`insert into nagi.profiles (did, display_name, created_at, indexed_at, embedding)
    values ('${ME}', 'me', now(), now(), array_fill(0.1::real, array[1024])::vector)`);
}

const content = (label: string): database.BusinessCardContent => ({
  analysisJa: `${label}のひとこと`,
  analysisEn: `${label} comment`,
  taglineJa: `${label}の紹介`,
  taglineEn: `${label} tagline`,
  tagsJa: [`${label}`, "散歩"],
  tagsEn: [`${label}`, "walks"],
  source: "nagi",
  postCountAt: 10,
  model: "test",
  promptVersion: "test",
});

/** 候補を作って通知まで出す（nagi_bot_server の runNagiAnalysis と同じ順）。 */
async function makeCandidate(label: string) {
  const saved = await database.saveBusinessCardCandidate(ME, content(label));
  assert.ok(saved, "候補を保存できない");
  assert.deepEqual(await createBusinessCardCandidateNotification(ME, saved.id), {
    created: true,
    notificationId: (await notificationIds())[0],
  });
  return saved.id;
}

const notificationIds = async () =>
  (await client`select id from nagi.notifications where recipient_did = ${ME} order by created_at desc`).map(
    (row) => row.id as string,
  );
const hasEmbedding = async () =>
  (await client`select embedding is not null as has from nagi.profiles where did = ${ME}`)[0].has as boolean;

test("候補は選ぶまでプロフィールに出ず、通知と設定に最新1件だけ出る", { skip }, async () => {
  await seed();
  const first = await makeCandidate("一つ目");

  // 初回は今の名刺が無いので、選ぶまで何も出さない（ひとことも名刺も）。
  const profile = await getActorProfile(ME);
  assert.equal(profile.comment, undefined);
  assert.equal(profile.tagline, undefined);
  assert.equal(profile.tags, undefined);
  assert.equal(await hasEmbedding(), true, "候補では人物検索の埋め込みを作り直さない");

  const prefs = await getPreferences(ME);
  assert.equal(prefs.featureSwitches?.businessCard, true);
  assert.equal(prefs.businessCardCandidate?.id, first);
  assert.equal(prefs.businessCardCandidate?.ja.tagline, "一つ目の紹介");
  assert.deepEqual(prefs.businessCardCandidate?.en.tags, ["一つ目", "walks"]);

  const listed = await getNotifications(ME, 20);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].type, "cardCandidate");
  assert.equal(listed.items[0].businessCardCandidate?.id, first);
  assert.equal(listed.items[0].post, undefined);

  // 次の候補ができたら置き換わる。通知も最新の1件だけ。
  const second = await makeCandidate("二つ目");
  const [{ count }] = await client`select count(*)::int as count from nagi.actor_card_candidates`;
  assert.equal(count, 1);
  const relisted = await getNotifications(ME, 20);
  assert.deepEqual(
    relisted.items.map((item) => item.businessCardCandidate?.id),
    [second],
  );
  assert.equal((await getUnreadCount(ME)).count, 1);
  // 古い候補の id で通知を作り直そうとしても作らない。
  assert.deepEqual(await createBusinessCardCandidateNotification(ME, first), { created: false });

  // 見ていた候補が置き換わっていたら、選んでも何も書かない。
  await assert.rejects(
    putPreferences(ME, { acceptBusinessCardCandidate: first }),
    (error) => error instanceof ApiError && error.status === 409 && error.error === "card_candidate_replaced",
  );
  assert.equal((await getActorProfile(ME)).tagline, undefined);

  // 「これにする」で名刺になる。候補と通知は消え、人物検索の埋め込みは作り直す。
  const accepted = await putPreferences(ME, { acceptBusinessCardCandidate: second });
  assert.equal(accepted.businessCardCandidate, undefined);
  const published = await getActorProfile(ME, "en");
  assert.equal(published.comment, "二つ目 comment");
  assert.equal(published.tagline, "二つ目 tagline");
  assert.deepEqual(published.tags, ["二つ目", "walks"]);
  assert.deepEqual(await notificationIds(), []);
  assert.equal(await hasEmbedding(), false);

  // 次の候補ができても、選ぶまで今の名刺のまま。
  await makeCandidate("三つ目");
  assert.equal((await getActorProfile(ME)).tagline, "二つ目の紹介");
});

test("名刺を非表示にすると今の名刺も消え、再開しても前の名刺は戻らない", { skip }, async () => {
  await seed();
  // 既存の利用者（承認フローの前にできた名刺）は、そのまま出す。
  await client`insert into nagi.actor_analyses (did, analysis_ja, analysis_en, tagline_ja, tagline_en, source)
    values (${ME}, '前のひとこと', 'old comment', '前の紹介', 'old tagline', 'nagi')`;
  assert.equal((await getActorProfile(ME)).tagline, "前の紹介");
  await makeCandidate("候補");

  const off = await putPreferences(ME, { featureSwitches: { businessCard: false } });
  assert.equal(off.featureSwitches?.businessCard, false);
  assert.equal(off.businessCardCandidate, undefined);
  const hidden = await getActorProfile(ME);
  assert.equal(hidden.comment, undefined);
  assert.equal(hidden.tagline, undefined);
  assert.equal(hidden.cardUpdatedAt, undefined);
  assert.deepEqual((await getNotifications(ME, 20)).items, []);
  assert.equal(await hasEmbedding(), false, "やめたひとことを人物検索に残さない");
  // 記録は消さない（削除は退会のときだけ）。候補は捨てる。
  const [{ count: kept }] = await client`select count(*)::int as count from nagi.actor_analyses`;
  assert.equal(kept, 1);
  const [{ count: candidates }] = await client`select count(*)::int as count from nagi.actor_card_candidates`;
  assert.equal(candidates, 0);
  // 止めている人には候補を作らない。
  assert.equal(await database.saveBusinessCardCandidate(ME, content("止めた後")), undefined);

  // 再開すると候補を作り直すジョブが積まれる。前の名刺は戻らない。
  const on = await putPreferences(ME, { featureSwitches: { businessCard: true } });
  assert.equal(on.featureSwitches?.businessCard, true);
  const jobs = await client`select did, source, state from nagi.analysis_jobs`;
  assert.deepEqual(
    jobs.map((job) => ({ ...job })),
    [{ did: ME, source: "bluesky", state: "pending" }],
  );
  assert.equal((await getActorProfile(ME)).tagline, undefined);
  // 何度 ON を送っても積み増さない。
  await putPreferences(ME, { featureSwitches: { businessCard: true } });
  assert.equal((await client`select count(*)::int as count from nagi.analysis_jobs`)[0].count, 1);

  const fresh = await makeCandidate("新しい");
  await putPreferences(ME, { acceptBusinessCardCandidate: fresh });
  assert.equal((await getActorProfile(ME)).tagline, "新しいの紹介");
});

test("名刺の通知を切っている人には候補の通知を出さない（設定画面からは選べる）", { skip }, async () => {
  await seed();
  await client`insert into nagi.notification_preferences (did, preferences, updated_at)
    values (${ME}, ${JSON.stringify({ analysis: { list: false, push: false } })}::jsonb, now())`;
  const id = await makeCandidate("候補");
  assert.deepEqual((await getNotifications(ME, 20)).items, []);
  assert.equal((await getUnreadCount(ME)).count, 0);
  assert.equal((await getPreferences(ME)).businessCardCandidate?.id, id);
});

test("acceptBusinessCardCandidate の形が違えば 400 で、何も書かない", { skip }, async () => {
  await seed();
  for (const value of ["", "not-a-uuid", 1, null])
    await assert.rejects(
      putPreferences(ME, { acceptBusinessCardCandidate: value } as never),
      (error) => error instanceof ApiError && error.status === 400,
    );
  // 候補が無いときの「これにする」は 409（置き換わった・止めたと同じ扱い）。
  await assert.rejects(
    putPreferences(ME, { acceptBusinessCardCandidate: crypto.randomUUID() }),
    (error) => error instanceof ApiError && error.status === 409,
  );
});

test("人物検索の埋め込みには、出している名刺のひとことだけを入れる", { skip }, async () => {
  await seed();
  await client`update nagi.profiles set embedding = null where did = ${ME}`;
  const id = await makeCandidate("候補");
  embedInputs = [];
  assert.equal(await embedPendingBatch("profiles"), 1);
  assert.equal(embedInputs.some((text) => text.includes("候補のひとこと")), false, "候補を入れない");

  await putPreferences(ME, { acceptBusinessCardCandidate: id });
  embedInputs = [];
  assert.equal(await embedPendingBatch("profiles"), 1);
  assert.equal(embedInputs.some((text) => text.includes("候補のひとこと")), true);

  await putPreferences(ME, { featureSwitches: { businessCard: false } });
  embedInputs = [];
  assert.equal(await embedPendingBatch("profiles"), 1);
  assert.deepEqual(embedInputs, ["me"], "非表示にした名刺のひとことを入れない");
});

const pendingJobs = async () =>
  (await client`select count(*)::int as count from nagi.analysis_jobs where state = 'pending'`)[0].count as number;

test("OFF→ON を何度繰り返しても、待っている再開のジョブは1件（台帳258）", { skip }, async () => {
  await seed();
  const base = new Date("2026-12-24T00:00:00Z").getTime();
  for (let i = 0; i < 30; i++) {
    await putFeatureSwitches(ME, { businessCard: false }, new Date(base + i * 2_000));
    await putFeatureSwitches(ME, { businessCard: true }, new Date(base + i * 2_000 + 1_000));
  }
  assert.equal(await pendingJobs(), 1);
  assert.equal((await client`select count(*)::int as count from nagi.analysis_jobs`)[0].count, 1);

  // 掴まれた（processing）後の ON は、新しく積む。OFF のうちに掴まれて飛ばされたかもしれないため。
  await client`update nagi.analysis_jobs set state = 'processing'`;
  await putFeatureSwitches(ME, { businessCard: false }, new Date(base + 100_000));
  await putFeatureSwitches(ME, { businessCard: true }, new Date(base + 101_000));
  await putFeatureSwitches(ME, { businessCard: false }, new Date(base + 102_000));
  await putFeatureSwitches(ME, { businessCard: true }, new Date(base + 103_000));
  assert.equal(await pendingJobs(), 1);

  // 済んだ再開のジョブ（posted / failed）は数えない。次の再開でまた積む。
  await client`update nagi.analysis_jobs set state = 'posted'`;
  await putFeatureSwitches(ME, { businessCard: false }, new Date(base + 200_000));
  await putFeatureSwitches(ME, { businessCard: true }, new Date(base + 201_000));
  assert.equal(await pendingJobs(), 1);
  assert.equal((await client`select count(*)::int as count from nagi.analysis_jobs`)[0].count, 3);
});

test("待っている再開のジョブは、ほかの人の分や初回の分析と取り違えない", { skip }, async () => {
  await seed();
  const other = "did:plc:other";
  await client`insert into nagi.registrations (did, terms_version) values (${other}, 'test')`;
  // 初回の分析（#first）が待っていても、再開のジョブは別に積む（そちらの間隔を変えない）。
  await client`insert into nagi.analysis_jobs (id, did, source) values (${`${ME}#first`}, ${ME}, 'bluesky')`;
  await putFeatureSwitches(other, { businessCard: false });
  await putFeatureSwitches(other, { businessCard: true });
  await putFeatureSwitches(ME, { businessCard: false });
  await putFeatureSwitches(ME, { businessCard: true });
  const jobs = await client`select did from nagi.analysis_jobs where id like '%#resume#%' order by did`;
  assert.deepEqual(jobs.map((job) => job.did), [ME, other]);
});

test("Nagi の利用登録が無い DID は、ON に戻しても分析のジョブを積まない（スイッチは保存する）", { skip }, async () => {
  await seed({ registered: false });
  const off = await putPreferences(ME, { featureSwitches: { businessCard: false } });
  assert.equal(off.featureSwitches?.businessCard, false);
  const on = await putPreferences(ME, { featureSwitches: { businessCard: true } });
  assert.equal(on.featureSwitches?.businessCard, true);
  assert.equal((await client`select count(*)::int as count from nagi.analysis_jobs`)[0].count, 0);
});
