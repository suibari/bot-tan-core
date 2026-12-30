/** 待ち時間の上限を過ぎたので投稿しなかった。再試行や定型文への切り替えをしてはいけない。 */
export class ReplyExpiredError extends Error {
  constructor() {
    super("Reply expired while waiting for a rate-limit token");
    this.name = "ReplyExpiredError";
  }
}

export interface RunOptions {
  /** この時刻（epoch ms）までに始められなければ ReplyExpiredError。省くと順番が来るまで待つ。 */
  deadlineAt?: number;
  /** 列の先頭に並ぶ。投稿し始めた返信の続きを、別の人への返信より先に出す。 */
  front?: boolean;
}

interface Waiter {
  deadlineAt?: number;
  start: () => void;
  expire: () => void;
  timer?: NodeJS.Timeout;
}

/**
 * 直近 windowMs に始める投稿を limit 件までに抑え、超えた分を先着順に待たせる。
 *
 * 一定の速さで補充するトークンバケットだと、満タンからの連投と補充分が重なって
 * 1分に limit の2倍近く出る。ここでは使ったトークンを**投稿の完了から** windowMs 後に戻す。
 * どの1分を切り取っても limit を超えない（完了から数えるのは、通信が遅れても崩れないように）。
 *
 * 状態はメモリだけに持つ。プロセスを再起動すると、待っている分も使用中のトークンも消える。
 */
export class ReplyRateLimiter {
  private inUse = 0;
  private readonly waiters: Waiter[] = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
  ) {}

  /** いま待っている件数。 */
  get queued(): number {
    return this.waiters.length;
  }

  async run<T>(task: () => Promise<T>, options: RunOptions = {}): Promise<T> {
    await this.acquire(options);
    try {
      return await task();
    } finally {
      // 失敗した投稿も、相手サーバーには届いているかもしれないので同じ扱いにする。
      setTimeout(() => {
        this.inUse--;
        this.dispatch();
      }, this.windowMs).unref?.();
    }
  }

  private acquire({ deadlineAt, front }: RunOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        deadlineAt,
        start: resolve,
        expire: () => reject(new ReplyExpiredError()),
      };
      if (front) this.waiters.unshift(waiter);
      else this.waiters.push(waiter);
      this.dispatch();

      if (deadlineAt !== undefined && this.waiters.includes(waiter)) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index === -1) return;
          this.waiters.splice(index, 1);
          waiter.expire();
        }, deadlineAt - Date.now());
        waiter.timer.unref?.();
      }
    });
  }

  private dispatch(): void {
    while (this.inUse < this.limit && this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      // タイマーが遅れて発火することがあるので、出す直前にも期限を見る。
      if (waiter.deadlineAt !== undefined && Date.now() >= waiter.deadlineAt) {
        waiter.expire();
        continue;
      }
      this.inUse++;
      waiter.start();
    }
  }
}
