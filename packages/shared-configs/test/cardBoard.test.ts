import assert from "node:assert/strict";
import test from "node:test";
import {
  CARD_BOARD_KEEP,
  CARD_ROTATION_KEEP,
  CARD_SHELF_AAR_PRICE,
  ZENNY_PER_CARD,
  autoDonateCount,
  donatableCount,
} from "../src/cardBoard.js";

test("1枚ずつなら手元に1枚を残して2枚目から置ける", () => {
  assert.equal(CARD_BOARD_KEEP, 1);
  assert.equal(donatableCount({ stock: 1 }, { available: 1 }), 0);
  assert.equal(donatableCount({ stock: 2 }, { available: 2 }), 1);
  assert.equal(donatableCount({ stock: 10 }, { available: 10 }), 9);
});

test("まとめて置くときはローテーションの3枚を残す", () => {
  assert.equal(CARD_ROTATION_KEEP, 3);
  const all = (stock: number, available = stock) =>
    donatableCount({ stock }, { available }, CARD_ROTATION_KEEP);
  assert.equal(all(3), 0);
  assert.equal(all(4), 1);
  assert.equal(all(10), 7);
});

test("お休み中の在庫は置けない", () => {
  // 3枚のうち2枚がお休み中なら、置けるのは1枚（お休み中でない1枚も最後の1枚にはならない）。
  assert.equal(donatableCount({ stock: 3 }, { available: 1 }), 1);
  // 2枚ともお休み中なら置けない。
  assert.equal(donatableCount({ stock: 2 }, { available: 0 }), 0);
  // まとめてでも、お休みが3枚を超えればその分を残す。
  assert.equal(donatableCount({ stock: 5 }, { available: 1 }, CARD_ROTATION_KEEP), 1);
  assert.equal(donatableCount({ stock: 5 }, { available: 3 }, CARD_ROTATION_KEEP), 2);
});

test("所持が無ければ0", () => {
  assert.equal(donatableCount({ stock: 0 }, { available: 0 }), 0);
});

test("引いて4枚以上になったときだけ、引いた1枚を自動で置く", () => {
  assert.equal(autoDonateCount(1), 0);
  assert.equal(autoDonateCount(3), 0);
  assert.equal(autoDonateCount(4), 1);
  // 以前からの余りがあっても、置くのは引いた1枚だけ。
  assert.equal(autoDonateCount(11), 1);
});

test("botたんの AAR は供給1枚/日に合わせた300Ƶで、置かれた AAR より高い", () => {
  assert.equal(CARD_SHELF_AAR_PRICE, 300);
  assert.ok(CARD_SHELF_AAR_PRICE > ZENNY_PER_CARD.AAR);
});
