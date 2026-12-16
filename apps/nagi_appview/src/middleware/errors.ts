import type { ErrorRequestHandler, RequestHandler } from "express";
export class ApiError extends Error {
  constructor(
    public status: number,
    public error: string,
    message: string,
    /** 429 のとき、送り直してよくなるまでの秒数。`Retry-After` ヘッダーと本文の両方で返す。 */
    public retryAfterSeconds?: number,
    /** 応答の JSON に足す項目。`error`・`message`・`retryAfterSeconds` は上書きできない。 */
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/**
 * 残りミリ秒を `Retry-After` の秒数にする。切り上げて、最低1秒。
 * 0 を返すと「すぐ送り直してよい」と読まれ、枠が明ける前の再試行を招く。
 */
export const retryAfterSeconds = (remainingMs: number): number =>
  Math.max(1, Math.ceil(remainingMs / 1000));

/** 429 はすべてこれで返す（機能側の回数制限も middleware/rateLimit.ts の枠も）。待つ秒数を必ず付ける。 */
export const rateLimitedError = (
  error: string,
  message: string,
  remainingMs: number,
) => new ApiError(429, error, message, retryAfterSeconds(remainingMs));

export const notFound: RequestHandler = (_req, _res, next) =>
  next(new ApiError(404, "not_found", "Endpoint not found"));
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const status = err instanceof ApiError ? err.status : 500;
  const error = err instanceof ApiError ? err.error : "upstream_unavailable";
  if (status === 500) console.error(err);
  if (err instanceof ApiError && err.retryAfterSeconds !== undefined)
    res.set("Retry-After", String(err.retryAfterSeconds));
  res
    .status(status)
    .json({
      ...(err instanceof ApiError && status !== 500 ? err.details : undefined),
      error,
      message: status === 500 ? "Service temporarily unavailable" : err.message,
      // PDS の中継など、ヘッダーがブラウザまで届かない経路でも待つ秒数を読めるようにする。
      ...(err instanceof ApiError && err.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: err.retryAfterSeconds }
        : undefined),
    });
};
