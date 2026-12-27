import type { WrappedPreviewGenerationView } from "@bsky-affirmative-bot/nagi-lexicon";
import type { WrappedBuzzword } from "@bsky-affirmative-bot/shared-configs";

/**
 * 運営者のふりかえりプレビューの総評・流行語大賞（docs/seasonal-preview.md）。
 *
 * 生成とメモリのキャッシュは nagi_bot_server（1本だけ）が持つ。AppView の API は2本あるので、ここで
 * 覚えると生成が二重に走り、作り直しの結果が片方にしか載らない。ここは状態を聞くだけで、何も保存しない。
 * bot server は生成の完了を待たずに返すので、短いタイムアウトで聞き、届かなければ「失敗」として集計だけを出す
 * （クライアントはポーリングを止める。開き直すと bot server がまだ覚えていなければ作り始める）。
 */
export type WrappedPreviewGeneration = WrappedPreviewGenerationView & {
  review?: string;
  reviewLang?: "ja" | "en";
  buzzwords?: WrappedBuzzword[];
};

const TIMEOUT_MS = 3_000;

export async function fetchWrappedPreviewGeneration(input: {
  did: string;
  year: number;
  refresh: boolean;
}): Promise<WrappedPreviewGeneration> {
  try {
    const base = process.env.NAGI_BOT_SERVER_URL || "http://127.0.0.1:3003";
    const response = await fetch(`${base}/wrapped/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ did: input.did, year: input.year, refresh: input.refresh }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return parseGeneration(await response.json());
  } catch (error) {
    console.warn(
      "[WARN][WRAPPED_PREVIEW] generation status unavailable:",
      error instanceof Error ? error.message : String(error),
    );
    return { state: "failed" };
  }
}

function parseGeneration(value: unknown): WrappedPreviewGeneration {
  const body = (value ?? {}) as Record<string, unknown>;
  const state = body.state === "generating" || body.state === "ready" ? body.state : "failed";
  const generatedAt = typeof body.generatedAt === "string" && !Number.isNaN(Date.parse(body.generatedAt))
    ? body.generatedAt
    : undefined;
  const buzzwords = Array.isArray(body.buzzwords) ? (body.buzzwords as WrappedBuzzword[]) : undefined;
  return {
    state,
    ...(generatedAt ? { generatedAt } : {}),
    ...(typeof body.review === "string" && body.review ? { review: body.review } : {}),
    ...(body.reviewLang === "ja" || body.reviewLang === "en" ? { reviewLang: body.reviewLang } : {}),
    ...(buzzwords ? { buzzwords } : {}),
  };
}
