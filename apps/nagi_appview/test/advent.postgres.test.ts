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
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const {
  getAdventCalendar,
  getAdventPresent,
  getAdventReadState,
  parseAdventPresentToken,
  parseAdventReadInput,
  putAdventReadState,
} = await import("../src/queries/advent.js");
const { purgeAdventCards } = await import("../src/services/deleteAccountData.js");

const skip = testUrl ? false : "NAGI_ADVENT_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of [
    database.nagiPosts,
    database.nagiActors,
    database.nagiProfiles,
    database.nagiAdventCards,
    database.nagiAdventReadStates,
    database.nagiAdventJobs,
    database.nagiAdventRejections,
    database.nagiAdventOrnaments,
    database.nagiMutes,
    database.nagiOperatorActions,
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
  await client`alter table nagi.advent_read_states add primary key (did, year)`;
  await client`alter table nagi.advent_read_states alter column opened_days set default '{}'`;
  await client`alter table nagi.advent_read_states alter column last_seen_day set default 0`;
  await client`alter table nagi.advent_read_states alter column updated_at set default now()`;
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.posts, nagi.actors, nagi.profiles, nagi.advent_cards, nagi.advent_read_states, nagi.advent_jobs, nagi.advent_rejections, nagi.advent_ornaments, nagi.mutes, nagi.operator_actions`;
});
after(() => client.end());

async function actor(did: string, status = "active") {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${did}, ${did.slice(8) + ".test"}, 'x', ${status}, now())`;
}

async function card(day: number, did: string, postUri: string) {
  await client`insert into nagi.advent_cards (year, day, did, post_uri, post_cid, title_ja, title_en,
      comment_ja, comment_en, display_name, handle, avatar_cid, publish_at, created_at)
    values (2026, ${day}, ${did}, ${postUri}, 'cid', ${"見出し" + day}, 'title', '一言', 'comment',
      '控えの名前', 'old.test', 'oldcid', ${new Date(Date.UTC(2026, 11, day) - 9 * 3600_000).toISOString()}, now())`;
}

async function ornament(did: string, x: number, y: number, token: string) {
  await client`insert into nagi.advent_ornaments (year, did, x, y, present_token, created_at)
    values (2026, ${did}, ${x}, ${y}, ${token}, now())`;
}

test("公開時刻前のカードは返さず、プロフィールは現在の値を優先する", { skip }, async () => {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values ('did:plc:a', 'new.test', 'x', 'active', now())`;
  await client`insert into nagi.profiles (did, display_name, avatar_cid, moderation_labels, created_at, indexed_at)
    values ('did:plc:a', '今の名前', 'newcid', '{}', now(), now())`;
  await client`insert into nagi.posts (uri, cid, rkey, did, text, moderation_labels, self_labels, kossori,
      record_created_at, indexed_at, quote_valid, appview_only, edited)
    values ('at://did:plc:a/p/1', 'cid', '1', 'did:plc:a', 't', '{}', '{}', false, now(), now(), false, false, false)`;
  await actor("did:plc:b");
  await card(1, "did:plc:a", "at://did:plc:a/p/1");
  await card(2, "did:plc:b", "at://did:plc:b/p/1");
  await card(3, "did:plc:a", "at://did:plc:a/p/2");

  const view = await getAdventCalendar(2026, new Date("2026-12-01T16:00:00Z")); // 12/2 1:00 JST
  assert.equal(view.openedDay, 2);
  assert.equal(view.nextOpenAt, "2026-12-02T15:00:00.000Z");
  assert.deepEqual(view.cards.map((c) => c.day), [1, 2]);
  assert.equal(view.cards[0].actor.displayName, "今の名前");
  assert.equal(view.cards[0].actor.avatar, "/api/blob/did%3Aplc%3Aa/newcid");
  assert.equal(view.cards[0].postUri, "at://did:plc:a/p/1");
  // プロフィールもポストも消えていても、アカウントが使えれば控えでカードを残す。
  assert.equal(view.cards[1].actor.displayName, "控えの名前");
  assert.equal(view.cards[1].actor.handle, "old.test");
  assert.equal(view.cards[1].postUri, undefined);
  assert.deepEqual(view.unavailableDays, []);
});

test("書いた人のアカウントが使えないカードは中身を返さず unavailableDays にする（SEASON-15）", { skip }, async () => {
  await actor("did:plc:a");
  await actor("did:plc:paused", "deactivated");
  await actor("did:plc:both", "takendown");
  await card(1, "did:plc:a", "at://did:plc:a/p/1");
  await card(2, "did:plc:gone", "at://did:plc:gone/p/1"); // actors の行が無い（全データ削除）
  await card(3, "did:plc:paused", "at://did:plc:paused/p/1");
  await card(4, "did:plc:both", "at://did:plc:both/p/1");
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at)
    values ('did:plc:viewer', 'actor', 'did:plc:both', now())`;
  const at = new Date("2026-12-04T16:00:00Z");

  const anonymous = await getAdventCalendar(2026, at);
  assert.deepEqual(anonymous.cards.map((c) => c.day), [1]);
  assert.deepEqual(anonymous.unavailableDays, [2, 3, 4]);
  for (const did of ["did:plc:gone", "did:plc:paused", "did:plc:both"])
    assert.equal(JSON.stringify(anonymous).includes(did), false);

  // ミュートと重なる日はミュートとして扱う。
  const viewer = await getAdventCalendar(2026, at, "did:plc:viewer");
  assert.deepEqual(viewer.mutedDays, [4]);
  assert.deepEqual(viewer.unavailableDays, [2, 3]);

  // PDS のアカウントが戻れば元どおり出す。
  await client`update nagi.actors set status = 'active' where did = 'did:plc:paused'`;
  const back = await getAdventCalendar(2026, at);
  assert.deepEqual(back.cards.map((c) => c.day), [1, 3]);
  assert.deepEqual(back.unavailableDays, [2, 4]);
});

test("全データ削除で公開済みのカードは日付だけを残し、公開前のカードは選び直す（SEASON-16）", { skip }, async () => {
  const did = "did:plc:leaving";
  await actor(did);
  await card(1, did, `at://${did}/com.suibari.nagi.post/1`);
  await card(3, did, `at://${did}/com.suibari.nagi.post/2`);
  await card(2, "did:plc:a", "at://did:plc:a/p/1");
  await actor("did:plc:a");
  await client`insert into nagi.advent_jobs (year, day, state, attempts, next_attempt_at, created_at, updated_at)
    values (2026, 3, 'posted', 1, now(), now(), now())`;
  await client`insert into nagi.advent_rejections (year, post_uri, created_at)
    values (2026, ${`at://${did}/com.suibari.nagi.post/9`}, now())`;
  await client`insert into nagi.advent_read_states (did, year) values (${did}, 2026)`;
  await ornament(did, 500, 500, "leavingtoken0000000000");
  const now = new Date("2026-12-02T14:30:00Z"); // 12/2 23:30 JST。3日は選出済み・公開前。

  await purgeAdventCards(database.db, did, `at://${did}/%`, now);
  await client`delete from nagi.actors where did = ${did}`;

  const rows = await client`select * from nagi.advent_cards order by day`;
  assert.deepEqual(rows.map((r) => r.day), [1, 2]);
  const shell = rows[0];
  for (const column of ["did", "post_uri", "post_cid", "title_ja", "title_en", "comment_ja",
    "comment_en", "display_name", "handle", "avatar_cid"])
    assert.equal(shell[column], null, column);
  assert.ok(shell.withdrawn_at);
  const [job] = await client`select state from nagi.advent_jobs where day = 3`;
  assert.equal(job.state, "pending");
  assert.equal((await client`select 1 from nagi.advent_rejections`).length, 0);
  assert.equal((await client`select 1 from nagi.advent_read_states`).length, 0);
  assert.equal((await client`select 1 from nagi.advent_ornaments`).length, 0);

  // もう一度登録しても抜け殻の日は戻らない。
  await actor(did);
  const view = await getAdventCalendar(2026, new Date("2026-12-02T16:00:00Z"));
  assert.deepEqual(view.cards.map((c) => c.day), [2]);
  assert.deepEqual(view.unavailableDays, [1]);
});

test("既読は前にしか進まず、開封済みの日は足すだけ", { skip }, async () => {
  const now = new Date("2026-12-05T00:00:00Z");
  const put = (input: unknown) => putAdventReadState("did:plc:a", parseAdventReadInput(input, now)!);
  await put({ year: 2026, lastSeenDay: 4 });
  await put({ year: 2026, lastSeenDay: 2, openedDay: 3 });
  await put({ year: 2026, openedDay: 1 });
  await put({ year: 2026, openedDay: 3 });
  const state = await getAdventReadState("did:plc:a", now);
  assert.deepEqual(state, { year: 2026, lastSeenDay: 4, openedDays: [1, 3] });
  assert.throws(() => parseAdventReadInput({ year: 2026, lastSeenDay: 6 }, now));
  assert.throws(() => parseAdventReadInput({ year: 2025, lastSeenDay: 1 }, now));
});

test("年が明けても1月のうちは、前年の既読・開封済みを返して保存もできる（SEASON-01、#462）", { skip }, async () => {
  const did = "did:plc:a";
  const put = (input: unknown, now: Date) => putAdventReadState(did, parseAdventReadInput(input, now)!);
  await put({ year: 2026, lastSeenDay: 24, openedDay: 3 }, new Date("2026-12-31T23:59:59+09:00"));

  const newYear = new Date("2027-01-01T00:00:00+09:00");
  assert.deepEqual(await getAdventReadState(did, newYear), { year: 2026, lastSeenDay: 24, openedDays: [3] });

  const lastMenuDay = new Date("2027-01-07T23:59:59+09:00");
  await put({ year: 2026, lastSeenDay: 25, openedDay: 25 }, lastMenuDay);
  const saved = { year: 2026, lastSeenDay: 25, openedDays: [3, 25] };
  assert.deepEqual(await getAdventReadState(did, lastMenuDay), saved);
  assert.deepEqual(await getAdventReadState(did, new Date("2027-01-31T23:59:59+09:00")), saved);
  assert.equal(await getAdventReadState(did, new Date("2027-02-01T00:00:00+09:00")), undefined);
  // 年の違う行は増えない。
  assert.equal((await client`select 1 from nagi.advent_read_states`).length, 1);
});

test("閲覧者がミュートした相手のカードは中身を返さず伏せた日にする（SEASON-03）", { skip }, async () => {
  await actor("did:plc:a");
  await actor("did:plc:muted");
  await card(1, "did:plc:a", "at://did:plc:a/p/1");
  await card(2, "did:plc:muted", "at://did:plc:muted/p/1");
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at)
    values ('did:plc:viewer', 'actor', 'did:plc:muted', now())`;
  const at = new Date("2026-12-02T16:00:00Z");

  const viewer = await getAdventCalendar(2026, at, "did:plc:viewer");
  assert.deepEqual(viewer.cards.map((c) => c.day), [1]);
  assert.deepEqual(viewer.mutedDays, [2]);
  assert.equal(JSON.stringify(viewer).includes("did:plc:muted"), false);

  const anonymous = await getAdventCalendar(2026, at);
  assert.deepEqual(anonymous.cards.map((c) => c.day), [1, 2]);
  assert.equal(anonymous.mutedDays, undefined);
});

test("公開済みでも運営が措置した投稿を元にしたカードは返さない", { skip }, async () => {
  const uri = "at://did:plc:a/p/1";
  const now = new Date("2026-12-02T16:00:00Z");
  await actor("did:plc:a");
  await card(1, "did:plc:a", uri);
  assert.equal((await getAdventCalendar(2026, now)).cards.length, 1);
  await client`insert into nagi.operator_actions (target_type, target_key, action, actor, created_at)
    values ('post', ${uri}, 'hide', 'moderator fixture', now())`;
  assert.deepEqual((await getAdventCalendar(2026, now)).cards, []);
});

const CHRISTMAS = new Date("2026-12-24T15:00:00Z"); // 12/25 0:00 JST

test("みんなの飾りは25日から位置の順で返し、人の情報はゲストにも付け、ミュートした相手には付けない（SEASON-18・19）", { skip }, async () => {
  for (const did of ["did:plc:a", "did:plc:b", "did:plc:muted", "did:plc:viewer"]) await actor(did);
  await actor("did:plc:paused", "suspended");
  await client`insert into nagi.profiles (did, display_name, avatar_cid, moderation_labels, created_at, indexed_at)
    values ('did:plc:a', 'エー', 'acid', '{}', now(), now())`;
  await ornament("did:plc:viewer", 500, 890, "viewertoken00000000000");
  await ornament("did:plc:a", 300, 400, "atoken0000000000000000");
  await ornament("did:plc:b", 700, 400, "btoken0000000000000000");
  await ornament("did:plc:muted", 500, 225, "mutedtoken000000000000");
  await ornament("did:plc:paused", 500, 600, "pausedtoken00000000000");
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at)
    values ('did:plc:viewer', 'actor', 'did:plc:muted', now())`;

  const before = await getAdventCalendar(2026, new Date(CHRISTMAS.getTime() - 1), "did:plc:viewer");
  assert.equal(before.ornaments, undefined);
  assert.equal(before.present, undefined);

  const viewer = await getAdventCalendar(2026, CHRISTMAS, "did:plc:viewer");
  assert.deepEqual(viewer.ornaments!.map((o) => [o.x, o.y, o.actor?.did]), [
    [500, 225, undefined],
    [300, 400, "did:plc:a"],
    [700, 400, "did:plc:b"],
    [500, 890, "did:plc:viewer"],
  ]);
  assert.deepEqual(viewer.ornaments![1].actor, {
    did: "did:plc:a",
    handle: "a.test",
    displayName: "エー",
    avatar: "/api/blob/did%3Aplc%3Aa/acid",
  });
  assert.deepEqual(viewer.ornaments!.map((o) => o.present), [undefined, {}, {}, {}]);
  assert.deepEqual(viewer.present, { token: "viewertoken00000000000" });
  assert.equal(JSON.stringify(viewer).includes("did:plc:muted"), false);

  // ゲストにもカードと等価に人の情報を付ける（#431 追加決定）。ミュートは閲覧者付きの応答だけのもの。
  const anonymous = await getAdventCalendar(2026, CHRISTMAS);
  assert.deepEqual(anonymous.ornaments!.map((o) => [o.actor?.did, o.present]), [
    ["did:plc:muted", {}],
    ["did:plc:a", {}],
    ["did:plc:b", {}],
    ["did:plc:viewer", {}],
  ]);
  assert.deepEqual(anonymous.ornaments![1].actor, viewer.ornaments![1].actor); // アバターと名前も同じ
  assert.equal(anonymous.present, undefined);
  assert.equal(JSON.stringify(anonymous).includes("token"), false);
});

test("カードに選ばれた人にはプレゼントカードを渡さない（SEASON-20）", { skip }, async () => {
  await actor("did:plc:a");
  await ornament("did:plc:a", 500, 500, "atoken0000000000000000");
  await card(3, "did:plc:a", "at://did:plc:a/p/1");
  const view = await getAdventCalendar(2026, CHRISTMAS, "did:plc:a");
  // 選ばれた人の飾りはその日の番号付きの飾りなので、みんなの飾りには含めない（#431）。
  assert.deepEqual(view.ornaments, []);
  assert.equal(view.present, undefined);
  await assert.rejects(getAdventPresent("atoken0000000000000000", CHRISTMAS), { status: 404 });
});

test("プレゼントカードは値で引け、使えない人・25日より前・知らない値は見つからない（SEASON-21）", { skip }, async () => {
  await actor("did:plc:a");
  await actor("did:plc:paused", "suspended");
  await ornament("did:plc:a", 500, 500, "atoken0000000000000000");
  await ornament("did:plc:paused", 300, 500, "pausedtoken00000000000");
  const present = await getAdventPresent("atoken0000000000000000", CHRISTMAS);
  assert.deepEqual(present, { year: 2026, actor: { did: "did:plc:a", handle: "a.test" } });
  for (const [token, at] of [
    ["atoken0000000000000000", new Date(CHRISTMAS.getTime() - 1)],
    ["pausedtoken00000000000", CHRISTMAS],
    ["unknowntoken0000000000", CHRISTMAS],
  ] as const)
    await assert.rejects(getAdventPresent(token, at), { status: 404 });
  assert.throws(() => parseAdventPresentToken("did:plc:a"));
  assert.throws(() => parseAdventPresentToken(undefined));
});

test("個別の文面があれば、本人の応答と公開の取得の両方で返す（SEASON-21・23）", { skip }, async () => {
  await actor("did:plc:a");
  await actor("did:plc:b");
  await ornament("did:plc:a", 500, 500, "atoken0000000000000000");
  await ornament("did:plc:b", 300, 500, "btoken0000000000000000");
  const message = {
    titleJa: "焼きたてのメロンパン",
    titleEn: "Fresh melon bread",
    commentJa: "aさんのメロンパン、いい匂いがしたよ。ありがとう、メリークリスマス！",
    commentEn: "Your melon bread smelled great. Thank you, and Merry Christmas!",
  };
  await client`update nagi.advent_ornaments set present_title_ja = ${message.titleJa},
      present_title_en = ${message.titleEn}, present_comment_ja = ${message.commentJa},
      present_comment_en = ${message.commentEn}, present_written_at = now()
    where did = 'did:plc:a'`;
  // b は定型文に決めた行（文面の列は NULL）。
  await client`update nagi.advent_ornaments set present_written_at = now() where did = 'did:plc:b'`;

  const mine = await getAdventCalendar(2026, CHRISTMAS, "did:plc:a");
  assert.deepEqual(mine.present, { token: "atoken0000000000000000", message });
  const shared = await getAdventPresent("atoken0000000000000000", CHRISTMAS);
  assert.deepEqual(shared.message, message);

  const fixed = await getAdventCalendar(2026, CHRISTMAS, "did:plc:b");
  assert.deepEqual(fixed.present, { token: "btoken0000000000000000" });
  assert.equal((await getAdventPresent("btoken0000000000000000", CHRISTMAS)).message, undefined);
});

test("飾りは1人1つにし、ゲストにもほかの人のプレゼントの文面を付ける（#431）", { skip }, async () => {
  for (const did of ["did:plc:picked", "did:plc:a", "did:plc:b", "did:plc:muted", "did:plc:hidden"])
    await actor(did);
  await card(1, "did:plc:picked", "at://did:plc:picked/p/1");
  // 運営が伏せたカードの人も「選ばれた」に数える（プレゼントの対象と同じ定義）。
  await card(2, "did:plc:hidden", "at://did:plc:hidden/p/1");
  await client`insert into nagi.operator_actions (target_type, target_key, action, actor, created_at)
    values ('post', 'at://did:plc:hidden/p/1', 'hide', 'moderator fixture', now())`;
  await ornament("did:plc:picked", 100, 100, "pickedtoken00000000000");
  await ornament("did:plc:hidden", 150, 100, "hiddentoken00000000000");
  await ornament("did:plc:a", 200, 200, "atoken0000000000000000");
  await ornament("did:plc:b", 300, 300, "btoken0000000000000000");
  await ornament("did:plc:muted", 400, 400, "mutedtoken000000000000");
  const message = {
    titleJa: "あたたかいマフラー",
    titleEn: "A warm scarf",
    commentJa: "いつもあったかい言葉をありがとう。メリークリスマス！",
    commentEn: "Thanks for your warm words. Merry Christmas!",
  };
  await client`update nagi.advent_ornaments set present_title_ja = ${message.titleJa},
      present_title_en = ${message.titleEn}, present_comment_ja = ${message.commentJa},
      present_comment_en = ${message.commentEn}, present_written_at = now()
    where did = 'did:plc:a'`;
  await client`update nagi.advent_ornaments set present_title_ja = '伏せる', present_title_en = 'hide',
      present_comment_ja = '伏せる', present_comment_en = 'hide', present_written_at = now()
    where did = 'did:plc:muted'`;
  for (const muter of ["did:plc:picked", "did:plc:b"])
    await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at)
      values (${muter}, 'actor', 'did:plc:muted', now())`;

  const tokens = ["pickedtoken", "hiddentoken", "atoken", "btoken", "mutedtoken"];
  const noForeignToken = (view: unknown, own?: string) => {
    const json = JSON.stringify(view);
    for (const token of tokens) if (token !== own) assert.equal(json.includes(token), false, token);
  };
  const summary = (view: Awaited<ReturnType<typeof getAdventCalendar>>) =>
    view.ornaments!.map((o) => [o.x, o.actor?.did, o.present]);

  // 選ばれた人の視点：自分の飾りは番号付き（カード）だけ。ほかの人の飾りからプレゼントを開ける。
  const picked = await getAdventCalendar(2026, CHRISTMAS, "did:plc:picked");
  assert.deepEqual(picked.cards.map((c) => c.actor.did), ["did:plc:picked"]);
  assert.deepEqual(summary(picked), [
    [200, "did:plc:a", { message }],
    [300, "did:plc:b", {}],
    [400, undefined, undefined],
  ]);
  assert.equal(picked.present, undefined);
  assert.equal(JSON.stringify(picked).includes("伏せる"), false);
  noForeignToken(picked);

  // 選ばれなかった人の視点：自分の飾りにも文面が付き、公開 URL の値は応答の present だけで返す。
  const a = await getAdventCalendar(2026, CHRISTMAS, "did:plc:a");
  assert.deepEqual(summary(a), [
    [200, "did:plc:a", { message }],
    [300, "did:plc:b", {}],
    [400, "did:plc:muted", { message: { titleJa: "伏せる", titleEn: "hide", commentJa: "伏せる", commentEn: "hide" } }],
  ]);
  assert.deepEqual(a.present, { token: "atoken0000000000000000", message });
  noForeignToken(a, "atoken");

  // ミュートした視点：ミュートした相手の飾りは位置だけ（人も文面も付けない）。
  const b = await getAdventCalendar(2026, CHRISTMAS, "did:plc:b");
  assert.deepEqual(summary(b), [
    [200, "did:plc:a", { message }],
    [300, "did:plc:b", {}],
    [400, undefined, undefined],
  ]);
  assert.deepEqual(Object.keys(b.ornaments![2]), ["x", "y"]);
  assert.deepEqual(b.present, { token: "btoken0000000000000000" });
  assert.equal(JSON.stringify(b).includes("did:plc:muted"), false);
  assert.equal(JSON.stringify(b).includes("伏せる"), false);
  noForeignToken(b, "btoken");

  // ゲストの視点：選ばれなかった人の飾りに人と文面が付き、飾りからプレゼントを開ける（#431 追加決定）。
  // 選ばれた人の飾りは数にも入らない。自分のプレゼントは無いので、シェアできる token は1つも無い。
  const guest = await getAdventCalendar(2026, CHRISTMAS);
  assert.deepEqual(summary(guest), [
    [200, "did:plc:a", { message }],
    [300, "did:plc:b", {}],
    [400, "did:plc:muted", { message: { titleJa: "伏せる", titleEn: "hide", commentJa: "伏せる", commentEn: "hide" } }],
  ]);
  assert.deepEqual(guest.ornaments![0].actor, { did: "did:plc:a", handle: "a.test" });
  assert.equal(guest.present, undefined);
  // 選ばれた人はカード（番号付きの飾り）にだけいる。運営が伏せたカードの人はどこにも出ない。
  assert.deepEqual(guest.cards.map((c) => c.actor.did), ["did:plc:picked"]);
  assert.equal(JSON.stringify(guest.ornaments).includes("did:plc:picked"), false);
  assert.equal(JSON.stringify(guest).includes("did:plc:hidden"), false);
  assert.equal(JSON.stringify(guest).includes("token"), false);
  noForeignToken(guest);
});
