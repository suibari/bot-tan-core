import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import {
  describeFinding,
  EmojiSearchQuotaError,
  explainEmoji,
  gatewayEmojiOriginSearch,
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
import { loadEmojiContext } from "../services/emojiExplanationContext.js";
import { explanationWriteSet, hasCurrentExplanation } from "../services/emojiExplanationSource.js";
import {
  explanationOnHold,
  holdExplanation,
  positiveInt,
  recordExplanationFailure,
  recordInterruptedSearches,
  regenerationNotes,
  SEARCHES_PER_ATTEMPT,
  searchesExhausted,
  totalSearchBudget,
} from "../services/emojiExplanationReview.js";
import {
  notifyEmojiExplanationFailed,
  notifyEmojiExplanationHeld,
  notifyEmojiExplanationRegenerated,
} from "../services/moderation/notify.js";
import { loadEmojiImage } from "./emojiCaptionWorker.js";

/**
 * カスタム絵文字の解説（意味・使う場面・確信のある元ネタ・botたんのひとこと、日英）を書く（nagi_client #480）。
 *
 * 対象は判定が allow の絵文字だけ（suggestableEmoji）。判定待ち・label・reject・成人向け・
 * 全体非表示には書かない。EmojiCaptionWorker の読み取り（search_text）を材料にするので、
 * 読み取りが今の画像について済んだものから拾う。新しい絵文字は判定と読み取りが終わり次第
 * 次の tick で拾われ、既存の絵文字は新しい順に埋まっていく。
 *
 * ジョブ表は持たず、いまの画像について公開したい解説も公開中の解説も無い絵文字を拾う
 * （hasCurrentExplanation。EmojiCaptionWorker と同じ方式）。書いた結果は「公開したい解説」に書き、
 * 正本が db のときは公開の列にも書く（services/emojiExplanationSource.ts、#385）。
 * 書き方を変えても、公開済みの解説は作り直さない。新しい書き方になるのは、まだ書いていない
 * 絵文字・画像が差し替わった絵文字・運営が作り直しを選んだ絵文字だけ（2026-12-22 オーナー決定）。
 * 共有の Ollama を叩くので1件ずつ直列にし、1 tick を短く切って返信生成が割り込めるようにする。
 *
 * 作品名の裏取りに Web 検索を使う（docs/emoji-explanations.md）。検索は既定で止めてあり、
 * NAGI_EMOJI_EXPLAIN_SEARCH=gateway のときだけ起動する（オーナーの承認後に有効化する）。
 * 検索の回数は、1日の上限（NAGI_EMOJI_EXPLAIN_DAILY_SEARCHES）、DB に数える累計の上限
 * （NAGI_EMOJI_EXPLAIN_TOTAL_SEARCHES）、絵文字ごとの上限（PER_EMOJI_SEARCHES）で止める。
 * gateway 側にも呼び出し元ごとの上限がある。
 *
 * 性別・容姿・差別などに関わる語を含む解説は公開せず、運営の確認に回す
 * （services/emojiExplanationReview.ts、Discord に通知）。それ以外は自動で公開する。
 *
 * 書けないまま絵文字ごとの上限に達したら「解説なし」（failed）として残し、そのときだけ Discord に知らせる。
 * 途中の失敗・枠切れ（429）・1日や累計の上限での停止は知らせない（枠が戻れば書き直すか、上限を上げれば続く）。
 */
const BATCH_SIZE = 1;
const INTERVAL_MS = 30_000;
const DEFAULT_DAILY_SEARCHES = 20;

/** JST の日付。gateway の無料枠の日替わり（0時 JST）に合わせる。 */
const jstDay = (now = new Date()) =>
  new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);

const searchState = { day: "", used: 0, pausedUntilDay: "" };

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
      review: nagiEmojis.explanationReview,
    })
    .from(nagiEmojis)
    .where(
      and(
        suggestableEmoji,
        eq(nagiEmojis.searchTextCid, nagiEmojis.cid),
        sql`not ${hasCurrentExplanation}`,
        sql`not ${searchesExhausted()}`,
        sql`not ${explanationOnHold}`,
      ),
    )
    .orderBy(desc(nagiEmojis.indexedAt))
    .limit(BATCH_SIZE + backoff.size());

  const today = jstDay();
  if (searchState.day !== today) Object.assign(searchState, { day: today, used: 0 });
  if (searchState.pausedUntilDay && searchState.pausedUntilDay > today) return 0;
  const dailyLimit = positiveInt(process.env.NAGI_EMOJI_EXPLAIN_DAILY_SEARCHES, DEFAULT_DAILY_SEARCHES);
  // 1件で Web 検索を最大2回使うので、残りが2回を切ったら今日は止める。
  if (searchState.used + SEARCHES_PER_ATTEMPT > dailyLimit) return 0;
  if ((await totalSearchBudget()).exhausted) {
    console.info("[EMOJI_EXPLAIN] total search limit reached; stopped");
    return 0;
  }
  const search = gatewayEmojiOriginSearch();
  let done = 0;
  for (const row of rows.filter((r) => !backoff.blocked(r.uri)).slice(0, BATCH_SIZE)) {
    let searches = 0;
    const { regenerating, hint, phrase, description } = regenerationNotes(row.review, row.cid);
    try {
      const explanation = await explainEmoji(
        {
          name: row.name,
          alt: row.alt,
          searchText: row.searchText,
          image: await loadEmojiImage(row),
          context: await loadEmojiContext(row),
          ...(hint ? { hint } : {}),
          ...(phrase ? { correctPhrase: phrase } : {}),
          ...(description ? { description } : {}),
        },
        {
          search: {
            ...search,
            web: async (query) => {
              searchState.used++;
              searches++;
              try {
                return await search.web(query);
              } catch (error) {
                // 枠切れで断られた検索は上流へ出ていないので、使った回数に数えない。
                if (error instanceof EmojiSearchQuotaError) searches--;
                throw error;
              }
            },
          },
          maxWebSearches: SEARCHES_PER_ATTEMPT,
        },
      );
      if (explanation.findings.length) {
        const reasons = explanation.findings.map(describeFinding);
        const held = await holdExplanation(row.uri, {
          cid: row.cid,
          short: explanation.short,
          long: explanation.long,
          reasons,
          sources: explanation.sources,
          ...(hint ? { hint } : {}),
          ...(phrase ? { phrase } : {}),
          ...(description ? { description } : {}),
        });
        if (held) {
          console.info("[EMOJI_EXPLAIN] held for review", row.uri, reasons.join(" / "));
          await notifyEmojiExplanationHeld({
            uri: row.uri,
            name: row.name,
            cid: row.cid,
            short: explanation.short,
            long: explanation.long,
            reasons,
            hint,
            phrase,
            described: Boolean(description),
          });
        }
        backoff.succeed(row.uri);
        continue;
      }
      const published = await db
        .update(nagiEmojis)
        .set({
          ...explanationWriteSet({
            short: explanation.short,
            long: explanation.long,
            cid: row.cid,
            // botたんの PDS の解説レコードの createdAt（書いた時刻、#384）。
            writtenAt: new Date(),
          }),
          explanationSources: explanation.sources,
        })
        // 書いている間に画像が差し替わっていたら書かない（次の回に新しい cid で書き直す）。
        .where(and(eq(nagiEmojis.uri, row.uri), eq(nagiEmojis.cid, row.cid)))
        .returning({ uri: nagiEmojis.uri });
      backoff.succeed(row.uri);
      done++;
      // 運営が選んだ作り直しは、書けた文を知らせる（ヒントが効いたかを Discord で見て、続けて直せる）。
      if (regenerating && published.length)
        await notifyEmojiExplanationRegenerated({
          uri: row.uri,
          name: row.name,
          cid: row.cid,
          short: explanation.short,
          long: explanation.long,
          hint,
          phrase,
          described: Boolean(description),
          works: explanation.sources.origin.works.map((work) => work.ja),
        });
    } catch (error) {
      if (error instanceof EmojiSearchQuotaError) {
        // 無料枠が切れた・gateway の上限に達した。今日は止め、明日の0時（JST）から再開する。
        searchState.pausedUntilDay = jstDay(new Date(Date.now() + 24 * 3_600_000));
        console.info("[EMOJI_EXPLAIN] search quota exhausted; paused until tomorrow");
        if (searches > 0) await recordInterruptedSearches(row.uri, searches);
        searches = 0;
        return done;
      }
      // 検索や Ollama の失敗では保存しない（根拠なしで書かない）。後で再試行する。
      backoff.fail(row.uri);
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      console.warn("[WARN][EMOJI_EXPLAIN] failed", row.uri, reason);
      const failure = await recordExplanationFailure(row.uri, {
        cid: row.cid,
        searches,
        reason,
        ...(hint ? { hint } : {}),
        ...(phrase ? { phrase } : {}),
        ...(description ? { description } : {}),
      });
      searches = 0;
      if (failure) {
        // もう自動では書き直さない（最終失敗）。作り直しを選べるように、このときだけ知らせる。
        backoff.succeed(row.uri);
        console.info("[EMOJI_EXPLAIN] gave up (no explanation)", row.uri);
        await notifyEmojiExplanationFailed({
          uri: row.uri,
          name: row.name,
          cid: row.cid,
          heldAt: failure.heldAt,
          reason,
          regenerating,
          hint,
          phrase,
          described: Boolean(description),
        });
      }
    } finally {
      if (searches > 0) {
        await db
          .update(nagiEmojis)
          .set({ explanationSearches: sql`coalesce(${nagiEmojis.explanationSearches}, 0) + ${searches}` })
          .where(eq(nagiEmojis.uri, row.uri));
      }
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
  if (process.env.NAGI_EMOJI_EXPLAIN_SEARCH?.trim() !== "gateway") {
    console.info("[EMOJI_EXPLAIN] disabled (NAGI_EMOJI_EXPLAIN_SEARCH is not gateway)");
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
