import { db, followers } from "@bsky-affirmative-bot/database";
import { eq } from "drizzle-orm";

type Reader = Pick<typeof db, "select">;

/**
 * 本人の返信確率（followers.reply_freq、Bluesky と共用）の保存値。
 * 0〜100 への正規化と判定は decideNagiReplyJob 側（bot-runtime）で行う。
 * 行が無ければ undefined（＝100% 扱い）。
 */
export async function loadReplyFreq(reader: Reader, did: string): Promise<unknown> {
  const [row] = await reader
    .select({ replyFreq: followers.reply_freq })
    .from(followers)
    .where(eq(followers.did, did))
    .limit(1);
  return row?.replyFreq;
}
