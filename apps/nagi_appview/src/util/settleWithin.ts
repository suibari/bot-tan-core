/**
 * `tasks` が全部片付く（成功でも失敗でも）か `ms` が過ぎるまで待つ。
 * 停止処理で「待てるだけ待つが、締め切りは越えない」ために使う。
 *
 * @returns 締め切りまでに全部片付いたら true
 */
export async function settleWithin(
  tasks: Iterable<PromiseLike<unknown> | void | undefined>,
  ms: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      Promise.allSettled([...tasks]).then(() => true as const),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
