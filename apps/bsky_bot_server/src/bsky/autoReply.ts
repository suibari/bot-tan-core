import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import { post } from "./post.js";
import { ReplyExpiredError, ReplyRateLimiter } from "./replyRateLimiter.js";
import { replyRateLog } from "./replyRateLog.js";

const DEFAULT_PER_MINUTE = 5;
const DEFAULT_MAX_WAIT_SECONDS = 10 * 60;

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value > 0) return value;
  // 書き間違いで上限が外れると凍結につながるので、既定値へ戻す。
  console.warn(`[WARN][REPLY_RATE] ${name} must be a positive integer. Using ${fallback}.`);
  return fallback;
}

export function autoReplyConfig() {
  return {
    perMinute: positiveInteger("BSKY_AUTO_REPLY_PER_MINUTE", DEFAULT_PER_MINUTE),
    maxWaitMs: positiveInteger("BSKY_AUTO_REPLY_MAX_WAIT_SECONDS", DEFAULT_MAX_WAIT_SECONDS) * 1000,
  };
}

export interface AutoReplyQueue {
  limiter: ReplyRateLimiter;
  maxWaitMs: number;
  /**
   * 投稿ごとの期限。最初に並んだときに決め、生成や投稿の再試行でも延ばさない。
   * 延ばすと、再試行のたびに10分待てることになり、古い投稿への返信が出る。
   */
  deadlines: WeakMap<object, number>;
}

export function createAutoReplyQueue(perMinute: number, maxWaitMs: number): AutoReplyQueue {
  return { limiter: new ReplyRateLimiter(perMinute), maxWaitMs, deadlines: new WeakMap() };
}

let sharedQueue: AutoReplyQueue | undefined;
/** .env の読み込みより後に作るため、最初に使うときまで設定を読まない。 */
function getSharedQueue(): AutoReplyQueue {
  if (!sharedQueue) {
    const { perMinute, maxWaitMs } = autoReplyConfig();
    sharedQueue = createAutoReplyQueue(perMinute, maxWaitMs);
  }
  return sharedQueue;
}

/**
 * 全肯定の自動返信用の投稿関数。`postContinuous` の `postImpl` に渡す（#454）。
 *
 * **1回の返信（試行）ごとに作る。** 最初の1本は期限を過ぎたら捨てるが、投稿し始めた後の続き
 * （300文字を超えた分割の2本目以降、Lv. MAX のお祝い）は、途中で切れないよう先頭で待たせて必ず出す。
 * 続きも1本ずつ上限に数える。
 */
export function createAutoReplyPost(
  event: object,
  queue: AutoReplyQueue = getSharedQueue(),
  postImpl: typeof post = post,
): typeof post {
  let started = false;
  return async (record, embedRecord, options) => {
    let deadlineAt: number | undefined;
    if (!started) {
      deadlineAt = queue.deadlines.get(event) ?? Date.now() + queue.maxWaitMs;
      queue.deadlines.set(event, deadlineAt);
    }
    try {
      return await queue.limiter.run(async () => {
        // 待つ前の時刻のままだと、実際より古い返信として並ぶ。
        record.createdAt = new Date().toISOString();
        const result = await postImpl(record, embedRecord, { ...options, autoReply: true });
        started = true;
        return result;
      }, { deadlineAt, front: started });
    } catch (error) {
      if (error instanceof ReplyExpiredError) replyRateLog.recordDropped();
      throw error;
    }
  };
}

/** 1分ごとの実績をログへ出し始める。起動時に1回だけ呼ぶ。 */
export function startReplyRateLog(): void {
  const { perMinute, maxWaitMs } = autoReplyConfig();
  console.log(`[INFO][REPLY_RATE] auto reply limit=${perMinute}/min maxWait=${maxWaitMs / 1000}s`);
  startWorkerLoop({
    name: "REPLY_RATE",
    intervalMs: 5_000,
    tick: async () => {
      const queued = getSharedQueue().limiter.queued;
      for (const line of replyRateLog.drain({ limit: perMinute, queued })) console.log(line);
    },
  }).unref();
}
