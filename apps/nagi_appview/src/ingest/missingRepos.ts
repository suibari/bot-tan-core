import { isRepoMissing } from "./xrpcError.js";

/** 停止中のリポジトリを確かめる間隔。凍結の解除に気づくまでの最大の遅れになる（#456）。 */
export const MISSING_REPO_CHECK_MS = 60 * 60_000;

/**
 * PDS に repo が無い DID の巡回停止（#456）。
 *
 * 凍結された人の PDS は、どのコレクションの listRecords にも「Could not find repo」を返す。
 * 見つけたら巡回から外し、1時間に1回の確認だけを通す。確認は普通の照合そのもので、
 * 最初の1コレクションで repo が無いと分かった時点で終わり、戻っていればそのまま最後まで照合する。
 *
 * 凍結は解除されることがあるので、行も登録も消さない。状態はプロセス内にだけ持つ
 * （再起動後は1回検知し直すだけ）。
 */
export class MissingRepoWatch {
  /** 停止中の DID と、次に確かめてよい時刻。 */
  private readonly nextCheckAt = new Map<string, number>();

  isHalted(did: string): boolean {
    return this.nextCheckAt.has(did);
  }

  /** 確認の時刻が来た停止中の DID。 */
  due(now = Date.now()): string[] {
    return [...this.nextCheckAt]
      .filter(([, at]) => at <= now)
      .map(([did]) => did);
  }

  /**
   * この DID を今照合してよいか。停止中なら1時間に1回だけ通し、通した時点で次の時刻へ進める。
   * 巡回・優先・再試行のどの列から来ても、ここを通ること。
   */
  claim(did: string, now = Date.now()): boolean {
    const at = this.nextCheckAt.get(did);
    if (at === undefined) return true;
    if (at > now) return false;
    this.nextCheckAt.set(did, now + MISSING_REPO_CHECK_MS);
    return true;
  }

  /**
   * 照合を1回行い、停止と復帰を反映する。ログは停止と復帰のときだけ出す。
   *
   * 停止中の確認が別の理由（5xx・タイムアウトなど）で失敗したときは、戻ったとは言えないので
   * 停止のまま次の確認を待つ。停止中でなければ、これまでどおり失敗として投げる。
   */
  async run(
    did: string,
    reconcile: (onRepoAvailable: () => void) => Promise<unknown>,
    now = Date.now(),
  ): Promise<"reconciled" | "halted"> {
    try {
      await reconcile(() => {
        if (this.nextCheckAt.delete(did))
          console.log("[INFO][reconcile] Repository is back, resuming", { did });
      });
    } catch (error) {
      if (this.isHalted(did)) return "halted";
      if (!isRepoMissing(error)) throw error;
      this.nextCheckAt.set(did, now + MISSING_REPO_CHECK_MS);
      console.warn(
        "[WARN][reconcile] PDS has no repository, pausing until it is back",
        { did, checkIntervalMinutes: MISSING_REPO_CHECK_MS / 60_000, error: String(error) },
      );
      return "halted";
    }
    // 登録が消えていた場合は PDS を見ずに終わる。停止を続ける理由も無いので外す。
    this.nextCheckAt.delete(did);
    return "reconciled";
  }
}
