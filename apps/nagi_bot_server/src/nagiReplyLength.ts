import { db, followers } from "@bsky-affirmative-bot/database";
import { isReplyLength, type ReplyLength } from "@bsky-affirmative-bot/bot-brain";
import { eq } from "drizzle-orm";

/** 保存値を長さに直す。未設定・不正な値は normal（PROFILE-02 の既定）。 */
export const toNagiReplyLength = (value: unknown): ReplyLength =>
  isReplyLength(value) ? value : "normal";

/**
 * 本人が Nagi の設定で選んだ返事の長さ。読めなくても返信は止めず、既定の normal で返す。
 */
export async function loadNagiReplyLength(did: string): Promise<ReplyLength> {
  try {
    const [row] = await db
      .select({ replyLength: followers.reply_length })
      .from(followers)
      .where(eq(followers.did, did))
      .limit(1);
    return toNagiReplyLength(row?.replyLength);
  } catch (error) {
    console.warn(`[WARN][NAGI][${did}] 返事の長さを読めないので normal で返す`, error);
    return "normal";
  }
}
