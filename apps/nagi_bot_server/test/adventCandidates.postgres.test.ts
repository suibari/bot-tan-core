import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_ADVENT_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_advent_test
const testUrl = process.env.NAGI_ADVENT_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_advent_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_advent_test";
}
process.env.NAGI_BOT_DID = "did:plc:bot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { loadAdventCandidates } = await import("../src/NagiAdventFeature.js");
const { isAdventOrnamentsSyncWindow, syncAdventOrnaments } = await import(
  "../src/nagiAdventOrnaments.js"
);
const { isAdventPresentWriteTime, loadAdventPresentMaterial, writeAdventPresents } = await import(
  "../src/nagiAdventPresents.js"
);

const skip = testUrl ? false : "NAGI_ADVENT_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const tables = [
  database.nagiPosts,
  database.nagiPostMoods,
  database.nagiActors,
  database.nagiProfiles,
  database.nagiAdventCards,
  database.nagiAdventRejections,
  database.nagiOperatorActions,
  database.nagiReactions,
  database.nagiAdventOrnaments,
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
  await client`truncate nagi.posts, nagi.post_moods, nagi.actors, nagi.profiles, nagi.advent_cards, nagi.advent_rejections, nagi.operator_actions, nagi.reactions, nagi.advent_ornaments`;
});
after(() => client.end());

async function actor(did: string, joinedAt = "2026-08-01T00:00:00Z", profileLabels: string[] = []) {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${did}, ${did.slice(8) + ".test"}, 'https://pds', 'active', now())`;
  await client`insert into nagi.profiles (did, display_name, moderation_labels, created_at, indexed_at)
    values (${did}, ${did.slice(8)}, ${profileLabels}, ${joinedAt}, now())`;
}

let seq = 0;
async function post(
  did: string,
  input: {
    text?: string;
    valence?: number;
    userValence?: number;
    expressive?: boolean;
    kossori?: boolean;
    root?: string;
    parent?: string;
    labels?: string[];
    selfLabels?: string[];
    moderationVersion?: string | null;
    article?: boolean;
    at?: string;
    deleted?: boolean;
  } = {},
) {
  seq += 1;
  const uri = `at://${did}/com.suibari.nagi.post/${seq}`;
  await client`insert into nagi.posts
    (uri, cid, rkey, did, text, record_json, moderation_labels, moderation_version, self_labels,
     reply_root_uri, reply_parent_uri, kossori, record_created_at, indexed_at, deleted_at,
     quote_valid, appview_only, edited)
    values (${uri}, 'cid', ${String(seq)}, ${did}, ${input.text ?? "今日はじめてパンを焼いたらふわふわにできた！"},
      ${JSON.stringify(input.article ? { article: true } : {})}::jsonb, ${input.labels ?? []},
      ${input.moderationVersion === undefined ? "v1" : input.moderationVersion},
      ${input.selfLabels ?? []}, ${input.root ?? null}, ${input.parent ?? null}, ${input.kossori ?? false},
      ${input.at ?? "2026-09-01T00:00:00Z"}, now(), ${input.deleted ? new Date().toISOString() : null},
      false, false, false)`;
  await client`insert into nagi.post_moods (post_uri, did, cid, valence, expressive, version, scored_at, user_valence)
    values (${uri}, ${did}, 'cid', ${input.valence ?? 4}, ${input.expressive ?? true}, 'v', now(), ${input.userValence ?? null})`;
  return uri;
}

const uris = async (minValence = 3) =>
  (await loadAdventCandidates({ year: 2026, day: 1, minValence }))
    .flatMap((user) => user.posts.map((p) => p.uri))
    .sort();

test("除外条件に当たるポストは候補にしない", { skip }, async () => {
  await actor("did:plc:alice");
  await actor("did:plc:labeled", undefined, ["sexual"]);
  await actor("did:plc:bot");
  const ok = await post("did:plc:alice");
  await post("did:plc:alice", { valence: 2 });
  await post("did:plc:alice", { expressive: false });
  await post("did:plc:alice", { kossori: true });
  await post("did:plc:alice", { labels: ["graphic"] });
  await post("did:plc:alice", { selfLabels: ["nudity"] });
  await post("did:plc:alice", { moderationVersion: null });
  await post("did:plc:alice", { text: "||ネタバレ||映画が最高だった！楽しかった" });
  await post("did:plc:alice", { text: "おはよう" });
  await post("did:plc:alice", { article: true });
  await post("did:plc:alice", { at: "2026-06-30T00:00:00Z" });
  // 12/1 の選出時刻（11/30 23:00 JST）より後。
  await post("did:plc:alice", { at: "2026-11-30T14:30:00Z" });
  await post("did:plc:alice", { deleted: true });
  await post("did:plc:labeled");
  await post("did:plc:bot");
  assert.deepEqual(await uris(), [ok]);
});

test("本人が直した気分を優先する", { skip }, async () => {
  await actor("did:plc:alice");
  const raised = await post("did:plc:alice", { valence: 1, userValence: 4 });
  await post("did:plc:alice", { valence: 5, userValence: -2 });
  assert.deepEqual(await uris(), [raised]);
});

test("返信は自分のスレッドの続きだけ。こっそりスレッドは除く", { skip }, async () => {
  await actor("did:plc:alice");
  await actor("did:plc:bob");
  const root = await post("did:plc:alice", { valence: 0 });
  const own = await post("did:plc:alice", { root, parent: root });
  await post("did:plc:bob", { root, parent: root });
  const secret = await post("did:plc:alice", { kossori: true, valence: 0 });
  await post("did:plc:alice", { root: secret, parent: secret });
  assert.deepEqual(await uris(), [own]);
});

test("1人3件まで。選出済みと12月の新規を印付けし、使ったポストは除く", { skip }, async () => {
  await actor("did:plc:alice");
  await actor("did:plc:newbie", "2026-12-01T00:00:00Z");
  for (let i = 0; i < 5; i += 1) await post("did:plc:alice", { valence: 3 + (i % 3) });
  const used = await post("did:plc:newbie", { valence: 5 });
  await post("did:plc:newbie");
  await client`insert into nagi.advent_cards (year, day, did, post_uri, post_cid, title_ja, title_en,
      comment_ja, comment_en, display_name, handle, publish_at, created_at)
    values (2026, 1, 'did:plc:newbie', ${used}, 'cid', 't', 't', 'c', 'c', 'n', 'n', now(), now())`;
  const users = await loadAdventCandidates({ year: 2026, day: 2, minValence: 3 });
  const alice = users.find((u) => u.did === "did:plc:alice")!;
  const newbie = users.find((u) => u.did === "did:plc:newbie")!;
  assert.equal(alice.posts.length, 3);
  assert.equal(alice.picked, false);
  assert.equal(newbie.picked, true);
  assert.equal(newbie.joinedThisMonth, true);
  assert.equal(newbie.posts.length, 1);
  assert.notEqual(newbie.posts[0].uri, used);
});

test("選出時刻の直前14日に Nagi へ投稿した人を最近の人にする（こっそり・削除は数え方が違う）", { skip }, async () => {
  // 12/4 の選出時刻は 12/3 23:00 JST = 12/3 14:00Z。14日前は 11/19 14:00Z。
  for (const did of ["did:plc:recent", "did:plc:kossori", "did:plc:away", "did:plc:deleted", "did:plc:future"])
    await actor(did);
  for (const did of ["did:plc:recent", "did:plc:kossori", "did:plc:away", "did:plc:deleted", "did:plc:future"])
    await post(did, { at: "2026-09-01T00:00:00Z" });
  await post("did:plc:recent", { at: "2026-11-19T14:00:00Z", valence: 0 });
  await post("did:plc:kossori", { at: "2026-12-01T00:00:00Z", kossori: true });
  await post("did:plc:away", { at: "2026-11-19T13:59:59Z" });
  await post("did:plc:deleted", { at: "2026-12-01T00:00:00Z", deleted: true });
  await post("did:plc:future", { at: "2026-12-03T14:00:00Z" });
  const users = await loadAdventCandidates({ year: 2026, day: 4, minValence: 3 });
  const active = Object.fromEntries(users.map((u) => [u.did, u.active]));
  assert.deepEqual(active, {
    "did:plc:recent": true,
    "did:plc:kossori": true,
    "did:plc:away": false,
    "did:plc:deleted": false,
    "did:plc:future": false,
  });
});

test("その年に不採用になったポストは除く（前の年の不採用は関係ない）", { skip }, async () => {
  await actor("did:plc:alice");
  const rejected = await post("did:plc:alice");
  const lastYear = await post("did:plc:alice");
  await client`insert into nagi.advent_rejections (year, post_uri, created_at)
    values (2026, ${rejected}, now()), (2025, ${lastYear}, now())`;
  assert.deepEqual(await uris(), [lastYear]);
});

test("その日すでに見せたポストは除ける", { skip }, async () => {
  await actor("did:plc:alice");
  const a = await post("did:plc:alice");
  const b = await post("did:plc:alice");
  const users = await loadAdventCandidates({ year: 2026, day: 1, minValence: 3, excludeUris: [a] });
  assert.deepEqual(users.flatMap((u) => u.posts.map((p) => p.uri)), [b]);
});

test("非公開の活動も数え、運営の措置がある本文はカード候補から外す", { skip }, async () => {
  const did = "did:plc:alice";
  await actor(did);
  const publicPost = await post(did);
  const privateRoot = await post(did, { kossori: true });
  await post(did, { root: privateRoot, parent: privateRoot, at: "2026-11-29T00:00:00Z" });
  const moderated = await post(did, { valence: 5 });
  await client`insert into nagi.operator_actions (target_type, target_key, action, actor, created_at)
    values ('post', ${moderated}, 'hide', 'moderator fixture', now())`;

  const [candidate] = await loadAdventCandidates({ year: 2026, day: 1, minValence: 3 });
  assert.equal(candidate.active, true);
  assert.deepEqual(candidate.posts.map((item) => item.uri), [publicPost]);
});

/** 作成時刻と取り込み時刻を指定した、みんなの飾りの判定用の投稿・リアクション。 */
async function activity(
  kind: "post" | "reaction",
  did: string,
  createdAt: string,
  indexedAt = createdAt,
  options: { kossori?: boolean; deleted?: boolean } = {},
) {
  seq += 1;
  if (kind === "post")
    await client`insert into nagi.posts
      (uri, cid, rkey, did, text, moderation_labels, self_labels, kossori, record_created_at,
       indexed_at, deleted_at, quote_valid, appview_only, edited)
      values (${`at://${did}/com.suibari.nagi.post/o${seq}`}, 'cid', ${`o${seq}`}, ${did}, 'x', '{}', '{}',
        ${options.kossori ?? false}, ${createdAt}, ${indexedAt},
        ${options.deleted ? indexedAt : null}, false, false, false)`;
  else
    await client`insert into nagi.reactions
      (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
      values (${`at://${did}/com.suibari.nagi.reaction/${seq}`}, 'cid', ${did}, 'at://x/p/1', '👍', '👍',
        ${createdAt}, ${indexedAt})`;
}

test("みんなの飾りは12月に投稿かリアクションをした使えるアカウントだけを足す（SEASON-18）", { skip }, async () => {
  for (const did of ["did:plc:poster", "did:plc:reactor", "did:plc:kossori", "did:plc:november",
    "did:plc:backdated", "did:plc:deleted", "did:plc:bot", "did:plc:late"])
    await actor(did);
  await actor("did:plc:paused");
  await client`update nagi.actors set status = 'suspended' where did = 'did:plc:paused'`;

  await activity("post", "did:plc:poster", "2026-12-03T00:00:00Z");
  await activity("reaction", "did:plc:reactor", "2026-12-24T14:59:00Z");
  await activity("post", "did:plc:kossori", "2026-12-10T00:00:00Z", undefined, { kossori: true });
  await activity("post", "did:plc:november", "2026-11-30T14:59:59Z");
  // 12月の日付を付けて、11月に取り込まれたレコード。
  await activity("post", "did:plc:backdated", "2026-12-02T00:00:00Z", "2026-11-20T00:00:00Z");
  await activity("post", "did:plc:deleted", "2026-12-05T00:00:00Z", undefined, { deleted: true });
  await activity("post", "did:plc:bot", "2026-12-05T00:00:00Z");
  await activity("post", "did:plc:paused", "2026-12-05T00:00:00Z");

  const first = new Date("2026-12-24T14:00:00Z"); // 24日 23:00 JST
  assert.equal(isAdventOrnamentsSyncWindow(2026, new Date(first.getTime() - 1)), false);
  assert.equal(isAdventOrnamentsSyncWindow(2026, first), true);
  // 24日 23:00 の時点では、23:59 のリアクションはまだ取り込まれていない。
  assert.equal(await syncAdventOrnaments(2026, first), 2);
  assert.equal(await syncAdventOrnaments(2026, new Date("2026-12-25T00:00:00Z")), 1);
  const before = await client`select did, x, y, present_token from nagi.advent_ornaments order by did`;
  assert.deepEqual(before.map((r) => r.did), ["did:plc:kossori", "did:plc:poster", "did:plc:reactor"]);
  assert.equal(new Set(before.map((r) => r.present_token)).size, 3);
  for (const row of before) assert.match(row.present_token, /^[A-Za-z0-9_-]{22}$/);

  // 25日 23:59 の投稿は締め切りの後に取り込まれても加わり、26日の投稿は加わらない。
  await activity("post", "did:plc:late", "2026-12-25T14:59:00Z", "2026-12-25T15:03:00Z");
  await activity("post", "did:plc:november", "2026-12-25T15:00:00Z");
  const end = new Date("2026-12-25T15:05:00Z");
  assert.equal(isAdventOrnamentsSyncWindow(2026, end), true);
  assert.equal(await syncAdventOrnaments(2026, end), 1);
  assert.equal(isAdventOrnamentsSyncWindow(2026, new Date("2026-12-25T15:10:00Z")), false);

  // 投稿を消しても行は残り、位置も変わらない。
  await client`update nagi.posts set deleted_at = now() where did = 'did:plc:poster'`;
  assert.equal(await syncAdventOrnaments(2026, end), 0);
  const after = await client`select did, x, y, present_token from nagi.advent_ornaments order by did`;
  assert.deepEqual(after.map((r) => r.did), ["did:plc:kossori", "did:plc:late", "did:plc:poster", "did:plc:reactor"]);
  for (const row of before) {
    const same = after.find((r) => r.did === row.did)!;
    assert.deepEqual([same.x, same.y, same.present_token], [row.x, row.y, row.present_token]);
  }
});

async function presentRow(did: string, createdAt = "2026-12-24T14:00:00Z") {
  await client`insert into nagi.advent_ornaments (year, did, x, y, present_token, created_at)
    values (2026, ${did}, 500, 500, ${did.slice(8).padEnd(22, "0")}, ${createdAt})`;
}
const presents = () =>
  client`select did, present_title_ja, present_comment_ja, present_title_en, present_comment_en,
      present_written_at, present_attempts
    from nagi.advent_ornaments order by did`;
const PRESENT_AT = new Date("2026-12-24T14:00:00Z"); // 24日 23:00 JST
const text = {
  titleJa: "焼きたてのメロンパン",
  titleEn: "Fresh melon bread",
  commentJa: "メロンパン、いい匂いがしたよ。ありがとう、メリークリスマス！",
  commentEn: "Your melon bread smelled great. Thank you, and Merry Christmas!",
};

test("プレゼントの材料は12月の本人の公開投稿だけ（SEASON-23）", { skip }, async () => {
  await actor("did:plc:alice");
  await actor("did:plc:bob");
  const dec = (day: number) => `2026-12-${String(day).padStart(2, "0")}T03:00:00Z`;
  const root = await post("did:plc:alice", { text: "メロンパンを焼いた", at: dec(3), valence: 5 });
  await post("did:plc:alice", { text: "続き：ふわふわだった", root, parent: root, at: dec(3), valence: 1 });
  const other = await post("did:plc:bob", { text: "ボブの投稿", at: dec(4) });
  await post("did:plc:alice", { text: "ボブへの返信", root: other, parent: other, at: dec(4) });
  await post("did:plc:alice", { text: "こっそりの話", kossori: true, at: dec(5) });
  const secret = await post("did:plc:alice", { text: "こっそりの親", kossori: true, at: dec(5) });
  await post("did:plc:alice", { text: "こっそりへの返信", root: secret, parent: secret, at: dec(5) });
  await post("did:plc:alice", { text: "ラベル付き", labels: ["graphic"], at: dec(6) });
  await post("did:plc:alice", { text: "セルフラベル", selfLabels: ["nudity"], at: dec(6) });
  await post("did:plc:alice", { text: "判定待ちの投稿", moderationVersion: null, at: dec(6) });
  await post("did:plc:alice", { text: "||ネタバレ||の話", at: dec(6) });
  await post("did:plc:alice", { text: "ブログ記事の本文", article: true, at: dec(6) });
  await post("did:plc:alice", { text: "消した投稿", deleted: true, at: dec(6) });
  await post("did:plc:alice", { text: "11月の投稿", at: "2026-11-30T14:59:00Z" });
  // 文面を書く時点より後の投稿は入らない。
  await post("did:plc:alice", { text: "25日の投稿", at: "2026-12-24T15:30:00Z" });
  await client`update nagi.posts set indexed_at = record_created_at`;
  const action = await post("did:plc:alice", { text: "運営が措置した投稿", at: dec(7) });
  await client`update nagi.posts set indexed_at = record_created_at`;
  await client`insert into nagi.operator_actions (target_type, target_key, action, created_at)
    values ('post', ${action}, 'hide', now())`;

  const material = await loadAdventPresentMaterial(2026, "did:plc:alice", PRESENT_AT);
  // 気分の高い順。
  assert.deepEqual(material, [
    { date: "2026-12-03", text: "メロンパンを焼いた" },
    { date: "2026-12-03", text: "続き：ふわふわだった" },
  ]);
  const later = await loadAdventPresentMaterial(2026, "did:plc:alice", new Date("2026-12-25T00:00:00Z"));
  assert.ok(later.some((post) => post.text === "25日の投稿"));
});

test("文面は選ばれていない人にだけ書き、材料が無い・書けない・失敗が続く人は定型文にする（SEASON-24）", { skip }, async () => {
  for (const did of ["did:plc:alice", "did:plc:kossori", "did:plc:reactor", "did:plc:unsuitable",
    "did:plc:picked", "did:plc:paused"])
    await actor(did);
  await client`update nagi.actors set status = 'suspended' where did = 'did:plc:paused'`;
  const dec3 = "2026-12-03T03:00:00Z";
  await post("did:plc:alice", { text: "メロンパンを焼いた", at: dec3 });
  await post("did:plc:alice", { text: "こっそりの話", kossori: true, at: dec3 });
  await post("did:plc:kossori", { text: "こっそりだけの人", kossori: true, at: dec3 });
  await post("did:plc:unsuitable", { text: "なんとなく投稿", at: dec3 });
  await post("did:plc:picked", { text: "カードになった人", at: dec3 });
  await post("did:plc:paused", { text: "止まった人", at: dec3 });
  await client`update nagi.posts set indexed_at = record_created_at`;
  await client`insert into nagi.advent_cards (year, day, did, post_uri, post_cid, title_ja, title_en,
      comment_ja, comment_en, display_name, handle, avatar_cid, publish_at, created_at)
    values (2026, 5, 'did:plc:picked', 'at://did:plc:picked/p/1', 'cid', 't', 't', 'c', 'c',
      'picked', 'picked.test', null, '2026-12-04T15:00:00Z', now())`;
  for (const did of ["did:plc:alice", "did:plc:kossori", "did:plc:reactor", "did:plc:unsuitable",
    "did:plc:picked", "did:plc:paused"])
    await presentRow(did);

  assert.equal(isAdventPresentWriteTime(2026, new Date(PRESENT_AT.getTime() - 1)), false);
  assert.equal(isAdventPresentWriteTime(2026, PRESENT_AT), true);
  const seen: { displayName: string; texts: string[] }[] = [];
  const result = await writeAdventPresents(2026, {
    now: PRESENT_AT,
    limit: 10,
    writer: async (input) => {
      seen.push({ displayName: input.displayName, texts: input.posts.map((p) => p.text) });
      return input.displayName === "alice" ? text : undefined;
    },
  });
  assert.deepEqual(result, { personal: 1, fixed: 3, failed: 0 });
  // こっそりの投稿もリアクションだけの人も、モデルへは渡さない。
  assert.deepEqual(seen.sort((a, b) => a.displayName.localeCompare(b.displayName)), [
    { displayName: "alice", texts: ["メロンパンを焼いた"] },
    { displayName: "unsuitable", texts: ["なんとなく投稿"] },
  ]);
  const rows = await presents();
  const by = (did: string) => rows.find((row) => row.did === did)!;
  assert.deepEqual(
    [by("did:plc:alice").present_title_ja, by("did:plc:alice").present_comment_en],
    [text.titleJa, text.commentEn],
  );
  for (const did of ["did:plc:kossori", "did:plc:reactor", "did:plc:unsuitable"]) {
    assert.ok(by(did).present_written_at, did);
    assert.equal(by(did).present_title_ja, null, did);
  }
  for (const did of ["did:plc:picked", "did:plc:paused"]) assert.equal(by(did).present_written_at, null, did);

  // 書き終えた人には二度と書かない。
  assert.deepEqual(
    await writeAdventPresents(2026, { now: PRESENT_AT, limit: 10, writer: async () => text }),
    { personal: 0, fixed: 0, failed: 0 },
  );
});

test("生成の例外はやり直し、3回で定型文に決める（SEASON-24）", { skip }, async () => {
  await actor("did:plc:alice");
  await post("did:plc:alice", { text: "メロンパンを焼いた", at: "2026-12-03T03:00:00Z" });
  await client`update nagi.posts set indexed_at = record_created_at`;
  await presentRow("did:plc:alice");
  const failing = async () => {
    throw new Error("ollama down");
  };
  const errors = console.error;
  console.error = () => {};
  try {
    for (const expected of [{ failed: 1, fixed: 0 }, { failed: 1, fixed: 0 }, { failed: 0, fixed: 1 }]) {
      const result = await writeAdventPresents(2026, { now: PRESENT_AT, writer: failing });
      assert.deepEqual(result, { personal: 0, ...expected });
    }
  } finally {
    console.error = errors;
  }
  const [row] = await presents();
  assert.equal(row.present_attempts, 3);
  assert.ok(row.present_written_at);
  assert.equal(row.present_title_ja, null);
});
