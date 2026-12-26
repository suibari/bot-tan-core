import type { JetstreamLagWatch, OverdueWrite } from "./jetstreamLag.js";

/**
 * 「繋がっているのに botたんの書き込みが届かない」ときに、いつ接続先を切り替えるかの判定。
 *
 * 目印の期限（既定300秒）が切れたら切り替えるが、それだけだと、目印が次々に足され続ける
 * とき（絵文字解説の連続書き込みなど）に新しい目印が30秒ごとの点検で次々期限切れになり、
 * 届かないまま切り替えとカーソルの読み直しを空回りする（2026-12-23、#398）。
 *
 * そこで、切り替えの間隔を目印の期限と同じだけ空け、届かないまま全候補を一巡したら
 * 間隔を倍々に伸ばす（上限 maxIntervalMs）。botたんの書き込みが1件でも届いたら元に戻す。
 * 状態はメモリだけに持つ（再起動したら最初から）。
 */
export type StallDecision =
  /** 遅延していない。 */
  | { kind: "ok" }
  /** 切り替え直後で、延ばした期限まで新しい接続先の追いつきを待っている。 */
  | { kind: "waiting" }
  /** 遅延しているが、前回の切り替えから間隔が空いていないので見送る。 */
  | { kind: "hold"; overdue: OverdueWrite[]; nextActionAt: number }
  /** 手を打つ（接続先を切り替える）。目印の期限は延ばし済み。 */
  | {
      kind: "act";
      overdue: OverdueWrite[];
      abandoned: string[];
      /** 届かないまま切り替えた回数（今回を含む）。 */
      switchesWithoutArrival: number;
      /** 次に切り替えられるまでの間隔。 */
      nextIntervalMs: number;
    };

export type JetstreamStallPolicyOptions = {
  watch: JetstreamLagWatch;
  /** 接続先の候補数。これだけ切り替えて届かなければ一巡とみなす。 */
  endpointCount: number;
  /** 伸ばすときの上限。既定は STALL_ROTATION_MAX_INTERVAL_MS。 */
  maxIntervalMs?: number;
  now?: () => number;
};

/** 届かないまま一巡したあとに伸ばす切り替え間隔の上限。 */
export const STALL_ROTATION_MAX_INTERVAL_MS = 30 * 60_000;

export class JetstreamStallPolicy {
  private readonly now: () => number;
  private switchesWithoutArrival = 0;
  private lastActionAt: number | undefined;
  private arrivedAtLastCheck: number;

  constructor(private readonly options: JetstreamStallPolicyOptions) {
    this.now = options.now ?? Date.now;
    this.arrivedAtLastCheck = options.watch.arrivedCount();
  }

  /** 次の切り替えまで空ける間隔。 */
  intervalMs(): number {
    const base = this.options.watch.stallAfterMs;
    const cycle = Math.max(1, this.options.endpointCount);
    if (this.switchesWithoutArrival < cycle) return base;
    const doublings = this.switchesWithoutArrival - cycle + 1;
    // 2 ** doublings が大きくなりすぎないよう、上限に達したところで打ち切る。
    return Math.min(base * 2 ** Math.min(doublings, 30), this.options.maxIntervalMs ?? STALL_ROTATION_MAX_INTERVAL_MS);
  }

  /** 30秒ごとの点検で呼ぶ。 */
  check(): StallDecision {
    const { watch } = this.options;
    const arrived = watch.arrivedCount();
    if (arrived !== this.arrivedAtLastCheck) {
      // 1件でも届いたら、伸ばした間隔を元に戻す。
      this.arrivedAtLastCheck = arrived;
      this.switchesWithoutArrival = 0;
      this.lastActionAt = undefined;
    }
    if (!watch.isLagging()) return { kind: "ok" };
    const overdue = watch.overdue();
    if (!overdue.length) return { kind: "waiting" };
    const now = this.now();
    if (this.lastActionAt !== undefined) {
      const nextActionAt = this.lastActionAt + this.intervalMs();
      if (now < nextActionAt) return { kind: "hold", overdue, nextActionAt };
    }
    const abandoned = watch.markStalled();
    this.switchesWithoutArrival += 1;
    this.lastActionAt = now;
    return {
      kind: "act",
      overdue,
      abandoned,
      switchesWithoutArrival: this.switchesWithoutArrival,
      nextIntervalMs: this.intervalMs(),
    };
  }
}
