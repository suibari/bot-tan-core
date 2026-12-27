import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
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
const { getWrapped, putWrappedShare, getSharedWrappedYear, getWrappedReadyYear } = await import(
  "../src/queries/wrapped.js"
);
const { drawOmikuji, tieOmikuji, getOmikujiBoard, getOmikuji, indexOmikujiRecord, removeOmikujiRecord } =
  await import("../src/queries/omikuji.js");
const { getSeasonalSeen, parseSeasonalSeen, putSeasonalSeen } = await import("../src/queries/seasonalRead.js");

const skip = testUrl ? false : "NAGI_SEASONAL_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';

before(async () => {
  if (!testUrl) return;
  for (const table of [
    database.nagiActors,
    database.nagiProfiles,
    database.nagiMutes,
    database.nagiWrappedResults,
    database.nagiSeasonalReadStates,
    database.nagiOmikujiDraws,
    database.nagiActivityAnalysisPauses,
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
  await client`alter table nagi.wrapped_results add primary key (did, year)`;
  await client`alter table nagi.wrapped_results alter column attempts set default 0`;
  await client`alter table nagi.wrapped_results alter column next_attempt_at set default now()`;
  await client`alter table nagi.wrapped_results alter column created_at set default now()`;
  await client`alter table nagi.wrapped_results alter column updated_at set default now()`;
  await client`alter table nagi.seasonal_read_states add primary key (did, event, year)`;
  await client`alter table nagi.seasonal_read_states alter column seen_at set default now()`;
  await client`alter table nagi.omikuji_draws add primary key (did, year)`;
  await client`create unique index on nagi.omikuji_draws (year, slot)`;
  await client`alter table nagi.omikuji_draws alter column comment_state set default 'pending'`;
  await client`alter table nagi.omikuji_draws alter column attempts set default 0`;
  await client`alter table nagi.omikuji_draws alter column next_attempt_at set default now()`;
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.actors, nagi.profiles, nagi.mutes, nagi.wrapped_results, nagi.seasonal_read_states, nagi.omikuji_draws,
    nagi.activity_analysis_pauses`;
});
after(() => client.end());

const stats = {
  from: "2026-07-01",
  to: "2026-12-25",
  timeZone: "Asia/Tokyo",
  postCount: 12,
  weeks: [{ start: "2026-06-29", median: 1, q1: 0, q3: 2 }, { start: "2026-07-06" }],
  hours: [0, 0, 4, ...Array.from({ length: 20 }, () => 0), 8],
  words: [{ term: "カレー", count: 9 }],
  emojis: [{ emoji: "🎉", count: 30 }, { emoji: ":neko:", emojiUri: "at://did:plc:a/blue.moji.collection.item/neko", count: 3 }],
  people: [
    { did: "did:plc:bot", count: 40 },
    { did: "did:plc:b", count: 20 },
    { did: "did:plc:muted", count: 12 },
    { did: "did:plc:gone", count: 8 },
    { did: "did:plc:c", count: 1 },
  ],
};
const afterSnapshot = new Date("2026-12-26T01:00:00+09:00");
const buzzwords = [
  { term: "カレー", comment: "休みの日に作ってはうれしそうに報告してたね。大賞おめでとう！" },
  { term: "散歩", comment: "朝の散歩の写真、いつも気持ちよさそうだったよ。" },
];

async function wrapped(did: string, state = "ready", shared = false, awards: unknown = buzzwords) {
  await client`insert into nagi.wrapped_results (did, year, state, stats, review, review_lang, shared_at, buzzwords)
    values (${did}, 2026, ${state}, ${JSON.stringify(stats)}::jsonb, ${"いい1年だったね。"}, 'ja', ${shared ? new Date().toISOString() : null}, ${awards === null ? null : JSON.stringify(awards)}::jsonb)`;
}

test("本人には気分・時間帯ごとの件数・回数を返す（SEASON-05）", { skip }, async () => {
  await wrapped("did:plc:a");
  const view = await getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:a", now: afterSnapshot });
  assert.equal(view.status, "ready");
  // 流行語大賞は本人にも回数を付けない。頻度だけの言葉の順位は返さない（SEASON-25）。
  assert.deepEqual(view.buzzwords, buzzwords);
  assert.equal("words" in view, false);
  assert.equal(view.emojis?.[0].count, 30);
  assert.equal(view.emojis?.[1].weight, 2);
  assert.equal(view.hours?.[2], 4);
  assert.equal(view.hours?.[23], 8);
  assert.equal(view.weeks?.[0].median, 1);
  assert.equal(view.review, "いい1年だったね。");
  assert.equal(JSON.stringify(view).includes("postCount"), false);
});

async function actor(did: string, status = "active") {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${did}, ${did.slice(8) + ".test"}, 'https://pds', ${status}, now())`;
  await client`insert into nagi.profiles (did, display_name, avatar_cid, created_at, indexed_at)
    values (${did}, ${"name-" + did.slice(8)}, 'bafyavatar', now(), now())`;
}

test("本人にはよく関わった人を返し、ミュートした相手と消えたアカウントは除く（SEASON-05・13）", { skip }, async () => {
  for (const did of ["did:plc:a", "did:plc:bot", "did:plc:b", "did:plc:muted", "did:plc:c"]) await actor(did);
  await actor("did:plc:gone", "deleted");
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at)
    values ('did:plc:a', 'actor', 'did:plc:muted', now())`;
  await wrapped("did:plc:a", "ready", true);
  const view = await getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:a", now: afterSnapshot });
  assert.deepEqual(
    view.people?.map((p) => [p.actor.did, p.count, p.weight]),
    [["did:plc:bot", 40, 5], ["did:plc:b", 20, 4], ["did:plc:c", 1, 1]],
  );
  assert.equal(view.people?.[1].actor.displayName, "name-b");
  assert.equal(view.people?.[1].actor.avatar, "/api/blob/did%3Aplc%3Ab/bafyavatar");

  const shared = await getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:b", now: afterSnapshot });
  assert.equal(shared.people, undefined);
  // botたんは流行語大賞の一言の話し手として botActor にだけ出る。関わった人としては出さない。
  const { botActor: _bot, ...rest } = shared;
  assert.equal(JSON.stringify(rest).includes("did:plc:bot"), false);
  assert.equal(JSON.stringify(rest).includes("did:plc:b\""), false);
});

test("シェアしていなければ他人には NotFound、シェア中は回数を除いて返す（SEASON-07）", { skip }, async () => {
  await actor("did:plc:a");
  await wrapped("did:plc:a");
  await assert.rejects(getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:b", now: afterSnapshot }), /not found/i);
  await assert.rejects(getWrapped({ did: "did:plc:a", year: 2026, now: afterSnapshot }), /not found/i);
  assert.equal(await getSharedWrappedYear("did:plc:a"), undefined);

  await actor("did:plc:bot");
  await putWrappedShare("did:plc:a", 2026, true);
  const view = await getWrapped({ did: "did:plc:a", year: 2026, now: afterSnapshot });
  assert.deepEqual(view.buzzwords, buzzwords);
  // 一言には botたんのアバターを添える（SEASON-25）。
  assert.equal(view.botActor?.did, "did:plc:bot");
  assert.equal(view.botActor?.avatar, "/api/blob/did%3Aplc%3Abot/bafyavatar");
  assert.equal("words" in view, false);
  assert.equal(view.emojis?.some((e) => "count" in e), false);
  // 気分と時間帯は本人だけ。
  assert.equal(view.weeks, undefined);
  assert.equal(view.hours, undefined);
  assert.equal(await getSharedWrappedYear("did:plc:a"), 2026);

  await putWrappedShare("did:plc:a", 2026, false);
  await assert.rejects(getWrapped({ did: "did:plc:a", year: 2026, now: afterSnapshot }), /not found/i);
  assert.equal(await getSharedWrappedYear("did:plc:a"), undefined);
});

test("流行語大賞の代表ポストは本人の投稿の AT-URI のときだけ返し、無い・形の正しくないものはリンクなしで返す", { skip }, async () => {
  const own = (rkey: string) => `at://did:plc:a/com.suibari.nagi.post/${rkey}`;
  await actor("did:plc:a");
  await actor("did:plc:bot");
  await wrapped("did:plc:a", "ready", true, [
    { term: "カレー", comment: "休みの日に作ってたね。", postUri: own("curry") },
    // 代表ポストを持つ前の結果。
    { term: "散歩", comment: "朝の散歩が気持ちよさそうだったよ。" },
    // 壊れた保存値は落とす：他人の投稿・別のコレクション・スキームが違う・形が足りない・文字列でない。
    { term: "ねこ", comment: "ねこの写真がいっぱい。", postUri: "at://did:plc:b/com.suibari.nagi.post/cat" },
    { term: "おちゃ", comment: "おちゃの時間。", postUri: "at://did:plc:a/app.bsky.feed.post/tea" },
    { term: "パン", comment: "パンを焼いてた。", postUri: "https://nagi.example/did:plc:a/bread" },
    { term: "うた", comment: "うたってた。", postUri: "at://did:plc:a/com.suibari.nagi.post" },
    { term: "ほし", comment: "ほしを見てた。", postUri: 42 },
  ]);
  const expected = [
    { term: "カレー", comment: "休みの日に作ってたね。", postUri: own("curry") },
    { term: "散歩", comment: "朝の散歩が気持ちよさそうだったよ。" },
    { term: "ねこ", comment: "ねこの写真がいっぱい。" },
    { term: "おちゃ", comment: "おちゃの時間。" },
    { term: "パン", comment: "パンを焼いてた。" },
    { term: "うた", comment: "うたってた。" },
    { term: "ほし", comment: "ほしを見てた。" },
  ];
  const owner = await getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:a", now: afterSnapshot });
  assert.deepEqual(owner.buzzwords, expected);
  // シェア向けにも同じものを返す（材料は公開投稿だけなので、こっそり投稿の URI は入らない）。
  const shared = await getWrapped({ did: "did:plc:a", year: 2026, now: afterSnapshot });
  assert.deepEqual(shared.buzzwords, expected);
});

test("流行語大賞が無い・まだ選んでいない結果には欄を付けない（SEASON-25）", { skip }, async () => {
  await wrapped("did:plc:a", "ready", false, []);
  await wrapped("did:plc:z", "ready", false, null);
  const empty = await getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:a", now: afterSnapshot });
  const unset = await getWrapped({ did: "did:plc:z", year: 2026, viewerDid: "did:plc:z", now: afterSnapshot });
  assert.equal(empty.buzzwords, undefined);
  assert.equal(unset.buzzwords, undefined);
  assert.equal(empty.botActor, undefined);
  assert.equal(empty.emojis?.length, 2);
});

test("まとめ中はシェアできず、点の対象にもならない", { skip }, async () => {
  await wrapped("did:plc:a", "pending");
  const view = await getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:a", now: afterSnapshot });
  assert.equal(view.status, "preparing");
  assert.equal(view.buzzwords, undefined);
  await assert.rejects(putWrappedShare("did:plc:a", 2026, true), /not ready/i);
  assert.equal(await getWrappedReadyYear("did:plc:a", afterSnapshot), undefined);
  // スナップショット前は本人にも出さない。
  await assert.rejects(
    getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:a", now: new Date("2026-12-25T23:00:00+09:00") }),
    /not found/i,
  );
});

test("既読は今の年だけ受け付け、足すだけ", { skip }, async () => {
  const now = new Date("2027-01-03T12:00:00+09:00");
  await putSeasonalSeen("did:plc:a", parseSeasonalSeen([{ event: "wrapped", year: 2026 }, { event: "hatsunagi", year: 2027 }], now));
  await putSeasonalSeen("did:plc:a", parseSeasonalSeen([{ event: "wrapped", year: 2026 }], now));
  assert.deepEqual(
    (await getSeasonalSeen("did:plc:a")).sort((a, b) => a.event.localeCompare(b.event)),
    [{ event: "hatsunagi", year: 2027 }, { event: "wrapped", year: 2026 }],
  );
  assert.throws(() => parseSeasonalSeen([{ event: "hatsunagi", year: 2026 }], now));
});

const newYear = new Date("2027-01-02T10:00:00+09:00");

test("おみくじは1人1回で、同じ結果を返す（SEASON-09）", { skip }, async () => {
  const first = await drawOmikuji("did:plc:a", newYear, () => 0);
  assert.equal(first.created, true);
  assert.equal(first.mine.paper.items.length, 3);
  assert.equal(first.mine.paper.commentStatus, "writing");
  const second = await drawOmikuji("did:plc:a", newYear, () => 0.9);
  assert.equal(second.created, false);
  assert.equal(second.mine.paper.title, first.mine.paper.title);
  await assert.rejects(drawOmikuji("did:plc:b", new Date("2027-01-08T00:00:00+09:00")), /closed/i);
});

test("結び目は先着で、結び直せない。控えが並ぶまでは紐に出ない", { skip }, async () => {
  await drawOmikuji("did:plc:a", newYear);
  await drawOmikuji("did:plc:b", newYear);
  const tied = await tieOmikuji("did:plc:a", 5, newYear);
  assert.equal(tied.slot, 5);
  assert.equal(tied.recordSaved, false);
  await assert.rejects(tieOmikuji("did:plc:b", 5, newYear), /taken/i);
  await assert.rejects(tieOmikuji("did:plc:a", 6, newYear), /already/i);
  await assert.rejects(tieOmikuji("did:plc:b", 24, newYear), /invalid slot/i);

  let board = await getOmikujiBoard(2027, undefined, newYear);
  assert.equal(board.rows, 3);
  assert.deepEqual(board.knots, []);
  assert.deepEqual(board.reservedSlots, [5]);

  // 年や結び目の合わない控えは索引しない。
  const { db } = database;
  const bad = await indexOmikujiRecord(db, {
    uri: "at://did:plc:a/com.suibari.nagi.omikuji/2027", cid: "c", did: "did:plc:a", rkey: "2027", record: { year: 2027, slot: 4 },
  });
  assert.equal(bad.indexed, false);
  const ok = await indexOmikujiRecord(db, {
    uri: "at://did:plc:a/com.suibari.nagi.omikuji/2027", cid: "c", did: "did:plc:a", rkey: "2027", record: { year: 2027, slot: 5 },
  });
  assert.equal(ok.indexed, true);
  board = await getOmikujiBoard(2027, "did:plc:a", newYear);
  assert.deepEqual(board.knots.map((k) => k.slot), [5]);
  assert.equal(board.mine?.recordSaved, true);

  // 控えを消すと紐から外れ、結び直しもできない。
  await removeOmikujiRecord(db, "at://did:plc:a/com.suibari.nagi.omikuji/2027");
  board = await getOmikujiBoard(2027, "did:plc:a", newYear);
  assert.deepEqual(board.knots, []);
  assert.equal(board.mine?.removed, true);
  await assert.rejects(tieOmikuji("did:plc:a", 7, newYear), /already/i);
  await assert.rejects(getOmikuji("did:plc:a", 2027), /not found/i);
});

test("ミュートした相手のおみくじは名前を伏せる（SEASON-11）", { skip }, async () => {
  const { db } = database;
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at) values ('did:plc:m', 'm.test', 'x', 'active', now())`;
  await drawOmikuji("did:plc:m", newYear);
  await tieOmikuji("did:plc:m", 0, newYear);
  await indexOmikujiRecord(db, {
    uri: "at://did:plc:m/com.suibari.nagi.omikuji/2027", cid: "c", did: "did:plc:m", rkey: "2027", record: { year: 2027, slot: 0 },
  });
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at) values ('did:plc:v', 'actor', 'did:plc:m', now())`;
  const board = await getOmikujiBoard(2027, "did:plc:v", newYear);
  assert.deepEqual(board.knots, [{ slot: 0, muted: true }]);
  assert.deepEqual(await getOmikuji("did:plc:m", 2027, "did:plc:v"), { muted: true });
  const open = await getOmikuji("did:plc:m", 2027);
  assert.equal("actor" in open && open.actor.handle, "m.test");
});

test("使えないアカウントのおみくじは紐に残して名前を伏せ、戻れば出す（SEASON-17）", { skip }, async () => {
  const { db } = database;
  await actor("did:plc:p", "deactivated");
  await actor("did:plc:m", "takendown");
  for (const [did, slot] of [["did:plc:p", 0], ["did:plc:m", 1]] as const) {
    await drawOmikuji(did, newYear);
    await tieOmikuji(did, slot, newYear);
    await indexOmikujiRecord(db, {
      uri: `at://${did}/com.suibari.nagi.omikuji/2027`, cid: "c", did, rkey: "2027", record: { year: 2027, slot },
    });
  }
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at) values ('did:plc:v', 'actor', 'did:plc:m', now())`;

  const anonymous = await getOmikujiBoard(2027, undefined, newYear);
  assert.deepEqual(anonymous.knots, [{ slot: 0, unavailable: true }, { slot: 1, unavailable: true }]);
  assert.equal(JSON.stringify(anonymous).includes("name-p"), false);
  // ミュートと重なればミュートとして扱う。
  const viewer = await getOmikujiBoard(2027, "did:plc:v", newYear);
  assert.deepEqual(viewer.knots, [{ slot: 0, unavailable: true }, { slot: 1, muted: true }]);
  assert.deepEqual(await getOmikuji("did:plc:p", 2027), { unavailable: true });
  assert.deepEqual(await getOmikuji("did:plc:m", 2027, "did:plc:v"), { muted: true });
  // 結び目は空かない。
  await drawOmikuji("did:plc:c", newYear);
  await assert.rejects(tieOmikuji("did:plc:c", 0, newYear), /taken/i);

  await client`update nagi.actors set status = 'active' where did = 'did:plc:p'`;
  const back = await getOmikujiBoard(2027, undefined, newYear);
  assert.equal(back.knots[0].actor?.handle, "p.test");
  const open = await getOmikuji("did:plc:p", 2027);
  assert.equal("actor" in open && open.actor.displayName, "name-p");
});

test("使えないアカウントのシェアしたふりかえりは他人に NotFound、戻れば出す（SEASON-17）", { skip }, async () => {
  await actor("did:plc:a", "deactivated");
  await wrapped("did:plc:a", "ready", true);
  await assert.rejects(getWrapped({ did: "did:plc:a", year: 2026, now: afterSnapshot }), /not found/i);
  await assert.rejects(
    getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:b", now: afterSnapshot }),
    /not found/i,
  );
  assert.equal(await getSharedWrappedYear("did:plc:a"), undefined);

  await client`update nagi.actors set status = 'active' where did = 'did:plc:a'`;
  assert.equal((await getWrapped({ did: "did:plc:a", year: 2026, now: afterSnapshot })).status, "ready");
  assert.equal(await getSharedWrappedYear("did:plc:a"), 2026);
});

test("すべての段が埋まると段が増える", { skip }, async () => {
  for (let i = 0; i < 24; i += 1) {
    await client`insert into nagi.omikuji_draws (did, year, title, items, slot, drawn_at, updated_at)
      values (${"did:plc:x" + i}, 2027, 't', ${["wish", "love", "study"]}, ${i}, now(), now())`;
  }
  const board = await getOmikujiBoard(2027, undefined, newYear);
  assert.equal(board.rows, 4);
});

test("項目ごとの一言を、その項目の欄に返す（SEASON-10）", { skip }, async () => {
  await actor("did:plc:c");
  await client`insert into nagi.omikuji_draws (did, year, title, items, comment_ja, comment_en, item_comments, comment_state, slot, record_uri, drawn_at, updated_at)
    values ('did:plc:c', 2027, '大吉', ${["study", "wish", "love"]}, '締め', 'closing',
      ${JSON.stringify([{ key: "wish", ja: "願いが叶う", en: "wishes" }, { key: "study", ja: "学びが実る", en: "study" }, { key: "love", ja: "縁がある", en: "love" }])}::jsonb,
      'ready', 3, 'at://did:plc:c/com.suibari.nagi.omikuji/2027', now(), now())`;
  const view = await getOmikuji("did:plc:c", 2027);
  assert.ok("items" in view);
  assert.deepEqual(
    view.items.map((item) => [item.key, item.commentJa]),
    [["study", "学びが実る"], ["wish", "願いが叶う"], ["love", "縁がある"]],
  );
  assert.equal(view.commentJa, "締め");
});

// アクティビティ解析（#407）。ふりかえりはその一部なので、止めているあいだは本人にもシェア先にも出さない。
test("アクティビティ解析を止めているあいだは、ふりかえりを出さず、新しくシェアもできない", { skip }, async () => {
  await actor("did:plc:a");
  await wrapped("did:plc:a", "ready", true);
  await database.setActivityAnalysisEnabled("did:plc:a", false);
  for (const viewerDid of ["did:plc:a", "did:plc:b"])
    await assert.rejects(
      getWrapped({ did: "did:plc:a", year: 2026, viewerDid, now: afterSnapshot }),
      (error: any) => error.status === 404,
    );
  assert.equal(await getSharedWrappedYear("did:plc:a"), 2026);
  await assert.rejects(putWrappedShare("did:plc:a", 2026, true), (error: any) => error.status === 409);
  // 取り消しは受け付ける。
  assert.deepEqual(await putWrappedShare("did:plc:a", 2026, false), { shared: false });

  await database.setActivityAnalysisEnabled("did:plc:a", true);
  const view = await getWrapped({ did: "did:plc:a", year: 2026, viewerDid: "did:plc:a", now: afterSnapshot });
  assert.equal(view.status, "ready");
});
