/**
 * 返信より先に付ける自動リアクションの「関所」。
 *
 * ワーカーはリアクションを走らせたまま返信の準備（記憶検索・DB・画像の参照）を進め、
 * 返信を生成・投稿する直前に `pass()` で完了を待つ。これで投稿の順番（リアクション →
 * 返信）を変えずに、リアクションの数秒を返信の準備と重ねられる。
 *
 * リアクションの失敗は返信の成否と独立させる（ここで握りつぶす）。
 */
export function reactionGate(
  start: (() => Promise<unknown>) | undefined,
  onError: (error: unknown) => void = () => undefined,
) {
  const reaction = start ? start().then(() => undefined, onError) : undefined;
  let waitedMs = 0;
  return {
    /** リアクションの完了を待つ。準備が終わってから待った時間を waitedMs に残す。 */
    async pass() {
      if (!reaction) return;
      const startedAt = performance.now();
      await reaction;
      waitedMs = Math.round(performance.now() - startedAt);
    },
    /** 失敗時の後始末用。待った時間は数えない。 */
    settled(): Promise<void> {
      return reaction ?? Promise.resolve();
    },
    get waitedMs() {
      return waitedMs;
    },
  };
}
