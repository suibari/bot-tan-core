import type { CardRarity } from "./cards.js";
import type { ZenkatsuAvailability, ZenkatsuHolding } from "./zenkatsu.js";

/**
 * おすそわけボードと Ƶ（全肯定ポイント）。
 * 決定の経緯と数字の根拠は docs/zenkatsu.md の13章。
 */

/**
 * 置いたときにもらう Ƶ と、取るときに払う Ƶ。**同じ値にする**（収支が見て分かる）。
 * 値を変えると、すでに置いた人と後から置く人で受け取りが変わる点に注意。
 */
export const ZENNY_PER_CARD: Record<CardRarity, number> = {
  N: 1,
  R: 3,
  SR: 10,
  UR: 30,
  AAR: 100,
};

/**
 * 1枚ずつ置くときに手元に残す枚数。最後の1枚だけは置けない（2026-12-17 改定。それまでは3）。
 */
export const CARD_BOARD_KEEP = 1;

/**
 * ゼンカツのお休みローテーションに要る枚数。N はお休み2日なので3枚あれば毎日出せる。
 * 「まとめて置く」はこれを残し、引いて所持がこれを超えたら引いた1枚を自動で置く。
 */
export const CARD_ROTATION_KEEP = 3;

/**
 * ボードに無い AAR を botたんから受け取る値段。AAR は余るほど持つ人がまず現れず、ボードに並ばないため。
 * 額の根拠は docs/zenkatsu.md の13.3（供給1枚/日で約8か月）。
 */
export const CARD_SHELF_AAR_PRICE = 300;

/** はじめての人に1回だけ配る Ƶ。Ƶ を持たない新しい人がボードを使えるようにする。 */
export const ZENNY_WELCOME = 30;

/**
 * そのカードを何枚置けるか。手元に keep 枚を残し、お休み中の在庫には手を付けない。
 *
 *     置ける = 所持 − max(残す枚数, お休み中の枚数)
 *
 * お休み中の枚数は zenkatsuAvailability の「出せる枚数」との差で出す。
 * keep は1枚ずつなら CARD_BOARD_KEEP、まとめてなら CARD_ROTATION_KEEP。
 */
export function donatableCount(
  holding: Pick<ZenkatsuHolding, "stock">,
  availability: Pick<ZenkatsuAvailability, "available">,
  keep: number = CARD_BOARD_KEEP,
): number {
  const resting = Math.max(0, holding.stock - availability.available);
  return Math.max(0, holding.stock - Math.max(keep, resting));
}

/**
 * 引いた直後の所持枚数から、自動でボードへ置く枚数を出す。
 * ローテーションに要る枚数を超えたときだけ、引いた1枚を置く。以前からの余りには手を付けない。
 */
export function autoDonateCount(stockAfterDraw: number): number {
  return stockAfterDraw > CARD_ROTATION_KEEP ? 1 : 0;
}
