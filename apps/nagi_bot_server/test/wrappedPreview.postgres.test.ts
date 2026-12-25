import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 運営者のふりかえりプレビューの仮生成（docs/seasonal-preview.md）。本番と同じ材料・生成の関数を通り、
// 何も書かないことを確かめる。LLM は差し替えて呼び出しの回数を数える。
// 使い捨ての専用 DB でだけ走らせる（nagi_appview の seasonPreview.postgres.test.ts と同じ DB。表は毎回作り直す）。
//   NAGI_SEASONAL_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_seasonal_test
const testUrl = process.env.NAGI_SEASONAL_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_seasonal_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_seasonal_test";
}
process.env.NAGI_BOT_DID = "did:plc:bot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { buildStoredReviewInput, buildWrappedStats, generateWrappedPreviewTexts, loadWrappedMaterial } = await import(
  "../src/NagiWrappedFeature.js"
);
const { WrappedPreviewCache, WrappedPreviewClosedError, requestWrappedPreview } = await import(
  "../src/wrappedPreviewCache.js"
);

const skip = testUrl ? false : "NAGI_SEASONAL_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const OPERATOR = "did:plc:operator";
const beforeWrapped = new Date("2026-12-25T12:00:00+09:00");

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of [
    database.nagiProfiles,
    database.nagiWrappedResults,
    database.nagiActivityAnalysisPauses,
    database.nagiPosts,
    database.nagiPostMoods,
    database.nagiReactions,
    database.nagiDiaryDayPreferences,
  ]) {
    const { schema = "public", name, columns } = getTableConfig(table);
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)}`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((c) => `${quote(c.name)} ${"enum" in c ? "text" : c.getSQLType()}`)
        .join(", ")})`,
    );
  }
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.profiles, nagi.wrapped_results, nagi.activity_analysis_pauses, nagi.posts,
    nagi.post_moods, nagi.reactions, nagi.diary_day_preferences`;
  await client`insert into nagi.profiles (did, display_name, created_at, indexed_at) values (${OPERATOR}, 'うんえい', now(), now())`;
});
after(() => client.end());

let seq = 0;
async function post(text: string, at: string, input: { kossori?: boolean; root?: string; deleted?: boolean } = {}) {
  seq += 1;
  const uri = `at://${OPERATOR}/com.suibari.nagi.post/${seq}`;
  // 流行語大賞の材料はうれしい気持ちの投稿なので、気分を付けておく。
  await client`insert into nagi.post_moods (post_uri, did, cid, valence, expressive, version, scored_at)
    values (${uri}, ${OPERATOR}, 'cid', 3, true, 'test', now())`;
  await client`insert into nagi.posts
    (uri, cid, rkey, did, text, record_json, moderation_labels, self_labels, kossori, record_created_at, indexed_at,
     quote_valid, appview_only, edited, reply_root_uri, reply_parent_uri, deleted_at)
    values (${uri}, 'cid', ${String(seq)}, ${OPERATOR}, ${text}, '{}'::jsonb,
      '{}', '{}', ${input.kossori ?? false}, ${at}, now(), false, false, false, ${input.root ?? null}, ${input.root ?? null},
      ${input.deleted ? new Date().toISOString() : null})`;
  return uri;
}

/** 流行語大賞の材料が揃う件数（BUZZWORD_MIN_POSITIVE_POSTS）の投稿。 */
async function yearOfPosts() {
  for (const [i, month] of ["03", "05", "07", "09", "12"].entries())
    await post(`カレーをつくった。おいしくできた その${i + 1}`, `2026-${month}-01T03:00:00Z`);
}

/** 呼び出しを数える LLM の差し替え。受け取った材料も残す。 */
function fakeGenerators() {
  const calls = { review: [] as unknown[], buzzwords: [] as unknown[] };
  return {
    calls,
    generators: {
      review: async (input: unknown) => {
        calls.review.push(input);
        return "カレーの1年だったね";
      },
      buzzwords: async (input: unknown) => {
        calls.buzzwords.push(input);
        return [{ term: "カレー", comment: "いい言葉" }];
      },
    },
  };
}

const wrappedRows = () => client`select * from nagi.wrapped_results`;

test("仮生成は本番と同じ材料で総評と流行語大賞を書き、結果の行を作らない", { skip }, async () => {
  await yearOfPosts();
  const { calls, generators } = fakeGenerators();

  const texts = await generateWrappedPreviewTexts(OPERATOR, 2026, generators);
  assert.deepEqual(texts, {
    review: "カレーの1年だったね",
    reviewLang: "ja",
    buzzwords: [{ term: "カレー", comment: "いい言葉" }],
  });
  // 本番の材料（buildStoredReviewInput）と同じものを渡している。
  const material = await loadWrappedMaterial(OPERATOR, 2026);
  const expected = buildStoredReviewInput(material, buildWrappedStats(material, 2026, OPERATOR), 2026);
  assert.deepEqual(calls.review, [expected]);
  assert.ok(expected.buzzword?.posts.length);
  assert.deepEqual(calls.buzzwords, [expected.buzzword]);
  assert.equal((await wrappedRows()).length, 0);
});

test("流行語大賞の材料は公開投稿だけで uri を持ち、代表ポストの postUri は生成結果のまま返す（保存しない）", { skip }, async () => {
  await yearOfPosts();
  const secret = await post("カレーをこっそりつくった", "2026-02-01T03:00:00Z", { kossori: true });
  const secretReply = await post("カレーの返事", "2026-02-02T03:00:00Z", { root: secret });
  const removed = await post("カレーを消した", "2026-02-03T03:00:00Z", { deleted: true });
  const material = await loadWrappedMaterial(OPERATOR, 2026);
  const expected = buildStoredReviewInput(material, buildWrappedStats(material, 2026, OPERATOR), 2026);
  const uris = expected.buzzword?.posts.map((p) => p.uri) ?? [];
  assert.equal(uris.length, 5);
  assert.ok(uris.every((uri) => uri?.startsWith(`at://${OPERATOR}/com.suibari.nagi.post/`)));
  for (const hidden of [secret, secretReply, removed]) assert.equal(uris.includes(hidden), false);

  const postUri = uris[0]!;
  const texts = await generateWrappedPreviewTexts(OPERATOR, 2026, {
    review: async () => "カレーの1年だったね",
    buzzwords: async () => [{ term: "カレー", comment: "いい言葉", postUri }],
  });
  assert.deepEqual(texts.buzzwords, [{ term: "カレー", comment: "いい言葉", postUri }]);
  assert.equal((await wrappedRows()).length, 0);
});

test("流行語大賞が書けなくても総評は書く（本番と同じ）。総評が書けなければ失敗", { skip }, async () => {
  await post("カレーをつくった。おいしくできた", "2026-03-01T03:00:00Z");
  const texts = await generateWrappedPreviewTexts(OPERATOR, 2026, {
    review: async () => "いい1年",
    buzzwords: async () => {
      throw new Error("boom");
    },
  });
  assert.deepEqual(texts.buzzwords, []);
  assert.equal(texts.review, "いい1年");
  await assert.rejects(
    generateWrappedPreviewTexts(OPERATOR, 2026, {
      review: async () => {
        throw new Error("review failed");
      },
      buzzwords: async () => [],
    }),
    /review failed/,
  );
  assert.equal((await wrappedRows()).length, 0);
});

test("投稿が無ければ LLM を呼ばない", { skip }, async () => {
  const { calls, generators } = fakeGenerators();
  assert.deepEqual(await generateWrappedPreviewTexts(OPERATOR, 2026, generators), { buzzwords: [] });
  assert.equal(calls.review.length + calls.buzzwords.length, 0);
});

test("問い合わせを繰り返しても LLM は1回。refresh でだけ作り直す。何も書かない", { skip }, async () => {
  await yearOfPosts();
  const { calls, generators } = fakeGenerators();
  const cache = new WrappedPreviewCache((did, year) => generateWrappedPreviewTexts(did, year, generators), () => beforeWrapped);
  const ask = (refresh = false) => requestWrappedPreview({ did: OPERATOR, year: 2026, refresh }, cache, beforeWrapped);

  assert.equal((await ask()).state, "generating");
  await Promise.all([ask(), ask(), ask()]);
  await cache.settled();
  for (let i = 0; i < 3; i += 1) assert.equal((await ask()).review, "カレーの1年だったね");
  assert.equal(calls.review.length, 1);
  assert.equal(calls.buzzwords.length, 1);

  assert.equal((await ask(true)).state, "generating");
  await cache.settled();
  assert.equal((await ask()).state, "ready");
  assert.equal(calls.review.length, 2);
  assert.equal((await wrappedRows()).length, 0);
});

test("アクティビティ解析を止めている人・公開後は断る", { skip }, async () => {
  const { calls, generators } = fakeGenerators();
  const cache = new WrappedPreviewCache((did, year) => generateWrappedPreviewTexts(did, year, generators), () => beforeWrapped);
  await assert.rejects(
    requestWrappedPreview({ did: OPERATOR, year: 2026 }, cache, new Date("2026-12-26T00:00:00+09:00")),
    (e: unknown) => e instanceof WrappedPreviewClosedError && e.reason === "closed",
  );
  await database.setActivityAnalysisEnabled(OPERATOR, false);
  await assert.rejects(
    requestWrappedPreview({ did: OPERATOR, year: 2026 }, cache, beforeWrapped),
    (e: unknown) => e instanceof WrappedPreviewClosedError && e.reason === "paused",
  );
  assert.equal(calls.review.length, 0);
});
