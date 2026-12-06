import { setTimeout as sleep } from "node:timers/promises";
import { withMoodSongApiCall } from "../moodSongRequest.js";

const LASTFM_API_URL = "https://ws.audioscrobbler.com/2.0/";
// https://www.last.fm/api/tos §4.4 は数値上限を公開していない。
// 同一IPの別botにも余裕を残すため、各プロセスで最大1件/秒に抑える。
// 全メソッド共通の運用値であり、Last.fmが保証する上限ではない。
const REQUEST_INTERVAL_MS = 1_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
/** 恒常エラー後に送信を止める既定の期間。 */
export const DEFAULT_LASTFM_CIRCUIT_COOLDOWN_MS = 6 * 60 * 60 * 1_000;
/**
 * 待っても直らないエラー。10: キーが無効、26: キーの停止、33: Pro が必要。
 * 2026-12-01 から 403 / error 33 が続き、1日1万行超の WARN を出していた（#262）。
 */
const PERSISTENT_API_ERRORS = new Set([10, 26, 33]);

type ApiBody = { error?: number; message?: string };

export class LastFmRateLimitError extends Error {
  constructor(readonly retryAt: number) {
    super("Last.fm rate limited; requests temporarily suspended");
    this.name = "LastFmRateLimitError";
  }
}

/** 遮断中に投げる。遮断の開始は requester が1行だけ記録するので、受け手はログを出さなくてよい。 */
export class LastFmUnavailableError extends Error {
  constructor(readonly retryAt: number, readonly reason: string) {
    super(`Last.fm unavailable (${reason}); requests suspended until ${new Date(retryAt).toISOString()}`);
    this.name = "LastFmUnavailableError";
  }
}

export function lastFmCircuitCooldownMs(
  raw = process.env.LASTFM_CIRCUIT_COOLDOWN_MS,
  warn: (message: string) => void = console.warn,
) {
  if (raw === undefined || raw.trim() === "") return DEFAULT_LASTFM_CIRCUIT_COOLDOWN_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 60_000 || parsed > 7 * 24 * 60 * 60 * 1_000) {
    warn(`[WARN][MOOD_SONG_API] invalid_lastfm_circuit_cooldown=${raw} default_ms=${DEFAULT_LASTFM_CIRCUIT_COOLDOWN_MS}`);
    return DEFAULT_LASTFM_CIRCUIT_COOLDOWN_MS;
  }
  return parsed;
}

/** プロセス内で全APIキー・全メソッドの送信を直列化する（制限はIP単位）。 */
export function createLastFmRequester(deps: {
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  circuitCooldownMs?: number;
  info?: (message: string) => void;
  warn?: (message: string) => void;
} = {}) {
  const now = deps.now ?? Date.now;
  const wait = deps.sleep ?? sleep;
  const info = deps.info ?? console.log;
  const warn = deps.warn ?? console.warn;
  let tail: Promise<unknown> = Promise.resolve();
  let nextRequestAt = 0;
  let blockedUntil = 0;
  // 恒常エラーの遮断。429 の短い待機とは分けて、開始と解除を1行ずつ記録する。
  let circuit: { until: number; reason: string } | null = null;
  const inFlight = new Map<string, Promise<ApiBody>>();

  /** 遮断中なら例外を投げる。期限切れなら解除を記録し、次の通信を試させる。 */
  const checkCircuit = () => {
    if (!circuit) return;
    if (now() < circuit.until) throw new LastFmUnavailableError(circuit.until, circuit.reason);
    info(`[INFO][MOOD_SONG_API] service=lastfm circuit=closed reason=${circuit.reason}`);
    circuit = null;
  };
  const openCircuit = (reason: string) => {
    const until = now() + (deps.circuitCooldownMs ?? lastFmCircuitCooldownMs());
    circuit = { until, reason };
    warn(`[WARN][MOOD_SONG_API] service=lastfm circuit=open until=${new Date(until).toISOString()} reason=${reason}`);
    return new LastFmUnavailableError(until, reason);
  };

  const request = function request<T extends ApiBody>(params: URLSearchParams, fetchImpl: typeof fetch): Promise<T> {
    const key = params.toString();
    const pending = inFlight.get(key);
    if (pending) return pending as Promise<T>;
    const result = tail.then(async () => {
      checkCircuit();
      if (now() < blockedUntil) throw new LastFmRateLimitError(blockedUntil);
      const delay = nextRequestAt - now();
      if (delay > 0) await wait(delay);
      checkCircuit();
      if (now() < blockedUntil) throw new LastFmRateLimitError(blockedUntil);
      nextRequestAt = now() + REQUEST_INTERVAL_MS;
      // キュー待ちは外部通信のタイムアウトに含めない。
      return withMoodSongApiCall("lastfm", params.get("method") ?? "unknown", async (signal) => {
        const response = await fetchImpl(`${LASTFM_API_URL}?${params}`, {
          headers: { "User-Agent": "bot-tan-core/lastfm-mood-song" }, signal,
        });
        const suspend = () => {
          const retryAfter = response.headers.get("retry-after");
          const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
          const retryAt = Number.isFinite(seconds)
            ? now() + Math.max(0, seconds) * 1_000
            : Date.parse(retryAfter ?? "");
          blockedUntil = Math.max(now() + RATE_LIMIT_COOLDOWN_MS, Number.isFinite(retryAt) ? retryAt : 0);
          return new LastFmRateLimitError(blockedUntil);
        };
        if (response.status === 429) {
          const error = suspend();
          await response.body?.cancel();
          throw error;
        }
        if (response.status === 403) {
          await response.body?.cancel();
          throw openCircuit("http_403");
        }
        if (!response.ok) throw new Error(`Last.fm HTTP ${response.status}`);
        const body = await response.json() as T;
        if (body.error === 29) throw suspend();
        if (body.error && PERSISTENT_API_ERRORS.has(body.error)) throw openCircuit(`api_${body.error}`);
        if (body.error) throw new Error(`Last.fm API ${body.error}: ${body.message ?? "unknown error"}`);
        return body;
      });
    });
    inFlight.set(key, result);
    tail = result.then(() => undefined, () => undefined);
    void tail.then(() => inFlight.delete(key));
    return result;
  };
  /** 恒常エラーの遮断中・429 の待機中でなければ true。 */
  const isAvailable = () => (!circuit || now() >= circuit.until) && now() >= blockedUntil;
  return Object.assign(request, { isAvailable });
}

const productionRequester = createLastFmRequester();

/** 本番の requester が通信できる状態か。遮断中は候補探索ごと飛ばすために使う。 */
export function isLastFmAvailable(): boolean {
  return productionRequester.isAvailable();
}

/** 遮断による失敗か。遮断の開始は1行記録済みなので、受け手は WARN を出さない。 */
export function isLastFmUnavailableError(error: unknown): error is LastFmUnavailableError {
  return error instanceof LastFmUnavailableError;
}
const injectedRequesters = new WeakMap<typeof fetch, ReturnType<typeof createLastFmRequester>>();

export function requestLastFm<T extends ApiBody>(params: URLSearchParams, fetchImpl?: typeof fetch): Promise<T> {
  if (!fetchImpl) return productionRequester<T>(params, fetch);
  // テスト用transport同士は状態を共有しない。同じtransportには本番と同じ制御を適用する。
  let request = injectedRequesters.get(fetchImpl);
  if (!request) {
    request = createLastFmRequester();
    injectedRequesters.set(fetchImpl, request);
  }
  return request<T>(params, fetchImpl);
}

/** 遮断による失敗は開始時に1行記録済みなので、それ以外の失敗だけを WARN に出す。 */
export function warnUnlessLastFmUnavailable(
  message: string,
  error: unknown,
  warn: (message: string, error: unknown) => void = console.warn,
): void {
  if (!isLastFmUnavailableError(error)) warn(message, error);
}
