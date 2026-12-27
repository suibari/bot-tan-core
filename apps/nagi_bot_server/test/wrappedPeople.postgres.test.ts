import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_WRAPPED_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_wrapped_test
const testUrl = process.env.NAGI_WRAPPED_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_wrapped_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_wrapped_test";
}
process.env.NAGI_BOT_DID = "did:plc:bot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { loadWrappedMaterial, buildWrappedStats, buildStoredReviewInput } = await import(
  "../src/NagiWrappedFeature.js"
);

const skip = testUrl ? false : "NAGI_WRAPPED_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const tables = [
  database.nagiPosts,
  database.nagiPostMoods,
  database.nagiReactions,
  database.nagiDiaryDayPreferences,
  database.nagiProfiles,
  database.nagiActivityAnalysisPauses,
];

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of tables) {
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
  await client`truncate nagi.posts, nagi.post_moods, nagi.reactions, nagi.diary_day_preferences, nagi.profiles,
    nagi.activity_analysis_pauses`;
});
after(() => client.end());

let seq = 0;
async function post(
  did: string,
  input: { kossori?: boolean; root?: string; parent?: string; quote?: string; at?: string; deleted?: boolean } = {},
) {
  seq += 1;
  const uri = `at://${did}/com.suibari.nagi.post/${seq}`;
  await client`insert into nagi.posts
    (uri, cid, rkey, did, text, record_json, moderation_labels, self_labels,
     reply_root_uri, reply_parent_uri, quote_uri, kossori, record_created_at, indexed_at, deleted_at,
     quote_valid, appview_only, edited)
    values (${uri}, 'cid', ${String(seq)}, ${did}, 'こんにちは', '{}'::jsonb, '{}', '{}',
      ${input.root ?? null}, ${input.parent ?? null}, ${input.quote ?? null}, ${input.kossori ?? false},
      ${input.at ?? "2026-09-01T00:00:00Z"}, now(), ${input.deleted ? new Date().toISOString() : null},
      false, false, false)`;
  return uri;
}

async function react(did: string, subject: string, at = "2026-09-01T00:00:00Z", space = false) {
  seq += 1;
  const uri = space ? `at:space/${did}/reaction/${seq}` : `at://${did}/com.suibari.nagi.reaction/${seq}`;
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
    values (${uri}, 'cid', ${did}, ${subject}, '🎉', '🎉', ${at}, now())`;
}

test("リアクション・返信・引用を数え、こっそりと期間外は数えない（SEASON-04）", { skip }, async () => {
  const me = "did:plc:me";
  const bob = await post("did:plc:bob");
  const carol = await post("did:plc:carol");
  const bot = await post("did:plc:bot");
  const secret = await post("did:plc:secret", { kossori: true });
  const secretReply = await post("did:plc:secret2", { root: secret, parent: secret });
  const mine = await post(me);

  await react(me, bob);
  await react(me, bob, "2026-09-02T00:00:00Z", true); // space のリアクションも数える
  await post(me, { root: bob, parent: bob });
  await post(me, { quote: carol });
  await react(me, bot);
  await react(me, mine); // 自分の投稿は数えない
  await react(me, secret); // こっそり投稿
  await react(me, secretReply); // こっそりスレッドの返信
  await post(me, { root: secret, parent: secret }); // こっそりスレッドへの返信
  await post(me, { quote: secret }); // こっそりの引用
  await react(me, carol, "2026-12-26T00:00:00Z"); // 固定のあと
  await post(me, { root: carol, parent: carol, deleted: true }); // 消した返信

  const material = await loadWrappedMaterial(me, 2026);
  const stats = buildWrappedStats(material, 2026, me);
  assert.deepEqual(stats.people, [
    { did: "did:plc:bob", count: 3 },
    // 同数・同時刻なら DID 順。
    { did: "did:plc:bot", count: 1 },
    { did: "did:plc:carol", count: 1 },
  ]);
});

test("流行語大賞の材料の投稿を総評の材料と一緒に固定し、総評の言葉は頻度のまま（SEASON-25）", () => {
  const at = (day: number) => new Date(`2026-06-${String(day).padStart(2, "0")}T20:00:00+09:00`);
  const material = {
    displayName: "テスト",
    japanese: true,
    timeZone: "Asia/Tokyo",
    posts: [
      ...[1, 2, 3, 4, 5].map((d) => ({ uri: `p${d}`, text: "散歩たのしかった", createdAt: at(d), valence: 3 })),
      ...[6, 7, 8, 9, 10, 11].map((d) => ({ uri: `q${d}`, text: "残業つらい会議", createdAt: at(d), valence: -3 })),
    ],
    reactions: [],
    interactions: [],
  };
  const stats = buildWrappedStats(material, 2026, "did:plc:me");
  const input = buildStoredReviewInput(material, stats, 2026);
  // 気分がプラスの投稿だけを材料にする。
  // 代表ポストへリンクするため、材料の投稿は uri を持つ（LLM には読ませない）。
  assert.deepEqual(input.buzzword, {
    japanese: true,
    posts: [1, 2, 3, 4, 5].map((d) => ({ text: "散歩たのしかった", month: 6, uri: `p${d}` })),
  });
  // 総評の材料の「よく使った言葉」は従来どおり頻度の上位（会議も入る）。
  assert.equal(input.words.includes("会議"), true);
});

// アクティビティ解析（#407）。止めていた期間の投稿・リアクションは、再開した後もふりかえりに数えない。
test("止めていた期間の投稿・リアクション・関わりは、ふりかえりの材料にしない", { skip }, async () => {
  const me = "did:plc:me";
  const bob = await post("did:plc:bob");
  await post(me, { at: "2026-08-01T00:00:00Z" });
  await database.setActivityAnalysisEnabled(me, false, new Date("2026-09-01T00:00:00Z"));
  await post(me, { at: "2026-09-10T00:00:00Z" });
  await post(me, { root: bob, parent: bob, at: "2026-09-11T00:00:00Z" });
  await react(me, bob, "2026-09-12T00:00:00Z");
  await database.setActivityAnalysisEnabled(me, true, new Date("2026-10-01T00:00:00Z"));
  await post(me, { at: "2026-10-10T00:00:00Z" });

  const material = await loadWrappedMaterial(me, 2026);
  assert.deepEqual(
    material.posts.map((p) => p.createdAt.toISOString().slice(0, 10)),
    ["2026-08-01", "2026-10-10"],
  );
  assert.equal(material.reactions.length, 0);
  assert.equal(material.interactions.length, 0);
});
