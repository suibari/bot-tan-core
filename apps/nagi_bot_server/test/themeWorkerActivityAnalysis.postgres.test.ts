import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

// 使い捨ての DB 専用（drizzle:push 済みの雛形から作る DB）。アプリの DB に対してフィクスチャを流さない。
const testUrl = process.env.NAGI_RECOMMENDED_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_recommended_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_recommended_test";
}
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { actorsNeedingReasons, refreshThemes } = await import("../src/NagiThemeWorker.js");

const skip = testUrl ? false : "NAGI_RECOMMENDED_TEST_DATABASE_URL が未設定";

beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.actors, nagi.posts, nagi.actor_interest_keywords, nagi.actor_interest_genres,
    nagi.news_reasons, nagi.activity_analysis_pauses`;
});
after(() => client.end());

const alice = "did:plc:alice";
const bob = "did:plc:bob";
let seq = 0;

async function actor(did: string) {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${did}, ${`${did.slice(8)}.test`}, 'https://pds', 'active', now())`;
}
async function post(did: string, text: string, at: string, tags: string[] = []) {
  seq += 1;
  await client`insert into nagi.posts
    (uri, cid, rkey, did, text, tags, record_created_at, indexed_at, record_json)
    values (${`at://${did}/com.suibari.nagi.post/${seq}`}, 'cid', ${String(seq)}, ${did}, ${text},
      ${tags}, ${at}, ${at}, '{}'::jsonb)`;
}

// アクティビティ解析（#407）。止めていた期間の投稿は、再開した後も関心テーマの材料にしない。
test("関心テーマの材料とハッシュタグから、止めていた期間の投稿を外す", { skip }, async () => {
  await actor(alice);
  await post(alice, "朝の散歩に行ってきた #散歩", "2026-12-01T00:00:00Z", ["散歩"]);
  await post(alice, "今日も散歩した #散歩", "2026-12-01T01:00:00Z", ["散歩"]);
  await database.setActivityAnalysisEnabled(alice, false, new Date("2026-12-02T00:00:00Z"));
  await post(alice, "カレーを作った #カレー", "2026-12-03T00:00:00Z", ["カレー"]);
  await post(alice, "またカレー #カレー", "2026-12-04T00:00:00Z", ["カレー"]);
  await database.setActivityAnalysisEnabled(alice, true, new Date("2026-12-05T00:00:00Z"));

  let seen: string[] = [];
  await refreshThemes(alice, async (texts) => {
    seen = texts;
    return { themes: ["散歩"], genres: ["暮らし"] };
  });
  assert.deepEqual(seen.sort(), ["今日も散歩した #散歩", "朝の散歩に行ってきた #散歩"]);
  const keywords = await client`select keyword, source from nagi.actor_interest_keywords where did = ${alice} order by keyword`;
  assert.deepEqual(
    keywords.map((row) => [row.keyword, row.source]),
    [["散歩", "theme"]],
  );
});

test("止めている人は、記事との突合の対象にしない", { skip }, async () => {
  await actor(alice);
  await actor(bob);
  for (const did of [alice, bob]) {
    await client`insert into nagi.actor_interest_genres (did, genre, updated_at) values (${did}, '暮らし', now())`;
    // 突合は直近に活動した人だけが対象（#408）。両方とも活動している状態で、止めた人だけが外れることを見る。
    await post(did, "きょうの投稿", new Date().toISOString());
  }
  await database.setActivityAnalysisEnabled(alice, false);
  assert.deepEqual(await actorsNeedingReasons(10), [bob]);
  await database.setActivityAnalysisEnabled(alice, true);
  assert.deepEqual((await actorsNeedingReasons(10)).sort(), [alice, bob]);
});
