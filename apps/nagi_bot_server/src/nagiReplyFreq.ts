import { db, followers } from "@bsky-affirmative-bot/database";
import { normalizeReplyFreq } from "@bsky-affirmative-bot/bot-runtime";
import { eq } from "drizzle-orm";

/** 保存値を返信確率（0〜100）に直す。未設定・不正な値は 100（従来どおり常に返す）。 */
export const toNagiReplyFreq = (value: unknown): number => normalizeReplyFreq(value);

/**
 * 本人が Nagi（または Bluesky）の設定で選んだ返信確率。Bluesky と共用の followers.reply_freq。
 * 読めなくても返信は止めず、既定の 100 で返す。
 */
export async function loadNagiReplyFreq(did: string): Promise<number> {
  try {
    const [row] = await db
      .select({ replyFreq: followers.reply_freq })
      .from(followers)
      .where(eq(followers.did, did))
      .limit(1);
    return toNagiReplyFreq(row?.replyFreq);
  } catch (error) {
    console.warn(`[WARN][NAGI][${did}] 返信確率を読めないので 100 で返す`, error);
    return 100;
  }
}
