import { AppBskyFeedPost } from "@atproto/api"; type Record = AppBskyFeedPost.Record;
import { agent } from "./agent.js";
import { splitUri } from "./util.js";
import { withoutAppViewProxy } from "@bsky-affirmative-bot/clients";

/** 祖先の投稿1件。本文は空のこともある（画像だけの投稿など）。 */
export interface ThreadPost {
  did: string;
  text: string;
}

/**
 * 遡る上限。1件ごとに通信するので、Nagi（DB を読むだけ、50件）より小さくする。
 * 長い返信は300字ごとに分割されるため、1往復が3件以上になることがある。
 */
const MAX_ANCESTORS = 20;

/** 投稿を1件読む。消えている・読めないときは undefined（そこで遡るのをやめる）。 */
async function fetchPost(uri: string): Promise<{ did: string; record: Record } | undefined> {
  try {
    const { did, rkey } = splitUri(uri);
    // bot 自身の投稿は PDS から直接読む（テイクダウン中は AppView から見えない、#448）。
    const reader = did === process.env.BSKY_DID ? withoutAppViewProxy(agent) : agent;
    const response = await reader.getPost({ repo: did, rkey });
    return response?.value ? { did, record: response.value as Record } : undefined;
  } catch (error) {
    console.error(`URI ${uri}の投稿の取得に失敗しました:`, error);
    return undefined;
  }
}

/**
 * 返信先から root 方向へ遡り、今回の投稿より前のスレッドを古い順に返す。
 * 返信でなければ空。
 */
export async function parseThread(record: Record): Promise<ThreadPost[]> {
  const chain: ThreadPost[] = [];
  const seen = new Set<string>();
  let uri = record.reply?.parent?.uri;
  while (uri && !seen.has(uri) && chain.length < MAX_ANCESTORS) {
    seen.add(uri);
    const post = await fetchPost(uri);
    if (!post) break;
    chain.push({ did: post.did, text: post.record.text ?? "" });
    uri = post.record.reply?.parent?.uri;
  }
  return chain.reverse();
}
