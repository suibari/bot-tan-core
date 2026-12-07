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

type LimiterOptions = Partial<Options>;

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
 * express-rate-limit から呼ばれる increment は覗くだけで数えない（失敗かどうかは検証の
 * 後でしか分からない）。実際に数えるのは identifyViewer が失敗を見たときの record。
 * こうすると、正当な Bearer がどれだけ同じ IP（PDS）から来ても枠を食わない。
 */
class AuthFailureStore implements Store {
  private readonly inner = new MemoryStore();
  private windowMs = 60_000;
  localKeys = true;
  init(options: Options) {
    this.windowMs = options.windowMs;
    this.inner.init(options);
  }
  async get(key: string) {
    return this.inner.get(key);
  }
  async increment(key: string): Promise<ClientRateLimitInfo> {
    const info = await this.inner.get(key);
    return {
      totalHits: (info?.totalHits ?? 0) + 1,
      // まだ失敗が無い IP は、数え始めたときの窓をそのまま見せる。
      resetTime: info?.resetTime ?? new Date(Date.now() + this.windowMs),
    };
  }
  async decrement() {}
  async resetKey(key: string) {
    await this.inner.resetKey(key);
  }
  record(key: string) {
    return this.inner.increment(key);
  }
}

export type XrpcRateLimitOptions = {
  enabled: boolean;
  /** Bearer をこのリクエストの lxm で検証し、iss を返す。Bearer が無ければ undefined。 */
  verify: (req: RateLimitRequest) => Promise<string> | undefined;
  /** API 全体の枠（閲覧者ごと・1分あたり）。 */
  limit: number;
  /** 絵文字の読み取りの枠（isEmojiReadRequest）。 */
  emojiReadLimit: number;
  /** 検証に失敗した Bearer の枠（IP ごと・1分あたり）。超えると検証せずに 429。 */
  authFailureLimit: number;
};

/**
 * `/xrpc` の前に置くレート制限一式。
 *
 * 1. 検証に失敗した Bearer が IP ごとの枠を超えていたら、検証せずに 429。偽の iss を
 *    変えながら送ると、検証のたびにその DID を外へ解決しに行くため、ここで止める。
 * 2. Bearer を検証し、通れば DID、通らなければ IP をキーにする（失敗は 1 の枠に数える）。
 *    401 にするかはルートの optional/requiredServiceAuth が決める。検証結果は
 *    verifyServiceAuth がリクエストごとに覚えるので、ルート側で DID 解決をやり直さない。
 * 3. 絵文字の読み取りと API 全体の枠を、2 のキーで数える。
 */
export function createXrpcRateLimits(
  options: XrpcRateLimitOptions,
): RequestHandler[] {
  const { enabled } = options;
  const failures = new AuthFailureStore();
  const authFailureGate = createRateLimit(enabled, {
    windowMs: 60_000,
    limit: options.authFailureLimit,
    keyGenerator: ipKey,
    store: failures,
    skip: (req) => !hasBearer(req),
  });
  const identifyViewer: RequestHandler = async (req, _res, next) => {
    // 開発環境では数えないので、検証もルート側に任せる。
    const verifying = enabled ? options.verify(asRequest(req)) : undefined;
    if (!verifying) return next();
    try {
      const did = await verifying;
      if (countsPerDid(did)) verifiedKeys.set(req, did);
    } catch {
      await failures.record(ipKey(req));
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
    }),
    createRateLimit(enabled, {
      windowMs: 60_000,
      limit: options.limit,
      keyGenerator: viewerKey,
      skip: (req) => isEmojiReadRequest(req),
    }),
  ];
}

/**
 * 絵文字の読み取り（DB を引くだけのもの）。
 *
 * クライアントは起動時にお気に入り・使用履歴のカスタム絵文字を1件ずつ getEmoji で
 * 確かめ直し、ピッカーは一覧をスクロールで searchEmojis し続ける。API 全体の
 * 60回/分の枠を共有すると、絵文字が多い人ほど開いた直後にタイムラインごと 429 になる。
 * 意味検索（semantic=true）は埋め込み生成で Ollama を叩くので、こちらには入れない。
 */
export function isEmojiReadRequest(request: unknown): boolean {
  // express-rate-limit が持つ express の型と、アプリ側の型の版がずれるので構造で受ける。
  const req = request as { path: string; query: Record<string, unknown> };
  if (req.path === `/${NAGI.getEmoji}`) return true;
  return req.path === `/${NAGI.searchEmojis}` && req.query.semantic !== "true";
}
