import { randomBytes } from "node:crypto";
import { and, eq, gte, inArray, isNull, lt } from "drizzle-orm";
import {
  db,
  nagiActors,
  nagiAdventOrnaments,
  nagiPosts,
  nagiReactions,
} from "@bsky-affirmative-bot/database";
import {
  ADVENT_ORNAMENTS_INDEX_GRACE_MS,
  adventOrnamentsPeriod,
  adventOrnamentsSyncFrom,
  assignAdventOrnamentPositions,
} from "@bsky-affirmative-bot/shared-configs";
import { botDids } from "./NagiAdventFeature.js";

/** 取り込みの間隔。25日のうちに初めて投稿した人は、最大でこれだけ遅れて灯る。 */
export const ADVENT_ORNAMENTS_SYNC_INTERVAL_MS = 5 * 60_000;

/** 取り込む時間帯か。24日 23:00 から、締め切り（26日 0:00）の取り込み待ちが過ぎるまで。 */
export function isAdventOrnamentsSyncWindow(year: number, now: Date): boolean {
  const { until } = adventOrnamentsPeriod(year);
  return (
    now.getTime() >= adventOrnamentsSyncFrom(year).getTime() &&
    now.getTime() < until.getTime() + ADVENT_ORNAMENTS_INDEX_GRACE_MS
  );
}

/**
 * アドカレのみんなの飾り（nagi_client SEASON-18）の対象者。
 *
 * その年の 12/1〜12/25（JST）に作られて取り込まれた、消されていない投稿（こっそりを含む）と
 * リアクション（公開 repo・space の両方）の持ち主のうち、アカウントが使える人。botたんは除く。
 * 作成時刻と取り込み時刻の両方で絞るので、日付を偽ったレコードや取り込み直しでは増えない。
 */
export async function loadAdventOrnamentCandidates(year: number, now = new Date()): Promise<string[]> {
  const { from, until } = adventOrnamentsPeriod(year);
  const indexedUntil = new Date(
    Math.min(now.getTime(), until.getTime() + ADVENT_ORNAMENTS_INDEX_GRACE_MS),
  );
  const [posters, reactors] = await Promise.all([
    db
      .selectDistinct({ did: nagiPosts.did })
      .from(nagiPosts)
      .where(
        and(
          gte(nagiPosts.recordCreatedAt, from),
          lt(nagiPosts.recordCreatedAt, until),
          gte(nagiPosts.indexedAt, from),
          lt(nagiPosts.indexedAt, indexedUntil),
          isNull(nagiPosts.deletedAt),
        ),
      ),
    db
      .selectDistinct({ did: nagiReactions.did })
      .from(nagiReactions)
      .where(
        and(
          gte(nagiReactions.createdAt, from),
          lt(nagiReactions.createdAt, until),
          gte(nagiReactions.indexedAt, from),
          lt(nagiReactions.indexedAt, indexedUntil),
        ),
      ),
  ]);
  const excluded = new Set(botDids());
  const candidates = [...new Set([...posters, ...reactors].map((row) => row.did))].filter(
    (did) => !excluded.has(did),
  );
  if (!candidates.length) return [];
  const active = await db
    .select({ did: nagiActors.did })
    .from(nagiActors)
    .where(and(inArray(nagiActors.did, candidates), eq(nagiActors.status, "active")));
  return active.map((row) => row.did);
}

/**
 * 対象者（loadAdventOrnamentCandidates）のうち、まだ無い人を足す。
 * 一度足した行は消さない（全データ削除を除く）。戻り値は足した人数。
 */
export async function syncAdventOrnaments(year: number, now = new Date()): Promise<number> {
  const candidates = await loadAdventOrnamentCandidates(year, now);
  if (!candidates.length) return 0;

  const existing = await db
    .select({ did: nagiAdventOrnaments.did, x: nagiAdventOrnaments.x, y: nagiAdventOrnaments.y })
    .from(nagiAdventOrnaments)
    .where(eq(nagiAdventOrnaments.year, year));
  const known = new Set(existing.map((row) => row.did));
  const fresh = candidates.filter((did) => !known.has(did));
  if (!fresh.length) return 0;

  const positions = assignAdventOrnamentPositions(year, fresh, existing);
  const values = [...positions].map(([did, { x, y }]) => ({
    year,
    did,
    x,
    y,
    presentToken: randomBytes(16).toString("base64url"),
  }));
  // ワーカーは1つだが、念のため同時に走っても先に入った行を動かさない。
  const inserted = await db
    .insert(nagiAdventOrnaments)
    .values(values)
    .onConflictDoNothing()
    .returning({ did: nagiAdventOrnaments.did });
  return inserted.length;
}
