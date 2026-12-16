import { db, nagiAnnouncementClosures } from "@bsky-affirmative-bot/database";
import { NAGI, type ReactionView } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, desc, eq, inArray } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";
import { getReactionViews } from "./reactions.js";

/** お知らせの id。クライアントに同梱したデータの id と、運営者の repo の rkey を兼ねる。 */
export const ANNOUNCEMENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_CLOSED_INPUT = 50;
/** 表示中のお知らせは数件なので、古い記録は要らない。でたらめな id で行を増やされないための上限でもある。 */
const MAX_CLOSED_STORED = 200;

const newestFirst = [
  desc(nagiAnnouncementClosures.closedAt),
  desc(nagiAnnouncementClosures.announcementId),
];

export async function getAnnouncementsClosed(did: string): Promise<string[]> {
  const rows = await db
    .select({ id: nagiAnnouncementClosures.announcementId })
    .from(nagiAnnouncementClosures)
    .where(eq(nagiAnnouncementClosures.did, did))
    .orderBy(...newestFirst)
    .limit(MAX_CLOSED_STORED);
  return rows.map((row) => row.id);
}

/**
 * お知らせの本文は AppView に無いので、実在するかは確かめず形だけを見る。
 */
export function parseAnnouncementsClosed(input: unknown): string[] {
  if (input === undefined) return [];
  if (
    !Array.isArray(input) ||
    input.length > MAX_CLOSED_INPUT ||
    !input.every((id) => typeof id === "string" && ANNOUNCEMENT_ID.test(id))
  )
    throw new ApiError(400, "invalid_request", "Invalid announcementsClosed");
  return [...new Set(input as string[])];
}

/** 閉じた記録を足すだけ。開いた状態へは戻さない。上限を超えた古い記録は、期限切れ済みなので捨てる。 */
export async function putAnnouncementsClosed(did: string, ids: string[]) {
  if (!ids.length) return;
  await db
    .insert(nagiAnnouncementClosures)
    .values(ids.map((announcementId) => ({ did, announcementId })))
    .onConflictDoNothing();
  const surplus = await db
    .select({ id: nagiAnnouncementClosures.announcementId })
    .from(nagiAnnouncementClosures)
    .where(eq(nagiAnnouncementClosures.did, did))
    .orderBy(...newestFirst)
    .offset(MAX_CLOSED_STORED);
  if (surplus.length)
    await db.delete(nagiAnnouncementClosures).where(
      and(
        eq(nagiAnnouncementClosures.did, did),
        inArray(
          nagiAnnouncementClosures.announcementId,
          surplus.map((row) => row.id),
        ),
      ),
    );
}

const ANNOUNCEMENT_URI = new RegExp(
  `^at://did:(?:plc|web):[^/]+/${NAGI.announcement.replaceAll(".", "\\.")}/[a-z0-9][a-z0-9-]{0,63}$`,
);

export function parseAnnouncementUris(input: unknown): string[] {
  const uris = (Array.isArray(input) ? input : [input]) as unknown[];
  if (
    !uris.length ||
    uris.length > 50 ||
    !uris.every((uri) => typeof uri === "string" && ANNOUNCEMENT_URI.test(uri))
  )
    throw new ApiError(400, "invalid_request", "Invalid announcement uris");
  return [...new Set(uris as string[])];
}

/**
 * お知らせのレコードは索引していないので、リアクションの受け取り手は誰にも解決されない。
 * そのため送り手の一覧は運営者にも返らず、運営者への通知も作られない。
 */
export async function getAnnouncementReactions(
  uris: string[],
  viewerDid?: string,
): Promise<{ items: { uri: string; reactions: ReactionView[] }[] }> {
  const views = await getReactionViews(uris, viewerDid);
  return { items: uris.map((uri) => ({ uri, reactions: views.get(uri) ?? [] })) };
}
