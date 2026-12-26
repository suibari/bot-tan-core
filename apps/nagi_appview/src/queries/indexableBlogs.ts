import { db, nagiActors, nagiPosts, nagiProfiles } from "@bsky-affirmative-bot/database";
import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { ADULT_LABELS } from "../services/moderation/index.js";
import { loadMutes, muteVisibility, operatorVisibility, type MuteSet } from "./mutes.js";
import { activeAuthorVisibility } from "./postVisibility.js";
import { getReactionViews } from "./reactions.js";
import { decodeCursor, encodeCursor } from "./timeline.js";

// article はブログタブでの明示的な公開選択。削除・限定・判定待ち・成人向けは索引しない。
// ミュートはログイン中の一覧表示だけが持ち込む。静的生成と sitemap は閲覧者なしで全員共通の一覧を得る。
export function indexableBlogConditions(mutes: MuteSet, cursor?: [Date, string]) {
  const adultLabels = sql`${sql.param([...ADULT_LABELS])}::text[]`;
  return and(
    sql`${nagiPosts.recordJson}->>'article' = 'true'`,
    sql`coalesce(${nagiPosts.recordJson}->>'cwRestricted', 'false') <> 'true'`,
    isNull(nagiPosts.deletedAt),
    isNull(nagiPosts.replyParentUri),
    isNull(nagiPosts.channelUri),
    isNull(nagiPosts.quoteUri),
    eq(nagiPosts.kossori, false),
    sql`${nagiPosts.moderationVersion} is not null`,
    sql`not (${nagiPosts.moderationLabels} && ${adultLabels})`,
    sql`not (${nagiPosts.selfLabels} && ${adultLabels})`,
    ...muteVisibility(mutes, { actors: true, tags: true }),
    operatorVisibility(),
    activeAuthorVisibility(),
    cursor ? or(lt(nagiPosts.indexedAt, cursor[0]), and(eq(nagiPosts.indexedAt, cursor[0]), lt(nagiPosts.uri, cursor[1]))) : undefined,
  );
}

export type IndexableBlogRow = {
  uri: string;
  text: string;
  indexedAt: Date;
  createdAt: Date;
  did: string;
  handle: string | null;
  displayName: string | null;
  avatarCid: string | null;
  tags: string[] | null;
};

// tags と author.avatar は後から足したフィールド（nagi_client#343 の棚組みとアバター表示）。
// tags は取り込み時に正規化した列（タグページ・検索・ミュートと同じ形）で、無ければ空配列。
// avatar はアバターが無ければ欠落させる（他のビューと同じ。null は入れない）。
export function toIndexableBlogView<R>(row: IndexableBlogRow, reactions: R[]) {
  const avatar = row.avatarCid ? `/api/blob/${encodeURIComponent(row.did)}/${row.avatarCid}` : undefined;
  return {
    uri: row.uri,
    text: row.text,
    indexedAt: row.indexedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    tags: row.tags ?? [],
    author: {
      did: row.did,
      handle: row.handle ?? row.did,
      displayName: row.displayName ?? undefined,
      ...(avatar ? { avatar } : {}),
    },
    reactions,
  };
}

export async function listIndexableBlogs(opts: { limit: number; cursor?: string; viewerDid?: string }) {
  const cursor = opts.cursor ? decodeCursor(opts.cursor) : undefined;
  const mutes = await loadMutes(opts.viewerDid);
  const rows = await db
    .select({
      uri: nagiPosts.uri,
      text: nagiPosts.text,
      indexedAt: nagiPosts.indexedAt,
      createdAt: nagiPosts.recordCreatedAt,
      did: nagiPosts.did,
      handle: nagiActors.handle,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
      tags: nagiPosts.tags,
    })
    .from(nagiPosts)
    .leftJoin(nagiActors, eq(nagiActors.did, nagiPosts.did))
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiPosts.did))
    .where(indexableBlogConditions(mutes, cursor))
    .orderBy(desc(nagiPosts.indexedAt), desc(nagiPosts.uri))
    .limit(opts.limit + 1);
  const pageRows = rows.slice(0, opts.limit);
  // リアクションは閲覧者付きの一覧でもビューア無しで引く（送り主も人数も入らない絵文字だけ）。
  // ブログを選ぶときの手がかりとして見せる。数値は出さない。
  const reactions = await getReactionViews(pageRows.map((row) => row.uri));
  const items = pageRows.map((row) => toIndexableBlogView(row, reactions.get(row.uri) ?? []));
  const last = rows[opts.limit - 1];
  return {
    items,
    hasMore: rows.length > opts.limit,
    ...(rows.length > opts.limit && last ? { cursor: encodeCursor(last.indexedAt, last.uri) } : {}),
  };
}
