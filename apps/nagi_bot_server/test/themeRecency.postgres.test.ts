import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる（作り方は nagi_appview/test/recommended.postgres.test.ts）。
//   NAGI_RECOMMENDED_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_recommended_test
const testUrl = process.env.NAGI_RECOMMENDED_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_recommended_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_recommended_test";
}
const { client } = await import("@bsky-affirmative-bot/database");
const { actorsNeedingReasons, actorsNeedingThemes } = await import("../src/NagiThemeWorker.js");

const skip = testUrl ? false : "NAGI_RECOMMENDED_TEST_DATABASE_URL が未設定";

const vector = `[${Array.from({ length: 1024 }, (_, k) => (k === 0 ? 1 : 0)).join(",")}]`;
const LONG_TEXT = "きょうは公園でゆっくり散歩して、季節の花を眺めてきました。";

let seq = 0;

/**
 * テーマ抽出の材料条件（埋め込み済み5件・材料になる投稿5件）を満たす古い投稿を入れる。
 * 活動の判定に引っかからないよう、取り込みもレコードも2ヶ月前にする。
 */
async function seedOldMaterial(did: string) {
  for (let i = 0; i < 5; i++) {
    const n = seq++;
    await client`insert into nagi.posts (uri, cid, rkey, did, text, record_created_at, indexed_at, embedding)
      values (${`at://${did}/p/${n}`}, 'cid', ${String(n)}, ${did}, ${LONG_TEXT},
              now() - interval '2 months', now() - interval '2 months', ${vector}::vector)`;
  }
}

async function seedActor(did: string) {
  await client`insert into nagi.actors (did, handle, pds_url) values (${did}, ${did.slice(8) + ".test"}, 'https://pds.test')`;
  await client`insert into nagi.actor_interest_genres (did, genre) values (${did}, '音楽')`;
  await seedOldMaterial(did);
}

async function addPost(did: string, opts: { createdAgo: string; indexedAgo: string; kossori?: boolean }) {
  const n = seq++;
  await client`insert into nagi.posts (uri, cid, rkey, did, text, record_created_at, indexed_at, kossori)
    values (${`at://${did}/p/${n}`}, 'cid', ${String(n)}, ${did}, 'ひとこと',
            now() - ${opts.createdAgo}::interval, now() - ${opts.indexedAgo}::interval, ${opts.kossori ?? false})`;
}

async function addReaction(did: string, ago: string) {
  const n = seq++;
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
    values (${`at://${did}/r/${n}`}, 'cid', ${did}, ${`at://did:plc:other/p/${n}`}, '👍', '👍',
            now() - ${ago}::interval, now() - ${ago}::interval)`;
}

beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.actors, nagi.posts, nagi.reactions, nagi.actor_interest_genres cascade`;
});
after(() => client.end());

async function bothTargets() {
  const themes = await actorsNeedingThemes(100);
  const reasons = await actorsNeedingReasons(100);
  return { themes: new Set(themes), reasons: new Set(reasons) };
}

test("直近1ヶ月に投稿もリアクションも無い人は、テーマ抽出にもニュース突合にも入らない", { skip }, async () => {
  await seedActor("did:plc:dormant");
  // 1ヶ月より前の投稿とリアクションだけ。
  await addPost("did:plc:dormant", { createdAgo: "40 days", indexedAgo: "40 days" });
  await addReaction("did:plc:dormant", "40 days");

  const { themes, reasons } = await bothTargets();
  assert.ok(!themes.has("did:plc:dormant"));
  assert.ok(!reasons.has("did:plc:dormant"));
});

test("直近1ヶ月に投稿・こっそり投稿・リアクションのどれかがあれば、従来どおり対象になる", { skip }, async () => {
  for (const did of ["did:plc:poster", "did:plc:kossori", "did:plc:reactor"]) await seedActor(did);
  await addPost("did:plc:poster", { createdAgo: "3 days", indexedAgo: "3 days" });
  await addPost("did:plc:kossori", { createdAgo: "20 days", indexedAgo: "20 days", kossori: true });
  await addReaction("did:plc:reactor", "1 day");

  const { themes, reasons } = await bothTargets();
  for (const did of ["did:plc:poster", "did:plc:kossori", "did:plc:reactor"]) {
    assert.ok(themes.has(did), `themes: ${did}`);
    assert.ok(reasons.has(did), `reasons: ${did}`);
  }
});

test("後から取り込んだ古い投稿や、createdAt が未来の古い取り込みでは活動扱いにしない", { skip }, async () => {
  await seedActor("did:plc:backfilled");
  await seedActor("did:plc:future");
  // 照合で最近取り込んだが、書かれたのは2ヶ月前。
  await addPost("did:plc:backfilled", { createdAgo: "60 days", indexedAgo: "1 hour" });
  // createdAt は未来だが、取り込んだのは2ヶ月前。
  await addPost("did:plc:future", { createdAgo: "-30 days", indexedAgo: "60 days" });

  const { themes, reasons } = await bothTargets();
  for (const did of ["did:plc:backfilled", "did:plc:future"]) {
    assert.ok(!themes.has(did), `themes: ${did}`);
    assert.ok(!reasons.has(did), `reasons: ${did}`);
  }
});

test("期間外になっても既存のジャンルは残り、戻って活動すれば TTL 切れとして再び対象になる", { skip }, async () => {
  await seedActor("did:plc:returning");
  await client`update nagi.actors
                  set themes_checked_at = now() - interval '30 days',
                      news_reasons_checked_at = now() - interval '30 days'
                where did = 'did:plc:returning'`;

  let targets = await bothTargets();
  assert.ok(!targets.themes.has("did:plc:returning"));
  assert.ok(!targets.reasons.has("did:plc:returning"));
  const genres = await client`select genre from nagi.actor_interest_genres where did = 'did:plc:returning'`;
  assert.deepEqual(genres.map((row) => row.genre), ["音楽"]);

  await addReaction("did:plc:returning", "1 minute");
  targets = await bothTargets();
  assert.ok(targets.themes.has("did:plc:returning"));
  assert.ok(targets.reasons.has("did:plc:returning"));
});

test("活動していても TTL 内なら対象にしない（TTL は変えていない）", { skip }, async () => {
  await seedActor("did:plc:fresh");
  await addPost("did:plc:fresh", { createdAgo: "1 hour", indexedAgo: "1 hour" });
  await client`update nagi.actors
                  set themes_checked_at = now() - interval '23 hours',
                      news_reasons_checked_at = now() - interval '5 hours'
                where did = 'did:plc:fresh'`;

  const { themes, reasons } = await bothTargets();
  assert.ok(!themes.has("did:plc:fresh"));
  assert.ok(!reasons.has("did:plc:fresh"));
});
