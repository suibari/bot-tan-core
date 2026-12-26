import {
  nagiCardBoardStock,
  nagiCardInstances,
  nagiCardWants,
  nagiZennyBalances,
  nagiZennyLedger,
} from "@bsky-affirmative-bot/database";
import {
  ZENNY_PER_CARD,
  type CardDefinition,
} from "@bsky-affirmative-bot/shared-configs";
import type { DonatedCard } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, sql } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";
import type { DbLike } from "./zenkatsu.js";

/**
 * おすそわけボードの在庫と Ƶ を動かす部品。ボードの操作（cardBoard.ts）と、
 * 引いたときの自動の置き方（cards.ts）の両方から、呼び出し側のトランザクションの中で使う。
 */

type CardRef = { volume: number; id: number };

/** 残高に Ƶ を足す（引くときは負の値）。行が無ければ作る。CHECK が負の残高を弾く。 */
export async function addBalance(tx: DbLike, did: string, delta: number) {
  // 引くときは upsert にしない。Postgres は ON CONFLICT より先に「挿入しようとした行」
  // （残高 = delta < 0）で CHECK を評価するので、行があっても必ず違反になる。
  if (delta < 0) {
    const [row] = await tx
      .update(nagiZennyBalances)
      .set({
        balance: sql`${nagiZennyBalances.balance} + ${delta}`,
        updatedAt: new Date(),
      })
      .where(eq(nagiZennyBalances.did, did))
      .returning({ balance: nagiZennyBalances.balance });
    if (!row) throw new ApiError(409, "insufficient_zenny", "Not enough Ƶ");
    return row.balance;
  }
  const [row] = await tx
    .insert(nagiZennyBalances)
    .values({ did, balance: delta })
    .onConflictDoUpdate({
      target: nagiZennyBalances.did,
      set: {
        balance: sql`${nagiZennyBalances.balance} + ${delta}`,
        updatedAt: new Date(),
      },
    })
    .returning({ balance: nagiZennyBalances.balance });
  return row.balance;
}

export async function readBalance(handle: DbLike, did: string, lock = false) {
  const query = handle
    .select({ balance: nagiZennyBalances.balance })
    .from(nagiZennyBalances)
    .where(eq(nagiZennyBalances.did, did))
    .limit(1);
  const [row] = lock ? await query.for("update") : await query;
  return row?.balance ?? 0;
}

/**
 * 手元のカードを quantity 枚ボードに置き、台帳を書く。残高はまとめて足せるよう呼び出し側で動かす。
 * 置ける枚数の確認も呼び出し側の責任（所持の行をロックしてから呼ぶこと）。
 */
export async function placeOnBoard(
  tx: DbLike,
  did: string,
  def: CardDefinition,
  quantity: number,
): Promise<DonatedCard> {
  const ref: CardRef = { volume: def.volume, id: def.id };
  const zenny = ZENNY_PER_CARD[def.rarity] * quantity;
  await tx
    .update(nagiCardInstances)
    .set({
      duplicateCount: sql`${nagiCardInstances.duplicateCount} - ${quantity}`,
    })
    .where(
      and(
        eq(nagiCardInstances.ownerDid, did),
        eq(nagiCardInstances.cardVolume, ref.volume),
        eq(nagiCardInstances.cardNumber, ref.id),
      ),
    );
  await tx
    .insert(nagiCardBoardStock)
    .values({
      donorDid: did,
      cardVolume: ref.volume,
      cardNumber: ref.id,
      count: quantity,
    })
    .onConflictDoUpdate({
      target: [
        nagiCardBoardStock.donorDid,
        nagiCardBoardStock.cardVolume,
        nagiCardBoardStock.cardNumber,
      ],
      set: { count: sql`${nagiCardBoardStock.count} + ${quantity}` },
    });
  await tx.insert(nagiZennyLedger).values({
    did,
    delta: zenny,
    reason: "donate",
    cardVolume: ref.volume,
    cardNumber: ref.id,
    quantity,
  });
  return { volume: ref.volume, id: ref.id, rarity: def.rarity, quantity, zenny };
}

/** 手に入れたカードのほしい宣言を消す（13.12）。引いたときと受け取ったときに呼ぶ。 */
export async function clearWant(tx: DbLike, did: string, ref: CardRef) {
  await tx
    .delete(nagiCardWants)
    .where(
      and(
        eq(nagiCardWants.did, did),
        eq(nagiCardWants.cardVolume, ref.volume),
        eq(nagiCardWants.cardNumber, ref.id),
      ),
    );
}
