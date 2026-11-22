import { and, eq, isNull, lte, or } from "drizzle-orm";
import { db, fedi_followers } from "./db.js";

export type FediFollower = typeof fedi_followers.$inferSelect;

/** フォローを返した相手を登録する。再フォローでは設定（頻度など）を引き継ぐ。 */
export async function upsertFediFollower(userId: string, acct: string): Promise<void> {
  await db
    .insert(fedi_followers)
    .values({ user_id: userId, acct })
    .onConflictDoUpdate({ target: fedi_followers.user_id, set: { acct } });
}

export async function deleteFediFollower(userId: string): Promise<void> {
  await db.delete(fedi_followers).where(eq(fedi_followers.user_id, userId));
}

export async function getFediFollower(userId: string): Promise<FediFollower | undefined> {
  const [row] = await db
    .select()
    .from(fedi_followers)
    .where(eq(fedi_followers.user_id, userId))
    .limit(1);
  return row;
}

export async function listFediFollowerIds(): Promise<string[]> {
  const rows = await db.select({ userId: fedi_followers.user_id }).from(fedi_followers);
  return rows.map((row) => row.userId);
}

/**
 * 定型文リプライの枠を1つ取る。前回の返信から `intervalMs` 以上たっていれば
 * `last_replied_at` を `now` に進めて true を返す。判定と更新を1文で行うので、
 * 同じ人の投稿が続けて届いても返信は1件にしかならない。
 *
 * 日時は型付き演算子（lte）で比較する（AGENTS.md「Database timestamp parameters」）。
 */
export function buildClaimFediReplySlotQuery(
  userId: string,
  options: { now: Date; intervalMs: number },
) {
  const threshold = new Date(options.now.getTime() - options.intervalMs);
  return db
    .update(fedi_followers)
    .set({ last_replied_at: options.now })
    .where(
      and(
        eq(fedi_followers.user_id, userId),
        or(isNull(fedi_followers.last_replied_at), lte(fedi_followers.last_replied_at, threshold)),
      ),
    )
    .returning({ userId: fedi_followers.user_id });
}

export async function claimFediReplySlot(
  userId: string,
  options: { now: Date; intervalMs: number },
): Promise<boolean> {
  const rows = await buildClaimFediReplySlotQuery(userId, options);
  return rows.length > 0;
}

export async function setFediReplyFrequency(userId: string, frequency: number): Promise<void> {
  if (!Number.isInteger(frequency) || frequency < 0 || frequency > 100) {
    throw new RangeError(`reply frequency must be an integer 0-100: ${frequency}`);
  }
  await db
    .update(fedi_followers)
    .set({ reply_freq: frequency })
    .where(eq(fedi_followers.user_id, userId));
}
