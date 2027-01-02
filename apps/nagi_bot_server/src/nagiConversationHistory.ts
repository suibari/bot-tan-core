import { db, nagiPosts, MemoryService } from "@bsky-affirmative-bot/database";
import { buildThreadHistory } from "@bsky-affirmative-bot/bot-brain";
import { and, eq, isNull } from "drizzle-orm";

// @google/genai の Content 互換の最小型。この app に SDK を直接依存させないための定義。
export type ConversationTurn = {
  role?: string;
  parts?: { text?: string }[];
};

// 祖先チェーンを遡る上限。会話が異常に長い場合の暴走防止。
const MAX_ANCESTORS = 50;

type Ancestor = { uri: string; did: string; text: string };

/**
 * 返信先ポストから root 方向へ replyParentUri を遡り、古い順の祖先チェーンを返す。
 * Nagi は bot 自身の投稿も nagi.posts にインデックスしているので、
 * Bluesky 版の parseThread と違いネットワークアクセスなしでスレッドを復元できる。
 */
async function fetchAncestorChain(parentUri: string): Promise<Ancestor[]> {
  const chain: Ancestor[] = [];
  const seen = new Set<string>();
  let uri: string | null = parentUri;

  while (uri && !seen.has(uri) && chain.length < MAX_ANCESTORS) {
    seen.add(uri);
    const rows = await db
      .select({
        uri: nagiPosts.uri,
        did: nagiPosts.did,
        text: nagiPosts.text,
        replyParentUri: nagiPosts.replyParentUri,
      })
      .from(nagiPosts)
      .where(and(eq(nagiPosts.uri, uri), isNull(nagiPosts.deletedAt)))
      .limit(1);

    const row = rows[0];
    if (!row) break;

    chain.push({ uri: row.uri, did: row.did, text: row.text });
    uri = row.replyParentUri;
  }

  return chain.reverse();
}

/**
 * 会話モードへ渡す記憶（conv_history。Bluesky・Nagi・お部屋をまたぐ）と、いまのスレッドの流れ。
 * 両方に同じ発言があってもここでは気にしない。重複を除き、スレッドを優先して並べるのは
 * bot_brain の conversationThread.ts（Bluesky と共通）。
 */
export async function buildNagiConversationHistory(
  job: any,
): Promise<{ history: ConversationTurn[]; threadHistory: ConversationTurn[] }> {
  const follower = await MemoryService.getFollower(job.authorDid);
  let history: ConversationTurn[] = [];
  if (follower?.conv_history) {
    history =
      typeof follower.conv_history === "string"
        ? JSON.parse(follower.conv_history)
        : follower.conv_history;
  }

  const parentUri = job.recordJson.reply?.parent?.uri;
  if (typeof parentUri !== "string") return { history, threadHistory: [] };

  return {
    history,
    threadHistory: buildThreadHistory(await fetchAncestorChain(parentUri), {
      authorDid: job.authorDid,
      botDid: process.env.NAGI_BOT_DID!,
    }),
  };
}
