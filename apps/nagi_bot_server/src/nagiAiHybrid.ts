import { and, count, eq, gte, inArray, lt, lte, ne, or, sql } from "drizzle-orm";
import {
  db,
  followers,
  nagiAgeAssurance,
  nagiAiHybridEvents,
  nagiBotReplyJobs,
  nagiPosts,
  nagiRegistrations,
} from "@bsky-affirmative-bot/database";
import { NAGI, isAppviewOwnedUri } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  AiHybridCircuit,
  acceptsAiHybridTerms,
  aiHybridConfig,
  aiHybridCongestionReasons,
  aiHybridRouteDetails,
  formatAiError,
  planAiHybrid,
  type AiHybridBlocker,
  type AiHybridCongestion,
  type AiHybridCongestionReason,
  type AiHybridConfig,
  type AiHybridOutcome,
} from "@bsky-affirmative-bot/shared-configs";
import type { NagiAiRouteDetails } from "./nagiReplyRetry.js";

/**
 * Nagi 返信の Gemini ハイブリッド（#334）。
 *
 * ほぼすべてをローカルで返し、**返信キューが超混雑したときだけ**、その返信を Gemini で書く。
 * 混雑は「自分以外の未処理が `AI_HYBRID_QUEUE_THRESHOLD`（10）件超」または
 * 「処理できる状態になってから `AI_HYBRID_WAIT_SECONDS`（120）秒超」。
 * 判定の純粋な部分と環境変数は shared-configs の aiHybrid.ts。ここは DB を読む側。
 *
 * - observe：判定して `nagi.ai_hybrid_events` に記録するだけ。外へは何も送らない。
 * - 規約の改定前（AI_HYBRID_REQUIRED_TERMS_VERSION=null）は auto / on も observe になる。
 * - 18歳未満・年齢未確認・非公開投稿・新しい規約に同意していない人は常にローカル。
 * - 1日（直近24時間）の上限は `AI_HYBRID_DAILY_LIMIT`（130）。超えたらローカルで続ける。
 * - Gemini が失敗したら再試行せず、その返信をすぐローカルで作り直す（createNagiReply）。
 *   連続で `AI_HYBRID_FAILURE_LIMIT`（5）回失敗したら `AI_HYBRID_COOLDOWN_SECONDS`（600）秒回さない。
 */

const LOCK_KEY = "nagi-ai-hybrid-daily-v1";
const DAY_MS = 24 * 60 * 60_000;
const RETENTION_MS = 30 * DAY_MS;
const TARGET = "NAGI_REPLY" as const;
const ERROR_SUMMARY_LIMIT = 500;

type ReplyJob = {
  sourceUri: string;
  authorDid: string;
  nextAttemptAt: Date;
  recordJson: unknown;
};

export type NagiHybridEventInput = {
  mode: string;
  outcome: AiHybridOutcome;
  reasons: readonly AiHybridCongestionReason[];
  blockers: readonly AiHybridBlocker[];
  congestion: AiHybridCongestion;
  sourceUri: string;
};

/**
 * 返信キューの混雑。キューの長さは自分以外で今すぐ処理できる件数
 * （pending で予定時刻を過ぎたもの + リースが切れた processing）。待ちは、この返信が
 * 処理できる状態になってから（初回は積まれてから、再試行は予定時刻から）の秒数。
 */
export async function measureNagiReplyCongestion(
  job: Pick<ReplyJob, "sourceUri" | "nextAttemptAt">,
  now = new Date(),
): Promise<AiHybridCongestion> {
  const [row] = await db
    .select({ queued: count() })
    .from(nagiBotReplyJobs)
    .where(
      and(
        ne(nagiBotReplyJobs.sourceUri, job.sourceUri),
        or(
          and(
            eq(nagiBotReplyJobs.state, "pending"),
            lte(nagiBotReplyJobs.nextAttemptAt, now),
          ),
          and(
            eq(nagiBotReplyJobs.state, "processing"),
            lte(nagiBotReplyJobs.leaseExpiresAt, now),
          ),
        ),
      ),
    );
  return {
    queueLength: Number(row?.queued ?? 0),
    waitSeconds: Math.max(
      0,
      Math.floor((now.getTime() - new Date(job.nextAttemptAt).getTime()) / 1000),
    ),
  };
}

/** 生年月日から成人か（AppView の ageAssurance.ts と同じ判定。18歳の誕生日当日は成人）。 */
export function isAdultBirthDate(birthDate: string, now = new Date()): boolean {
  const birth = new Date(`${birthDate}T00:00:00Z`);
  if (Number.isNaN(birth.getTime())) return false;
  const threshold = Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate());
  return birth.getTime() <= threshold;
}

function rootUriOf(record: any): string | undefined {
  const uri = record?.reply?.root?.uri;
  return typeof uri === "string" ? uri : undefined;
}

/**
 * Gemini へ送れない理由。空なら送ってよい。
 *
 * - 公開の Nagi 投稿（com.suibari.nagi.post）だけを対象にする。こっそり（スレッドの
 *   ルートがこっそりのものを含む）、AppView にしか無い投稿、3行日記など他のコレクション、
 *   まだ取り込まれていない投稿は、確かめられないので非公開として扱う。
 * - 年齢は AppView の申告（生年月日）で見る。未申告は年齢未確認。Bluesky 側で 18歳未満の
 *   印（followers.is_u18）がある人も未成年として扱う。
 * - 規約の版が決まっていれば、その版以降に同意し直した人だけ。
 */
export async function loadNagiHybridBlockers(
  job: Pick<ReplyJob, "sourceUri" | "authorDid" | "recordJson">,
  config: Pick<AiHybridConfig, "requiredTermsVersion">,
  now = new Date(),
): Promise<AiHybridBlocker[]> {
  const blockers: AiHybridBlocker[] = [];

  const rootUri = rootUriOf(job.recordJson);
  const collection = job.sourceUri.split("/")[3];
  let privatePost = isAppviewOwnedUri(job.sourceUri) || collection !== NAGI.post;
  if (!privatePost && rootUri && (isAppviewOwnedUri(rootUri) || rootUri.split("/")[3] !== NAGI.post)) {
    privatePost = true;
  }
  if (!privatePost) {
    const uris = rootUri && rootUri !== job.sourceUri ? [job.sourceUri, rootUri] : [job.sourceUri];
    const rows = await db
      .select({ uri: nagiPosts.uri, kossori: nagiPosts.kossori, deletedAt: nagiPosts.deletedAt })
      .from(nagiPosts)
      .where(inArray(nagiPosts.uri, uris));
    privatePost =
      rows.length !== uris.length || rows.some((row) => row.kossori || row.deletedAt !== null);
  }
  if (privatePost) blockers.push("private_post");

  const [[age], [follower], [registration]] = await Promise.all([
    db
      .select({ birthDate: nagiAgeAssurance.birthDate })
      .from(nagiAgeAssurance)
      .where(eq(nagiAgeAssurance.did, job.authorDid))
      .limit(1),
    db
      .select({ isU18: followers.is_u18 })
      .from(followers)
      .where(eq(followers.did, job.authorDid))
      .limit(1),
    db
      .select({ termsVersion: nagiRegistrations.termsVersion })
      .from(nagiRegistrations)
      .where(eq(nagiRegistrations.did, job.authorDid))
      .limit(1),
  ]);
  const birthDate = age?.birthDate ? String(age.birthDate) : null;
  if (follower?.isU18 === 1 || (birthDate && !isAdultBirthDate(birthDate, now))) {
    blockers.push("minor");
  } else if (!birthDate) {
    blockers.push("age_unverified");
  }

  if (
    config.requiredTermsVersion !== null &&
    !acceptsAiHybridTerms(registration?.termsVersion, config.requiredTermsVersion)
  ) {
    blockers.push("terms_not_accepted");
  }
  return blockers;
}

function eventValues(input: NagiHybridEventInput, now: Date) {
  return {
    target: TARGET,
    mode: input.mode,
    outcome: input.outcome,
    reasons: [...input.reasons],
    blockers: [...input.blockers],
    queueLength: input.congestion.queueLength,
    waitSeconds: input.congestion.waitSeconds,
    sourceUri: input.sourceUri,
    createdAt: now,
  };
}

/** 判定を1行記録する。古い行はここで消す。 */
export async function recordNagiHybridEvent(input: NagiHybridEventInput, now = new Date()) {
  await db.delete(nagiAiHybridEvents).where(
    lt(nagiAiHybridEvents.createdAt, new Date(now.getTime() - RETENTION_MS)),
  );
  await db.insert(nagiAiHybridEvents).values(eventValues(input, now));
}

/**
 * 1日（直近24時間）の上限の枠を取る。取れたら outcome='gemini' の行の id、取れなければ
 * outcome='local_daily_limit' を記録して undefined。数えるのは送った回数（失敗も含む）。
 * advisory lock の中で数えて入れるので、プロセスをまたいでも上限を超えない。
 */
export async function reserveNagiHybridGemini(
  input: Omit<NagiHybridEventInput, "outcome">,
  dailyLimit: number,
  now = new Date(),
): Promise<number | undefined> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${LOCK_KEY}))`);
    await tx.delete(nagiAiHybridEvents).where(
      lt(nagiAiHybridEvents.createdAt, new Date(now.getTime() - RETENTION_MS)),
    );
    const [row] = await tx
      .select({ sent: count() })
      .from(nagiAiHybridEvents)
      .where(
        and(
          inArray(nagiAiHybridEvents.outcome, ["gemini", "gemini_failed"]),
          gte(nagiAiHybridEvents.createdAt, new Date(now.getTime() - DAY_MS)),
        ),
      );
    if (Number(row?.sent ?? 0) >= dailyLimit) {
      await tx
        .insert(nagiAiHybridEvents)
        .values(eventValues({ ...input, outcome: "local_daily_limit" }, now));
      return undefined;
    }
    const [inserted] = await tx
      .insert(nagiAiHybridEvents)
      .values(eventValues({ ...input, outcome: "gemini" }, now))
      .returning({ id: nagiAiHybridEvents.id });
    return inserted?.id;
  });
}

/** 送った行を失敗に書き換える。上限の数には残す（送った回数なので）。 */
export async function markNagiHybridGeminiFailed(eventId: number, error: unknown) {
  await db
    .update(nagiAiHybridEvents)
    .set({ outcome: "gemini_failed", error: formatAiError(error).slice(0, ERROR_SUMMARY_LIMIT) })
    .where(eq(nagiAiHybridEvents.id, eventId));
}

// ---------------------------------------------------------------------------
// 返信ワーカーから呼ぶ入口
// ---------------------------------------------------------------------------

/** Gemini で書くと決まった返信。失敗したら fallback（ローカル）で作り直す。 */
export type NagiHybridGeminiPlan = {
  route: NagiAiRouteDetails;
  eventId: number;
  onSuccess: () => void;
  onFailure: (error: unknown) => Promise<void>;
};

export type NagiHybridDeps = {
  config: () => AiHybridConfig;
  circuit: () => AiHybridCircuit;
  measure: typeof measureNagiReplyCongestion;
  loadBlockers: typeof loadNagiHybridBlockers;
  record: typeof recordNagiHybridEvent;
  reserve: typeof reserveNagiHybridGemini;
  markFailed: typeof markNagiHybridGeminiFailed;
  log: (entry: Record<string, unknown>) => void;
};

let circuitInstance: AiHybridCircuit | undefined;
function sharedCircuit(): AiHybridCircuit {
  const config = aiHybridConfig();
  circuitInstance ??= new AiHybridCircuit(config.failureLimit, config.cooldownSeconds * 1000);
  return circuitInstance;
}

const defaultDeps: NagiHybridDeps = {
  config: aiHybridConfig,
  circuit: sharedCircuit,
  measure: measureNagiReplyCongestion,
  loadBlockers: loadNagiHybridBlockers,
  record: recordNagiHybridEvent,
  reserve: reserveNagiHybridGemini,
  markFailed: markNagiHybridGeminiFailed,
  log: (entry) => console.info(JSON.stringify({ event: "nagi_ai_hybrid", ...entry })),
};

/**
 * この返信をローカルで書くか、Gemini へ回すかを決める。
 * Gemini なら回す先のルートを返し、ローカルなら undefined。
 *
 * 判定そのものが落ちても返信は止めない（ローカルで続ける）。
 */
export async function planNagiHybridReply(
  job: ReplyJob,
  deps: NagiHybridDeps = defaultDeps,
  now = new Date(),
): Promise<NagiHybridGeminiPlan | undefined> {
  try {
    const config = deps.config();
    if (config.mode === "off" || !config.targets.has(TARGET)) return undefined;

    const congestion = await deps.measure(job, now);
    const reasons = aiHybridCongestionReasons(config, congestion);
    if (!reasons.length) return undefined;

    const blockers = await deps.loadBlockers(job, config, now);
    const circuit = deps.circuit();
    const plan = planAiHybrid({
      config,
      target: TARGET,
      reasons,
      blockers,
      circuitOpen: circuit.isOpen(now.getTime()),
    });
    const base = {
      mode: config.mode,
      reasons,
      blockers,
      congestion,
      sourceUri: job.sourceUri,
    };
    const logEntry = {
      mode: config.mode,
      sourceUri: job.sourceUri,
      reasons,
      blockers,
      ...congestion,
    };

    if (plan.action === "local") return undefined;
    if (plan.action === "record") {
      await deps.record({ ...base, outcome: plan.outcome }, now);
      deps.log({ ...logEntry, outcome: plan.outcome });
      return undefined;
    }

    const eventId = await deps.reserve(base, config.dailyLimit, now);
    if (eventId === undefined) {
      deps.log({ ...logEntry, outcome: "local_daily_limit" });
      return undefined;
    }
    deps.log({ ...logEntry, outcome: "gemini" });
    const details = aiHybridRouteDetails(config);
    return {
      route: {
        route: details.route,
        model: details.model,
        ...(details.serviceTier ? { serviceTier: details.serviceTier } : {}),
        provider: "gemini",
        timeoutMs: config.geminiTimeoutMs,
      },
      eventId,
      onSuccess: () => circuit.recordSuccess(),
      onFailure: async (error) => {
        const opened = circuit.recordFailure(Date.now());
        deps.log({
          mode: config.mode,
          sourceUri: job.sourceUri,
          outcome: "gemini_failed",
          circuitOpened: opened,
          error: formatAiError(error).slice(0, ERROR_SUMMARY_LIMIT),
        });
        try {
          await deps.markFailed(eventId, error);
        } catch (markError) {
          console.warn("[WARN][AI_HYBRID] 失敗の記録に失敗", markError);
        }
      },
    };
  } catch (error) {
    console.warn("[WARN][AI_HYBRID] 判定に失敗したのでローカルで続ける", error);
    return undefined;
  }
}
