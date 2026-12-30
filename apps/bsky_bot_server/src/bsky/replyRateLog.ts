const MINUTE_MS = 60_000;

interface MinuteCounts {
  /** 全肯定の自動返信（上限の対象）。 */
  auto: number;
  /** 自動返信を含む、返信の形の投稿すべて。 */
  total: number;
  /** 待ち時間の上限を過ぎて捨てた自動返信。 */
  dropped: number;
}

/**
 * 1分ごとの返信実績。凍結の閾値が分からないので、上限を見直す材料として残す（#454）。
 * 本文・DID・URI は受け取らない。
 */
export class ReplyRateLog {
  private readonly minutes = new Map<number, MinuteCounts>();

  recordPosted(isAuto: boolean): void {
    const counts = this.current();
    counts.total++;
    if (isAuto) counts.auto++;
  }

  recordDropped(): void {
    this.current().dropped++;
  }

  /** 終わった分をログの行にして取り出す。1件も無かった分の行は出ない。 */
  drain(state: { limit: number; queued: number }): string[] {
    const currentMinute = Math.floor(Date.now() / MINUTE_MS);
    const lines: string[] = [];
    for (const [minute, { auto, total, dropped }] of this.minutes) {
      if (minute >= currentMinute) continue;
      this.minutes.delete(minute);
      lines.push(
        `[INFO][REPLY_RATE] minute=${new Date(minute * MINUTE_MS).toISOString().slice(0, 16)}Z` +
        ` auto=${auto} total=${total} dropped=${dropped} queued=${state.queued} limit=${state.limit}`,
      );
    }
    return lines;
  }

  private current(): MinuteCounts {
    const minute = Math.floor(Date.now() / MINUTE_MS);
    let counts = this.minutes.get(minute);
    if (!counts) this.minutes.set(minute, (counts = { auto: 0, total: 0, dropped: 0 }));
    return counts;
  }
}

export const replyRateLog = new ReplyRateLog();
