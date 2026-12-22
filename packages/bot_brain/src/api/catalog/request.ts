import { setTimeout as sleep } from "node:timers/promises";
import { bytes, LinkMetadataError } from "@bsky-affirmative-bot/nagi-linkcard";
import { withMoodSongApiCall } from "../moodSongRequest.js";

export type CatalogService = "itunes" | "deezer";

const RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_CATALOG_RESPONSE_BYTES = 1_000_000;
/** 連続で失敗したら送信を止める回数。 */
export const DEFAULT_CATALOG_CIRCUIT_THRESHOLD = 5;
/** 送信を止める既定の期間。 */
export const DEFAULT_CATALOG_CIRCUIT_COOLDOWN_MS = 30 * 60 * 1_000;

/** 429 などで一時的に待っている間に投げる。 */
export class CatalogRateLimitError extends Error {
  constructor(readonly service: CatalogService, readonly retryAt: number) {
    super(`${service} rate limited; requests suspended until ${new Date(retryAt).toISOString()}`);
    this.name = "CatalogRateLimitError";
  }
}

/** 遮断中に投げる。開始は requester が1行だけ記録するので、受け手はログを出さなくてよい。 */
export class CatalogUnavailableError extends Error {
  constructor(readonly service: CatalogService, readonly retryAt: number, readonly reason: string) {
    super(`${service} unavailable (${reason}); requests suspended until ${new Date(retryAt).toISOString()}`);
    this.name = "CatalogUnavailableError";
  }
}

export function catalogCircuitCooldownMs(
  raw = process.env.CATALOG_CIRCUIT_COOLDOWN_MS,
  warn: (message: string) => void = console.warn,
) {
  if (raw === undefined || raw.trim() === "") return DEFAULT_CATALOG_CIRCUIT_COOLDOWN_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 60_000 || parsed > MAX_COOLDOWN_MS) {
    warn(`[WARN][MOOD_SONG_API] invalid_catalog_circuit_cooldown=${raw} default_ms=${DEFAULT_CATALOG_CIRCUIT_COOLDOWN_MS}`);
    return DEFAULT_CATALOG_CIRCUIT_COOLDOWN_MS;
  }
  return parsed;
}

export interface CatalogRequesterOptions {
  service: CatalogService;
  /** 送信の開始どうしを空ける間隔。 */
  intervalMs: number;
  /** 本文が 200 でもエラーを表す API（Deezer）向け。待つべきなら "rate_limit"、失敗なら理由を返す。 */
  bodyError?: (body: unknown) => "rate_limit" | string | null;
  /** レート制限として扱う HTTP ステータス。 */
  rateLimitStatuses?: readonly number[];
  circuitThreshold?: number;
  circuitCooldownMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

/**
 * プロセス内で1サービスへの送信を直列化し、間隔を空ける。
 *
 * - 429（iTunes は 403 も）は短く待ち、その間の送信は通信せずに失敗させる。
 * - 連続 `circuitThreshold` 回の失敗で `circuitCooldownMs` の間すべて止め、開始と解除だけを1行ずつ残す。
 *   Last.fm の 403 が1日1万行超の WARN になった（#262）のと同じことを起こさないため。
 */
export function createCatalogRequester(options: CatalogRequesterOptions) {
  const { service } = options;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const info = options.info ?? console.log;
  const warn = options.warn ?? console.warn;
  const threshold = options.circuitThreshold ?? DEFAULT_CATALOG_CIRCUIT_THRESHOLD;
  const rateLimitStatuses = new Set(options.rateLimitStatuses ?? [429]);
  let tail: Promise<unknown> = Promise.resolve();
  let nextRequestAt = 0;
  let blockedUntil = 0;
  let failures = 0;
  let circuit: { until: number; reason: string } | null = null;
  const inFlight = new Map<string, Promise<unknown>>();

  const checkCircuit = () => {
    if (!circuit) return;
    if (now() < circuit.until) throw new CatalogUnavailableError(service, circuit.until, circuit.reason);
    info(`[INFO][MOOD_SONG_API] service=${service} circuit=closed reason=${circuit.reason}`);
    circuit = null;
    failures = 0;
  };
  const recordFailure = (reason: string) => {
    failures += 1;
    if (failures < threshold || circuit) return;
    const until = now() + (options.circuitCooldownMs ?? catalogCircuitCooldownMs());
    circuit = { until, reason };
    warn(`[WARN][MOOD_SONG_API] service=${service} circuit=open until=${new Date(until).toISOString()} reason=${reason}`);
  };
  const suspend = (response?: Response) => {
    const retryAfter = response?.headers.get("retry-after");
    const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
    const retryAt = Number.isFinite(seconds)
      ? now() + Math.max(0, seconds) * 1_000
      : Date.parse(retryAfter ?? "");
    const currentTime = now();
    blockedUntil = Math.min(currentTime + MAX_COOLDOWN_MS,
      Math.max(currentTime + RATE_LIMIT_COOLDOWN_MS, Number.isFinite(retryAt) ? retryAt : 0));
    return new CatalogRateLimitError(service, blockedUntil);
  };

  const request = function request<T>(operation: string, url: string, fetchImpl: typeof fetch = fetch): Promise<T> {
    const pending = inFlight.get(url);
    if (pending) return pending as Promise<T>;
    const result = tail.then(async () => {
      checkCircuit();
      if (now() < blockedUntil) throw new CatalogRateLimitError(service, blockedUntil);
      const delay = nextRequestAt - now();
      if (delay > 0) await wait(delay);
      checkCircuit();
      if (now() < blockedUntil) throw new CatalogRateLimitError(service, blockedUntil);
      nextRequestAt = now() + options.intervalMs;
      try {
        // キュー待ちは外部通信のタイムアウトに含めない。
        const body = await withMoodSongApiCall(service, operation, async (signal) => {
          const response = await fetchImpl(url, {
            headers: { "User-Agent": "bot-tan-core/mood-song", Accept: "application/json" }, signal, redirect: "error",
          });
          if (rateLimitStatuses.has(response.status)) {
            const error = suspend(response);
            await response.body?.cancel();
            throw error;
          }
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`${service} HTTP ${response.status}`);
          }
          const data = await bytes(response, MAX_CATALOG_RESPONSE_BYTES).catch((error: unknown) => {
            if (error instanceof LinkMetadataError && error.code === "response_too_large") {
              throw new Error(`${service} catalog response exceeds the byte limit`);
            }
            throw error;
          });
          let parsed: unknown;
          try {
            parsed = JSON.parse(new TextDecoder().decode(data));
          } catch {
            throw new Error(`${service} catalog response is not valid JSON`);
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`${service} catalog response must be an object`);
          }
          const bodyError = options.bodyError?.(parsed) ?? null;
          if (bodyError === "rate_limit") throw suspend();
          if (bodyError) throw new Error(`${service} API error: ${bodyError}`);
          return parsed;
        });
        failures = 0;
        return body as T;
      } catch (error) {
        if (!(error instanceof CatalogRateLimitError)) {
          recordFailure(error instanceof Error && error.message.startsWith(`${service} HTTP `)
            ? `http_${error.message.slice(`${service} HTTP `.length)}`
            : error instanceof Error && error.name === "TimeoutError" ? "timeout" : "error");
        }
        throw error;
      }
    });
    inFlight.set(url, result);
    tail = result.then(() => undefined, () => undefined);
    void tail.then(() => inFlight.delete(url));
    return result;
  };
  /** 遮断中・レート制限の待機中でなければ true。 */
  const isAvailable = () => (!circuit || now() >= circuit.until) && now() >= blockedUntil;
  return Object.assign(request, { isAvailable });
}

export type CatalogRequester = ReturnType<typeof createCatalogRequester>;

/**
 * 本番の requester と、テスト用 transport ごとの requester を出し分ける。
 * テスト用は間隔を空けず、本番や他のテストと遮断・待機の状態を共有しない。
 */
export function catalogRequesterFor(options: CatalogRequesterOptions) {
  const production = createCatalogRequester(options);
  const injected = new WeakMap<typeof fetch, CatalogRequester>();
  const forFetch = (fetchImpl?: typeof fetch): CatalogRequester => {
    if (!fetchImpl) return production;
    let requester = injected.get(fetchImpl);
    if (!requester) {
      requester = createCatalogRequester({ ...options, intervalMs: 0 });
      injected.set(fetchImpl, requester);
    }
    return requester;
  };
  return { production, forFetch };
}

/** 遮断・待機による失敗か。開始時に1行記録済みなので、受け手は WARN を出さない。 */
export function isCatalogPausedError(error: unknown): boolean {
  return error instanceof CatalogUnavailableError || error instanceof CatalogRateLimitError;
}

/** 遮断・待機による失敗以外だけを WARN に出す。 */
export function warnUnlessCatalogPaused(
  message: string,
  error: unknown,
  warn: (message: string, error: unknown) => void = console.warn,
): void {
  if (!isCatalogPausedError(error)) warn(message, error);
}
