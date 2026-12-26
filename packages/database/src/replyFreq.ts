import { eq } from "drizzle-orm";
import { db } from "./db.js";
import { followers } from "./schema.js";

type Reader = Pick<typeof db, "select">;

/** 保存値を返信確率（0〜100）に直す。未設定・数でない・範囲外は 100（常に返す）。 */
export function toReplyFreq(value: unknown): number {
  if (value === null || value === undefined || value === "") return 100;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 100;
}

/**
 * 本人の返信確率（followers.reply_freq、Nagi と Bluesky で共用）。
 * 行が無ければ 100。読めなくても返信は止めず、100 で返す。
 * AppView の取り込みはトランザクション内で読むので、reader に tx を渡せる。
 */
export async function loadReplyFreq(did: string, reader: Reader = db): Promise<number> {
  try {
    const [row] = await reader
      .select({ replyFreq: followers.reply_freq })
      .from(followers)
      .where(eq(followers.did, did))
      .limit(1);
    return toReplyFreq(row?.replyFreq);
  } catch (error) {
    console.warn(`[WARN][NAGI][${did}] 返信確率を読めないので 100 で返す`, error);
    return 100;
  }
}
