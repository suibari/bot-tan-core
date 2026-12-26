export type RetryNotice<T> = {
  item: T;
  error: unknown;
  attempt: number;
  delayMs: number;
};

export class SerialRetryQueue<T> {
  private accepting = true;
  private discarding = false;
  private stopDiscarding!: () => void;
  /** discardPending で close したときに解決する。再試行の待ちをここで打ち切る。 */
  private readonly discarded = new Promise<void>((resolve) => {
    this.stopDiscarding = resolve;
  });
  private tail = Promise.resolve();
  private pending = 0;

  constructor(
    private readonly handler: (item: T) => Promise<void>,
    private readonly onRetry: (notice: RetryNotice<T>) => void,
    private readonly wait: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  enqueue(item: T): boolean {
    if (!this.accepting) return false;
    this.pending++;
    this.tail = this.tail
      .then(async () => {
        let attempt = 0;
        for (;;) {
          if (this.discarding) return;
          try {
            await this.handler(item);
            return;
          } catch (error) {
            attempt++;
            const delayMs = Math.min(
              30_000,
              1_000 * 2 ** Math.min(attempt - 1, 5),
            );
            if (this.discarding) return;
            this.onRetry({ item, error, attempt, delayMs });
            await Promise.race([this.wait(delayMs), this.discarded]);
          }
        }
      })
      .finally(() => {
        this.pending--;
      });
    return true;
  }

  get size(): number {
    return this.pending;
  }

  /**
   * 受け付けを止め、列が空になるまで待つ。
   *
   * `discardPending` では、処理中の1件だけを待ち、まだ始めていない分と再試行待ちは捨てる。
   * 取り込みのカーソルは処理し終えたイベントでしか進まないので、捨てた分は次の起動で
   * 読み直される。停止を列の長さに比例させないために使う。
   */
  async close(options: { discardPending?: boolean } = {}): Promise<void> {
    this.accepting = false;
    if (options.discardPending) {
      this.discarding = true;
      this.stopDiscarding();
    }
    await this.tail;
  }
}
