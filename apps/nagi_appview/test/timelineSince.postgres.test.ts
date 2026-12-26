import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_TIMELINE_SINCE_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_timeline_since_test
const testUrl = process.env.NAGI_TIMELINE_SINCE_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_timeline_since_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL =
    "postgres://user:pass@localhost:5432/nagi_timeline_since_test";
}
process.env.NAGI_BOT_DID = "did:plc:sincebot";

const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
const { is } = await import("drizzle-orm");
const { encodeCursor, getTimeline, getTimelineSince, parseFeedPosition } = await import(
  "../src/queries/timeline.js"
);
const { createPublicApp } = await import("../src/app.js");

const skip = testUrl ? false : "NAGI_TIMELINE_SINCE_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const BOT = "did:plc:sincebot";
const VIEWER = "did:plc:viewer";
const ALICE = "did:plc:alice";
const MUTED = "did:plc:muted";
const QUIET = "did:plc:quiet";
const STRANGER = "did:plc:stranger";
const postUri = (did: string, key: string) => `at://${did}/com.suibari.nagi.post/${key}`;
const minute = (n: number) =>
  new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + n * 60_000).toISOString();
const token = (indexedAt: string, uri: string) =>
  Buffer.from(JSON.stringify([indexedAt, uri])).toString("base64url");

type Item = {
  uri: string;
  indexedAt: string;
  conversation?: { threadRootUri: string; bubbles: { post: { uri: string } }[] };
};
const uris = (items: Item[]) => items.map((item) => item.uri);

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of Object.values(database)) {
    if (!is(table, PgTable)) continue;
    const { schema = "public", name, columns } = getTableConfig(table);
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)} cascade`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((c) => `${quote(c.name)} ${"enum" in c ? "text" : c.getSQLType()}`)
        .join(", ")})`,
    );
  }
  const actor = (did: string, handle: string, status = "active") =>
    client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
      values (${did}, ${handle}, 'https://pds.test', ${status}, now())`;
  const profile = (did: string, displayName: string) =>
    client`insert into nagi.profiles (did, display_name, description, avatar_cid, moderation_labels, created_at, indexed_at)
      values (${did}, ${displayName}, '', null, '{}', now(), now())`;
  const post = (
    did: string,
    key: string,
    at: string,
    extra: { root?: string; kossori?: boolean; tags?: string[]; labels?: string[] } = {},
  ) =>
    client`insert into nagi.posts
      (uri, cid, rkey, did, text, record_created_at, indexed_at, moderation_labels, self_labels,
       moderation_version, kossori, appview_only, edited, quote_valid, record_json,
       reply_root_uri, reply_parent_uri, tags)
      values (${postUri(did, key)}, 'cid', ${key}, ${did}, ${key}, ${at}::timestamptz, ${at}::timestamptz,
        ${extra.labels ?? []}, '{}', 'legacy', ${extra.kossori ?? false}, false, false, false, '{}',
        ${extra.root ?? null}, ${extra.root ?? null}, ${extra.tags ?? []})`;

  for (const [did, handle] of [
    [VIEWER, "viewer.test"],
    [ALICE, "alice.test"],
    [MUTED, "muted.test"],
    [STRANGER, "stranger.test"],
    [BOT, "bot.test"],
  ] as const) {
    await actor(did, handle);
    await profile(did, handle);
  }
  await actor(QUIET, "quiet.test", "deactivated");
  await profile(QUIET, "quiet.test");
  await client`insert into nagi.private_list_members (owner_did, member_did, created_at)
    values (${VIEWER}, ${ALICE}, now()), (${VIEWER}, ${MUTED}, now())`;
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at)
    values (${VIEWER}, 'actor', ${MUTED}, now())`;

  // アリスが1分おきに40件。偶数番はタグ付き。
  for (let i = 0; i < 40; i++)
    await post(ALICE, `a${String(i).padStart(2, "0")}`, minute(i), {
      tags: i % 2 === 0 ? ["sky"] : [],
    });
  // ミュートした人・停止中の人・こっそり・知らない人（ホーム外）を間に挟む。
  for (let i = 0; i < 40; i += 3) {
    await post(MUTED, `m${i}`, minute(i + 0.3), { tags: ["sky"] });
    await post(QUIET, `q${i}`, minute(i + 0.4), { tags: ["sky"] });
    await post(ALICE, `k${i}`, minute(i + 0.5), { kossori: true, tags: ["sky"] });
    await post(STRANGER, `s${i}`, minute(i + 0.6), { tags: ["sky"] });
  }
  // a05 のスレッドに35分の返信がある。会話カードの代表（位置）は返信の時刻になる。
  await post(ALICE, "r05", minute(35.5), { root: postUri(ALICE, "a05") });
  // リスト外の返信と、参加してもホームに載らないスレッドを作る。
  const activeRoot = postUri(ALICE, "a06");
  await post(STRANGER, "early06", minute(22), { root: activeRoot });
  await post(ALICE, "add06", minute(23), { root: activeRoot });
  await post(STRANGER, "later06", minute(24), { root: activeRoot });
  await post(STRANGER, "r06", minute(41), { root: activeRoot });
  await post(ALICE, "rs0", minute(42), { root: postUri(STRANGER, "s0") });
  // botたんとミュートした人の返信は、新しくても代表にならない。
  await post(BOT, "b10", minute(43), { root: postUri(ALICE, "a10") });
  await client`insert into nagi.bot_reply_jobs (source_uri, source_cid, author_did, record_json, state, reply_uri)
    values (${postUri(ALICE, "a10")}, 'cid', ${ALICE}, '{}', 'posted', ${postUri(BOT, "b10")})`;
  await post(MUTED, "m10", minute(44), { root: postUri(ALICE, "a10") });
  await post(STRANGER, "adult", minute(43), { root: postUri(ALICE, "a11"), labels: ["sexual"] });
  await post(STRANGER, "hidden", minute(44), { root: postUri(ALICE, "a12") });
  await post(QUIET, "inactive", minute(45), { root: postUri(ALICE, "a12") });
  await post(STRANGER, "deleted", minute(46), { root: postUri(ALICE, "a12") });
  await client`update nagi.posts set deleted_at = now() where uri = ${postUri(STRANGER, "deleted")}`;
  const hiddenRoot = postUri(ALICE, "hidden-root");
  await post(ALICE, "hidden-root", minute(-2));
  await post(STRANGER, "hidden-root-reply", minute(47), { root: hiddenRoot });
  await client`insert into nagi.operator_actions (target_type, target_key, action, actor)
    values ('post', ${postUri(STRANGER, "hidden")}, 'hide', 'test'),
      ('post', ${hiddenRoot}, 'hide', 'test')`;
});
after(() => client.end());

/** 比べるためのフィード：通常取得で全部を新しい順に引いたもの。 */
async function fullFeed(opts: Parameters<typeof getTimeline>[0]) {
  const all: Item[] = [];
  let cursor: string | undefined;
  do {
    const page = await getTimeline({ ...opts, limit: 7, cursor });
    all.push(...(page.items as Item[]));
    cursor = page.cursor;
  } while (cursor);
  return all;
}

const FEEDS = {
  global: { group: true },
  home: { viewerDid: VIEWER, homeDid: VIEWER, group: true },
  globalWithMutes: { viewerDid: VIEWER, group: true },
  tag: { tag: "sky", viewerDid: VIEWER, searchResults: true },
} as const;

test("位置トークンは cursor と同じ形を厳密に読む", () => {
  const uri = postUri(ALICE, "a01");
  assert.deepEqual(parseFeedPosition(token(minute(1), uri)), [new Date(minute(1)), uri]);
  assert.deepEqual(parseFeedPosition(encodeCursor(new Date(minute(1)), uri)), [
    new Date(minute(1)),
    uri,
  ]);
  for (const bad of [
    undefined,
    "",
    "not-base64-json",
    token("yesterday", uri),
    token(minute(1), "https://example.com"),
    Buffer.from(JSON.stringify([minute(1)])).toString("base64url"),
    Buffer.from(JSON.stringify({ indexedAt: minute(1), uri })).toString("base64url"),
    ["a", "b"],
    "x".repeat(2000),
  ])
    assert.equal(parseFeedPosition(bad), undefined, String(bad));
});

for (const [name, opts] of Object.entries(FEEDS)) {
  test(`${name}: どの位置からでも、通常取得と同じ並び・同じ除外で前後を返す`, { skip }, async () => {
    const full = await fullFeed({ ...opts, limit: 7 });
    assert.ok(full.length > 20, `${name} の件数 ${full.length}`);
    // 除外の前提：停止中の人とこっそりはどのフィードにも出ず、ミュートは閲覧者のフィードで消える。
    const authors = new Set(full.map((item) => item.uri.split("/")[2]));
    assert.ok(!authors.has(QUIET));
    assert.ok(!uris(full).some((uri) => uri.includes("/k")));
    if ("viewerDid" in opts) assert.ok(!authors.has(MUTED));
    if ("homeDid" in opts)
      assert.ok(full.every((item) => item.conversation?.threadRootUri.split("/")[2] === ALICE));
    for (let index = 0; index < full.length; index++) {
      const anchor = full[index];
      const page = await getTimelineSince({
        ...opts,
        limit: 4,
        trailing: 3,
        since: [new Date(anchor.indexedAt), anchor.uri],
      });
      // 位置より新しいカードを古い順に、直上から4件。
      const newer = full.slice(0, index).reverse();
      assert.deepEqual(uris(page.items as Item[]), uris(newer.slice(0, 4)), `${name} #${index}`);
      assert.equal(page.hasNewer, newer.length > 4);
      assert.equal(Boolean(page.newerCursor), newer.length > 4);
      // 位置ちょうどを含め、位置以前を新しい順に3件。
      assert.deepEqual(uris(page.trailing as Item[]), uris(full.slice(index, index + 3)));
      assert.equal(page.hasMore, full.length > index + 3);
    }
  });
}

test("継続カーソルで上へ読み進めると、先頭まで重複なく届く", { skip }, async () => {
  const opts = FEEDS.home;
  const full = await fullFeed({ ...opts, limit: 7 });
  const anchor = full.at(-3)!;
  const collected: Item[] = [];
  let since: [Date, string] = [new Date(anchor.indexedAt), anchor.uri];
  for (let round = 0; round < 50; round++) {
    const page = await getTimelineSince({ ...opts, limit: 5, trailing: 0, since });
    collected.push(...(page.items as Item[]));
    if (!page.hasNewer) break;
    since = parseFeedPosition(page.newerCursor)!;
  }
  assert.deepEqual(uris(collected), uris(full.slice(0, -3).reverse()));
});

test("trailing の続きは通常の cursor でそのまま下へ読める", { skip }, async () => {
  const opts = FEEDS.global;
  const full = await fullFeed({ ...opts, limit: 7 });
  const anchor = full[10];
  const page = await getTimelineSince({
    ...opts,
    limit: 3,
    trailing: 5,
    since: [new Date(anchor.indexedAt), anchor.uri],
  });
  const older = await getTimeline({ ...opts, limit: 4, cursor: page.cursor });
  assert.deepEqual(uris(older.items as Item[]), uris(full.slice(15, 19)));

  // trailing=0 でも、位置そのものから下へ続けられる。
  const none = await getTimelineSince({
    ...opts,
    limit: 3,
    trailing: 0,
    since: [new Date(anchor.indexedAt), anchor.uri],
  });
  assert.deepEqual(none.trailing, []);
  assert.equal(none.hasMore, true);
  const below = await getTimeline({ ...opts, limit: 2, cursor: none.cursor });
  assert.deepEqual(uris(below.items as Item[]), uris(full.slice(11, 13)));
});

test("会話カードは代表（最新の人の投稿）の位置で並び、スレッドは1回だけ出る", { skip }, async () => {
  const full = await fullFeed({ ...FEEDS.global, limit: 7 });
  const card = full.find((item) => item.conversation?.threadRootUri === postUri(ALICE, "a05"))!;
  assert.equal(card.uri, postUri(ALICE, "r05"));
  const page = await getTimelineSince({
    ...FEEDS.global,
    limit: 100,
    trailing: 0,
    since: [new Date(minute(4)), postUri(ALICE, "a04")],
  });
  const roots = (page.items as Item[]).map((item) => item.conversation?.threadRootUri);
  assert.equal(roots.filter((root) => root === postUri(ALICE, "a05")).length, 1);
  assert.ok(!uris(page.items as Item[]).includes(postUri(BOT, "b10")));
});

test("ホームはリスト外の返信でメンバーの会話を先頭に出す", { skip }, async () => {
  const page = await getTimeline({ ...FEEDS.home, limit: 2 });
  assert.deepEqual(uris(page.items), [postUri(STRANGER, "r06"), postUri(ALICE, "a39")]);
  assert.equal(page.items[0]?.conversation?.threadRootUri, postUri(ALICE, "a06"));
  assert.equal(page.items[0]?.indexedAt, minute(41));
});

test("ホームは通常取得・since とも全返信、グローバルは末尾3件を返す", { skip }, async () => {
  const expected = [
    postUri(STRANGER, "early06"),
    postUri(ALICE, "add06"),
    postUri(STRANGER, "later06"),
    postUri(STRANGER, "r06"),
  ];
  const page = await getTimeline({ ...FEEDS.home, limit: 1 });
  const newer = await getTimelineSince({
    ...FEEDS.home,
    limit: 1,
    trailing: 0,
    since: [new Date(minute(39)), postUri(ALICE, "a39")],
  });
  for (const result of [page, newer]) {
    const conversation = result.items[0]?.conversation;
    assert.ok(conversation);
    assert.deepEqual(conversation.bubbles.map(({ post }) => post.uri), expected);
    assert.equal(conversation.hiddenCount, 0);
    assert.equal(conversation.totalCount, 5);
  }
  const global = await getTimeline({ ...FEEDS.global, limit: 100 });
  const preview = global.items.find(({ uri }) => uri === postUri(STRANGER, "r06"))?.conversation;
  assert.ok(preview);
  assert.deepEqual(preview.bubbles.map(({ post }) => post.uri), expected.slice(1));
  assert.equal(preview.hiddenCount, 1);
  assert.equal(preview.totalCount, 5);
});

test("ホームはメンバーが返信してもリスト外のルートを出さない", { skip }, async () => {
  const full = await fullFeed({ ...FEEDS.home, limit: 7 });
  assert.ok(!full.some((item) => item.conversation?.threadRootUri === postUri(STRANGER, "s0")));
});

test("ホームはルートが運営非表示なら可視返信でページの枠を消費しない", { skip }, async () => {
  const { items } = await getTimeline({ ...FEEDS.home, limit: 1 });
  assert.deepEqual(uris(items), [postUri(STRANGER, "r06")]);
});

test("ホームはミュート著者の返信を除外し、bot返信はバブルに1件だけ出す", { skip }, async () => {
  const { items } = await getTimeline({ ...FEEDS.home, limit: 100 });
  const root = postUri(ALICE, "a10");
  const card = items.find((item) => item.conversation?.threadRootUri === root);
  assert.equal(card?.uri, root);
  assert.equal(card.indexedAt, minute(10));
  assert.deepEqual(card.conversation?.bubbles.map(({ post }) => post.uri), [postUri(BOT, "b10")]);
  assert.equal(card.conversation?.totalCount, 2);
  assert.equal(card.conversation?.hiddenCount, 0);
  assert.equal(card.conversation?.awaitingBotReply, undefined);
  assert.equal(card.botReply, undefined);
});

test("ホームは未成年に出せない・運営非表示・停止・削除の返信を表示しない", { skip }, async () => {
  const { items } = await getTimeline({ ...FEEDS.home, limit: 100 });
  for (const key of ["a11", "a12"]) {
    const root = postUri(ALICE, key);
    const card = items.find((item) => item.conversation?.threadRootUri === root);
    assert.equal(card?.uri, root);
    assert.deepEqual(card.conversation?.bubbles, []);
    assert.equal(card.conversation?.hiddenCount, 0);
    assert.equal(card.conversation?.totalCount, 1);
  }
});

test("位置はミリ秒で比べ、同じミリ秒の行は uri で前後を決める", { skip }, async () => {
  // 同じミリ秒の中で、マイクロ秒だけが違う2件（uri の順とマイクロ秒の順が逆）。
  // 同じミリ秒の中の並びは通常取得でも定まらない（SQL はマイクロ秒、代表の整列はミリ秒と uri）
  // ので、ほかのテストに混ぜない。
  const insert = (key: string, at: string) =>
    client`insert into nagi.posts
      (uri, cid, rkey, did, text, record_created_at, indexed_at, moderation_labels, self_labels,
       moderation_version, kossori, appview_only, edited, quote_valid, record_json, tags)
      values (${postUri(ALICE, key)}, 'cid', ${key}, ${ALICE}, ${key}, ${at}::timestamptz,
        ${at}::timestamptz, '{}', '{}', 'legacy', false, false, false, false, '{}', '{}')`;
  await insert("z1", "2026-12-01T00:45:00.123900Z");
  await insert("z2", "2026-12-01T00:45:00.123100Z");
  after(() => client`delete from nagi.posts where uri in ${client([postUri(ALICE, "z1"), postUri(ALICE, "z2")])}`);
  const at = "2026-12-01T00:45:00.123Z";
  const page = await getTimelineSince({
    ...FEEDS.global,
    limit: 5,
    trailing: 5,
    since: [new Date(at), postUri(ALICE, "z1")],
  });
  assert.equal(page.items[0]?.uri, postUri(ALICE, "z2"));
  assert.equal(page.trailing[0]?.uri, postUri(ALICE, "z1"));
  assert.equal(page.trailing[0]?.indexedAt, at);
});

test("XRPC: since の指定と検証、since なしの応答は従来どおり", { skip }, async () => {
  const server = createPublicApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/xrpc/com.suibari.nagi.`;
    const since = token(minute(20), postUri(ALICE, "a20"));

    const plain = await (await fetch(`${base}getTimeline?limit=3`)).json();
    assert.deepEqual(Object.keys(plain).sort(), ["botActor", "cursor", "hasMore", "items"]);
    assert.equal(plain.items.length, 3);

    const res = await fetch(`${base}getTimeline?limit=2&trailing=2&since=${since}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.items.length, 2);
    assert.ok(body.items[0].indexedAt < body.items[1].indexedAt, "古い順");
    assert.ok(body.items[0].indexedAt > minute(20));
    assert.equal(body.trailing[0].uri, postUri(ALICE, "a20"));
    assert.equal(typeof body.newerCursor, "string");

    const tag = await fetch(`${base}searchPosts?tag=sky&limit=2&trailing=1&since=${since}`);
    assert.equal(tag.status, 200);
    assert.equal((await tag.json()).trailing[0].uri, postUri(ALICE, "a20"));

    // limit は通常どおり 100 で頭打ち。
    const wide = await (await fetch(`${base}getTimeline?limit=100000&since=${token(minute(-1), postUri(ALICE, "a"))}`)).json();
    assert.ok(wide.items.length <= 100);

    for (const query of [
      `since=garbage`,
      `since=${token("nope", postUri(ALICE, "a20"))}`,
      `since=${since}&since=${since}`,
      `since=${since}&cursor=${since}`,
      `since=${since}&trailing=21`,
      `since=${since}&trailing=-1`,
      `since=${since}&trailing=1.5`,
      `since=${since}&trailing=abc`,
      `trailing=3`,
    ]) {
      const bad = await fetch(`${base}getTimeline?${query}`);
      assert.equal(bad.status, 400, query);
      assert.equal((await bad.json()).error, "invalid_request", query);
    }
    const q = await fetch(`${base}searchPosts?q=sky&since=${since}`);
    assert.equal(q.status, 400);
    // ホームは認証が先。since を付けても未認証は 401 のまま。
    const home = await fetch(`${base}getHomeTimeline?since=${since}`);
    assert.equal(home.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
