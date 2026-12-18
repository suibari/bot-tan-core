import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, beforeEach, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。drizzle-kit push でスキーマを流した DB を指定する。
//   NAGI_CARD_BOARD_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_card_board_test
const testUrl = process.env.NAGI_CARD_BOARD_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_card_board_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_card_board_test";
}
process.env.NAGI_BOT_DID ??= "did:plc:testbot";

const { client } = await import("@bsky-affirmative-bot/database");
const { CARD_DEFS, ZENNY_PER_CARD, cardDrawDate } = await import(
  "@bsky-affirmative-bot/shared-configs"
);
const { drawCard, getCards } = await import("../src/queries/cards.js");
const { donateCards, getCardBoard, putCardWant, takeBoardCard } = await import(
  "../src/queries/cardBoard.js"
);

const skip = testUrl ? false : "NAGI_CARD_BOARD_TEST_DATABASE_URL が未設定";
const N = CARD_DEFS.find((d) => d.rarity === "N")!;
const SR = CARD_DEFS.find((d) => d.rarity === "SR")!;
const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";

beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.card_instances, nagi.card_draws, nagi.guest_card_draws,
    nagi.card_board_stock, nagi.card_wants, nagi.zenny_balances, nagi.zenny_ledger,
    nagi.card_comment_jobs, nagi.notifications`;
});
after(() => client.end());

/**
 * 決まったカードを引く。抽選は乱数なので、ゲストの当日カードを引き継ぐ経路で札を固定する。
 * 1日1回の枠は今日の記録を消して空ける。
 */
async function drawFixed(did: string, card: { volume: number; id: number }) {
  await client`delete from nagi.card_draws where did = ${did}`;
  const token = randomBytes(24).toString("hex");
  const hash = createHash("sha256").update(token, "utf8").digest("hex");
  await client`insert into nagi.guest_card_draws
    (device_token_hash, draw_date, card_volume, card_number, expires_at)
    values (${hash}, ${cardDrawDate(new Date())}, ${card.volume}, ${card.id},
      ${new Date(Date.now() + 3_600_000).toISOString()}::timestamptz)`;
  return drawCard(did, token);
}

async function holding(did: string, card: { volume: number; id: number }) {
  const [row] = await client`select duplicate_count, drawn_total from nagi.card_instances
    where owner_did = ${did} and card_volume = ${card.volume} and card_number = ${card.id}`;
  return row as { duplicate_count: number; drawn_total: number } | undefined;
}

const entryOf = (view: Awaited<ReturnType<typeof getCardBoard>>, card: typeof N) =>
  view.cards.find((e) => e.card.volume === card.volume && e.card.id === card.id)!;

test("4枚目を引いたら引いた1枚をボードに置き、手元は3枚のまま", { skip }, async () => {
  for (let i = 0; i < 3; i++) {
    const result = await drawFixed(ALICE, N);
    assert.equal(result.autoDonated, undefined);
  }
  assert.equal((await holding(ALICE, N))?.duplicate_count, 3);

  const fourth = await drawFixed(ALICE, N);
  assert.deepEqual(fourth.autoDonated, {
    zenny: ZENNY_PER_CARD.N,
    balance: ZENNY_PER_CARD.N,
  });
  assert.equal(fourth.card.duplicateCount, 3);
  assert.equal(fourth.card.drawnTotal, 4);
  const row = await holding(ALICE, N);
  assert.deepEqual(row, { duplicate_count: 3, drawn_total: 4 });
  const [stock] = await client`select count from nagi.card_board_stock
    where donor_did = ${ALICE} and card_number = ${N.id}`;
  assert.equal(stock.count, 1);

  // 同じ日の再応答では置き直さない。
  const again = await drawCard(ALICE);
  assert.equal(again.alreadyDrawn, true);
  assert.equal(again.autoDonated, undefined);
  assert.equal((await holding(ALICE, N))?.duplicate_count, 3);
});

test("以前からの余りには手を付けず、引いた1枚だけを置く", { skip }, async () => {
  await client`insert into nagi.card_instances
    (card_volume, card_number, owner_did, first_owner_did, duplicate_count)
    values (${N.volume}, ${N.id}, ${ALICE}, ${ALICE}, 6)`;
  const result = await drawFixed(ALICE, N);
  assert.ok(result.autoDonated);
  // 累計は導入後に引いた分だけ。以前の6枚は数えない。
  assert.deepEqual(await holding(ALICE, N), { duplicate_count: 6, drawn_total: 1 });
});

test("1枚ずつでもまとめてでも手元に3枚を残し、4枚目から置ける", { skip }, async () => {
  await client`insert into nagi.card_instances
    (card_volume, card_number, owner_did, first_owner_did, duplicate_count)
    values (${N.volume}, ${N.id}, ${ALICE}, ${ALICE}, 3),
           (${SR.volume}, ${SR.id}, ${ALICE}, ${ALICE}, 5)`;
  const board = await getCardBoard(ALICE);
  assert.equal(entryOf(board, N).donatable, 0);
  assert.equal(entryOf(board, SR).donatable, 2);

  // 3枚しか持っていないカードは、1枚ずつでも置けない。
  await assert.rejects(
    donateCards(ALICE, { mode: "single", card: { volume: N.volume, id: N.id } }),
    { error: "not_donatable" },
  );

  await donateCards(ALICE, { mode: "single", card: { volume: SR.volume, id: SR.id } });
  assert.equal((await holding(ALICE, SR))?.duplicate_count, 4);

  const bulk = await donateCards(ALICE, { mode: "all" });
  assert.deepEqual(
    bulk.donated.map((d) => [d.id, d.quantity]),
    [[SR.id, 1]],
  );
  assert.equal((await holding(ALICE, SR))?.duplicate_count, 3);
  assert.equal((await holding(ALICE, N))?.duplicate_count, 3);
});

test("置いても累計は減らない", { skip }, async () => {
  await client`insert into nagi.card_instances
    (card_volume, card_number, owner_did, first_owner_did, duplicate_count, drawn_total)
    values (${SR.volume}, ${SR.id}, ${ALICE}, ${ALICE}, 4, 2)`;
  await donateCards(ALICE, { mode: "single", card: { volume: SR.volume, id: SR.id } });
  assert.deepEqual(await holding(ALICE, SR), { duplicate_count: 3, drawn_total: 2 });
  const own = await getCards(ALICE, ALICE);
  assert.equal(own.cards.find((c) => c.id === SR.id)?.drawnTotal, 2);
});

test("累計は本人にだけ返す", { skip }, async () => {
  await drawFixed(ALICE, N);
  const other = await getCards(ALICE, BOB);
  const card = other.cards.find((c) => c.id === N.id)!;
  assert.equal(card.owned, true);
  assert.equal(card.drawnTotal, undefined);
});

test("ほしい宣言は真偽値だけ伝わり、手に入れたら消える", { skip }, async () => {
  await client`insert into nagi.card_instances
    (card_volume, card_number, owner_did, first_owner_did, duplicate_count)
    values (${N.volume}, ${N.id}, ${ALICE}, ${ALICE}, 4)`;

  assert.deepEqual(
    await putCardWant(BOB, { card: { volume: N.volume, id: N.id }, wanted: true }),
    { wanted: true },
  );
  // 二度付けても1件のまま。
  await putCardWant(BOB, { card: { volume: N.volume, id: N.id }, wanted: true });

  const bobBoard = await getCardBoard(BOB);
  assert.equal(entryOf(bobBoard, N).wanted, true);
  // 自分だけが付けたカードに「ほしい人がいます」は出さない。
  assert.equal(entryOf(bobBoard, N).wantedByOthers, false);

  const aliceBoard = await getCardBoard(ALICE);
  assert.equal(entryOf(aliceBoard, N).wantedByOthers, true);
  assert.equal(entryOf(aliceBoard, N).wanted, false);
  assert.equal(JSON.stringify(aliceBoard).includes(BOB), false);

  // 持っているカードには付けられない。
  await assert.rejects(
    putCardWant(ALICE, { card: { volume: N.volume, id: N.id }, wanted: true }),
    { error: "already_owned" },
  );

  // Alice が置き、Bob が受け取ると宣言は消え、受け取った1枚が累計に入る。
  await donateCards(ALICE, { mode: "single", card: { volume: N.volume, id: N.id } });
  await getCardBoard(BOB); // はじめての Ƶ を受け取る
  const taken = await takeBoardCard(BOB, {
    card: { volume: N.volume, id: N.id },
    price: ZENNY_PER_CARD.N,
  });
  assert.equal(taken.card.drawnTotal, 1);
  const [{ count }] = await client`select count(*)::int as count from nagi.card_wants`;
  assert.equal(count, 0);
  assert.equal(entryOf(await getCardBoard(ALICE), N).wantedByOthers, false);
});

test("ほしいカードを引いたら宣言は消える", { skip }, async () => {
  await putCardWant(BOB, { card: { volume: SR.volume, id: SR.id }, wanted: true });
  await drawFixed(BOB, SR);
  const [{ count }] = await client`select count(*)::int as count from nagi.card_wants`;
  assert.equal(count, 0);
});

test("ほしい宣言を外せる", { skip }, async () => {
  await putCardWant(BOB, { card: { volume: SR.volume, id: SR.id }, wanted: true });
  assert.deepEqual(
    await putCardWant(BOB, { card: { volume: SR.volume, id: SR.id }, wanted: false }),
    { wanted: false },
  );
  assert.equal(entryOf(await getCardBoard(BOB), SR).wanted, false);
});

test("持っているカードは受け取れない", { skip }, async () => {
  await client`insert into nagi.card_instances
    (card_volume, card_number, owner_did, first_owner_did, duplicate_count)
    values (${N.volume}, ${N.id}, ${ALICE}, ${ALICE}, 4)`;
  await donateCards(ALICE, { mode: "single", card: { volume: N.volume, id: N.id } });
  await drawFixed(BOB, N);
  await getCardBoard(BOB);
  const entry = entryOf(await getCardBoard(BOB), N);
  assert.equal(entry.canTake, false);
  await assert.rejects(
    takeBoardCard(BOB, { card: { volume: N.volume, id: N.id }, price: ZENNY_PER_CARD.N }),
    { error: "already_owned" },
  );
});
