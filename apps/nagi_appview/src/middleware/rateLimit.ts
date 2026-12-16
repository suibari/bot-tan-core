import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import type { RequestHandler } from "express";
import {
  rateLimit,
  ipKeyGenerator,
  MemoryStore,
  type ClientRateLimitInfo,
  type Options,
  type Store,
} from "express-rate-limit";
import { rateLimitedError } from "./errors.js";
import type { RateLimitBucket, RateLimitedRequest } from "./rateLimitStats.js";

type LimiterOptions = Partial<Options>;

/**
 * 枠を超えたときの応答。既定の英文テキストではなく、機能側の 429 と同じ形の JSON にして、
 * 待つ秒数を本文にも入れる（errorHandler）。
 *
 * コードは機能側の `rate_limited` と分ける。クライアントは `rate_limited` を
 * 「その機能の回数制限」と読んで、専用の文言を出すことがある。
 */
const rejectLimited: Options["handler"] = (req, _res, next, used) => {
  const info = (req as unknown as Record<string, ClientRateLimitInfo | undefined>)[
    used.requestPropertyName
  ];
  const remainingMs = info?.resetTime
    ? info.resetTime.getTime() - Date.now()
    : used.windowMs;
  (next as (error: unknown) => void)(
    rateLimitedError(
      "RateLimitExceeded",
      "Too many requests, please try again later.",
      remainingMs,
    ),
  );
};

/**
 * AppView のレート制限はすべてここで作る。
 *
 * `enabled=false`（開発環境）のときは数えずに素通しする。開発ではホットリロードと
 * 画面の作り直しで同じ API を短時間に何度も叩くので、本番用の枠ではすぐ 429 になり、
 * 「429 で絵文字が出ない」が本物の不具合と見分けられなくなる。
 */
export function createRateLimit(
  enabled: boolean,
  options: LimiterOptions,
) {
  const { skip, ...rest } = options;
  return rateLimit({
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: rejectLimited,
    ...rest,
    skip: (req, res) => (!enabled ? true : skip ? skip(req, res) : false),
  });
}

// express-rate-limit が持つ express の型と、アプリ側の型の版がずれるので構造で受ける。
type RateLimitRequest = {
  ip?: string;
  path: string;
  header(name: string): string | undefined;
};
const asRequest = (req: unknown) => req as RateLimitRequest;

const ipKey = (req: unknown) => ipKeyGenerator(asRequest(req).ip ?? "");
const hasBearer = (req: unknown) =>
  /^Bearer .+$/i.test(asRequest(req).header("authorization") ?? "");

/**
 * 検証済みの閲覧者キー。identifyViewer が置く。
 *
 * atproto-proxy 経由の authed リクエストは送信元 IP がユーザの PDS になり、IP キーだと
 * 同一 PDS 配下の全ユーザが 1 バケットを共有してしまう。そこで Bearer（PDS 発行の
 * service auth JWT）を**検証できたときだけ** iss（=ユーザ DID）をキーにする。
 * 未検証の iss をキーにすると、偽 JWT の iss を毎回変えるだけで枠から抜けられる。
 */
const verifiedKeys = new WeakMap<object, string>();

export const viewerKey = (req: unknown): string =>
  verifiedKeys.get(req as object) ?? ipKey(req);

/**
 * DID ごとに数えてよい iss か。did:web は自分のドメイン（サブドメインはいくらでも作れる）で
 * 鍵ごと用意でき、検証を通る DID を無限に作れるので IP で数える。did:plc は作るたびに
 * PLC への登録が要る。
 */
const countsPerDid = (did: string) => did.startsWith("did:plc:");

/**
 * 検証に失敗した Bearer の回数を IP ごとに持つ store。
 *
 * Bearer 付きのリクエストはゲートを通った時点で失敗として仮に数え（increment）、
 * identifyViewer が検証の成功を見たら1つ戻す（refund）。失敗ならそのまま失敗の記録になる。
 *
 * 検証が終わってから数える形だと、同じ IP から偽の Bearer を同時に何本も送ったとき、
 * どれも「失敗0件」の時点でゲートを抜けて検証（＝偽 DID の外部解決）へ進んでしまう。
 * 先に数えておけば、同時に来た分も枠に入る。正当な Bearer は返金されるので、同じ IP
 * （PDS）からいくら来ても枠は食わない。
 */
class AuthFailureStore implements Store {
  private readonly inner = new MemoryStore();
  localKeys = true;
  init(options: Options) {
    this.inner.init(options);
  }
  async get(key: string) {
    return this.inner.get(key);
  }
  async increment(key: string): Promise<ClientRateLimitInfo> {
    const info = await this.inner.increment(key);
    // MemoryStore は窓が替わると同じ Date を書き換えるので、数えた時点の窓を写しで渡す。
    // refund はこれを見て、別の窓の数を減らさないようにする。
    return {
      totalHits: info.totalHits,
      resetTime: info.resetTime && new Date(info.resetTime.getTime()),
    };
  }
  async decrement(key: string) {
    await this.inner.decrement(key);
  }
  async resetKey(key: string) {
    await this.inner.resetKey(key);
  }
  /** ゲートで仮に数えた分を、検証が通ったので戻す。数えた窓が終わっていれば何もしない。 */
  async refund(key: string, chargedWindow: Date | undefined) {
    const current = await this.inner.get(key);
    if (!current?.resetTime || !chargedWindow) return;
    if (current.resetTime.getTime() !== chargedWindow.getTime()) return;
    await this.inner.decrement(key);
  }
}

/** ゲートが数えた結果を置く req のプロパティ。後ろの枠の `rateLimit` と混ざらないよう分ける。 */
const AUTH_FAILURE_INFO = "authFailureRateLimit";

export type XrpcRateLimitOptions = {
  enabled: boolean;
  /** Bearer をこのリクエストの lxm で検証し、iss を返す。Bearer が無ければ undefined。 */
  verify: (req: RateLimitRequest) => Promise<string> | undefined;
  /** API 全体の枠のうち、検証した DID ごとに数える分（1分あたり）。 */
  limit: number;
  /** API 全体の枠のうち、IP ごとに数える分（未ログイン、検証を通らない Bearer、did:web）。 */
  guestLimit: number;
  /** 絵文字の読み取りの枠（isEmojiReadRequest）。 */
  emojiReadLimit: number;
  /** 検証に失敗した Bearer の枠（IP ごと・1分あたり）。超えると検証せずに 429。 */
  authFailureLimit: number;
  /** 429 を返すたびに呼ぶ（集計用、rateLimitStats.ts）。 */
  onLimited?: (request: RateLimitedRequest) => void;
};

/**
 * `/xrpc` の前に置くレート制限一式。
 *
 * 1. Bearer 付きのリクエストを IP ごとに失敗として仮に数え、枠を超えていたら検証せずに
 *    429。偽の iss を変えながら送ると、検証のたびにその DID を外へ解決しに行くため、
 *    ここで止める。同時に送られた分も、この時点で数に入る。
 * 2. Bearer を検証し、通れば DID、通らなければ IP をキーにする。通ったら 1 で数えた分を
 *    戻し、通らなければそのまま失敗として残す。
 *    401 にするかはルートの optional/requiredServiceAuth が決める。検証結果は
 *    verifyServiceAuth がリクエストごとに覚えるので、ルート側で DID 解決をやり直さない。
 * 3. 絵文字の読み取りと API 全体の枠を、2 のキーで数える。API 全体の枠は、DID で
 *    数えるときと IP で数えるときで上限が違う（limit / guestLimit）。
 */
export function createXrpcRateLimits(
  options: XrpcRateLimitOptions,
): RequestHandler[] {
  const { enabled } = options;
  const limitedHandler =
    (bucket: RateLimitBucket): Options["handler"] =>
    (req, res, next, used) => {
      options.onLimited?.({
        bucket,
        key: viewerKey(req),
        verified: verifiedKeys.has(req),
        path: asRequest(req).path,
      });
      rejectLimited(req, res, next, used);
    };
  const failures = new AuthFailureStore();
  const authFailureGate = createRateLimit(enabled, {
    windowMs: 60_000,
    limit: options.authFailureLimit,
    keyGenerator: ipKey,
    store: failures,
    requestPropertyName: AUTH_FAILURE_INFO,
    skip: (req) => !hasBearer(req),
    handler: limitedHandler("auth_failure"),
  });
  const identifyViewer: RequestHandler = async (req, _res, next) => {
    // 開発環境では数えないので、検証もルート側に任せる。
    const verifying = enabled ? options.verify(asRequest(req)) : undefined;
    if (!verifying) return next();
    try {
      const did = await verifying;
      if (countsPerDid(did)) verifiedKeys.set(req, did);
      // 失敗はゲートで仮に数えてあるので、通ったときだけ戻す（失敗側では何もしない）。
      const charged = (req as unknown as Record<string, ClientRateLimitInfo | undefined>)[
        AUTH_FAILURE_INFO
      ];
      await failures.refund(ipKey(req), charged?.resetTime);
    } catch {
      // 失敗はゲートで数えた分がそのまま記録になる。
    }
    next();
  };
  return [
    authFailureGate,
    identifyViewer,
    // 絵文字の読み取りは API 全体の枠と分ける。共有すると絵文字の多い人ほど
    // 起動直後に枠を使い切り、絵文字もタイムラインも 429 で出なくなる。
    createRateLimit(enabled, {
      windowMs: 60_000,
      limit: options.emojiReadLimit,
      keyGenerator: viewerKey,
      skip: (req) => !isEmojiReadRequest(req),
      handler: limitedHandler("emoji_read"),
    }),
    createRateLimit(enabled, {
      windowMs: 60_000,
      limit: (req) => (verifiedKeys.has(req) ? options.limit : options.guestLimit),
      keyGenerator: viewerKey,
      skip: (req) => isEmojiReadRequest(req),
      handler: limitedHandler("general"),
    }),
  ];
}

/**
 * 絵文字の読み取り（DB を引くだけのもの）。
 *
 * クライアントは起動時にお気に入り・使用履歴のカスタム絵文字を1件ずつ getEmoji で
 * 確かめ直し、ピッカーは一覧をスクロールで searchEmojis し続ける。API 全体の
 * 枠を共有すると、絵文字が多い人ほど開いた直後にタイムラインごと 429 になる。
 * 意味検索（semantic=true）は埋め込み生成で Ollama を叩くので、こちらには入れない。
 */
export function isEmojiReadRequest(request: unknown): boolean {
  // express-rate-limit が持つ express の型と、アプリ側の型の版がずれるので構造で受ける。
  const req = request as { path: string; query: Record<string, unknown> };
  if (req.path === `/${NAGI.getEmoji}`) return true;
  return req.path === `/${NAGI.searchEmojis}` && req.query.semantic !== "true";
}
