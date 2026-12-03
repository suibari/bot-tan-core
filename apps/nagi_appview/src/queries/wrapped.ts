import { db, nagiActors, nagiProfiles, nagiWrappedResults } from "@bsky-affirmative-bot/database";
import type { ActorView, WrappedView } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  WRAPPED_MIN_YEAR,
  isWrappedSnapshotTaken,
  wrappedYear,
  type WrappedStats,
} from "@bsky-affirmative-bot/shared-configs";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";

/** 受け付けるふりかえりの年。省略は直近（1月は前年）。 */
export function parseWrappedYear(value: unknown, now = new Date()): number {
  const latest = wrappedYear(now);
  if (value === undefined || value === "") return latest;
  const year = Number(value);
  if (!Number.isInteger(year) || year < WRAPPED_MIN_YEAR || year > latest)
    throw new ApiError(400, "invalid_request", "Invalid year");
  return year;
}

async function loadActor(did: string): Promise<ActorView> {
  const [row] = await db
    .select({ handle: nagiActors.handle, displayName: nagiProfiles.displayName, avatarCid: nagiProfiles.avatarCid })
    .from(nagiActors)
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiActors.did))
    .where(eq(nagiActors.did, did))
    .limit(1);
  return {
    did,
    handle: row?.handle ?? did,
    ...(row?.displayName ? { displayName: row.displayName } : {}),
    ...(row?.avatarCid ? { avatar: `/api/blob/${encodeURIComponent(did)}/${row.avatarCid}` } : {}),
  };
}

/** 0〜23時の件数を、最大を1とした相対値にする（件数は誰にも返さない）。 */
export function relativeHours(hours: number[]): number[] {
  const max = Math.max(0, ...hours);
  return hours.map((count) => (max ? Math.round((count / max) * 100) / 100 : 0));
}

/**
 * 保存した集計を応答の形にする。SEASON-05: 回数は本人にだけ付ける。
 * 時間帯の件数と週ごとの投稿数は本人にも返さない。
 */
export function toWrappedView(input: {
  year: number;
  actor: ActorView;
  owner: boolean;
  row?: { state: string; stats: unknown; review: string | null; reviewLang: string | null; sharedAt: Date | null };
}): WrappedView {
  const { row, owner } = input;
  const shared = !!row?.sharedAt;
  if (row?.state === "empty") return { year: input.year, actor: input.actor, status: "empty", shared: false };
  if (!row || (row.state !== "ready" && row.state !== "failed"))
    return { year: input.year, actor: input.actor, status: "preparing", shared };
  const stats = row.stats as WrappedStats;
  return {
    year: input.year,
    actor: input.actor,
    status: "ready",
    shared,
    from: stats.from,
    to: stats.to,
    weeks: stats.weeks.map(({ start, median, q1, q3 }) =>
      median === undefined ? { start } : { start, median, q1, q3 },
    ),
    hours: relativeHours(stats.hours),
    words: stats.words.map(({ term, count }) => (owner ? { term, count } : { term })),
    emojis: stats.emojis.map(({ emoji, emojiUri, count }) => ({
      emoji,
      ...(emojiUri ? { emojiUri } : {}),
      ...(owner ? { count } : {}),
    })),
    ...(row.review ? { review: row.review } : {}),
    ...(row.reviewLang === "ja" || row.reviewLang === "en" ? { reviewLang: row.reviewLang } : {}),
  };
}

/**
 * ふりかえり。本人には回数込みで返し、本人以外にはシェアしている間だけ回数を除いて返す
 * （SEASON-07）。シェアしていなければ、結果が有るかどうかも漏らさず NotFound にする。
 */
export async function getWrapped(input: {
  did: string;
  year: number;
  viewerDid?: string;
  now?: Date;
}): Promise<WrappedView> {
  const owner = input.viewerDid === input.did;
  const [row] = await db
    .select()
    .from(nagiWrappedResults)
    .where(and(eq(nagiWrappedResults.did, input.did), eq(nagiWrappedResults.year, input.year)))
    .limit(1);
  if (!owner && !row?.sharedAt) throw new ApiError(404, "not_found", "Wrapped not found");
  if (owner && !isWrappedSnapshotTaken(input.year, input.now ?? new Date()))
    throw new ApiError(404, "not_found", "Wrapped not found");
  return toWrappedView({ year: input.year, actor: await loadActor(input.did), owner, row });
}

/** シェアする・取り消す。結果ができていないうちはシェアできない。 */
export async function putWrappedShare(did: string, year: number, shared: boolean) {
  const [row] = await db
    .select({ state: nagiWrappedResults.state })
    .from(nagiWrappedResults)
    .where(and(eq(nagiWrappedResults.did, did), eq(nagiWrappedResults.year, year)))
    .limit(1);
  if (!row || (row.state !== "ready" && row.state !== "failed"))
    throw new ApiError(404, "not_found", "Wrapped not ready");
  await db
    .update(nagiWrappedResults)
    .set({ sharedAt: shared ? new Date() : null, updatedAt: new Date() })
    .where(and(eq(nagiWrappedResults.did, did), eq(nagiWrappedResults.year, year)));
  return { shared };
}

/** プロフィールのボタン用。シェアしている最新の年。 */
export async function getSharedWrappedYear(did: string): Promise<number | undefined> {
  const [row] = await db
    .select({ year: nagiWrappedResults.year })
    .from(nagiWrappedResults)
    .where(
      and(
        eq(nagiWrappedResults.did, did),
        isNotNull(nagiWrappedResults.sharedAt),
        inArray(nagiWrappedResults.state, ["ready", "failed"]),
      ),
    )
    .orderBy(desc(nagiWrappedResults.year))
    .limit(1);
  return row?.year;
}

/** 未読の点用。本人の直近のふりかえりができていればその年。 */
export async function getWrappedReadyYear(did: string, now = new Date()): Promise<number | undefined> {
  const year = wrappedYear(now);
  if (!isWrappedSnapshotTaken(year, now)) return undefined;
  const [row] = await db
    .select({ year: nagiWrappedResults.year })
    .from(nagiWrappedResults)
    .where(
      and(
        eq(nagiWrappedResults.did, did),
        eq(nagiWrappedResults.year, year),
        inArray(nagiWrappedResults.state, ["ready", "failed"]),
      ),
    )
    .limit(1);
  return row?.year;
}
