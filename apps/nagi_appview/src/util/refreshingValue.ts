/**
 * 重い集計の結果をプロセス内に持ち、期限が過ぎたら前の結果を返しながら裏で取り直す。
 *
 * - 初めて（または reset 後に）呼ばれたときだけ、取り終わるのを待つ。同時に来た呼び出しは同じ1回を待つ。
 *   失敗したらそのまま投げ、次の呼び出しで取り直す（返せる前の結果が無いため）。
 * - 期限内は持っている結果を返す。
 * - 期限を過ぎたら、持っている結果をすぐ返し、裏で1回だけ取り直す。取り直しに失敗したら
 *   前の結果を使い続け、retryMs のあいだは取り直さない（失敗のたびに集計を叩かない）。
 */
export type RefreshingValue<T> = {
  get(now?: number): Promise<T>;
  /** 裏で取り直している途中なら、それが終わるまで待つ（失敗しても投げない）。試験用。 */
  settled(): Promise<void>;
  /** 持っている結果を捨てる。試験用。 */
  reset(): void;
};

export function refreshingValue<T>(options: {
  ttlMs: number;
  retryMs: number;
  /** now は取り始めた時刻。集計の期間をこの時刻から数える。 */
  load: (now: number) => Promise<T>;
  onBackgroundError: (error: unknown) => void;
}): RefreshingValue<T> {
  let current: { at: number; value: T } | undefined;
  let loading: Promise<T> | undefined;
  let failedAt: number | undefined;
  // reset の前に始まった取り直しが、reset の後に結果を書かないようにする。
  let generation = 0;

  const start = (now: number): Promise<T> => {
    const mine = generation;
    const promise = options.load(now).then(
      (value) => {
        if (mine === generation) {
          current = { at: now, value };
          failedAt = undefined;
        }
        return value;
      },
      (error: unknown) => {
        if (mine === generation) failedAt = now;
        throw error;
      },
    );
    loading = promise;
    const clear = () => {
      if (loading === promise) loading = undefined;
    };
    promise.then(clear, clear);
    return promise;
  };

  return {
    async get(now = Date.now()) {
      if (!current) return loading ?? start(now);
      if (now - current.at < options.ttlMs) return current.value;
      if (!loading && (failedAt === undefined || now - failedAt >= options.retryMs))
        start(now).catch(options.onBackgroundError);
      return current.value;
    },
    async settled() {
      await loading?.catch(() => undefined);
    },
    reset() {
      generation++;
      current = undefined;
      loading = undefined;
      failedAt = undefined;
    },
  };
}
