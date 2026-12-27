import assert from "node:assert/strict";
import { after, before, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる（drizzle:push 済みのスキーマ）。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_OMIKUJI_RECORD_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_omikuji_record_test
const testUrl = process.env.NAGI_OMIKUJI_RECORD_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_omikuji_record_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_omikuji_record_test";
}
process.env.NAGI_BOT_DID = "did:plc:omikujirecordbot";
process.env.NAGI_BOT_SERVER_URL = "http://127.0.0.1:9";
const { client } = await import("@bsky-affirmative-bot/database");
const { applyMutation } = await import("../src/ingest/applyMutation.js");
const { registerViewer } = await import("../src/services/registration.js");
const { drawOmikuji, tieOmikuji, getOmikujiBoard, getOmikuji } = await import("../src/queries/omikuji.js");

const skip = testUrl ? false : "NAGI_OMIKUJI_RECORD_TEST_DATABASE_URL が未設定";
before(async () => {
  // 結び目は年ごとに取り合うので、前の実行の行を残さない（専用 DB なので丸ごと消してよい）。
  if (testUrl) await client`truncate nagi.omikuji_draws`;
});
after(() => client.end());

// 本人の repo の控えに紙の写しを載せる（#439）。表示と照合は AppView の omikuji_draws のまま。
// 年ごとに結び目を取り合うので、テストごとに年を分ける（2027〜）。
const run = `${Date.now()}`;
const did = (name: string) => `did:plc:omk${name}${run}`;
const COLLECTION = "com.suibari.nagi.omikuji";
const uriOf = (author: string, year: number) => `at://${author}/${COLLECTION}/${year}`;
let seq = 0;

const recordEvent = (
  author: string,
  year: number,
  operation: "create" | "update" | "delete",
  record?: Record<string, unknown>,
) => {
  seq += 1;
  return {
    did: author,
    time_us: Date.now() * 1000 + seq,
    commit: {
      operation,
      collection: COLLECTION,
      rkey: String(year),
      ...(operation === "delete"
        ? {}
        : {
            cid: `bafyomikuji${run}${seq}`,
            record: { $type: COLLECTION, year, createdAt: new Date().toISOString(), ...record },
          }),
    },
  };
};

/** その年の元日（期間中）。 */
const dayOf = (year: number) => new Date(`${year}-01-02T10:00:00+09:00`);

async function setUp(name: string, year: number, slot: number) {
  const author = did(name);
  await registerViewer(author, () => {});
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${author}, ${`${name}.test`}, 'https://pds.test', 'active', now()) on conflict do nothing`;
  const { mine } = await drawOmikuji(author, dayOf(year), () => 0);
  // 解説が書けた状態にしておく（AppView の紙）。
  await client`update nagi.omikuji_draws set comment_ja = 'AppViewの締め', comment_en = 'AppView closing',
    item_comments = ${JSON.stringify(mine.paper.items.map((item) => ({ key: item.key, ja: `${item.labelJa}の一言`, en: "line" })))}::jsonb,
    comment_state = 'ready' where did = ${author} and year = ${year}`;
  await tieOmikuji(author, slot, dayOf(year));
  return author;
}

async function drawRow(author: string, year: number) {
  const [row] = await client`select slot, record_uri, record_cid, title, items, comment_ja
    from nagi.omikuji_draws where did = ${author} and year = ${year}`;
  return row;
}

test("紙の写し付きの控えを取り込み、盤面と紙は AppView の値のまま", { skip }, async () => {
  const year = 2027;
  const author = await setUp("a", year, 3);
  const before = await getOmikuji(author, year).catch(() => undefined);
  assert.equal(before, undefined, "控えが並ぶまでは見つからない");
  const appview = (await drawRow(author, year))!;

  await applyMutation(
    recordEvent(author, year, "create", {
      slot: 3,
      title: appview.title,
      items: appview.items.map((key: string) => ({ key, labelJa: key, labelEn: key })),
      commentJa: "AppViewの締め",
      commentEn: "AppView closing",
    }),
  );
  const row = (await drawRow(author, year))!;
  assert.equal(row.slot, 3);
  assert.equal(row.record_uri, uriOf(author, year));

  const board = await getOmikujiBoard(year, undefined, dayOf(year));
  assert.deepEqual(board.knots.map((knot) => knot.slot), [3]);
  const view = await getOmikuji(author, year);
  assert.ok("title" in view);
  assert.equal(view.title, appview.title);
  assert.equal(view.commentJa, "AppViewの締め");
  // 項目の見出しは AppView の定義から作る（写しの labelJa = key は使わない）。
  assert.notEqual(view.items[0]!.labelJa, view.items[0]!.key);
});

test("写しを書き換えて AppView と食い違っても、表示は変わらず紐からも外れない", { skip }, async () => {
  const year = 2028;
  const author = await setUp("b", year, 0);
  const appview = (await drawRow(author, year))!;
  await applyMutation(recordEvent(author, year, "create", { slot: 0, title: appview.title }));
  const original = await getOmikuji(author, year);

  await applyMutation(
    recordEvent(author, year, "update", {
      slot: 0,
      title: "書き換えたタイトル https://example.com",
      items: [{ key: "evil", labelJa: "任意の見出し", labelEn: "Anything", commentJa: "任意の文章" }],
      commentJa: "任意の締め",
      commentEn: "Anything",
    }),
  );
  const row = (await drawRow(author, year))!;
  assert.equal(row.slot, 0);
  assert.equal(row.record_uri, uriOf(author, year));
  assert.equal(row.title, appview.title, "AppView の紙は書き換わらない");
  assert.deepEqual(await getOmikuji(author, year), original);
  const board = await getOmikujiBoard(year, undefined, dayOf(year));
  assert.deepEqual(board.knots.map((knot) => knot.slot), [0]);

  // 写しの型が壊れていても同じ（控え全体を弾かない）。
  await applyMutation(recordEvent(author, year, "update", { slot: 0, title: 42, items: "broken", commentJa: { x: 1 } }));
  assert.equal((await drawRow(author, year))!.record_uri, uriOf(author, year));
  assert.deepEqual(await getOmikuji(author, year), original);
});

test("紙の無い古い控えも従来どおり並ぶ", { skip }, async () => {
  const year = 2029;
  const author = await setUp("c", year, 7);
  await applyMutation(recordEvent(author, year, "create", { slot: 7 }));
  const board = await getOmikujiBoard(year, author, dayOf(year));
  assert.deepEqual(board.knots.map((knot) => knot.slot), [7]);
  assert.equal(board.mine?.recordSaved, true);
});

test("解説を後から足す更新（同じ rkey）で結び目はそのまま、cid だけ進む", { skip }, async () => {
  const year = 2030;
  const author = await setUp("d", year, 2);
  const appview = (await drawRow(author, year))!;
  const items = appview.items.map((key: string) => ({ key, labelJa: key, labelEn: key }));
  await applyMutation(recordEvent(author, year, "create", { slot: 2, title: appview.title, items }));
  const first = (await drawRow(author, year))!;

  await applyMutation(
    recordEvent(author, year, "update", {
      slot: 2,
      title: appview.title,
      items: items.map((item: object) => ({ ...item, commentJa: "あと", commentEn: "later" })),
      commentJa: "AppViewの締め",
      commentEn: "AppView closing",
    }),
  );
  const second = (await drawRow(author, year))!;
  assert.equal(second.slot, 2);
  assert.equal(second.record_uri, first.record_uri);
  assert.notEqual(second.record_cid, first.record_cid);
  const board = await getOmikujiBoard(year, author, dayOf(year));
  assert.deepEqual(board.knots.map((knot) => knot.slot), [2]);
  assert.deepEqual(board.reservedSlots, []);
  assert.equal(board.mine?.slot, 2);
  assert.equal(board.mine?.recordSaved, true);
  assert.equal(board.mine?.removed, undefined);

  // 本人が消すと、紐から外れて紙の控えも無くなる（結び直しはできない）。
  await applyMutation(recordEvent(author, year, "delete"));
  const removed = await getOmikujiBoard(year, author, dayOf(year));
  assert.deepEqual(removed.knots, []);
  assert.equal(removed.mine?.removed, true);
  await assert.rejects(getOmikuji(author, year), /not found/i);
});

test("引いただけ（結んでいない・控えも無い）の紙は盤面に出ず、結び目の合わない控えも並ばない", { skip }, async () => {
  const year = 2031;
  const drawer = did("e");
  await registerViewer(drawer, () => {});
  await drawOmikuji(drawer, dayOf(year), () => 0.5);
  let board = await getOmikujiBoard(year, undefined, dayOf(year));
  assert.deepEqual(board.knots, []);
  assert.deepEqual(board.reservedSlots, []);
  await assert.rejects(getOmikuji(drawer, year), /not found/i);

  // 結ぶ前に紙の写し付きの控えを書いても、AppView が割り当てた結び目が無いので並ばない。
  await applyMutation(recordEvent(drawer, year, "create", { slot: 1, title: "写し" }));
  assert.equal((await drawRow(drawer, year))!.record_uri, null);
  board = await getOmikujiBoard(year, undefined, dayOf(year));
  assert.deepEqual(board.knots, []);

  // 結んだ後でも、割り当てと違う結び目の控えは並ばない。
  const tied = await setUp("f", year, 4);
  await applyMutation(recordEvent(tied, year, "create", { slot: 5, title: "写し" }));
  assert.equal((await drawRow(tied, year))!.record_uri, null);
  board = await getOmikujiBoard(year, undefined, dayOf(year));
  assert.deepEqual(board.knots, []);
  assert.deepEqual(board.reservedSlots, [4]);
});
