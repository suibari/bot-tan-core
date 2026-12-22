import {
  charactersInName,
  EMOJI_CONTEXT_LIMITS,
  type EmojiContext,
} from "@bsky-affirmative-bot/bot-brain/emoji-explain";
import { db, nagiEmojis } from "@bsky-affirmative-bot/database";
import { and, desc, eq, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { suggestableEmoji } from "./emoji.js";
import { emojiUsage } from "./emojiExplanations.js";
import { escapeLike } from "./emojiSearchText.js";

/**
 * 絵文字の解説に足す材料を DB から集める（nagi_client #480）。意味の近い絵文字・同じシリーズの絵文字・使われ方の数。
 * どれも件数に上限があり（EMOJI_CONTEXT_LIMITS）、判定が allow の絵文字だけを見る。投稿の本文は使わない。
 */

/** 同じ名前の絵文字は何人もが登録しているので、上限の何倍まで見て重複を除くか。 */
const CANDIDATE_FACTOR = 3;
/** 接頭辞とみなす最短の長さ。「oh_」「no_」のような語では、関係の無い絵文字が並ぶ。 */
const MIN_PREFIX = 4;

type Target = { uri: string; name: string };

/** 同じシリーズを探す条件。キャラの絵文字は、名前のどこにキャラがいても同じシリーズとみなす。 */
export function seriesCondition(name: string): SQL | undefined {
  const flat = sql`translate(lower(${nagiEmojis.name}), '-_ ', '')`;
  const characters = charactersInName(name);
  if (characters.length) return or(...characters.map(({ id }) => sql`${flat} like ${`%${id}%`}`));
  const plain = name.replace(/^:|:$/g, "").toLowerCase().replace(/[-_]?\d+$/, "");
  const prefix = plain.split(/[-_]/)[0] ?? "";
  if ([...prefix].length < MIN_PREFIX) return undefined;
  const start = `:${escapeLike(prefix)}`;
  const lowered = sql`lower(${nagiEmojis.name})`;
  return or(sql`${lowered} like ${`${start}\\_%`}`, sql`${lowered} like ${`${start}-%`}`);
}

const uniqueByName = <T extends { name: string }>(rows: readonly T[], limit: number): T[] => {
  const seen = new Set<string>();
  return rows.filter(({ name }) => !seen.has(name) && seen.add(name)).slice(0, limit);
};

/** 画像の文字、無ければ alt か絵柄。長さは contextLines が抑える。 */
const noteOf = (row: { alt: string | null; searchText: string | null }) => {
  const [text = "", description = ""] = (row.searchText ?? "").split("\n");
  return text.trim() || row.alt?.trim() || description.trim();
};

async function loadNeighbors(target: Target) {
  const self = alias(nagiEmojis, "self");
  // 埋め込みがまだ無い絵文字（読み取りの直後）では、結果が空になる。待たずに書く。
  const rows = await db
    .select({ name: nagiEmojis.name, alt: nagiEmojis.alt, searchText: nagiEmojis.searchText })
    .from(nagiEmojis)
    .innerJoin(self, and(eq(self.uri, target.uri), isNotNull(self.embedding)))
    .where(and(suggestableEmoji, isNotNull(nagiEmojis.embedding), ne(nagiEmojis.name, target.name)))
    .orderBy(sql`${nagiEmojis.embedding} <=> ${self.embedding}`)
    .limit(EMOJI_CONTEXT_LIMITS.neighbors * CANDIDATE_FACTOR);
  return uniqueByName(rows, EMOJI_CONTEXT_LIMITS.neighbors).map((row) => ({ name: row.name, note: noteOf(row) }));
}

async function loadSeries(target: Target) {
  const condition = seriesCondition(target.name);
  if (!condition) return [];
  const rows = await db
    .select({ name: nagiEmojis.name })
    .from(nagiEmojis)
    .where(and(suggestableEmoji, ne(nagiEmojis.name, target.name), condition))
    .orderBy(desc(nagiEmojis.indexedAt), desc(nagiEmojis.uri))
    .limit(EMOJI_CONTEXT_LIMITS.series * CANDIDATE_FACTOR);
  return uniqueByName(rows, EMOJI_CONTEXT_LIMITS.series).map((row) => row.name);
}

/** 材料は補助なので、集められなくても解説は書く。 */
export async function loadEmojiContext(target: Target): Promise<EmojiContext> {
  try {
    const [neighbors, series, usage] = await Promise.all([
      loadNeighbors(target),
      loadSeries(target),
      // えもじずかんと同じ、直近90日の集計（10分ごとに数え直す）。絵文字ごとには数えない。
      emojiUsage.get(),
    ]);
    const { uses = 0, users = 0 } = usage.find((item) => item.uri === target.uri) ?? {};
    return { neighbors, series, usage: { uses, users } };
  } catch (error) {
    console.warn("[WARN][EMOJI_EXPLAIN] context failed", target.uri, error instanceof Error ? error.message : error);
    return {};
  }
}
