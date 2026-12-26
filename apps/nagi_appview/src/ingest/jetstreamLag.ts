/**
 * Jetstream の「繋がっているのに届かない」を検知する目印。
 *
 * 接続の生死だけを見ていると、上流のインスタンスが数十分遅れて配っている状態を
 * 正常と判定してしまう（2026-10-01、jetstream2.us-east が約52分遅れたまま接続は
 * 保たれていた）。イベントの time_us は配信側が送出時に付ける値で、このときも
 * 受信時刻との差は0だったため、遅延の物差しにならない。
 *
 * そこで、到着すべき時刻が分かっているイベントを目印にする。botたんは PDS へ書いた
 * 直後に internal API で AppView へ取り込みを依頼するので、その時点で
 * 「このレコードの commit がそのうち Jetstream から来るはず」と分かる。
 * Nagi のコレクションは流量が少なく「イベントが来ない」だけでは遅延と区別できないが、
 * この目印なら確実に比べられる。
 */

type Expected = {
  cid: string;
  /** 取り込み依頼を受けた時刻。遅延の起点。 */
  since: number;
  /** これを過ぎても届かなければ遅延とみなす。切り替えのたびに延長する。 */
  deadline: number;
  /** この目印が原因で遅延判定した回数。 */
  strikes: number;
};

export type OverdueWrite = { uri: string; waitedMs: number; strikes: number };

/**
 * 遅延の範囲。
 * - `bot-only`: Jetstream のイベント時刻（time_us）は進んでいるのに、botたんの書き込みだけが
 *   届かない。接続も受信も動いているので、上流（Jetstream）側の不調として扱う（#398）。
 * - `all`: イベント時刻そのものが止まっている。接続・indexer 側の問題として従来どおり扱う。
 *
 * 時刻を測るのは commit だけでなく #identity / #account も含めた全イベント。Jetstream は
 * wantedCollections に関係なくこの2種をネットワーク全体の分だけ配るので、Nagi の利用者が
 * 誰も書いていない時間帯でも、繋がって配られている限り進み続ける（#402）。
 */
export type StallScope = "bot-only" | "all";

export type JetstreamLagSnapshot = {
  pendingBotWrites: number;
  oldestPendingMs?: number;
  lastBotWriteLagMs?: number;
  lastBotWriteSeenAt?: string;
  /**
   * 最後に Jetstream のイベントを受け取った時刻（受信側の時計）。commit・#identity・#account の
   * すべてを数える（#402。以前は commit だけ）。
   */
  lastEventAt?: string;
  /** 受け取ったイベントの time_us の最大（＝カーソル）。Jetstream 側の時計。 */
  streamTimeAt?: string;
  /** streamTimeAt が最後に進んだ時刻（受信側の時計）。巻き戻しの再生では進まない。 */
  streamAdvancedAt?: string;
  /** 最後に botたん以外の commit を受け取った時刻。ログでの切り分け用で、判定には使わない。 */
  lastOtherEventAt?: string;
  /** 遅延しているときだけ出す。 */
  stallScope?: StallScope;
  /**
   * 起動してから botたんの書き込みが Jetstream から届いたのを一度でも確かめたか。
   * 目印はメモリにしか無く再起動で消えるので、未確認の間は「遅れていない」とは言えない。
   */
  botWriteConfirmed: boolean;
  /** この監視を始めた時刻（＝プロセスの起動）。 */
  startedAt: string;
};

export type JetstreamLagWatchOptions = {
  /** 目印にするのは botたんの書き込みだけ。他人のイベントは到着を覚えない。 */
  botDid: string;
  stallAfterMs: number;
  /** 何回切り替えても届かない目印は諦める（no-op の putRecord などで永久に来ない場合）。 */
  maxStrikes: number;
  now?: () => number;
};

/** 依頼より先に Jetstream が届いた場合に取りこぼさないため、直近の到着を覚えておく幅。 */
const RECENT_SEEN_MS = 10 * 60_000;
/** 想定外の大量登録でメモリを食わないための上限。 */
const MAX_PENDING = 500;

const key = (uri: string, cid: string) => `${uri}#${cid}`;

export class JetstreamLagWatch {
  private readonly pending = new Map<string, Expected>();
  private readonly recentlySeen = new Map<string, number>();
  private lastBotWriteLagMs: number | undefined;
  private lastBotWriteSeenAt: number | undefined;
  private lastEventAt: number | undefined;
  private lastOtherEventAt: number | undefined;
  /**
   * 受け取った全イベントの time_us（unix マイクロ秒）の最大。@skyware/jetstream の cursor と
   * 同じ値の取り方。Jetstream が relay から受け取った時刻で、巻き戻しで再生したイベントは
   * 元の値のまま届くので、最大は進まない。
   */
  private streamTimeUs: number | undefined;
  /** streamTimeUs が最後に進んだ受信時刻。 */
  private streamAdvancedAt: number | undefined;
  /** 届いたのを確かめた botたんの書き込みの数。切り替えの判定が「届いたか」を見るのに使う。 */
  private botWritesArrived = 0;
  private readonly startedAt: number;
  private readonly now: () => number;

  constructor(private readonly options: JetstreamLagWatchOptions) {
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  /** 起動してから届いたのを確かめた botたんの書き込みの数。 */
  arrivedCount(): number {
    return this.botWritesArrived;
  }

  /** 期限を過ぎたら遅延とみなすまでの時間。 */
  get stallAfterMs(): number {
    return this.options.stallAfterMs;
  }

  /** botたんの書き込みを、Jetstream から届くべきものとして登録する。 */
  expect(uri: string, cid: string): void {
    const now = this.now();
    this.pruneSeen(now);
    if (this.recentlySeen.has(key(uri, cid))) {
      // 依頼より先に届いていた。依頼と同じ版なので、巻き戻しで再生した古いイベントではない。
      this.botWritesArrived += 1;
      return;
    }
    if (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.pending.delete(oldest);
    }
    this.pending.set(uri, {
      cid,
      since: now,
      deadline: now + this.options.stallAfterMs,
      strikes: 0,
    });
  }

  /**
   * Jetstream から届いたイベントを1件ずつ渡す。commit だけでなく #identity / #account も
   * 渡すこと。イベント時刻が進んでいるか（stallScope）を、Nagi の流量に頼らず見るため（#402）。
   */
  observe(evt: any): void {
    const now = this.now();
    this.lastEventAt = now;
    if (typeof evt?.time_us === "number" && evt.time_us > (this.streamTimeUs ?? 0)) {
      this.streamTimeUs = evt.time_us;
      this.streamAdvancedAt = now;
    }
    const commit = evt?.commit;
    if (!commit || typeof evt.did !== "string") return;
    if (evt.did !== this.options.botDid) this.lastOtherEventAt = now;
    const uri = `at://${evt.did}/${commit.collection}/${commit.rkey}`;
    const cid = typeof commit.cid === "string" ? commit.cid : "";
    const expected = this.pending.get(uri);
    if (expected && (expected.cid === cid || commit.operation === "delete")) {
      this.pending.delete(uri);
      this.lastBotWriteLagMs = now - expected.since;
      this.lastBotWriteSeenAt = now;
      this.botWritesArrived += 1;
      return;
    }
    if (cid && evt.did === this.options.botDid) {
      this.recentlySeen.set(key(uri, cid), now);
      this.pruneSeen(now);
    }
  }

  /** 期限を過ぎてもまだ届かない目印。古い順。 */
  overdue(): OverdueWrite[] {
    const now = this.now();
    return [...this.pending.entries()]
      .filter(([, expected]) => expected.deadline <= now)
      .sort(([, a], [, b]) => a.since - b.since)
      .map(([uri, expected]) => ({
        uri,
        waitedMs: now - expected.since,
        strikes: expected.strikes,
      }));
  }

  /**
   * 遅延が続いているか。期限切れの目印に加え、一度でも遅延判定の原因になって
   * 期限を延ばしてもらっている目印が残っていれば、まだ解消していない。
   */
  isLagging(): boolean {
    const now = this.now();
    for (const expected of this.pending.values())
      if (expected.strikes > 0 || expected.deadline <= now) return true;
    return false;
  }

  /**
   * 遅延と判定して手を打った（接続先を切り替えた）ことを記録し、期限を延ばす。
   * 切り替え直後の接続にも追いつく時間を与えるため。上限に達した目印は捨て、その URI を返す。
   *
   * 期限を延ばすのは、期限切れの目印だけでなく待ち中の目印すべて。新しい接続先はカーソルを
   * 巻き戻して読み直すので、切り替え前に書いた分はどれも同じだけ追いつきを待つ必要がある。
   * 期限前の目印を延ばさないと、それが次々に期限切れになって切り替えが空回りする（#398）。
   * 遅延判定の回数（strikes）を数えるのは、期限切れだった目印だけ。
   */
  markStalled(): string[] {
    const now = this.now();
    const extended = now + this.options.stallAfterMs;
    const abandoned: string[] = [];
    for (const [uri, expected] of this.pending) {
      if (expected.deadline <= now) {
        expected.strikes += 1;
        if (expected.strikes >= this.options.maxStrikes) {
          this.pending.delete(uri);
          abandoned.push(uri);
          continue;
        }
      }
      expected.deadline = Math.max(expected.deadline, extended);
    }
    return abandoned;
  }

  /**
   * 遅延しているなら、その範囲を返す。遅延していなければ undefined。
   *
   * `bot-only` とするのは、全イベント（commit・#identity・#account）の time_us の最大
   * （＝カーソル）が次の2つを満たすとき:
   * - 最後に進んでから stallAfterMs 以内（いまも配られている）。巻き戻しで再生した
   *   古いイベントでは最大が進まないので、再生だけが続いていても数えない。
   * - その値が、遅れている目印のうち最も古い取り込み依頼より後（Jetstream は botたんが
   *   書いた後のイベントを配れている）。
   * どちらかを満たさなければ `all`。
   *
   * 以前（#398）は「botたん以外の commit を stallAfterMs 以内に受け取ったか」で見ていたため、
   * Nagi の利用者が書かない夜間〜早朝に `all` へ倒れ、上流の不調でも indexer の障害として
   * 表示していた（2026-12-23、#402）。
   */
  stallScope(): StallScope | undefined {
    const now = this.now();
    let oldest: number | undefined;
    for (const expected of this.pending.values())
      if (expected.strikes > 0 || expected.deadline <= now)
        oldest = oldest === undefined ? expected.since : Math.min(oldest, expected.since);
    if (oldest === undefined) return undefined;
    const advancing =
      this.streamAdvancedAt !== undefined &&
      now - this.streamAdvancedAt <= this.options.stallAfterMs;
    const afterBotWrite = this.streamTimeUs !== undefined && this.streamTimeUs / 1_000 >= oldest;
    return advancing && afterBotWrite ? "bot-only" : "all";
  }

  snapshot(): JetstreamLagSnapshot {
    const now = this.now();
    const scope = this.stallScope();
    let oldest: number | undefined;
    for (const expected of this.pending.values())
      oldest = oldest === undefined ? expected.since : Math.min(oldest, expected.since);
    return {
      pendingBotWrites: this.pending.size,
      ...(oldest !== undefined ? { oldestPendingMs: now - oldest } : {}),
      ...(this.lastBotWriteLagMs !== undefined
        ? { lastBotWriteLagMs: this.lastBotWriteLagMs }
        : {}),
      ...(this.lastBotWriteSeenAt !== undefined
        ? { lastBotWriteSeenAt: new Date(this.lastBotWriteSeenAt).toISOString() }
        : {}),
      ...(this.lastEventAt !== undefined
        ? { lastEventAt: new Date(this.lastEventAt).toISOString() }
        : {}),
      ...(this.streamTimeUs !== undefined
        ? { streamTimeAt: new Date(this.streamTimeUs / 1_000).toISOString() }
        : {}),
      ...(this.streamAdvancedAt !== undefined
        ? { streamAdvancedAt: new Date(this.streamAdvancedAt).toISOString() }
        : {}),
      ...(this.lastOtherEventAt !== undefined
        ? { lastOtherEventAt: new Date(this.lastOtherEventAt).toISOString() }
        : {}),
      ...(scope ? { stallScope: scope } : {}),
      botWriteConfirmed: this.botWritesArrived > 0,
      startedAt: new Date(this.startedAt).toISOString(),
    };
  }

  private pruneSeen(now: number): void {
    for (const [seenKey, at] of this.recentlySeen) {
      if (now - at <= RECENT_SEEN_MS) break;
      this.recentlySeen.delete(seenKey);
    }
  }
}
