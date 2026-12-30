import { db } from "@bsky-affirmative-bot/database";
import { sql } from "drizzle-orm";
import { config } from "../config.js";
import {
  completeIndexerRequest,
  enqueueIndexerRequest,
  listIndexerRequests,
} from "../indexerRequests.js";
import { settleWithin } from "../util/settleWithin.js";
import { MissingRepoWatch } from "./missingRepos.js";
import { reconcileRepo } from "./reconcileRepo.js";

const PRIORITY_THROTTLE_MS = 15 * 60_000;
const RETRY_BASE_MS = 5 * 60_000;
const TICK_MS = 5_000;
const MAX_RETRIES = 3;

const priority = new Set<string>();
const lastSuccess = new Map<string, number>();
const retries = new Map<string, { attempts: number; retryAt: number }>();
const inFlight = new Map<string, Promise<void>>();
/** PDS に repo が無く、巡回を止めている DID（#456）。 */
const missingRepos = new MissingRepoWatch();
let fullQueue: string[] = [];
let nextSweepAt = Number.POSITIVE_INFINITY;
let timer: NodeJS.Timeout | undefined;
let stopped = true;
let activeTick: Promise<void> | undefined;
let degraded = false;
/** 停止時に処理中の照合を切り上げさせる。startReconcileWorker のたびに作り直す。 */
let abort = new AbortController();

const sweepIntervalMs = () =>
  (degraded
    ? config.reconcileDegradedIntervalMinutes
    : config.reconcileIntervalMinutes) * 60_000;

const concurrency = () =>
  degraded
    ? Math.min(8, config.reconcileConcurrency * 2)
    : config.reconcileConcurrency;

/**
 * Jetstream が繋がらない間だけ、PDS 直読みの巡回を主経路に切り替える。
 *
 * 通常時の 6 時間巡回は「取りこぼしの最終保険」なので、firehose が死んでいる間は
 * それだと遅すぎる。degraded 中は間隔を詰め、並列度を上げ、直近アクティブな
 * リポジトリから先に見る。
 */
export function setIngestDegraded(next: boolean): void {
  if (degraded === next) return;
  degraded = next;
  console.warn("[WARN][reconcile] Ingest degraded state changed", {
    degraded,
    intervalMinutes: degraded
      ? config.reconcileDegradedIntervalMinutes
      : config.reconcileIntervalMinutes,
  });
  if (stopped) return;
  if (degraded) {
    // 切り替わった瞬間に一周させ、firehose が落ちている間の穴を最短で埋める。
    fullQueue = [];
    nextSweepAt = Date.now();
    scheduleTick();
  } else {
    nextSweepAt = Date.now() + sweepIntervalMs();
  }
}

const shuffle = <T>(values: T[]): T[] => {
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
};

/**
 * この DID を次の tick で優先して照合させる。
 *
 * 照合はこのプロセスで動く（role=all / indexer）ならメモリの列に入れる。API プロセス
 * （#274）では DB に積み、indexer が tick ごとに拾う。indexer が再起動中でも依頼は残る。
 */
export function prioritizeReconcile(did: string): void {
  if (!did) return;
  if (config.role !== "api") {
    priority.add(did);
    return;
  }
  void enqueueReconcileRequest(did);
}

async function enqueueReconcileRequest(did: string, attempt = 1): Promise<void> {
  try {
    await enqueueIndexerRequest("reconcile", did);
  } catch (error) {
    if (attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      return enqueueReconcileRequest(did, attempt + 1);
    }
    // 落としても6時間ごとの全件巡回が拾う。
    console.error("[ERROR][reconcile] Failed to enqueue reconcile request", {
      did,
      error,
    });
  }
}

/** API プロセスが DB に積んだ依頼を、優先の列へ移す。消すのは照合が済んでから。 */
async function pullReconcileRequests(): Promise<void> {
  try {
    for (const { subject } of await listIndexerRequests("reconcile"))
      priority.add(subject);
  } catch (error) {
    console.error("[ERROR][reconcile] Failed to read reconcile requests", error);
  }
}

export async function listReconcileDids(): Promise<string[]> {
  const rows = (await db.execute(sql`
    select distinct did from (
      select did from nagi.actors
      union all select did from nagi.registrations
      union all select did from nagi.profiles
      union all select did from nagi.posts
      union all select did from nagi.reactions
      union all select did from nagi.channels
      union all select did from nagi.emojis
      union all select did from nagi.diaries
      union all select did from nagi.news
      union all select ${config.botDid}::text as did
    ) repos
    where did is not null and did <> ''
  `)) as unknown as Array<{ did: string }>;
  return [...new Set(rows.map((row) => row.did))];
}

/**
 * 直近に書き込みのあったリポジトリから順に並べる。degraded 中は一周が遅れるほど
 * 取りこぼしが表に出るので、動いている人を先に拾う。活動履歴の無い DID も末尾に残す。
 */
async function listActiveFirstDids(): Promise<string[]> {
  const rows = (await db.execute(sql`
    select did, max(at) as last_at from (
      select did, max(indexed_at) as at from nagi.posts group by did
      union all select did, max(indexed_at) as at from nagi.reactions group by did
      union all select did, max(indexed_at) as at from nagi.channels group by did
    ) activity
    where did is not null and did <> ''
    group by did
    order by last_at desc
  `)) as unknown as Array<{ did: string }>;
  const ordered = rows.map((row) => row.did);
  const seen = new Set(ordered);
  // 活動テーブルに出てこない DID（プロフィールだけの人・bot など）も必ず巡回対象に含める。
  for (const did of await listReconcileDids()) {
    if (!seen.has(did)) ordered.push(did);
  }
  return ordered;
}

async function runDid(did: string): Promise<void> {
  const signal = abort.signal;
  const startedAt = new Date();
  try {
    const outcome = await missingRepos.run(did, (onRepoAvailable) =>
      reconcileRepo(did, undefined, { signal, onRepoAvailable }),
    );
    if (outcome === "halted") {
      // 失敗の再試行には回さない。積まれた依頼は残し、戻ったときの照合で消す。
      retries.delete(did);
      return;
    }
    lastSuccess.set(did, Date.now());
    retries.delete(did);
    // 照合を始めた後に積まれた依頼は残す。その書き込みを今回の照合が見ていないかもしれない。
    await completeIndexerRequest("reconcile", did, startedAt).catch((error) =>
      console.error("[ERROR][reconcile] Failed to clear reconcile request", {
        did,
        error,
      }),
    );
  } catch (error) {
    // 停止で切り上げただけ。失敗として数えず、次の巡回に任せる。
    if (signal.aborted) return;
    const previous = retries.get(did)?.attempts ?? 0;
    const attempts = previous + 1;
    console.error("[ERROR][reconcile] Repository reconciliation failed", {
      did,
      attempts,
      error,
    });
    if (attempts < MAX_RETRIES) {
      retries.set(did, {
        attempts,
        retryAt: Date.now() + RETRY_BASE_MS * 2 ** (attempts - 1),
      });
    } else {
      retries.delete(did);
    }
  }
}

async function tick(): Promise<void> {
  if (stopped) return;
  const now = Date.now();
  if (now >= nextSweepAt && fullQueue.length === 0) {
    try {
      fullQueue = degraded
        ? await listActiveFirstDids()
        : shuffle(await listReconcileDids());
      nextSweepAt = now + sweepIntervalMs();
      console.log("[INFO][reconcile] Full sweep queued", {
        repositories: fullQueue.length,
        degraded,
      });
    } catch (error) {
      console.error(
        "[ERROR][reconcile] Failed to build repository queue",
        error,
      );
      nextSweepAt = now + RETRY_BASE_MS;
    }
  }
  if (stopped) return;
  await pullReconcileRequests();
  if (stopped) return;

  const retryReady = [...retries.entries()]
    .filter(([, state]) => state.retryAt <= now)
    .map(([did]) => did);
  const priorityReady = [...priority].filter(
    (did) => now - (lastSuccess.get(did) ?? 0) >= PRIORITY_THROTTLE_MS,
  );
  const missingReady = missingRepos.due(now);
  while (inFlight.size < concurrency()) {
    const did =
      missingReady.shift() ??
      retryReady.shift() ??
      priorityReady.shift() ??
      fullQueue.shift();
    if (!did) break;
    priority.delete(did);
    if (inFlight.has(did)) continue;
    if (!missingRepos.claim(did, now)) continue;
    const job = runDid(did).finally(() => inFlight.delete(did));
    inFlight.set(did, job);
  }
}

const scheduleTick = () => {
  if (stopped || activeTick) return;
  activeTick = tick().finally(() => {
    activeTick = undefined;
  });
};

export function startReconcileWorker() {
  if (!stopped) return;
  stopped = false;
  abort = new AbortController();
  nextSweepAt = Date.now() + Math.floor(Math.random() * 5 * 60_000);
  timer = setInterval(scheduleTick, TICK_MS);
  scheduleTick();
}

/**
 * 処理中の照合はレコード1件の切れ目で切り上げさせ、`graceMs` までだけ待つ。
 *
 * 以前は照合が終わるまで待っていた。照合は PDS を読みながらリポジトリ1つに数秒〜数十秒
 * かかるので、2026-12-07 のデプロイでは停止に34秒かかり、その間 API が止まっていた。
 * 照合は冪等で、途中で止めても次の巡回が続きをやり直すので、待つ必要はない。
 *
 * @returns 猶予内に全部止まったら true
 */
export async function stopReconcileWorker(graceMs = 3_000): Promise<boolean> {
  stopped = true;
  if (timer) clearInterval(timer);
  timer = undefined;
  abort.abort();
  return settleWithin([activeTick, ...inFlight.values()], graceMs);
}

