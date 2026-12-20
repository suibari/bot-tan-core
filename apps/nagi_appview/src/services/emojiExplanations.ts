import { db, nagiEmojis } from "@bsky-affirmative-bot/database";
import {
  BLUEMOJI_ITEM,
  type EmojiExplanationView,
  type EmojiGuideItem,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";
import { emojiColumns, emojiView, suggestableEmoji } from "./emoji.js";

/** lexicon の maxLength と同じ。 */
export const EMOJI_EXPLANATION_QUERY_LIMIT = 50;
export const EMOJI_GUIDE_DEFAULT_LIMIT = 30;
export const EMOJI_GUIDE_MAX_LIMIT = 60;

/**
 * いまの画像について書いた解説があるか。画像が差し替わった（cid が変わった）絵文字は、
 * 作り直すまで解説が無いものとして扱う（古い絵柄の説明を出さない）。
 */
const explained = and(
  isNotNull(nagiEmojis.explanationJa),
  isNotNull(nagiEmojis.explanationEn),
  eq(nagiEmojis.explanationCid, nagiEmojis.cid),
)!;

const explanationColumns = {
  ja: nagiEmojis.explanationJa,
  en: nagiEmojis.explanationEn,
};

function parseUris(raw: unknown): string[] {
  const values = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(String);
  if (!values.length || values.length > EMOJI_EXPLANATION_QUERY_LIMIT)
    throw new ApiError(
      400,
      "invalid_request",
      `uris must have 1-${EMOJI_EXPLANATION_QUERY_LIMIT} items`,
    );
  if (values.some((uri) => !uri.startsWith("at://") || uri.split("/")[3] !== BLUEMOJI_ITEM))
    throw new ApiError(400, "invalid_request", "Invalid Bluemoji URI");
  return [...new Set(values)];
}

/**
 * 渡した絵文字のうち、解説がある絵文字の解説を返す。解説を返すのは、いまの判定が allow
 * （候補に出せる）で、全体非表示でない絵文字だけ（API-17・API-19）。それ以外と解説の無い
 * 絵文字は応答に含めない。クライアントは含まれない絵文字を「解説なし」として :名前: だけを出す。
 */
export async function getEmojiExplanations(
  raw: unknown,
): Promise<{ explanations: EmojiExplanationView[] }> {
  const uris = parseUris(raw);
  const rows = await db
    .select({ uri: nagiEmojis.uri, ...explanationColumns })
    .from(nagiEmojis)
    .where(and(inArray(nagiEmojis.uri, uris), suggestableEmoji, explained));
  return {
    explanations: rows.map((row) => ({ uri: row.uri, ja: row.ja!, en: row.en! })),
  };
}

export function parseGuideLimit(raw: unknown): number {
  if (raw === undefined || raw === "") return EMOJI_GUIDE_DEFAULT_LIMIT;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > EMOJI_GUIDE_MAX_LIMIT)
    throw new ApiError(400, "invalid_request", `limit must be 1-${EMOJI_GUIDE_MAX_LIMIT}`);
  return limit;
}

/**
 * えもじずかん（nagi_client #481）。判定が allow の絵文字から無作為に選ぶ。
 * 使われた回数や順位は持たせない（Nagi は数を比べさせない。オーナー決定で「よく使われる順」は取り消し）。
 * 解説のある絵文字を先に選び、足りないときだけ解説の無い絵文字で埋める。
 * ミュートは本人の設定なので、認証なしで呼ぶこの API では除かず、クライアントが除く（PROFILE-05）。
 */
export async function getEmojiGuide(
  limit: number,
): Promise<{ emojis: EmojiGuideItem[] }> {
  const rows = await db
    .select({
      ...emojiColumns,
      explanationJa: nagiEmojis.explanationJa,
      explanationEn: nagiEmojis.explanationEn,
      hasExplanation: sql<boolean>`coalesce(${explained}, false)`,
    })
    .from(nagiEmojis)
    .where(suggestableEmoji)
    .orderBy(sql`coalesce(${explained}, false) desc`, sql`random()`)
    .limit(limit);
  return {
    emojis: rows.flatMap(({ explanationJa, explanationEn, hasExplanation, ...row }) => {
      const emoji = emojiView(row);
      if (!emoji) return [];
      return [
        hasExplanation && explanationJa && explanationEn
          ? { emoji, explanation: { ja: explanationJa, en: explanationEn } }
          : { emoji },
      ];
    }),
  };
}
