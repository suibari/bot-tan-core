import { db, nagiPosts, nagiPrivateListMembers } from "@bsky-affirmative-bot/database";
import { parseNagiListRecordUri } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { config } from "../config.js";

/**
 * リスト限定投稿（FEED-21 / API-28）を読める人に絞る条件。
 *
 * 読めるのは、スレッドルートの持ち主・持ち主のホームリストのメンバー・botたん。
 * list_only の行は持ち主のリスト space から取り込んだものだけで、行の URI もルートの URI も
 * at:space/<持ち主>/... になる。持ち主は URI の2番目の区切りから取り出せるので、ルート行を
 * 引かずに判定できる（ルートが未取り込み・削除済みでも、返信の持ち主は決まる）。
 */
const ownerExpr = sql`split_part(coalesce(${nagiPosts.replyRootUri}, ${nagiPosts.uri}), '/', 2)`;

export function listVisibility(viewerDid?: string): SQL {
  if (!viewerDid) return sql`not ${nagiPosts.listOnly}`;
  if (viewerDid === config.botDid) return sql`true`;
  return sql`(not ${nagiPosts.listOnly} or ${ownerExpr} = ${viewerDid} or exists (
    select 1 from nagi.private_list_members as list_member
    where list_member.owner_did = ${ownerExpr}
      and list_member.member_did = ${viewerDid}
  ))`;
}

/** 持ち主ごとに、閲覧者がそのリストに入っているか。 */
export async function listOwnersVisibleTo(
  ownerDids: string[],
  viewerDid?: string,
): Promise<Set<string>> {
  const owners = [...new Set(ownerDids)];
  if (!viewerDid || !owners.length) return new Set();
  if (viewerDid === config.botDid) return new Set(owners);
  const visible = new Set(owners.filter((owner) => owner === viewerDid));
  const rest = owners.filter((owner) => owner !== viewerDid);
  if (!rest.length) return visible;
  const rows = await db
    .select({ ownerDid: nagiPrivateListMembers.ownerDid })
    .from(nagiPrivateListMembers)
    .where(
      and(
        inArray(nagiPrivateListMembers.ownerDid, rest),
        eq(nagiPrivateListMembers.memberDid, viewerDid),
      ),
    );
  for (const row of rows) visible.add(row.ownerDid);
  return visible;
}

/** リスト限定の行の持ち主。リスト限定でない行は undefined。 */
export const listOwnerOf = (post: Pick<typeof nagiPosts.$inferSelect, "listOnly" | "uri" | "replyRootUri">) =>
  post.listOnly ? parseNagiListRecordUri(post.replyRootUri ?? post.uri)?.ownerDid ?? "" : undefined;

/**
 * SQL を通らない経路（スレッド・ブックマーク・通知など）の最後の砦。読めない行を落とす。
 * 持ち主の取り出せない list_only 行は壊れた参照なので、誰にも見せない。
 */
export async function dropInaccessibleListRows<
  T extends { post: Pick<typeof nagiPosts.$inferSelect, "listOnly" | "uri" | "replyRootUri"> },
>(rows: T[], viewerDid?: string): Promise<T[]> {
  const owners = rows.flatMap(({ post }) => {
    const owner = listOwnerOf(post);
    return owner ? [owner] : [];
  });
  if (!rows.some(({ post }) => post.listOnly)) return rows;
  const visible = await listOwnersVisibleTo(owners, viewerDid);
  return rows.filter(({ post }) => {
    const owner = listOwnerOf(post);
    return owner === undefined || (owner !== "" && visible.has(owner));
  });
}

/** at:space のリスト投稿を指す URI か（公開 repo からの返信・引用・リアクションを拒むため）。 */
export const isListRecordUri = (uri: unknown) =>
  typeof uri === "string" && parseNagiListRecordUri(uri) !== undefined;
