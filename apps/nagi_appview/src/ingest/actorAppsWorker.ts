import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import {
  db,
  nagiActorApps,
  nagiActors,
  nagiRecentlyActive,
  nagiRegistrations,
} from "@bsky-affirmative-bot/database";
import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  enqueueIndexerRequest,
  takeIndexerRequests,
} from "../indexerRequests.js";
import { detectApps, type Detection } from "../services/profileApps.js";

const INTERVAL_MS = 60_000;
const BATCH_SIZE = 5;
/** 誰にも開かれない人を見直す間隔。 */
const STALE_MS = 6 * 60 * 60_000;
const REQUEST_INTERVAL_MS = 5_000;
/** プロフィールを開かれた人を見直す間隔。相手の PDS を読む回数の上限でもある。 */
const REQUEST_STALE_MS = 60_000;

type DueOptions = { staleMs?: number; dids?: string[]; limit?: number };

/**
 * 判定する人。利用登録済みで、表示しない設定にしていない人を、未判定・古い順に選ぶ。
 *
 * dids を指定しない定期の巡回では、直近に活動した人（nagiRecentlyActive、#408 と同じ期間）に絞る（#411）。
 * 離脱した人の PDS まで6時間ごとに読み続けないため。期間外でも既存の判定は消さず、
 * 戻ってきて投稿かリアクションをすれば、古い順にまた対象になる。
 * dids 指定（プロフィールを開かれたときの見直し）は、期間に関係なく従来どおり判定する。
 */
export function selectDueActors(
  now: Date,
  { staleMs = STALE_MS, dids, limit = BATCH_SIZE }: DueOptions = {},
) {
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
        dids ? inArray(nagiActors.did, dids) : nagiRecentlyActive(nagiActors.did, now),
        or(isNull(nagiActorApps.hidden), eq(nagiActorApps.hidden, false)),
        or(
          isNull(nagiActorApps.checkedAt),
          lt(nagiActorApps.checkedAt, new Date(now.getTime() - staleMs)),
        ),
      ),
    )
    .orderBy(sql`${nagiActorApps.checkedAt} asc nulls first`, asc(nagiActors.did))
    .limit(limit);
}

type Detect = (
  actor: { did: string; handle: string; pdsUrl: string },
  now: Date,
) => Promise<Detection>;

export async function actorAppsTick(
  now: Date = new Date(),
  detect: Detect = detectApps,
  due: DueOptions = {},
): Promise<number> {
  const actors = await selectDueActors(now, due);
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
          .select({
            lastUsed: nagiActorApps.lastUsed,
            checkedAt: nagiActorApps.checkedAt,
          })
          .from(nagiActorApps)
          .where(eq(nagiActorApps.did, actor.did));
        // 巡回と依頼の判定が重なったとき、後から始めたほうの結果を古い結果で上書きしない。
        if (previous?.checkedAt && previous.checkedAt > now) return;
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

/**
 * プロフィールが開かれた人の判定が古ければ、やり直しを頼む（nagi_client PROFILE-13）。
 * getProfile は PDS を読まない約束なので（API-27）、ここでは積むだけで、読むのは indexer。
 */
export async function requestAppsCheck(
  did: string,
  now: Date = new Date(),
): Promise<void> {
  const [due] = await selectDueActors(now, {
    staleMs: REQUEST_STALE_MS,
    dids: [did],
  });
  if (due) await enqueueIndexerRequest("actor_apps", did);
}

/** 積まれた依頼を判定する。途中で止まって失われた依頼は、次に開かれたときか定期の巡回が拾う。 */
export async function requestedAppsTick(
  now: () => Date = () => new Date(),
  detect: Detect = detectApps,
): Promise<number> {
  const dids = (await takeIndexerRequests("actor_apps")).map(
    ({ subject }) => subject,
  );
  let checked = 0;
  for (let index = 0; index < dids.length; index += BATCH_SIZE)
    checked += await actorAppsTick(now(), detect, {
      staleMs: REQUEST_STALE_MS,
      dids: dids.slice(index, index + BATCH_SIZE),
    });
  return checked;
}

/** 定期の巡回とは別に回す。巡回が遅い PDS を待つ間も、開かれた人の分を進めるため。 */
export function startRequestedAppsWorker(): NodeJS.Timeout {
  return startWorkerLoop({
    name: "ACTOR_APPS_REQUEST",
    intervalMs: REQUEST_INTERVAL_MS,
    tick: () => requestedAppsTick(),
  });
}
