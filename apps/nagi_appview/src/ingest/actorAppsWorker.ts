import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import {
  db,
  nagiActorApps,
  nagiActors,
  nagiRegistrations,
} from "@bsky-affirmative-bot/database";
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { detectApps, type Detection } from "../services/profileApps.js";

const INTERVAL_MS = 60_000;
const BATCH_SIZE = 5;
/** 同じ人を見直す間隔。やめた・消したアプリのアイコンが残る最長の時間でもある。 */
const STALE_MS = 6 * 60 * 60_000;

/** 判定する人。利用登録済みで、表示しない設定にしていない人を、未判定・古い順に選ぶ。 */
export function selectDueActors(now: Date, limit = BATCH_SIZE) {
  return db
    .select({
      did: nagiActors.did,
      handle: nagiActors.handle,
      pdsUrl: nagiActors.pdsUrl,
    })
    .from(nagiRegistrations)
    .innerJoin(
      nagiActors,
      and(
        eq(nagiActors.did, nagiRegistrations.did),
        eq(nagiActors.status, "active"),
      ),
    )
    .leftJoin(nagiActorApps, eq(nagiActorApps.did, nagiRegistrations.did))
    .where(
      and(
        or(isNull(nagiActorApps.hidden), eq(nagiActorApps.hidden, false)),
        or(
          isNull(nagiActorApps.checkedAt),
          lt(nagiActorApps.checkedAt, new Date(now.getTime() - STALE_MS)),
        ),
      ),
    )
    .orderBy(sql`${nagiActorApps.checkedAt} asc nulls first`, asc(nagiActors.did))
    .limit(limit);
}

export async function actorAppsTick(
  now: Date = new Date(),
  detect: (
    actor: { did: string; handle: string; pdsUrl: string },
    now: Date,
  ) => Promise<Detection> = detectApps,
): Promise<number> {
  const actors = await selectDueActors(now);
  await Promise.all(
    actors.map(async (actor) => {
      // PDS を読めなかったときは前の判定を残し、時刻だけ進める（先頭に居座らせない）。
      const detection = await detect(actor, now).catch((error) => {
        console.warn("[WARN][ACTOR_APPS] detection failed", {
          did: actor.did,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      });
      // 読んでいる間に全データ削除をした人の行を、作り直さない。
      await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${actor.did}))`,
        );
        const [registered] = await tx
          .select({ did: nagiRegistrations.did })
          .from(nagiRegistrations)
          .where(eq(nagiRegistrations.did, actor.did));
        if (!registered) return;
        const [previous] = await tx
          .select({ lastUsed: nagiActorApps.lastUsed })
          .from(nagiActorApps)
          .where(eq(nagiActorApps.did, actor.did));
        const result = {
          checkedAt: now,
          ...(detection
            ? {
                lastUsed: {
                  ...Object.fromEntries(
                    Object.entries(previous?.lastUsed ?? {}).filter(([id]) =>
                      detection.failed.includes(id),
                    ),
                  ),
                  ...detection.lastUsed,
                },
              }
            : {}),
        };
        await tx
          .insert(nagiActorApps)
          .values({ did: actor.did, ...result })
          .onConflictDoUpdate({ target: nagiActorApps.did, set: result });
      });
    }),
  );
  return actors.length;
}

export function startActorAppsWorker(): NodeJS.Timeout {
  return startWorkerLoop({
    name: "ACTOR_APPS",
    intervalMs: INTERVAL_MS,
    immediate: true,
    tick: () => actorAppsTick(),
  });
}
