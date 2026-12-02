import { db, nagiReactions } from "@bsky-affirmative-bot/database";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, like } from "drizzle-orm";
import { applyMutation } from "../ingest/applyMutation.js";
import { withDidLock } from "../ingest/didLock.js";
import { spaceReactionPrefix } from "./rkeys.js";

/**
 * 本人の space のリアクションを、公開のリアクションと同じ nagiReactions へ取り込む（API-13）。
 *
 * 行の URI は space の URI（at:space/...）にして、公開 repo の at:// と区別する。表示・通知・
 * おすすめ・統計はテーブルを共有するので、どちらに置かれたリアクションも同じに扱われる。
 * space に無くなった行（at:space/ のものだけ）は消す。公開のリアクションには触らない。
 */

export type SpaceReaction = {
  rkey: string;
  cid: string;
  value: Record<string, unknown>;
};

const event = (
  did: string,
  operation: "update" | "delete",
  rkey: string,
  record?: { cid: string; value: Record<string, unknown> },
) => ({
  did,
  time_us: Date.now() * 1_000,
  commit: {
    operation,
    collection: NAGI.reaction,
    rkey,
    // 中身は公開のリアクションと同じ形なので、同じ検証を通すために $type だけ読み替える。
    ...(record ? { cid: record.cid, record: { ...record.value, $type: NAGI.reaction } } : {}),
  },
});

export async function applySpaceReactions(
  did: string,
  reactions: SpaceReaction[],
): Promise<{ upserted: number; deleted: number }> {
  const prefix = spaceReactionPrefix(did);
  // firehose・照合と同じ鍵で直列にする（同じ絵文字の公開リアクションとの重複判定が競合しないように）。
  return withDidLock(did, async () => {
    const existing = (
      await db
        .select({ uri: nagiReactions.uri, cid: nagiReactions.cid })
        .from(nagiReactions)
        .where(and(eq(nagiReactions.did, did), like(nagiReactions.uri, "at:space/%")))
    ).filter((row) => row.uri.startsWith(prefix));
    const current = new Map(existing.map((row) => [row.uri, row.cid]));
    const wanted = new Map(reactions.map((reaction) => [`${prefix}${reaction.rkey}`, reaction]));
    let upserted = 0;
    let deleted = 0;
    for (const uri of current.keys()) {
      if (wanted.has(uri)) continue;
      await applyMutation(event(did, "delete", uri.slice(prefix.length)), { spaceRecordUri: uri });
      deleted++;
    }
    for (const [uri, reaction] of wanted) {
      if (current.get(uri) === reaction.cid) continue;
      await applyMutation(event(did, "update", reaction.rkey, reaction), {
        spaceRecordUri: uri,
        emitPush: true,
      });
      upserted++;
    }
    return { upserted, deleted };
  });
}
