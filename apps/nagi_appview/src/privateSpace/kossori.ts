import { db, nagiPosts, nagiPrivateSpacePosts } from "@bsky-affirmative-bot/database";
import { NAGI, appviewRecordUri } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { applyMutation } from "../ingest/applyMutation.js";
import { ApiError } from "../middleware/errors.js";
import { assertReplyAllowed, enqueueBotReply } from "../queries/kossoriPosts.js";

/**
 * 本人の space にあるこっそり投稿を、AppView のこっそり投稿（nagi.posts の appview_only 行）へ
 * 反映する（POST-13）。URI は今のこっそりと同じ AppView 発行のもので、rkey は space のレコードのまま。
 * 作成・更新・削除はどれも applyMutation を通すので、タグ・埋め込み・botたんの記憶・通知など
 * 投稿1件に付く処理は今のこっそりと同じになる。
 *
 * どの行が誰の space 由来かは nagi.private_space_posts が持つ。AppView 発行の URI は全員で
 * 1つの名前空間なので、他人の行や移行前のこっそり（AppView に書いたもの）とぶつかる rkey は飛ばす。
 */

export type SpaceKossoriPost = { rkey: string; cid: string; record: Record<string, unknown> };

const event = (
  did: string,
  operation: "create" | "update" | "delete",
  post: { rkey: string; cid?: string; record?: Record<string, unknown> },
) => ({
  did,
  time_us: Date.now() * 1_000,
  commit: {
    operation,
    collection: NAGI.post,
    rkey: post.rkey,
    ...(post.cid ? { cid: post.cid } : {}),
    ...(post.record ? { record: post.record } : {}),
  },
});

export async function applyKossoriSnapshot(
  did: string,
  posts: SpaceKossoriPost[],
): Promise<{ applied: number; skipped: number }> {
  let applied = 0;
  let skipped = 0;
  const owned = new Map(
    (
      await db
        .select()
        .from(nagiPrivateSpacePosts)
        .where(eq(nagiPrivateSpacePosts.did, did))
    ).map((row) => [row.uri, row]),
  );
  const uris = posts.map((post) => appviewRecordUri(NAGI.post, post.rkey));
  // 同じ URI の行が既にあって、それがこの人の space 由来でなければ触らない。
  const occupied = new Set(
    uris.length
      ? (
          await db
            .select({ uri: nagiPosts.uri })
            .from(nagiPosts)
            .where(and(inArray(nagiPosts.uri, uris), isNull(nagiPosts.deletedAt)))
        )
          .map((row) => row.uri)
          .filter((uri) => !owned.has(uri))
      : [],
  );

  const seen = new Set<string>();
  // 返信は親より後に作る必要があるので、作成日時の古い順に処理する。
  const ordered = [...posts].sort((a, b) =>
    String(a.record.createdAt ?? "").localeCompare(String(b.record.createdAt ?? "")),
  );
  for (const post of ordered) {
    const uri = appviewRecordUri(NAGI.post, post.rkey);
    if (occupied.has(uri)) {
      skipped++;
      continue;
    }
    seen.add(uri);
    const current = owned.get(uri);
    if (current?.cid === post.cid) continue;
    const reply = post.record.reply as
      | { root: { uri: string }; parent: { uri: string } }
      | undefined;
    if (reply) {
      try {
        // こっそりのスレッドに入れるのは著者本人と botたんだけ（createKossoriPost と同じ確認）。
        await assertReplyAllowed(reply, did);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        skipped++;
        continue;
      }
    }
    await applyMutation(event(did, current ? "update" : "create", post), {
      appviewOnly: true,
      emitPush: !current,
    });
    await db
      .insert(nagiPrivateSpacePosts)
      .values({ uri, did, rkey: post.rkey, cid: post.cid })
      .onConflictDoUpdate({ target: nagiPrivateSpacePosts.uri, set: { cid: post.cid } });
    if (!current) await enqueueBotReply(uri, post.cid, did, post.record);
    applied++;
  }

  // space から消えたこっそり投稿は、AppView からも消す。
  for (const [uri, row] of owned) {
    if (seen.has(uri)) continue;
    await applyMutation(event(did, "delete", { rkey: row.rkey }), { appviewOnly: true });
    await db.delete(nagiPrivateSpacePosts).where(eq(nagiPrivateSpacePosts.uri, uri));
    applied++;
  }
  return { applied, skipped };
}

/** その URI が誰かの space 由来のこっそり投稿か。削除 API の振り分けに使う。 */
export async function privateSpacePostOwner(uri: string): Promise<string | undefined> {
  const [row] = await db
    .select({ did: nagiPrivateSpacePosts.did })
    .from(nagiPrivateSpacePosts)
    .where(eq(nagiPrivateSpacePosts.uri, uri))
    .limit(1);
  return row?.did;
}
