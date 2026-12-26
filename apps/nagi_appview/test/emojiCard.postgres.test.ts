import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// Dedicated disposable database only; never run fixtures against the app database.
const testUrl = process.env.NAGI_EMOJI_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_emoji_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_emoji_test";
}
// 較正値（emojiSimilarDistMax 0.40）を固定するため、モデルを明示する。
process.env.OLLAMA_EMBED_MODEL = "qwen3-embedding:0.6b";
process.env.NAGI_BOT_DID ??= "did:plc:bottan";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { markAuthorActive, markAuthorInactive } = await import("./emojiAuthorActivity.js");
const { getEmojiCard, EMOJI_CARD_SIMILAR_LIMIT } = await import("../src/services/emojiCard.js");
const { EMOJI_REJECTED_LABEL } = await import("../src/services/emoji.js");

const DIMENSIONS = 1024;
/** e0 との cosine 距離が distance になる単位ベクトル（e0 と e1 の平面上）。対象の絵文字は e0 に置く。 */
function vectorAt(distance: number): number[] {
  const cos = 1 - distance;
  const vector = new Array(DIMENSIONS).fill(0);
  vector[0] = cos;
  vector[1] = Math.sqrt(1 - cos * cos);
  return vector;
}
const literal = (vector: number[]) => `[${vector.join(",")}]`;

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  // 一覧の条件（listedEmoji、#426）が作者の活動を見るので、投稿とリアクションの表も作る。
  for (const table of [database.nagiEmojis, database.nagiOperatorActions, database.nagiActors, database.nagiProfiles, database.nagiPosts, database.nagiReactions]) {
    const { schema = "public", name, columns } = getTableConfig(table);
    const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)}`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((column) => `${quote(column.name)} ${column.getSQLType()}${column.primary ? " primary key" : ""}`)
        .join(", ")})`,
    );
  }
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.emojis, nagi.operator_actions, nagi.actors, nagi.profiles, nagi.posts`;
});
after(async () => {
  await client.end();
});

let seq = 0;
async function emoji(
  name: string,
  opts: {
    did?: string;
    /** 対象（e0）からの距離。null は埋め込みなし。 */
    distance?: number | null;
    explained?: boolean;
    adultOnly?: boolean;
    /** null は判定待ち。既定は判定済み（allow）。 */
    moderationVersion?: string | null;
    moderationLabels?: string[];
  } = {},
) {
  const did = opts.did ?? "did:plc:alice";
  const uri = `at://${did}/blue.moji.collection.item/${name.replaceAll(":", "")}-${++seq}`;
  const formats = { version: 1, asset: { kind: "blob", value: "bafkrei", mediaType: "image/png" } };
  const text = (ja: string) => (opts.explained ? `${name}${ja}` : null);
  await client`insert into nagi.emojis
    (uri, cid, did, name, formats, adult_only, moderation_labels, moderation_version, created_at, indexed_at,
     embedding, explanation_short_ja, explanation_short_en, explanation_long_ja, explanation_long_en, explanation_cid)
    values (${uri}, 'cid', ${did}, ${name}, ${JSON.stringify(formats)}::jsonb, ${opts.adultOnly ?? false},
      ${opts.moderationLabels ?? []},
      ${opts.moderationVersion === undefined ? "test-rule" : opts.moderationVersion},
      '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z',
      ${opts.distance === undefined ? null : opts.distance === null ? null : literal(vectorAt(opts.distance))}::vector,
      ${text("の短い説明")}, ${text(" short")}, ${text("の長い説明")}, ${text(" long")}, 'cid')`;
  await markAuthorActive(client, did);
  return uri;
}
async function actor(did: string, opts: { handle?: string; status?: string; displayName?: string; avatarCid?: string } = {}) {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${did}, ${opts.handle ?? "alice.test"}, 'https://pds.test', ${opts.status ?? "active"}, now())`;
  if (opts.displayName)
    await client`insert into nagi.profiles (did, display_name, description, avatar_cid, created_at, indexed_at)
      values (${did}, ${opts.displayName}, '自己紹介', ${opts.avatarCid ?? null}, now(), now())`;
}
const names = (items: { emoji: { name: string } }[]) => items.map((item) => item.emoji.name);

test("1枚分（絵文字・作者・解説・似た絵文字）が1回で揃い、似た絵文字は近い順に下限の内側だけ", { skip: !testUrl }, async () => {
  await actor("did:plc:alice", { displayName: "アリス", avatarCid: "bafyavatar" });
  const uri = await emoji(":ureshii:", { distance: 0, explained: true });
  await emoji(":yatta:", { distance: 0.2, explained: true });
  await emoji(":happy:", { distance: 0.1 });
  await emoji(":edge:", { distance: 0.39 });
  await emoji(":far:", { distance: 0.41 });
  await emoji(":noembed:", { distance: null });
  const card = await getEmojiCard(uri);
  assert.equal(card.emoji.uri, uri);
  assert.deepEqual(card.explanation, {
    short: { ja: ":ureshii:の短い説明", en: ":ureshii: short" },
    long: { ja: ":ureshii:の長い説明", en: ":ureshii: long" },
  });
  assert.deepEqual(names(card.similar), [":happy:", ":yatta:", ":edge:"]);
  // 似た絵文字は絵文字と（あれば）解説だけ。距離・順位・回数・作者を持たない。
  assert.deepEqual(Object.keys(card.similar[1]!).sort(), ["emoji", "explanation"]);
  assert.deepEqual(Object.keys(card.similar[0]!), ["emoji"]);
  assert.deepEqual(Object.keys(card).sort(), ["author", "emoji", "explanation", "similar"]);
  // 返した値に数値が紛れていない（emoji と解説は文字列だけ）。
  assert.equal(JSON.stringify(card.similar).match(/":\s*-?\d/), null);
});

test("似た絵文字は5個まで", { skip: !testUrl }, async () => {
  const uri = await emoji(":target:", { distance: 0 });
  for (let i = 0; i < 8; i++) await emoji(`:near_${i}:`, { distance: 0.05 + i * 0.01 });
  const card = await getEmojiCard(uri);
  assert.equal(EMOJI_CARD_SIMILAR_LIMIT, 5);
  assert.deepEqual(names(card.similar), [":near_0:", ":near_1:", ":near_2:", ":near_3:", ":near_4:"]);
});

test("近いものが無ければ似た絵文字は空、埋め込みの無い絵文字も空", { skip: !testUrl }, async () => {
  const lonely = await emoji(":lonely:", { distance: 0 });
  await emoji(":far:", { distance: 0.5 });
  assert.deepEqual((await getEmojiCard(lonely)).similar, []);
  const noEmbedding = await emoji(":noembed:", { distance: null });
  await emoji(":near:", { distance: 0.01 });
  assert.deepEqual((await getEmojiCard(noEmbedding)).similar, []);
});

test("判定が allow でない・成人向け・全体非表示の絵文字は似た絵文字に含めない（API-17・API-19・API-20）", { skip: !testUrl }, async () => {
  const uri = await emoji(":target:", { distance: 0 });
  await emoji(":pending:", { distance: 0.05, moderationVersion: null });
  await emoji(":legacy:", { distance: 0.05, moderationVersion: "legacy" });
  await emoji(":label:", { distance: 0.05, moderationLabels: ["spam"] });
  await emoji(":rejected:", { distance: 0.05, moderationLabels: [EMOJI_REJECTED_LABEL] });
  await emoji(":adult:", { distance: 0.05, adultOnly: true });
  const hidden = await emoji(":hidden:", { distance: 0.05 });
  await emoji(":hidden_author:", { distance: 0.05, did: "did:plc:hidden" });
  await emoji(":ok:", { distance: 0.3 });
  await client`insert into nagi.operator_actions (target_type, target_key, action)
    values ('emoji', ${hidden}, 'hide'), ('emoji_author', 'did:plc:hidden', 'hide')`;
  assert.deepEqual(names((await getEmojiCard(uri)).similar), [":ok:"]);
});

test("同じ人が同じ名前で登録し直した絵文字は除き、まとめる。別の人の同じ名前は似た絵文字に出す", { skip: !testUrl }, async () => {
  const uri = await emoji(":nope:", { distance: 0 });
  await emoji(":nope:", { distance: 0.01 }); // 同じ人の作り直し
  await emoji(":bye:", { distance: 0.02 });
  await emoji(":bye:", { distance: 0.03 }); // 同じ人の同じ名前が2つ
  await emoji(":nope:", { distance: 0.04, did: "did:plc:bob" });
  const card = await getEmojiCard(uri);
  assert.deepEqual(
    card.similar.map((item) => [item.emoji.name, item.emoji.did]),
    [
      [":bye:", "did:plc:alice"],
      [":nope:", "did:plc:bob"],
    ],
  );
});

test("指定した絵文字が無い・allow でない・全体非表示なら見つからない、URI でなければ不正", { skip: !testUrl }, async () => {
  const status = async (uri: unknown) =>
    getEmojiCard(uri).then(
      () => 200,
      (error: { status?: number }) => error.status,
    );
  assert.equal(await status("at://did:plc:alice/blue.moji.collection.item/missing"), 404);
  assert.equal(await status(await emoji(":pending:", { distance: 0, moderationVersion: null })), 404);
  assert.equal(await status(await emoji(":label:", { distance: 0, moderationLabels: ["spam"] })), 404);
  assert.equal(await status(await emoji(":adult:", { distance: 0, adultOnly: true })), 404);
  const hidden = await emoji(":hidden:", { distance: 0 });
  await client`insert into nagi.operator_actions (target_type, target_key, action) values ('emoji', ${hidden}, 'hide')`;
  assert.equal(await status(hidden), 404);
  assert.equal(await status("at://did:plc:alice/app.bsky.feed.post/x"), 400);
  assert.equal(await status(undefined), 400);
  assert.equal(await status(["at://did:plc:alice/blue.moji.collection.item/a"]), 400);
});

test("作者は did・handle・表示名・アバターだけを返し、自己紹介などは返さない", { skip: !testUrl }, async () => {
  await actor("did:plc:alice", { handle: "alice.test", displayName: "アリス", avatarCid: "bafyavatar" });
  const card = await getEmojiCard(await emoji(":a:", { distance: 0 }));
  assert.deepEqual(card.author, {
    did: "did:plc:alice",
    handle: "alice.test",
    displayName: "アリス",
    avatar: "/api/blob/did%3Aplc%3Aalice/bafyavatar",
  });
  // プロフィールの無い人は handle だけ。
  await actor("did:plc:bob", { handle: "bob.test" });
  const bob = await getEmojiCard(await emoji(":b:", { distance: 0, did: "did:plc:bob" }));
  assert.deepEqual(bob.author, { did: "did:plc:bob", handle: "bob.test" });
});

test("作者が停止・凍結中なら表示名・アバター・handle を返さず状態を返し、解説も返さない（#330）", { skip: !testUrl }, async () => {
  for (const status of ["deactivated", "takendown", "suspended"] as const) {
    await client`truncate nagi.emojis, nagi.actors, nagi.profiles, nagi.posts`;
    await actor("did:plc:alice", { handle: "alice.test", status, displayName: "アリス", avatarCid: "bafyavatar" });
    const card = await getEmojiCard(await emoji(":a:", { distance: 0, explained: true }));
    assert.deepEqual(card.author, { did: "did:plc:alice", accountStatus: status });
    assert.equal(card.explanation, undefined);
  }
});

test("作者のアカウント行が無い・handle 未解決なら did だけ", { skip: !testUrl }, async () => {
  const unknown = await getEmojiCard(await emoji(":a:", { distance: 0, did: "did:plc:unknown" }));
  assert.deepEqual(unknown.author, { did: "did:plc:unknown" });
  // 解決ワーカーは handle を引けないとき did を入れて待つ。表示名があっても出さない。
  await actor("did:plc:unresolved", { handle: "did:plc:unresolved", displayName: "名前", avatarCid: "bafy" });
  const unresolved = await getEmojiCard(await emoji(":b:", { distance: 0, did: "did:plc:unresolved" }));
  assert.deepEqual(unresolved.author, { did: "did:plc:unresolved" });
});

test("似た絵文字の作者が停止中なら、解説は付けずに絵文字だけ出す", { skip: !testUrl }, async () => {
  await actor("did:plc:bob", { handle: "bob.test", status: "suspended" });
  const uri = await emoji(":target:", { distance: 0 });
  await emoji(":bob:", { distance: 0.1, did: "did:plc:bob", explained: true });
  const card = await getEmojiCard(uri);
  assert.deepEqual(card.similar.map((item) => Object.keys(item)), [["emoji"]]);
});

test("直近に活動の無い作者の絵文字は似た絵文字に出さないが、その絵文字のカード自体は開ける（#426）", { skip: !testUrl }, async () => {
  const uri = await emoji(":ureshii:", { distance: 0 });
  await emoji(":yatta:", { distance: 0.1 });
  const quiet = await emoji(":quiet:", { did: "did:plc:quiet", distance: 0.05, explained: true });
  assert.deepEqual(names((await getEmojiCard(uri)).similar), [":quiet:", ":yatta:"]);
  await markAuthorInactive(client, "did:plc:quiet");
  assert.deepEqual(names((await getEmojiCard(uri)).similar), [":yatta:"]);
  const card = await getEmojiCard(quiet);
  assert.equal(card.emoji.uri, quiet);
  assert.equal(card.explanation?.long.ja, ":quiet:の長い説明");
  // 活動が戻れば似た絵文字にも戻る。
  await markAuthorActive(client, "did:plc:quiet", "back");
  assert.deepEqual(names((await getEmojiCard(uri)).similar), [":quiet:", ":yatta:"]);
});
