/**
 * Bluesky の過去投稿から感情グラフの初期表示を作る（nagi_client#365）。
 *
 * オーナー決定（2026-12-09）:
 * - オプトイン。本人が start を呼んだときだけ作る。あとから取り消し・削除できる。
 * - 対象は本人の Bluesky 投稿の直近90日・最大300件。返信・引用を含め、ラベル付きは除く。
 * - 保存は採点結果だけのスナップショット。Bluesky 側の削除に追随せず、本文抜粋は持たない。
 * - 感情グラフの表示以外（ふりかえり・botたんの日記／相談・初めての気持ち通知）では使わない。
 *   そのため結果は post_moods ではなく bluesky_post_moods に置く。
 * - 投稿が5件未満なら作らない。
 *
 * 採点は NagiPostMoodWorker と同じ scorePostMood（ローカル Ollama 固定）。indexer の
 * startWorkerLoop で直列に回し、1 tick の件数と同時に待たせる人数（queue limit）で
 * 自宅サーバの負荷を抑える。
 */
import {
  db,
  isActivityAnalysisPaused,
  isNagiRegistered,
  nagiBlueskyMoodImports,
  nagiBlueskyPostMoods,
  nagiPosts,
} from "@bsky-affirmative-bot/database";
import type {
  BlueskyMoodImportState,
  BlueskyMoodImportView,
  BlueskyMoodView,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  diaryDateOf,
  diaryDayWindow,
  POST_MOOD_VERSION,
  type DiaryDayHistory,
} from "@bsky-affirmative-bot/shared-configs";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { config } from "../config.js";
import { ApiError, rateLimitedError } from "../middleware/errors.js";
import {
  BLUESKY_MOOD_MIN_POSTS,
  BLUESKY_MOOD_WINDOW_DAYS,
  BlueskyFetchError,
  fetchBlueskyMoodPosts,
  type BlueskyMoodPost,
  type CrosspostExclusion,
  type FetchLike,
} from "./blueskyAuthorPosts.js";

const DAY_MS = 86_400_000;
const LOG_PREFIX = "[nagi-bluesky-mood]";

/**
 * 取り込みをもう一度始められるまでの間隔（前回の開始から）。削除→開始を繰り返して
 * 300件の採点を何度も積ませないための上限。初回のオンボーディングには掛からない。
 * 1時間はオーナー決定（2026-12-09、当初の6時間は長いため）。
 */
export const BLUESKY_MOOD_RESTART_COOLDOWN_MS = 60 * 60_000;
/** 取得の失敗をこの回数まで再試行する。 */
const MAX_FETCH_ATTEMPTS = 3;
const FETCH_RETRY_BASE_MS = 5 * 60_000;
/** 採点がこの日数を超えて終わらないジョブは捨てる（Ollama が長く止まっていたとき、本文を残し続けない）。 */
const SCORING_EXPIRY_MS = 7 * DAY_MS;
/**
 * 1 tick で採点する件数。1件 1.2〜1.3 秒（NagiPostMoodWorker と同じ実測）なので約25秒。
 * 同じ Ollama を返信生成や NagiPostMoodWorker と共用するので、間隔（60秒）の半分以下に収める。
 * 300件の取り込みはおよそ15分。
 */
export const BLUESKY_MOOD_BATCH_SIZE = 20;
export const BLUESKY_MOOD_INTERVAL_MS = 60_000;

const ACTIVE_STATES = ["queued", "scoring"] as const;

type ImportRow = typeof nagiBlueskyMoodImports.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** DB の state（deleted は「未開始」に見せる）を API の state にする。 */
function viewState(state: string | undefined): BlueskyMoodImportState {
  switch (state) {
    case "queued":
    case "scoring":
    case "done":
    case "insufficient":
    case "failed":
    case "canceled":
      return state;
    default:
      return "none";
  }
}

function retryAfterOf(row: ImportRow | undefined, now: Date): Date | undefined {
  if (!row || ACTIVE_STATES.includes(row.state as never) || row.state === "done") return undefined;
  const at = new Date(row.requestedAt.getTime() + BLUESKY_MOOD_RESTART_COOLDOWN_MS);
  return at > now ? at : undefined;
}

/** 状態の表示。本人の分だけを返す（呼び出し側で viewerDid を渡す）。 */
export async function getBlueskyMoodImport(
  did: string,
  now = new Date(),
): Promise<BlueskyMoodImportView> {
  const [row] = await db
    .select()
    .from(nagiBlueskyMoodImports)
    .where(eq(nagiBlueskyMoodImports.did, did));
  const [counts] = await db
    .select({
      postCount: count(),
      scoredCount: count(nagiBlueskyPostMoods.scoredAt),
      moodCount: sql<number>`count(*) filter (where ${nagiBlueskyPostMoods.expressive} and ${nagiBlueskyPostMoods.valence} <> 0)`.mapWith(Number),
    })
    .from(nagiBlueskyPostMoods)
    .where(eq(nagiBlueskyPostMoods.did, did));
  const state = viewState(row?.state);
  let queuePosition: number | undefined;
  if (row && (state === "queued" || state === "scoring")) {
    const [ahead] = await db
      .select({ value: count() })
      .from(nagiBlueskyMoodImports)
      .where(
        and(
          inArray(nagiBlueskyMoodImports.state, [...ACTIVE_STATES]),
          lt(nagiBlueskyMoodImports.requestedAt, row.requestedAt),
        ),
      );
    queuePosition = Number(ahead?.value ?? 0);
  }
  const retryAfter = retryAfterOf(row, now);
  const visible = state !== "none";
  return {
    state,
    ...(visible && row ? { requestedAt: row.requestedAt.toISOString() } : {}),
    ...(visible && row?.finishedAt ? { finishedAt: row.finishedAt.toISOString() } : {}),
    ...(visible && row?.windowStart ? { windowStart: row.windowStart.toISOString() } : {}),
    ...(visible && row?.windowEnd ? { windowEnd: row.windowEnd.toISOString() } : {}),
    postCount: Number(counts?.postCount ?? 0),
    scoredCount: Number(counts?.scoredCount ?? 0),
    moodCount: Number(counts?.moodCount ?? 0),
    ...(queuePosition !== undefined ? { queuePosition } : {}),
    ...(visible && row?.error ? { error: row.error } : {}),
    ...(retryAfter ? { retryAfter: retryAfter.toISOString() } : {}),
  };
}

/** 同じ DID の開始・取り消し・削除を直列にする（トランザクションの間だけ）。 */
async function lockDid(tx: Tx, did: string) {
  const key = `bluesky-mood:${did}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
}

/**
 * 取り込みを始める（オプトイン）。すでに待機中・採点中・完了なら何もせず状態を返す。
 * 完了済みを作り直すには、先に削除してから（間隔の上限あり）。
 */
export async function startBlueskyMoodImport(
  did: string,
  now = new Date(),
): Promise<BlueskyMoodImportView> {
  // Nagi の利用者だけ（正本は nagi.registrations、AGENTS.md「Nagi の利用登録」）。
  if (!(await isNagiRegistered(did)))
    throw new ApiError(403, "not_registered", "Nagi registration is required");
  // アクティビティ解析を止めているあいだは始めない（#407）。止めたときに途中の分は取り消している。
  if (await isActivityAnalysisPaused(did))
    throw new ApiError(409, "activity_analysis_paused", "Activity analysis is paused");
  await db.transaction(async (tx) => {
    await lockDid(tx, did);
    const [row] = await tx
      .select()
      .from(nagiBlueskyMoodImports)
      .where(eq(nagiBlueskyMoodImports.did, did));
    if (row && (ACTIVE_STATES.includes(row.state as never) || row.state === "done")) return;
    const retryAfter = retryAfterOf(row, now);
    if (retryAfter)
      throw rateLimitedError(
        "rate_limited",
        "Bluesky mood import was started recently",
        retryAfter.getTime() - now.getTime(),
      );
    const [active] = await tx
      .select({ value: count() })
      .from(nagiBlueskyMoodImports)
      .where(inArray(nagiBlueskyMoodImports.state, [...ACTIVE_STATES]));
    if (Number(active?.value ?? 0) >= config.blueskyMoodImportQueueLimit)
      throw rateLimitedError("queue_full", "Bluesky mood import queue is full", 10 * 60_000);
    // 前回の残り（取り消し・失敗のあとに残ったものは無いはずだが念のため）を消してから積む。
    await tx.delete(nagiBlueskyPostMoods).where(eq(nagiBlueskyPostMoods.did, did));
    const values = {
      state: "queued",
      attempts: 0,
      nextAttemptAt: null,
      error: null,
      windowStart: null,
      windowEnd: null,
      requestedAt: now,
      finishedAt: null,
      updatedAt: now,
    };
    await tx
      .insert(nagiBlueskyMoodImports)
      .values({ did, ...values })
      .onConflictDoUpdate({ target: nagiBlueskyMoodImports.did, set: values });
  });
  return getBlueskyMoodImport(did, now);
}

/**
 * 待機中・採点中の取り込みを止める。採点済みの分も含めて何も残さない（途中までのグラフは作らない）。
 * それ以外の状態では何もしない。
 */
export async function cancelBlueskyMoodImport(
  did: string,
  now = new Date(),
): Promise<BlueskyMoodImportView> {
  await db.transaction(async (tx) => {
    await lockDid(tx, did);
    // ジョブ行を先に更新する。ワーカーの「queued → scoring」と同じ行を取り合うので、
    // どちらかが先に確定し、後から来た側は条件に合わず何もしない。
    const canceled = await tx
      .update(nagiBlueskyMoodImports)
      .set({ state: "canceled", finishedAt: now, updatedAt: now })
      .where(
        and(
          eq(nagiBlueskyMoodImports.did, did),
          inArray(nagiBlueskyMoodImports.state, [...ACTIVE_STATES]),
        ),
      )
      .returning({ did: nagiBlueskyMoodImports.did });
    if (canceled.length)
      await tx.delete(nagiBlueskyPostMoods).where(eq(nagiBlueskyPostMoods.did, did));
  });
  return getBlueskyMoodImport(did, now);
}

/**
 * 取り込んだ結果を消す（どの状態からでも）。以後は「未開始」として見える。
 * 再開の間隔を数えるため、開始時刻だけはジョブ行に残す（DID と時刻のみで、投稿の情報は持たない）。
 * 退会（deleteAccountData）では行ごと消す。
 */
export async function deleteBlueskyMoodImport(
  did: string,
  now = new Date(),
): Promise<BlueskyMoodImportView> {
  await db.transaction(async (tx) => {
    await lockDid(tx, did);
    await tx
      .update(nagiBlueskyMoodImports)
      .set({
        state: "deleted",
        error: null,
        windowStart: null,
        windowEnd: null,
        nextAttemptAt: null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(nagiBlueskyMoodImports.did, did));
    await tx.delete(nagiBlueskyPostMoods).where(eq(nagiBlueskyPostMoods.did, did));
  });
  return getBlueskyMoodImport(did, now);
}

/**
 * 感情グラフに載せる Bluesky 由来の点（期間内、気分が読み取れたものだけ）。
 * 日付は Nagi の点と同じ diaryDateOf で切る。
 */
export async function loadBlueskyMoods(
  did: string,
  from: string,
  to: string,
  history: DiaryDayHistory,
): Promise<BlueskyMoodView[]> {
  const start = diaryDayWindow(from, history).start;
  const end = diaryDayWindow(to, history).end;
  const rows = await db
    .select({
      uri: nagiBlueskyPostMoods.postUri,
      createdAt: nagiBlueskyPostMoods.postCreatedAt,
      valence: nagiBlueskyPostMoods.valence,
    })
    .from(nagiBlueskyPostMoods)
    .where(
      and(
        eq(nagiBlueskyPostMoods.did, did),
        isNotNull(nagiBlueskyPostMoods.scoredAt),
        isNotNull(nagiBlueskyPostMoods.valence),
        ne(nagiBlueskyPostMoods.valence, 0),
        eq(nagiBlueskyPostMoods.expressive, true),
        gt(nagiBlueskyPostMoods.postCreatedAt, start),
        lte(nagiBlueskyPostMoods.postCreatedAt, end),
      ),
    )
    .orderBy(asc(nagiBlueskyPostMoods.postCreatedAt));
  return rows.flatMap((row) => {
    const date = diaryDateOf(row.createdAt, history);
    if (date < from || date > to || row.valence === null) return [];
    return [
      {
        uri: row.uri,
        date,
        createdAt: row.createdAt.toISOString(),
        valence: row.valence,
        source: "bluesky" as const,
      },
    ];
  });
}

// ---------------------------------------------------------------------------
// ワーカー（indexer だけが回す）

export type BlueskyMoodWorkerDeps = {
  now?: () => Date;
  fetchImpl?: FetchLike;
  fetchPosts?: typeof fetchBlueskyMoodPosts;
  /** scorePostMood。接続失敗は投げ、採点不能は null。 */
  score: (text: string) => Promise<{ valence: number; expressive: boolean } | null>;
};

const BSKY_POST_PREFIX = (did: string) => `at://${did}/app.bsky.feed.post/`;

/**
 * Nagi からクロスポストした Bluesky 投稿は、Nagi の投稿として post_moods 側で採点されるので除く。
 * 削除済みの Nagi 投稿のクロスポストも除く（本人が Nagi で消したものを Bluesky 経由で戻さない）。
 */
export async function loadCrosspostExclusion(did: string): Promise<CrosspostExclusion> {
  const rows = await db
    .select({ crosspost: sql<unknown>`${nagiPosts.recordJson} -> 'crosspost'` })
    .from(nagiPosts)
    .where(and(eq(nagiPosts.did, did), sql`(${nagiPosts.recordJson} -> 'crosspost') is not null`));
  return crosspostExclusionOf(did, rows.map((row) => row.crosspost));
}

export function crosspostExclusionOf(did: string, values: unknown[]): CrosspostExclusion {
  const uris = new Set<string>();
  const threadRoots = new Set<string>();
  const uriOf = (value: unknown) => {
    const uri = (value as { uri?: unknown } | null | undefined)?.uri;
    return typeof uri === "string" && uri.startsWith(BSKY_POST_PREFIX(did)) ? uri : undefined;
  };
  for (const value of values) {
    const v = value as { root?: unknown; tail?: unknown; threadRoot?: unknown } | null;
    const root = uriOf(v?.root);
    const tail = uriOf(v?.tail);
    const threadRoot = uriOf(v?.threadRoot);
    if (root) uris.add(root);
    if (tail) uris.add(tail);
    // 分割したクロスポストの途中は URI が残っていない。root と tail が違うときだけ、
    // そのスレッドの返信をまとめて除く（1件だけのクロスポストに付けた自分の返信は残す）。
    if (root && tail && root !== tail) threadRoots.add(threadRoot ?? root);
  }
  return { uris, threadRoots };
}

/** 採点が長く終わらないジョブを捨てる。 */
async function expireStaleImports(now: Date): Promise<void> {
  const expired = await db
    .update(nagiBlueskyMoodImports)
    .set({ state: "failed", error: "expired", finishedAt: now, updatedAt: now })
    .where(
      and(
        eq(nagiBlueskyMoodImports.state, "scoring"),
        lt(nagiBlueskyMoodImports.requestedAt, new Date(now.getTime() - SCORING_EXPIRY_MS)),
      ),
    )
    .returning({ did: nagiBlueskyMoodImports.did });
  if (expired.length)
    await db.delete(nagiBlueskyPostMoods).where(
      inArray(
        nagiBlueskyPostMoods.did,
        expired.map((row) => row.did),
      ),
    );
}

/** 取得待ちを1人だけ取得する。取得した人がいれば true。 */
export async function fetchNextImport(deps: BlueskyMoodWorkerDeps): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const [job] = await db
    .select({ did: nagiBlueskyMoodImports.did, attempts: nagiBlueskyMoodImports.attempts })
    .from(nagiBlueskyMoodImports)
    .where(
      and(
        eq(nagiBlueskyMoodImports.state, "queued"),
        or(
          isNull(nagiBlueskyMoodImports.nextAttemptAt),
          lte(nagiBlueskyMoodImports.nextAttemptAt, now),
        ),
      ),
    )
    .orderBy(asc(nagiBlueskyMoodImports.requestedAt))
    .limit(1);
  if (!job) return false;

  const since = new Date(now.getTime() - BLUESKY_MOOD_WINDOW_DAYS * DAY_MS);
  let posts: BlueskyMoodPost[];
  try {
    const crossposts = await loadCrosspostExclusion(job.did);
    posts = await (deps.fetchPosts ?? fetchBlueskyMoodPosts)(job.did, {
      since,
      now,
      crossposts,
      fetchImpl: deps.fetchImpl,
    });
  } catch (error) {
    const attempts = job.attempts + 1;
    const permanent = error instanceof BlueskyFetchError && error.permanent;
    const giveUp = permanent || attempts >= MAX_FETCH_ATTEMPTS;
    console.warn(`${LOG_PREFIX} failed to fetch posts of ${job.did} (attempt ${attempts}):`, error);
    await db
      .update(nagiBlueskyMoodImports)
      .set(
        giveUp
          ? {
              state: "failed",
              attempts,
              error: permanent ? "actor_unavailable" : "fetch_failed",
              finishedAt: now,
              updatedAt: now,
            }
          : {
              attempts,
              nextAttemptAt: new Date(now.getTime() + FETCH_RETRY_BASE_MS * attempts),
              updatedAt: now,
            },
      )
      .where(and(eq(nagiBlueskyMoodImports.did, job.did), eq(nagiBlueskyMoodImports.state, "queued")));
    return true;
  }

  const enough = posts.length >= BLUESKY_MOOD_MIN_POSTS;
  await db.transaction(async (tx) => {
    // 取得の間に取り消し・削除・退会されていたら、ここで条件に合わず何も書かない。
    const claimed = await tx
      .update(nagiBlueskyMoodImports)
      .set(
        enough
          ? { state: "scoring", windowStart: since, windowEnd: now, updatedAt: now }
          : {
              state: "insufficient",
              error: "too_few_posts",
              windowStart: since,
              windowEnd: now,
              finishedAt: now,
              updatedAt: now,
            },
      )
      .where(and(eq(nagiBlueskyMoodImports.did, job.did), eq(nagiBlueskyMoodImports.state, "queued")))
      .returning({ did: nagiBlueskyMoodImports.did });
    if (!claimed.length || !enough) return;
    await tx.delete(nagiBlueskyPostMoods).where(eq(nagiBlueskyPostMoods.did, job.did));
    await tx
      .insert(nagiBlueskyPostMoods)
      .values(
        posts.map((post) => ({
          postUri: post.uri,
          did: job.did,
          postCreatedAt: post.createdAt,
          pendingText: post.text,
        })),
      )
      .onConflictDoNothing();
  });
  console.log(
    `${LOG_PREFIX} fetched ${posts.length} posts of ${job.did}${enough ? "" : " (too few; skipped)"}`,
  );
  return true;
}

/** 採点し終えたジョブを done にする。 */
async function finishScoredImports(now: Date): Promise<void> {
  await db
    .update(nagiBlueskyMoodImports)
    .set({ state: "done", finishedAt: now, updatedAt: now })
    .where(
      and(
        eq(nagiBlueskyMoodImports.state, "scoring"),
        notExists(
          db
            .select({ one: sql`1` })
            .from(nagiBlueskyPostMoods)
            .where(
              and(
                eq(nagiBlueskyPostMoods.did, nagiBlueskyMoodImports.did),
                isNull(nagiBlueskyPostMoods.scoredAt),
              ),
            ),
        ),
      ),
    );
}

/** 採点待ちを先着順（先に頼んだ人から、その人の新しい投稿から）に採点する。戻り値は採点した件数。 */
export async function scorePendingBlueskyMoods(
  deps: BlueskyMoodWorkerDeps,
  limit = BLUESKY_MOOD_BATCH_SIZE,
): Promise<number> {
  const rows = await db
    .select({
      postUri: nagiBlueskyPostMoods.postUri,
      did: nagiBlueskyPostMoods.did,
      text: nagiBlueskyPostMoods.pendingText,
    })
    .from(nagiBlueskyPostMoods)
    .innerJoin(nagiBlueskyMoodImports, eq(nagiBlueskyMoodImports.did, nagiBlueskyPostMoods.did))
    .where(and(eq(nagiBlueskyMoodImports.state, "scoring"), isNull(nagiBlueskyPostMoods.scoredAt)))
    .orderBy(asc(nagiBlueskyMoodImports.requestedAt), desc(nagiBlueskyPostMoods.postCreatedAt))
    .limit(limit);
  let scored = 0;
  for (const row of rows) {
    let mood: { valence: number; expressive: boolean } | null;
    try {
      mood = await deps.score(row.text ?? "");
    } catch (error) {
      // Ollama の不調は同じ tick の残りでも続く。保存せずに打ち切って次の tick に回す。
      console.error(`${LOG_PREFIX} failed to score ${row.postUri}; stopping this batch:`, error);
      break;
    }
    const now = deps.now?.() ?? new Date();
    // 採点中に取り消し・削除された行は消えているので、何も書かない。
    await db
      .update(nagiBlueskyPostMoods)
      .set({
        valence: mood?.valence ?? null,
        expressive: mood?.expressive ?? false,
        version: POST_MOOD_VERSION,
        scoredAt: now,
        pendingText: null,
      })
      .where(and(eq(nagiBlueskyPostMoods.postUri, row.postUri), isNull(nagiBlueskyPostMoods.scoredAt)));
    scored += 1;
  }
  if (scored) console.log(`${LOG_PREFIX} scored ${scored}/${rows.length} posts`);
  return scored;
}

/** 1 tick。期限切れの掃除 → 1人分の取得 → 採点 → 完了判定。 */
export async function runBlueskyMoodImportTick(deps: BlueskyMoodWorkerDeps): Promise<void> {
  await expireStaleImports(deps.now?.() ?? new Date());
  await fetchNextImport(deps);
  await scorePendingBlueskyMoods(deps);
  await finishScoredImports(deps.now?.() ?? new Date());
}
