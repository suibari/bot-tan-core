import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import { isOllamaConfigured } from "@bsky-affirmative-bot/bot-brain/ollama-chat";
import {
  isPostMoodRouteLocal,
  scorePostMood,
} from "@bsky-affirmative-bot/bot-brain/post-mood";
import {
  BLUESKY_MOOD_INTERVAL_MS,
  runBlueskyMoodImportTick,
} from "../services/blueskyMoodImport.js";

/**
 * Bluesky 過去投稿の感情グラフ取り込み（nagi_client#365）のワーカー。indexer だけで回す。
 *
 * 即時起動の口は持たない。取得は次の tick（最大60秒後）に始まり、300件の採点に約15分かかるので、
 * 最初の60秒を詰めても体感は変わらない（AGENTS.md「間隔の決め方」）。
 */
export function startBlueskyMoodImportWorker(): NodeJS.Timeout | undefined {
  if (!isOllamaConfigured()) {
    console.warn("[nagi-bluesky-mood] Ollama is not configured; Bluesky mood imports are not processed");
    return undefined;
  }
  if (!isPostMoodRouteLocal()) {
    // 本人しか見ない値なので外へは出さない（NagiPostMoodWorker と同じ）。
    console.warn(
      "[nagi-bluesky-mood] AI_ROUTE_NAGI_POST_MOOD is not a local Ollama route; Bluesky mood imports are not processed",
    );
    return undefined;
  }
  return startWorkerLoop({
    name: "BLUESKY_MOOD_IMPORT",
    intervalMs: BLUESKY_MOOD_INTERVAL_MS,
    tick: () => runBlueskyMoodImportTick({ score: scorePostMood }),
  });
}
