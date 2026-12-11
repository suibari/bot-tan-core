import type { PostView, StrongRef } from "@bsky-affirmative-bot/nagi-lexicon";

const BSKY_POST = "app.bsky.feed.post";

function blueskyPostRef(value: unknown, did: string): StrongRef | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { uri, cid } = value as { uri?: unknown; cid?: unknown };
  if (typeof uri !== "string" || typeof cid !== "string" || !cid) return undefined;
  // 自分の repo の Bluesky 投稿だけを認める。他人の投稿を「自分のクロスポスト」とは名乗らせない。
  return uri.startsWith(`at://${did}/${BSKY_POST}/`) ? { uri, cid } : undefined;
}

/**
 * 投稿レコードの crosspost（Bluesky に同時投稿したコピーへの参照）から、クロスポストしたかどうかを
 * 全員に、参照そのものを作者本人にだけ返す（API-24）。参照は公開 repo のレコードにあるが、
 * 使うのは返信を Bluesky へ続けるときとコピーを消すときだけで、どちらも本人の操作である。
 * root はコピーの先頭、tail は分割したときの末尾、threadRoot は Bluesky 上のスレッドの先頭。
 */
export function crosspostView(
  did: string,
  record: any,
  viewerDid: string | undefined,
): Pick<PostView, "crossposted" | "crosspost"> {
  const value = record?.crosspost;
  const root = blueskyPostRef(value?.root, did);
  const tail = blueskyPostRef(value?.tail, did);
  if (!root || !tail) return {};
  if (!viewerDid || viewerDid !== did) return { crossposted: true };
  const threadRoot = blueskyPostRef(value?.threadRoot, did) ?? root;
  return { crossposted: true, crosspost: { root, tail, threadRoot } };
}
