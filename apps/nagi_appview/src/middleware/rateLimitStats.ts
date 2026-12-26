import { createHmac, randomBytes } from "node:crypto";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";

/** どの枠で 429 になったか（createXrpcRateLimits）。 */
export type RateLimitBucket = "general" | "emoji_read" | "auth_failure";

export type RateLimitedRequest = {
  bucket: RateLimitBucket;
  /** 数えたキー（DID か IP）。ログには出さず、匿名化した ID にだけ使う。 */
  key: string;
  /** 検証した DID で数えたか。false は IP で数えたもの。 */
  verified: boolean;
  /** `/xrpc` の下の path（`/<nsid>`）。 */
  path: string;
};

type ViewerCount = {
  verified: boolean;
  count: number;
  endpoints: Map<string, number>;
};

/** 1件目の 429 からこの時間ぶんをまとめて1行にする。 */
const WINDOW_MS = 10 * 60_000;
/** 1行に載せる利用者の数。多い順。 */
const TOP_VIEWERS = 10;
/** 利用者別に覚える上限。IP を変えながら叩かれてもメモリを使い切らないようにする。 */
const MAX_VIEWERS = 1_000;

const knownEndpoints = new Set<string>(Object.values(NAGI));
/** 知らない path は送る側が好きに作れるので、そのままログへ出さない。 */
const endpointOf = (path: string) => {
  const nsid = path.slice(1);
  return knownEndpoints.has(nsid) ? nsid : "other";
};

const increment = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);
const sorted = (counts: Map<string, number>) =>
  Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]));

/**
 * `/xrpc` の 429 を、匿名化した利用者別・エンドポイント別に数えてログに残す（#314）。
 *
 * 特定の数人が枠に当たっているのか、広く当たっているのかを見分けるためのもの。
 *
 * - DID も IP も出さない。ID は起動ごとに捨てる乱数の鍵で作った HMAC なので、DID の一覧と
 *   突き合わせても元に戻せない。代わりに、再起動の前後や API プロセスの間では
 *   同じ人でも ID が変わる。
 * - 1件ごとには書かず、まとめて1行にする。叩かれ続けてもログは増えない。429 が無ければ何も出さない。
 */
export class RateLimitStats {
  private readonly secret = randomBytes(32);
  private readonly viewers = new Map<string, ViewerCount>();
  private readonly buckets = new Map<string, number>();
  private readonly endpoints = new Map<string, number>();
  private total = 0;
  /** MAX_VIEWERS を超えて、利用者別には数えなかった 429 の件数。 */
  private untracked = 0;
  private startedAt = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly log: (line: string) => void = console.log,
    private readonly windowMs = WINDOW_MS,
  ) {}

  record({ bucket, key, verified, path }: RateLimitedRequest) {
    if (!this.timer) {
      this.startedAt = Date.now();
      this.timer = setTimeout(() => this.flush(), this.windowMs);
      this.timer.unref();
    }
    const endpoint = endpointOf(path);
    this.total++;
    increment(this.buckets, bucket);
    increment(this.endpoints, endpoint);
    const id = createHmac("sha256", this.secret).update(key).digest("hex").slice(0, 12);
    let viewer = this.viewers.get(id);
    if (!viewer) {
      if (this.viewers.size >= MAX_VIEWERS) {
        this.untracked++;
        return;
      }
      viewer = { verified, count: 0, endpoints: new Map() };
      this.viewers.set(id, viewer);
    }
    viewer.count++;
    increment(viewer.endpoints, endpoint);
  }

  /** 溜まっている分を書き出して数え直す。停止時にも呼ぶ。 */
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.total === 0) return;
    const all = [...this.viewers];
    const verifiedViewers = all.filter(([, viewer]) => viewer.verified).length;
    this.log(
      `[INFO][RATE_LIMIT] ${JSON.stringify({
        seconds: Math.round((Date.now() - this.startedAt) / 1000),
        total: this.total,
        verifiedViewers,
        ipViewers: all.length - verifiedViewers,
        ...(this.untracked ? { untracked: this.untracked } : {}),
        buckets: sorted(this.buckets),
        endpoints: sorted(this.endpoints),
        top: all
          .sort((a, b) => b[1].count - a[1].count)
          .slice(0, TOP_VIEWERS)
          .map(([id, viewer]) => ({
            viewer: id,
            by: viewer.verified ? "did" : "ip",
            count: viewer.count,
            endpoints: sorted(viewer.endpoints),
          })),
      })}`,
    );
    this.viewers.clear();
    this.buckets.clear();
    this.endpoints.clear();
    this.total = 0;
    this.untracked = 0;
  }
}

/** このプロセスの `/xrpc` の集計。 */
export const xrpcRateLimitStats = new RateLimitStats();
