import { and, asc, eq, lte, or } from "drizzle-orm";
import {
  activityAnalysisActiveNow,
  db,
  nagiOmikujiDraws,
  nagiWrappedResults,
} from "@bsky-affirmative-bot/database";
import { NAGI_OMIKUJI_PROMPT_VERSION, generateNagiOmikuji } from "@bsky-affirmative-bot/bot-brain";
import { wrappedYear } from "@bsky-affirmative-bot/shared-configs";
import { sweepWrapped, writeWrappedReview } from "./NagiWrappedFeature.js";
import { startWorkerLoop } from "./workerLoop.js";

const MAX_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 900_000;
/**
 * ふりかえりの総評は 12/26 に全員ぶん積まれるが、待っている人はいない（タブは「まとめているところ」）。
 * 1 tick 1件で、そのまま Ollama へのレート制御にする（年表と同じ考え方）。
 */
const WRAPPED_INTERVAL_MS = 20_000;
/**
 * 流行語大賞（二段階方式）は投稿の多い人で LLM を二十回ほど呼び、Ollama が混んでいると10分を超えた
 * （2026-12-15 の試し）。総評と合わせても切れないよう長めにとる。
 */
const WRAPPED_LEASE_MS = 1_800_000;
const WRAPPED_SWEEP_LIMIT = 200;
/**
 * おみくじの解説。利用者が待っている経路は AppView → POST /omikuji/run の即時起動で、
 * ここは取りこぼしの回収だけ（AGENTS.md「間隔の決め方」）。
 */
const OMIKUJI_INTERVAL_MS = 15_000;
const OMIKUJI_LEASE_MS = 120_000;

const backoff = (attempts: number) => Math.min(MAX_BACKOFF_MS, 2 ** attempts * 10_000);

/** 待っている総評を1件だけ書く。処理したら true。 */
export async function processWrappedReview(now = new Date()): Promise<boolean> {
  const [job] = await db
    .select({ did: nagiWrappedResults.did, year: nagiWrappedResults.year, attempts: nagiWrappedResults.attempts, state: nagiWrappedResults.state })
    .from(nagiWrappedResults)
    .where(
      and(
        or(eq(nagiWrappedResults.state, "pending"), eq(nagiWrappedResults.state, "processing")),
        lte(nagiWrappedResults.nextAttemptAt, now),
        or(eq(nagiWrappedResults.state, "pending"), lte(nagiWrappedResults.leaseExpiresAt, now)),
        // アクティビティ解析を止めている人（#407）の総評は書かない。再開したら書く。
        activityAnalysisActiveNow(nagiWrappedResults.did),
      ),
    )
    .orderBy(asc(nagiWrappedResults.nextAttemptAt))
    .limit(1);
  if (!job) return false;
  const key = and(
    eq(nagiWrappedResults.did, job.did),
    eq(nagiWrappedResults.year, job.year),
    eq(nagiWrappedResults.attempts, job.attempts),
  );
  const claimed = await db
    .update(nagiWrappedResults)
    .set({ state: "processing", leaseExpiresAt: new Date(Date.now() + WRAPPED_LEASE_MS), attempts: job.attempts + 1, updatedAt: now })
    .where(key)
    .returning({ did: nagiWrappedResults.did });
  if (!claimed.length) return false;
  try {
    await writeWrappedReview(job.did, job.year);
  } catch (error) {
    const attempts = job.attempts + 1;
    // 上限まで失敗しても、集計（グラフ・言葉・絵文字）は出す。総評だけが欠ける。
    await db
      .update(nagiWrappedResults)
      .set({
        state: attempts >= MAX_ATTEMPTS ? "failed" : "pending",
        lastError: error instanceof Error ? error.message : String(error),
        leaseExpiresAt: null,
        nextAttemptAt: new Date(Date.now() + backoff(attempts)),
        updatedAt: new Date(),
      })
      .where(and(eq(nagiWrappedResults.did, job.did), eq(nagiWrappedResults.year, job.year)));
  }
  return true;
}

export function startNagiWrappedWorker() {
  return startWorkerLoop({
    name: "NAGI_WRAPPED",
    intervalMs: WRAPPED_INTERVAL_MS,
    tick: async () => {
      const now = new Date();
      await sweepWrapped(wrappedYear(now), now, WRAPPED_SWEEP_LIMIT);
      await processWrappedReview(now);
    },
  });
}

/** おみくじの解説を1件書く。did/year を渡すと、その1枚だけを対象にする（即時起動）。 */
export async function processOmikujiComment(target?: { did: string; year: number }, now = new Date()): Promise<boolean> {
  const [job] = await db
    .select()
    .from(nagiOmikujiDraws)
    .where(
      and(
        target ? and(eq(nagiOmikujiDraws.did, target.did), eq(nagiOmikujiDraws.year, target.year)) : undefined,
        or(eq(nagiOmikujiDraws.commentState, "pending"), eq(nagiOmikujiDraws.commentState, "processing")),
        lte(nagiOmikujiDraws.nextAttemptAt, now),
        or(eq(nagiOmikujiDraws.commentState, "pending"), lte(nagiOmikujiDraws.leaseExpiresAt, now)),
      ),
    )
    .orderBy(asc(nagiOmikujiDraws.nextAttemptAt))
    .limit(1);
  if (!job) return false;
  const claimed = await db
    .update(nagiOmikujiDraws)
    .set({ commentState: "processing", leaseExpiresAt: new Date(Date.now() + OMIKUJI_LEASE_MS), attempts: job.attempts + 1, updatedAt: now })
    .where(and(eq(nagiOmikujiDraws.did, job.did), eq(nagiOmikujiDraws.year, job.year), eq(nagiOmikujiDraws.attempts, job.attempts)))
    .returning({ did: nagiOmikujiDraws.did });
  if (!claimed.length) return false;
  const key = and(eq(nagiOmikujiDraws.did, job.did), eq(nagiOmikujiDraws.year, job.year));
  try {
    const comment = await generateNagiOmikuji({ title: job.title, items: job.items });
    await db
      .update(nagiOmikujiDraws)
      .set({
        commentJa: comment.commentJa,
        commentEn: comment.commentEn,
        itemComments: comment.items,
        commentState: "ready", leaseExpiresAt: null, lastError: null, updatedAt: new Date() })
      .where(key);
    console.log(`[INFO][OMIKUJI] ${NAGI_OMIKUJI_PROMPT_VERSION} comment ready for ${job.did}`);
  } catch (error) {
    const attempts = job.attempts + 1;
    // 書けなくても、紙はタイトルと3項目だけで成立する。
    await db
      .update(nagiOmikujiDraws)
      .set({
        commentState: attempts >= MAX_ATTEMPTS ? "failed" : "pending",
        lastError: error instanceof Error ? error.message : String(error),
        leaseExpiresAt: null,
        nextAttemptAt: new Date(Date.now() + backoff(attempts)),
        updatedAt: new Date(),
      })
      .where(key);
  }
  return true;
}

export function startNagiOmikujiWorker() {
  return startWorkerLoop({
    name: "NAGI_OMIKUJI",
    intervalMs: OMIKUJI_INTERVAL_MS,
    tick: async () => {
      await processOmikujiComment();
    },
  });
}
