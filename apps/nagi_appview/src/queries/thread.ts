import { db, nagiPosts } from "@bsky-affirmative-bot/database";
import { listOwnersVisibleTo } from "./listVisibility.js";
import type { ThreadView } from "@bsky-affirmative-bot/nagi-lexicon";
import { eq, or } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";
import { loadMutes } from "./mutes.js";
import { mutedThreadUris, orderThreadReplies } from "./threadOrder.js";
import { buildFeedItems, fetchPostRows, getBotActor } from "./timeline.js";
export async function getThread(
  uri: string,
  viewerDid?: string,
): Promise<{ thread: ThreadView }> {
  const [requested] = await db
    .select({ uri: nagiPosts.uri, replyRootUri: nagiPosts.replyRootUri })
    .from(nagiPosts)
    .where(eq(nagiPosts.uri, uri))
    .limit(1);
  if (!requested) throw new ApiError(404, "not_found", "Thread not found");

  // 返信のURLから開いた場合も、StrongRef が指す真のルートを起点にスレッド全体を返す。
  // ルートを解決できない状態で返信だけを見せると、ルート所有の可視性を誤るため fail closed にする。
  const rootUri = requested.replyRootUri ?? requested.uri;

  // こっそりスレッドは著者本人と botたんだけのもの。共有TLや検索と違い、ここは URI を
  // 直接指定して来る経路なので、フィルタではなく 404 で存在ごと伏せる（「あるが読めない」と
  // 分かるだけで、誰がいつ書いたかの手がかりになるため）。
  const [root] = await db
    .select({ did: nagiPosts.did, kossori: nagiPosts.kossori, listOnly: nagiPosts.listOnly })
    .from(nagiPosts)
    .where(eq(nagiPosts.uri, rootUri))
    .limit(1);
  if (!root) throw new ApiError(404, "not_found", "Thread not found");
  if (root.kossori && root.did !== viewerDid)
    throw new ApiError(404, "not_found", "Thread not found");
  // リスト限定もこっそりと同じく、読めない人には存在ごと伏せる（FEED-21）。
  if (root.listOnly && !(await listOwnersVisibleTo([root.did], viewerDid)).has(root.did))
    throw new ApiError(404, "not_found", "Thread not found");

  const rows = await db
    .select({ uri: nagiPosts.uri })
    .from(nagiPosts)
    .where(or(eq(nagiPosts.uri, rootUri), eq(nagiPosts.replyRootUri, rootUri)));
  // 詳細画面でもタイムラインと同じ bot 返信ジョブ状態を返す。indexed 済みの bot 返信は
  // replies に実体があるため、クライアントは botReplyState の待機系だけを状態表示に使う。
  const [postRows, mutes] = await Promise.all([
    fetchPostRows(rows.map((r) => r.uri)),
    loadMutes(viewerDid),
  ]);
  const muted = mutedThreadUris(
    postRows.map(({ post }) => ({
      uri: post.uri,
      did: post.did,
      parentUri: post.replyParentUri,
    })),
    mutes.actors,
    uri,
    mutes.posts,
  );
  const [views, botActor] = await Promise.all([
    buildFeedItems(
      postRows.filter(({ post }) => !muted.has(post.uri)),
      viewerDid,
      true,
      false,
      mutes,
    ),
    getBotActor(),
  ]);
  const post = views.find((v) => v.uri === rootUri);
  if (!post) throw new ApiError(404, "not_found", "Thread not found");
  // URL で直接開かれた保存拒否済みの返信は、理由付きの墓標を見せる。
  // 通常のスレッド閲覧では、他の削除済み返信は従来どおり出さない。
  // 並びは時系列ではなく枝ごと（親の直後に子）。時系列だと別の人への返信が
  // 直前の投稿への返信に見えるため。
  const replies = orderThreadReplies(
    rootUri,
    views.filter(
      (v) =>
        v.uri !== rootUri &&
        // 運営の全体非表示は、返信の位置を保つため表示対象外の印として残す（MOD-07）。
        (!v.deleted || v.uri === uri || v.unavailableReason === "operator-hidden"),
    ),
    (v) => ({
      uri: v.uri,
      parentUri: v.reply?.parent.uri,
      time: Date.parse(v.createdAt),
    }),
  );
  return { thread: { post, replies, botActor } };
}

