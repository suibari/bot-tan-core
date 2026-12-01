import { MisskeyRateLimitError } from "./misskey/api.js";

export interface SendJob {
  /** ログ用 */
  label: string;
  run: () => Promise<unknown>;
  /**
   * true なら、待たされて `maxWaitMs` を過ぎたら送らずに捨てる。
   * 定型文リプライは遅れて届くと不自然なので捨てる。フォロー操作は捨てない。
   */
  droppable: boolean;
}

export interface SendQueueOptions {
  maxPerMinute: number;
  maxWaitMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface QueuedJob extends SendJob {
  enqueuedAt: number;
}

const WINDOW_MS = 60_000;

/**
 * アカウントからの書き込みを1本に並べる（misskey.io の規約「レートリミットを設ける」）。
 * 直近60秒の送信数が `maxPerMinute` に達したら空くまで待つ。429 を受けたら
 * Retry-After のあいだ止まり、その間に古くなった捨ててよいジョブは送らない。
 */
export class SendQueue {
  private readonly queue: QueuedJob[] = [];
  private readonly sentAt: number[] = [];
  private running = false;
  private pausedUntil = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly options: SendQueueOptions) {
    if (!(options.maxPerMinute > 0)) throw new RangeError("maxPerMinute must be positive");
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get size() {
    return this.queue.length;
  }

  enqueue(job: SendJob) {
    this.queue.push({ ...job, enqueuedAt: this.now() });
    void this.drain();
  }

  /**
   * 並べて、送り終わるまで待つ。定期ポストのように結果（ノート ID）が要るとき用。
   * 捨てない扱いで並べ、失敗はそのまま投げ返す。
   */
  enqueueAndWait<T>(label: string, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.enqueue({
        label,
        droppable: false,
        run: async () => {
          try {
            resolve(await run());
          } catch (error) {
            // 429 はキューが並べ直して再送するので、ここでは決着させない
            if (error instanceof MisskeyRateLimitError) throw error;
            reject(error);
          }
        },
      });
    });
  }

  /** テスト用: キューが空になるまで待つ */
  whenIdle(): Promise<void> {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        await this.waitForSlot();
        const job = this.queue.shift()!;
        if (job.droppable && this.now() - job.enqueuedAt > this.options.maxWaitMs) {
          console.warn(`[WARN][FEDI][SEND] dropped stale job: ${job.label}`);
          continue;
        }
        this.sentAt.push(this.now());
        try {
          await job.run();
        } catch (error) {
          if (error instanceof MisskeyRateLimitError) {
            this.pausedUntil = this.now() + error.retryAfterMs;
            console.warn(`[WARN][FEDI][SEND] rate limited (${job.label}); pause ${error.retryAfterMs}ms`);
            // 捨てられないジョブはもう一度並べ直す
            if (!job.droppable) this.queue.unshift(job);
            continue;
          }
          console.error(`[ERROR][FEDI][SEND] ${job.label} failed:`, error);
        }
      }
    } finally {
      this.running = false;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private async waitForSlot() {
    for (;;) {
      const now = this.now();
      if (now < this.pausedUntil) {
        await this.sleep(this.pausedUntil - now);
        continue;
      }
      while (this.sentAt.length > 0 && now - this.sentAt[0]! >= WINDOW_MS) this.sentAt.shift();
      if (this.sentAt.length < this.options.maxPerMinute) return;
      await this.sleep(WINDOW_MS - (now - this.sentAt[0]!));
    }
  }
}
