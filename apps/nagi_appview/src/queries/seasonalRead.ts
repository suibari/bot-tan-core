import { db, nagiSeasonalReadStates } from "@bsky-affirmative-bot/database";
import type { SeasonalSeen } from "@bsky-affirmative-bot/nagi-lexicon";
import { omikujiYear, wrappedYear } from "@bsky-affirmative-bot/shared-configs";
import { eq } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";

/** 本人が見た季節イベント（ふりかえり・初凪）。 */
export async function getSeasonalSeen(did: string): Promise<SeasonalSeen[]> {
  const rows = await db
    .select({ event: nagiSeasonalReadStates.event, year: nagiSeasonalReadStates.year })
    .from(nagiSeasonalReadStates)
    .where(eq(nagiSeasonalReadStates.did, did));
  return rows.flatMap((row) =>
    row.event === "wrapped" || row.event === "hatsunagi" ? [{ event: row.event, year: row.year }] : [],
  );
}

/** 受け付けるのは今の年のイベントだけ（未来や過去の年を既読にさせない）。 */
export function parseSeasonalSeen(input: unknown, now = new Date()): SeasonalSeen[] {
  if (input === undefined) return [];
  const invalid = () => new ApiError(400, "invalid_request", "Invalid seasonalSeen");
  if (!Array.isArray(input) || input.length > 4) throw invalid();
  return input.map((item) => {
    const { event, year } = (item ?? {}) as Record<string, unknown>;
    if (event === "wrapped" && year === wrappedYear(now)) return { event, year };
    if (event === "hatsunagi" && year === omikujiYear(now)) return { event, year };
    throw invalid();
  });
}

/** 既読を足すだけ。未読へは戻さない。 */
export async function putSeasonalSeen(did: string, seen: SeasonalSeen[]) {
  if (!seen.length) return;
  await db
    .insert(nagiSeasonalReadStates)
    .values(seen.map(({ event, year }) => ({ did, event, year })))
    .onConflictDoNothing();
}
