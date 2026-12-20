import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import {
  explainEmoji,
  isEmojiExplainRouteLocal,
} from "@bsky-affirmative-bot/bot-brain/emoji-explain";
import { isOllamaConfigured } from "@bsky-affirmative-bot/bot-brain/ollama-chat";
import {
  createEmbeddingRetryBackoff,
  db,
  nagiEmojis,
} from "@bsky-affirmative-bot/database";
import { and, desc, eq, sql } from "drizzle-orm";
import { suggestableEmoji } from "../services/emoji.js";
import { loadEmojiImage } from "./emojiCaptionWorker.js";

/**
 * カスタム絵文字の解説（botたんのひとこと、日英）を書く（nagi_client #480）。
 *
 * 対象は判定が allow の絵文字だけ（suggestableEmoji）。判定待ち・label・reject・成人向け・
 * 全体非表示には書かない。EmojiCaptionWorker の読み取り（search_text）を材料にするので、
 * 読み取りが今の画像について済んだものから拾う。新しい絵文字は判定と読み取りが終わり次第
 * 次の tick で拾われ、既存の絵文字は新しい順に埋まっていく。
 *
 * ジョブ表は持たず `explanation_cid IS DISTINCT FROM cid` を拾う（EmojiCaptionWorker と同じ方式）。
 * 共有の Ollama を叩くので1件ずつ直列にし、1 tick を短く切って返信生成が割り込めるようにする。
 */
const BATCH_SIZE = 2;
const INTERVAL_MS = 15_000;

const backoff = createEmbeddingRetryBackoff();

export async function explainPendingEmojis(): Promise<number> {
  const rows = await db
    .select({
      uri: nagiEmojis.uri,
      cid: nagiEmojis.cid,
      did: nagiEmojis.did,
      name: nagiEmojis.name,
      alt: nagiEmojis.alt,
      formats: nagiEmojis.formats,
      searchText: nagiEmojis.searchText,
    })
    .from(nagiEmojis)
    .where(
      and(
        suggestableEmoji,
        eq(nagiEmojis.searchTextCid, nagiEmojis.cid),
        sql`${nagiEmojis.explanationCid} is distinct from ${nagiEmojis.cid}`,
      ),
    )
    .orderBy(desc(nagiEmojis.indexedAt))
    .limit(BATCH_SIZE + backoff.size());

  let done = 0;
  for (const row of rows.filter((r) => !backoff.blocked(r.uri)).slice(0, BATCH_SIZE)) {
    try {
      const explanation = await explainEmoji({
        name: row.name,
        alt: row.alt,
        searchText: row.searchText,
        image: await loadEmojiImage(row),
      });
      await db
        .update(nagiEmojis)
        .set({
          explanationJa: explanation.ja,
          explanationEn: explanation.en,
          explanationCid: row.cid,
        })
        // 書いている間に画像が差し替わっていたら書かない（次の回に新しい cid で書き直す）。
        .where(and(eq(nagiEmojis.uri, row.uri), eq(nagiEmojis.cid, row.cid)));
      backoff.succeed(row.uri);
      done++;
    } catch (error) {
      backoff.fail(row.uri);
      console.warn(
        "[WARN][EMOJI_EXPLAIN] failed",
        row.uri,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return done;
}

/** Ollama 未設定、またはルートがローカルでなければ起動しない。 */
export function startEmojiExplainWorker(): NodeJS.Timeout | undefined {
  if (!isOllamaConfigured() || !isEmojiExplainRouteLocal()) {
    console.info("[EMOJI_EXPLAIN] disabled (local Ollama route is not configured)");
    return undefined;
  }
  const timer = startWorkerLoop({
    name: "EMOJI_EXPLAIN",
    intervalMs: INTERVAL_MS,
    immediate: true,
    tick: () => explainPendingEmojis(),
  });
  timer.unref();
  return timer;
}
